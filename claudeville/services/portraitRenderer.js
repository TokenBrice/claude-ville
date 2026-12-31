// Pure-Node portrait renderer for ClaudeVille characters.
// Matches ModelVisualIdentity.js, Compositor.js, AgentLayerRecords.js, and
// AvatarCanvas.js pixel-for-pixel using only Node built-ins (zero runtime deps).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { isContainedPath } = require('../server/httpStatic');
const {
  getModelVisualIdentity, normalizeChiefOfStaffScope, providerPaletteKey,
} = require('../src/presentation/shared/ModelVisualIdentity.js');
const { agentTrimAccent, harnessAccent } = require('../src/presentation/shared/TeamColor.js');
const {
  agentPaletteVariant, applyPaletteSwap, nearPaletteColor, parseTrimColor, robeHueTurn, robeShifts, robeVariant,
  shiftRobeColor, shiftTrimColor, trimIndex, variantIndex,
} = require('../src/domain/utils/PaletteSwap.js');
const {
  chiefOfStaffPortraitAccent, resolveBustFaceWindow, restoreBustTrimSource, portraitExpressionForAgent,
} = require('../src/presentation/shared/AvatarCanvas.js');
const { normalizePortraitMood } = require('../src/config/portraitMood.cjs');

const realpathSync = fs.realpathSync.native || fs.realpathSync;

const SPRITES_ROOT = path.resolve(__dirname, '..', 'assets', 'sprites');
const MANIFEST_PATH = path.join(SPRITES_ROOT, 'manifest.yaml');
const ROSTER_PALETTES_PATH = path.join(SPRITES_ROOT, 'characters', 'roster-palettes.json');
const CHARACTERS_ROOT = path.join(SPRITES_ROOT, 'characters');
const CHARACTERS_REAL_ROOT = fs.existsSync(CHARACTERS_ROOT) ? realpathSync(CHARACTERS_ROOT) : CHARACTERS_ROOT;

const SAFE_SPRITE_ID_RE = /^agent(?:\.[a-z0-9_-]+)+$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMPTY_BUFFER = Buffer.alloc(0);
const MAX_PNG_DIMENSION = 2048;

// The Global Chief of Staff's body, which wears the Sovereign Livery.
const SOVEREIGN_SPRITE_ID = 'agent.gemini.neon';

const DIRECTIONS_COUNT = 8;
const IDLE_SOUTH_ROW = 6;
const OUTLINE_RGB = Object.freeze([28, 20, 16]);
const OUTLINE_ALPHA = 128;
const DAY_RIM_ALPHA = 245;
const OPAQUE_ALPHA = 16;

const PORTRAIT_MOOD_TINTS = {
  working: [224, 184, 120],
  reviewing: [124, 170, 220],
  blocked: [219, 113, 105],
  paused: [145, 140, 163],
  done: [137, 206, 156],
};

const MAX_PORTRAIT_CACHE_ENTRIES = 512;
const METADATA_TTL_MS = 5_000;
const MAX_IDLE_CELL_CACHE_ENTRIES = 64;

// ─── CRC32 + Pure-Node PNG Decode / Encode ─────────────────────────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer, start = 0, end = buffer.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let sawIhdr = false;
  let sawIend = false;
  let plte = null;
  let trns = null;
  const idatChunks = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf, offset + 4, dataEnd);
    if (actualCrc !== expectedCrc) {
      throw new Error(`Invalid PNG chunk CRC for ${type}`);
    }

    if (type === 'IHDR') {
      if (length !== 13) throw new Error('Invalid IHDR length');
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filter = buf[dataStart + 11];
      const interlace = buf[dataStart + 12];
      if (width <= 0 || height <= 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
        throw new Error(`Unsupported PNG dimensions ${width}x${height}`);
      }
      if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${bitDepth}`);
      if (compression !== 0 || filter !== 0) throw new Error('Unsupported PNG compression/filter method');
      if (interlace !== 0) throw new Error('Interlaced PNG is not supported');
      sawIhdr = true;
    } else if (type === 'PLTE') {
      plte = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    throw new Error('Incomplete PNG stream');
  }

  let bpp;
  if (colorType === 6) bpp = 4;
  else if (colorType === 2) bpp = 3;
  else if (colorType === 4) bpp = 2;
  else if (colorType === 0) bpp = 1;
  else if (colorType === 3) {
    if (!plte || plte.length < 3) throw new Error('Indexed PNG missing PLTE');
    bpp = 1;
  } else {
    throw new Error(`Unsupported PNG color type ${colorType}`);
  }

  const stride = width * bpp;
  const expectedRawBytes = height * (1 + stride);
  const compressed = idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks);
  const inflated = zlib.inflateSync(compressed, { maxOutputLength: expectedRawBytes + 64 });
  if (inflated.length < expectedRawBytes) {
    throw new Error('Truncated PNG image data');
  }

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(stride);
  let currRow = new Uint8Array(stride);

  const trnsGray = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRgb = colorType === 2 && trns && trns.length >= 6
    ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]
    : null;

  for (let y = 0; y < height; y++) {
    const srcStart = y * (1 + stride);
    const filterType = inflated[srcStart];
    const rowDataStart = srcStart + 1;

    if (filterType === 0) {
      currRow.set(inflated.subarray(rowDataStart, rowDataStart + stride));
    } else if (filterType === 1) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? currRow[x - bpp] : 0;
        currRow[x] = (inflated[rowDataStart + x] + left) & 0xff;
      }
    } else if (filterType === 2) {
      for (let x = 0; x < stride; x++) {
        currRow[x] = (inflated[rowDataStart + x] + prevRow[x]) & 0xff;
      }
    } else if (filterType === 3) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? currRow[x - bpp] : 0;
        const up = prevRow[x];
        currRow[x] = (inflated[rowDataStart + x] + ((left + up) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? currRow[x - bpp] : 0;
        const up = prevRow[x];
        const upLeft = x >= bpp ? prevRow[x - bpp] : 0;
        currRow[x] = (inflated[rowDataStart + x] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error(`Unsupported PNG scanline filter ${filterType}`);
    }

    const dstRowStart = y * width * 4;
    if (colorType === 6) {
      rgba.set(currRow, dstRowStart);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = dstRowStart + x * 4;
        const r = currRow[s];
        const g = currRow[s + 1];
        const b = currRow[s + 2];
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = b;
        rgba[d + 3] = (trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2]) ? 0 : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const s = x * 2;
        const d = dstRowStart + x * 4;
        const gray = currRow[s];
        rgba[d] = gray;
        rgba[d + 1] = gray;
        rgba[d + 2] = gray;
        rgba[d + 3] = currRow[s + 1];
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const d = dstRowStart + x * 4;
        const gray = currRow[x];
        rgba[d] = gray;
        rgba[d + 1] = gray;
        rgba[d + 2] = gray;
        rgba[d + 3] = gray === trnsGray ? 0 : 255;
      }
    } else if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = currRow[x];
        const p = idx * 3;
        const d = dstRowStart + x * 4;
        rgba[d] = p + 2 < plte.length ? plte[p] : 0;
        rgba[d + 1] = p + 2 < plte.length ? plte[p + 1] : 0;
        rgba[d + 2] = p + 2 < plte.length ? plte[p + 2] : 0;
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }

    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }

  return { width, height, data: rgba };
}

function makePngChunk(type, data) {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  if (data.length > 0) data.copy(chunk, 8);
  const checksum = crc32(chunk, 4, 8 + data.length);
  chunk.writeUInt32BE(checksum, 8 + data.length);
  return chunk;
}

function encodePngRgba(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid PNG output dimensions');
  }
  const rowBytes = width * 4;
  if (rgba.length !== height * rowBytes) {
    throw new Error('RGBA buffer length does not match dimensions');
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const raw = Buffer.allocUnsafe(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + rowBytes);
    raw[dst] = 0; // filter None
    const srcStart = y * rowBytes;
    raw.set(rgba.subarray(srcStart, srcStart + rowBytes), dst + 1);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', EMPTY_BUFFER),
  ]);
}

// ─── Zero-Dependency Manifest Parser ────────────────────────────────────────

function stripYamlScalar(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text.replace(/\s+#.*$/, '').trim();
}

function normalizeCrop(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const w = Number(raw.w);
  const h = Number(raw.h);
  if (![x, y, w, h].every(Number.isInteger)) return null;
  if (x < 0 || y < 0 || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function normalizeFace(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (![x, y].every(Number.isInteger) || x < 0 || y < 0) return null;
  return { x, y };
}

function parseInlineIntMap(text) {
  const match = text.match(/\{([^}]*)\}/);
  if (!match) return null;
  const out = {};
  for (const part of match[1].split(',')) {
    const kv = part.match(/^\s*([a-zA-Z0-9_]+)\s*:\s*(-?\d+)\s*$/);
    if (kv) out[kv[1]] = Number(kv[2]);
  }
  return out;
}

function parseHexList(text) {
  const matches = String(text || '').match(/#[0-9a-fA-F]{6}/g);
  return matches ? matches.map((hex) => hex.toLowerCase()) : [];
}

function parseSpriteManifest(yamlText) {
  let assetVersion = 'unknown';
  const characters = new Map();
  const palettes = {};

  const lines = String(yamlText || '').split(/\r?\n/);
  let section = null;
  let currentChar = null;
  let nestedField = null;
  let nestedMap = null;
  let currentPalette = null;
  let readingTrimList = false;

  const flushNested = () => {
    if (!currentChar || !nestedField || !nestedMap) {
      nestedField = null;
      nestedMap = null;
      return;
    }
    if (nestedField === 'portraitCrop') {
      currentChar.portraitCrop = normalizeCrop(nestedMap);
    } else if (nestedField === 'portraitFace') {
      currentChar.portraitFace = normalizeFace(nestedMap);
    }
    nestedField = null;
    nestedMap = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const indent = line.length - line.trimStart().length;

    if (indent === 0) {
      flushNested();
      currentChar = null;
      currentPalette = null;
      readingTrimList = false;
      const topMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(?:#.*)?$/);
      section = topMatch ? topMatch[1] : null;
      continue;
    }

    if (section === 'style') {
      const avMatch = line.match(/^\s+assetVersion:\s*(.+)$/);
      if (avMatch) {
        const parsed = stripYamlScalar(avMatch[1]);
        if (parsed) assetVersion = parsed;
      }
      continue;
    }

    if (section === 'palettes') {
      if (indent === 2) {
        readingTrimList = false;
        const palMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*(?:#.*)?$/);
        if (palMatch) {
          currentPalette = palMatch[1];
          palettes[currentPalette] = { trim: [] };
        }
      } else if (currentPalette && indent === 4) {
        const trimMatch = line.match(/^    trim:\s*(.*)$/);
        if (trimMatch) {
          const inlineHexes = parseHexList(trimMatch[1]);
          if (inlineHexes.length > 0) {
            palettes[currentPalette].trim = inlineHexes;
            readingTrimList = false;
          } else {
            readingTrimList = true;
          }
        } else {
          readingTrimList = false;
        }
      } else if (currentPalette && readingTrimList && indent >= 6) {
        const hexes = parseHexList(line);
        if (hexes.length > 0) palettes[currentPalette].trim.push(...hexes);
      }
      continue;
    }

    if (section === 'characters') {
      if (indent === 2) {
        flushNested();
        const idMatch = line.match(/^  -\s+id:\s*(.+)$/);
        if (idMatch) {
          const id = stripYamlScalar(idMatch[1]);
          if (id) {
            currentChar = {
              id,
              portrait: null,
              portraitAlert: null,
              portraitCelebrate: null,
              portraitCrop: null,
              portraitFace: null,
              paletteLayer: null,
            };
            characters.set(id, currentChar);
          } else {
            currentChar = null;
          }
        }
        continue;
      }

      if (!currentChar) continue;

      if (indent <= 4) {
        flushNested();
        if (indent === 4) {
          const bustMatch = line.match(/^    (portrait(?:Alert|Celebrate)?):\s*(.+)$/);
          if (bustMatch) {
            const bust = stripYamlScalar(bustMatch[2]);
            if (bust) currentChar[bustMatch[1]] = bust;
            continue;
          }
          const cropMatch = line.match(/^    portraitCrop:\s*(.*)$/);
          if (cropMatch) {
            const inline = parseInlineIntMap(cropMatch[1]);
            if (inline) {
              currentChar.portraitCrop = normalizeCrop(inline);
            } else {
              nestedField = 'portraitCrop';
              nestedMap = {};
            }
            continue;
          }
          const faceMatch = line.match(/^    portraitFace:\s*(.*)$/);
          if (faceMatch) {
            const inline = parseInlineIntMap(faceMatch[1]);
            if (inline) {
              currentChar.portraitFace = normalizeFace(inline);
            } else {
              nestedField = 'portraitFace';
              nestedMap = {};
            }
            continue;
          }
          const layerMatch = line.match(/^    palette_layer:\s*(.+)$/);
          if (layerMatch) {
            const layer = stripYamlScalar(layerMatch[1]);
            if (layer) currentChar.paletteLayer = layer;
          }
        }
        continue;
      }

      if (nestedField && nestedMap && indent >= 6) {
        const kv = line.trim().match(/^([a-zA-Z0-9_]+):\s*(-?\d+)(?:\s+#.*)?$/);
        if (kv) nestedMap[kv[1]] = Number(kv[2]);
      }
    }
  }

  flushNested();
  return { assetVersion, characters, palettes };
}

// ─── Cell Operations + AvatarCanvas Framing Parity ──────────────────────────

function bakeCellOutlineInPlace(data, cellSize) {
  const solid = new Uint8Array(cellSize * cellSize);
  for (let i = 0; i < solid.length; i++) {
    solid[i] = data[i * 4 + 3] >= OPAQUE_ALPHA ? 1 : 0;
  }
  for (let y = 0; y < cellSize; y++) {
    for (let x = 0; x < cellSize; x++) {
      const idx = y * cellSize + x;
      if (solid[idx]) continue;
      const touches = (x > 0 && solid[idx - 1])
        || (x + 1 < cellSize && solid[idx + 1])
        || (y > 0 && solid[idx - cellSize])
        || (y + 1 < cellSize && solid[idx + cellSize]);
      if (!touches) continue;
      const off = idx * 4;
      data[off] = OUTLINE_RGB[0];
      data[off + 1] = OUTLINE_RGB[1];
      data[off + 2] = OUTLINE_RGB[2];
      data[off + 3] = OUTLINE_ALPHA;
    }
  }
}

function recolorCellInPlace(data, modelPalette, robeColorMap, trimRgb, variant) {
  const idx = variantIndex(variant);
  const robeChanges = robeShifts(idx, modelPalette?.robeTurns);

  // Build shifted robe table (1-indexed to match AgentLayerRecords.writePaletteRow).
  let shiftedRobe = null;
  if (modelPalette && modelPalette.robeColors.length > 0) {
    shiftedRobe = new Array(modelPalette.robeColors.length + 1);
    for (let i = 0; i < modelPalette.robeColors.length; i++) {
      const [r, g, b, robeAnchorIdx, trimAnchorIdx] = modelPalette.robeColors[i];
      if (robeChanges) {
        shiftedRobe[i + 1] = shiftRobeColor([r, g, b], idx, modelPalette.robeAnchors[robeAnchorIdx], modelPalette.robeTurns);
      } else if (trimAnchorIdx >= 0 && trimRgb) {
        shiftedRobe[i + 1] = shiftTrimColor(r, g, b, modelPalette.trimAnchors[trimAnchorIdx], trimRgb);
      } else {
        shiftedRobe[i + 1] = [r, g, b];
      }
    }
  }

  const trimAnchors = modelPalette?.trimAnchors || [];
  const hasTrimSwap = Boolean(trimRgb && trimAnchors.length > 0);

  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const rim = alpha > 102 && alpha < 153 && Math.max(r, g, b) <= 40;
    if (alpha >= OPAQUE_ALPHA && !rim && modelPalette) {
      const key = (r << 16) | (g << 8) | b;
      const robeCode = robeColorMap ? robeColorMap.get(key) : undefined;
      if (robeCode && shiftedRobe) {
        const out = shiftedRobe[robeCode];
        data[i] = out[0];
        data[i + 1] = out[1];
        data[i + 2] = out[2];
      } else if (hasTrimSwap) {
        for (let k = 0; k < trimAnchors.length; k++) {
          const anchor = trimAnchors[k];
          if (!nearPaletteColor(r, g, b, anchor)) continue;
          data.set(shiftTrimColor(r, g, b, anchor, trimRgb), i);
          break;
        }
      }
    }
    if (rim) {
      data[i + 3] = DAY_RIM_ALPHA;
    }
  }
}

function cropWindow(crop, face, winW, winH, cellSize, anchor = 'face') {
  if (anchor === 'face' && face) {
    return {
      sx: Math.max(0, Math.min(cellSize - winW, face.x - Math.floor(winW / 2))),
      sy: Math.max(0, Math.min(cellSize - winH, face.y - Math.floor(winH * 0.45))),
    };
  }
  return {
    sx: crop.x + Math.floor((crop.w - winW) / 2),
    sy: anchor === 'face' ? crop.y + Math.floor((crop.h - winH) * 0.75) : crop.y,
  };
}

function opaqueCellBounds(data, cellSize) {
  let minX = cellSize;
  let minY = cellSize;
  let maxX = 0;
  let maxY = 0;
  for (let y = 0; y < cellSize; y++) {
    for (let x = 0; x < cellSize; x++) {
      if (data[(y * cellSize + x) * 4 + 3] <= OPAQUE_ALPHA) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (minX > maxX || minY > maxY) {
    return { minX: 0, minY: 0, maxX: cellSize - 1, maxY: cellSize - 1 };
  }
  return {
    minX: Math.max(0, minX - 2),
    minY: Math.max(0, minY - 2),
    maxX: Math.min(cellSize - 1, maxX + 2),
    maxY: Math.min(cellSize - 1, maxY + 1),
  };
}

function blitNearest(src, srcW, srcH, sx, sy, sw, sh, dst, dstW, dstH, dx, dy, scale) {
  for (let py = 0; py < sh; py++) {
    const srcY = sy + py;
    if (srcY < 0 || srcY >= srcH) continue;
    const dstY0 = dy + py * scale;
    for (let px = 0; px < sw; px++) {
      const srcX = sx + px;
      if (srcX < 0 || srcX >= srcW) continue;
      const sIdx = (srcY * srcW + srcX) * 4;
      const a = src[sIdx + 3];
      if (a === 0) continue;
      const r = src[sIdx];
      const g = src[sIdx + 1];
      const b = src[sIdx + 2];
      const dstX0 = dx + px * scale;
      for (let oy = 0; oy < scale; oy++) {
        const y = dstY0 + oy;
        if (y < 0 || y >= dstH) continue;
        for (let ox = 0; ox < scale; ox++) {
          const x = dstX0 + ox;
          if (x < 0 || x >= dstW) continue;
          const dIdx = (y * dstW + x) * 4;
          dst[dIdx] = r;
          dst[dIdx + 1] = g;
          dst[dIdx + 2] = b;
          dst[dIdx + 3] = a;
        }
      }
    }
  }
}

// The dashboard's Chief of Staff accent, one opaque pixel per art pixel.
function paintChiefOfStaffAccent(output, targetSize, scope) {
  for (const [x, y, color] of chiefOfStaffPortraitAccent(scope, targetSize, targetSize)) {
    output.set([...parseTrimColor(color), 255], (y * targetSize + x) * 4);
  }
}

// ─── Metadata, Idle-Cell, and Encoded PNG LRU Caches ────────────────────────

let metadataCache = null;
const idleCellCache = new Map();
const bustImageCache = new Map();
const portraitLruCache = new Map();

function statSignature(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function loadMetadata() {
  const now = Date.now();
  if (metadataCache && now >= metadataCache.checkedAt && now - metadataCache.checkedAt < METADATA_TTL_MS) {
    return metadataCache;
  }
  const sig = `${statSignature(MANIFEST_PATH)}|${statSignature(ROSTER_PALETTES_PATH)}`;
  if (metadataCache && metadataCache.sig === sig) {
    metadataCache.checkedAt = now;
    return metadataCache;
  }

  let manifest = { assetVersion: 'unknown', characters: new Map(), palettes: {} };
  try {
    manifest = parseSpriteManifest(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch {
    // Keep safe defaults if manifest is temporarily unavailable.
  }

  let rosterModels = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(ROSTER_PALETTES_PATH, 'utf8'));
    if (parsed && typeof parsed.models === 'object' && parsed.models !== null) {
      rosterModels = parsed.models;
    }
  } catch {
    // Keep empty palette map if roster palettes file is unavailable.
  }

  const robeColorMaps = new Map();
  for (const [id, pal] of Object.entries(rosterModels)) {
    const map = new Map();
    if (Array.isArray(pal?.robeColors)) {
      for (let i = 0; i < pal.robeColors.length; i++) {
        const [r, g, b] = pal.robeColors[i];
        map.set((r << 16) | (g << 8) | b, i + 1);
      }
    }
    robeColorMaps.set(id, map);
  }

  // Invalidate derived caches whenever manifest or palettes change on disk.
  idleCellCache.clear();
  bustImageCache.clear();
  portraitLruCache.clear();

  metadataCache = {
    checkedAt: now,
    sig,
    manifest,
    rosterModels,
    robeColorMaps,
  };
  return metadataCache;
}

function resolveContainedSheetPath(spriteId) {
  if (typeof spriteId !== 'string' || !SAFE_SPRITE_ID_RE.test(spriteId)) return null;
  const candidate = path.resolve(CHARACTERS_ROOT, spriteId, 'sheet.png');
  if (!isContainedPath(CHARACTERS_ROOT, candidate)) return null;
  let realPath;
  try {
    realPath = realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isContainedPath(CHARACTERS_REAL_ROOT, realPath)) return null;
  return realPath;
}

function resolveContainedBustPath(spriteId, relativePath) {
  if (typeof spriteId !== 'string' || !SAFE_SPRITE_ID_RE.test(spriteId)) return null;
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('..')) return null;
  const expectedPrefix = `characters/${spriteId}/`;
  if (!relativePath.startsWith(expectedPrefix) || !relativePath.endsWith('.png')) return null;
  const candidate = path.resolve(SPRITES_ROOT, relativePath);
  if (!isContainedPath(CHARACTERS_ROOT, candidate)) return null;
  let realPath;
  try {
    realPath = realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isContainedPath(CHARACTERS_REAL_ROOT, realPath)) return null;
  return realPath;
}

function loadBustImage(spriteId, relativePath) {
  const key = `${spriteId}|${relativePath}`;
  const cached = bustImageCache.get(key);
  if (cached) {
    bustImageCache.delete(key);
    bustImageCache.set(key, cached);
    return cached;
  }
  const bustPath = resolveContainedBustPath(spriteId, relativePath);
  if (!bustPath) return null;
  let decoded;
  try {
    decoded = decodePng(fs.readFileSync(bustPath));
  } catch {
    return null;
  }
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) return null;
  const record = { width: decoded.width, height: decoded.height, data: decoded.data };
  while (bustImageCache.size >= MAX_IDLE_CELL_CACHE_ENTRIES) {
    const oldest = bustImageCache.keys().next().value;
    if (oldest === undefined) break;
    bustImageCache.delete(oldest);
  }
  bustImageCache.set(key, record);
  return record;
}

function loadIdleSouthCell(spriteId) {
  const cached = idleCellCache.get(spriteId);
  if (cached) {
    idleCellCache.delete(spriteId);
    idleCellCache.set(spriteId, cached);
    return cached;
  }

  const sheetPath = resolveContainedSheetPath(spriteId);
  if (!sheetPath) return null;

  let decoded;
  try {
    decoded = decodePng(fs.readFileSync(sheetPath));
  } catch {
    return null;
  }

  const cellSize = Math.floor(decoded.width / DIRECTIONS_COUNT);
  if (!Number.isFinite(cellSize) || cellSize <= 0) return null;
  const sy = IDLE_SOUTH_ROW * cellSize;
  if (sy + cellSize > decoded.height || cellSize > decoded.width) return null;

  const cellData = new Uint8Array(cellSize * cellSize * 4);
  for (let y = 0; y < cellSize; y++) {
    const srcStart = ((sy + y) * decoded.width) * 4;
    cellData.set(decoded.data.subarray(srcStart, srcStart + cellSize * 4), y * cellSize * 4);
  }

  const record = { cellSize, data: cellData };
  while (idleCellCache.size >= MAX_IDLE_CELL_CACHE_ENTRIES) {
    const oldest = idleCellCache.keys().next().value;
    if (oldest === undefined) break;
    idleCellCache.delete(oldest);
  }
  idleCellCache.set(spriteId, record);
  return record;
}

function normalizePortraitSize(size) {
  if (size === undefined || size === null || size === '') return 64;
  const numeric = Number(size);
  if (!Number.isFinite(numeric) || numeric <= 0) return 64;
  return numeric <= 32 ? 32 : 64;
}

function renderSpritePortrait({
  spriteId,
  paletteKey = null,
  variant = 0,
  teamTrim = null,
  teamName = null,
  agentColor = null,
  chiefOfStaffScope = null,
  mood = null,
  size = 64,
  ...expressionFields
} = {}) {
  if (typeof spriteId !== 'string' || !SAFE_SPRITE_ID_RE.test(spriteId)) return null;
  const targetSize = normalizePortraitSize(size);
  const metadata = loadMetadata();
  const assetVersion = metadata.manifest.assetVersion;
  const entry = metadata.manifest.characters.get(spriteId) || null;
  const resolvedPaletteKey = paletteKey || entry?.paletteLayer || spriteId.split('.')[1] || 'claude';
  const resolvedVariant = variantIndex(variant);
  const resolvedTeamTrim = parseTrimColor(teamTrim)
    ? `#${teamTrim.trim().replace('#', '').toLowerCase()}`
    : agentTrimAccent({ agentColor, teamName });
  const resolvedMood = normalizePortraitMood(mood);
  const resolvedCosScope = normalizeChiefOfStaffScope(chiefOfStaffScope);
  const sovereign = resolvedCosScope === 'global' && spriteId === SOVEREIGN_SPRITE_ID;
  const expression = portraitExpressionForAgent({
    status: resolvedMood === 'blocked' ? 'waiting_on_user' : resolvedMood === 'done' ? 'completed' : null,
    ...expressionFields,
    mood,
  });

  const cacheKey = `${assetVersion}|${spriteId}|${resolvedPaletteKey}|${resolvedVariant}|${resolvedTeamTrim || ''}|${targetSize}|${resolvedMood || ''}|${expression}|${resolvedCosScope || ''}${sovereign ? '|sovereign' : ''}`;
  const cached = portraitLruCache.get(cacheKey);
  if (cached) {
    portraitLruCache.delete(cacheKey);
    portraitLruCache.set(cacheKey, cached);
    return cached;
  }

  const trimRamp = metadata.manifest.palettes?.[resolvedPaletteKey]?.trim || [];
  const trimRgb = parseTrimColor(resolvedTeamTrim)
    || (trimRamp.length > 0 && !sovereign
      ? parseTrimColor(trimRamp[trimIndex(resolvedVariant, trimRamp.length)])
      : null);
  const modelPalette = metadata.rosterModels[spriteId] || null;
  const robeColorMap = metadata.robeColorMaps.get(spriteId) || null;

  const output = new Uint8Array(targetSize * targetSize * 4);
  const reactivePath = expression === 'alert' ? entry?.portraitAlert
    : expression === 'celebrate' ? entry?.portraitCelebrate : null;
  const bust = (reactivePath && loadBustImage(spriteId, reactivePath))
    || (entry?.portrait && loadBustImage(spriteId, entry.portrait));
  if (bust) {
    const bustWork = new Uint8Array(bust.data);
    // Bust colours can differ from the sheet, so match the same source
    // ranges and exact piping patches as the dashboard.
    const trim = trimRgb ? modelPalette?.trimAnchors || [] : [];
    const turns = modelPalette?.robeTurns;
    const robe = robeShifts(resolvedVariant, turns) ? modelPalette?.robeAnchors || [] : [];
    if (bust.width === 64 && bust.height === 64) restoreBustTrimSource(bustWork, spriteId, trim[0]);
    applyPaletteSwap(bustWork, resolvedVariant, { robe, turns, trim, targetTrim: trimRgb }, { sovereign, width: bust.width });
    const { sx, sy, sw, sh } = resolveBustFaceWindow(bust.width, bust.height, targetSize, targetSize);
    blitNearest(bustWork, bust.width, bust.height, sx, sy, sw, sh, output, targetSize, targetSize,
      Math.round((targetSize - sw) / 2), targetSize - sh, 1);
  } else {
    const idleCell = loadIdleSouthCell(spriteId);
    if (!idleCell) return null;

    const { cellSize, data: baseCell } = idleCell;
    const work = new Uint8Array(baseCell);
    if (sovereign) {
      applyPaletteSwap(work, resolvedVariant, {
        trim: trimRgb ? modelPalette?.trimAnchors || [] : [], targetTrim: trimRgb,
      }, { sovereign, width: cellSize });
    }
    bakeCellOutlineInPlace(work, cellSize);
    // The livery has coloured the whole cell: only the rim is left to set.
    recolorCellInPlace(work, sovereign ? null : modelPalette, robeColorMap, trimRgb, resolvedVariant);

    const crop = entry?.portraitCrop || null;
    const face = entry?.portraitFace || null;

    if (crop && crop.x + crop.w <= cellSize && crop.y + crop.h <= cellSize) {
      const cropScale = targetSize === 64 ? 2 : 1;
      const winW = Math.min(crop.w, Math.floor(targetSize / cropScale));
      const winH = Math.min(crop.h, Math.floor(targetSize / cropScale));
      const { sx, sy } = cropWindow(crop, face, winW, winH, cellSize, 'face');
      const drawW = winW * cropScale;
      const drawH = winH * cropScale;
      const dx = Math.round((targetSize - drawW) / 2);
      const dy = targetSize - drawH;
      blitNearest(work, cellSize, cellSize, sx, sy, winW, winH, output, targetSize, targetSize, dx, dy, cropScale);
    } else {
      const bounds = opaqueCellBounds(work, cellSize);
      const sourceW = bounds.maxX - bounds.minX + 1;
      const sourceH = bounds.maxY - bounds.minY + 1;
      const fit = Math.min(targetSize / sourceW, targetSize / sourceH);
      const scale = Math.max(1, Math.min(4, Math.floor(fit)));
      const drawW = sourceW * scale;
      const drawH = sourceH * scale;
      const dx = Math.round((targetSize - drawW) / 2);
      const dy = drawH > targetSize ? 1 : Math.round((targetSize - drawH) / 2);
      blitNearest(
        work,
        cellSize,
        cellSize,
        bounds.minX,
        bounds.minY,
        sourceW,
        sourceH,
        output,
        targetSize,
        targetSize,
        dx,
        dy,
        scale,
      );
    }
  }

  if (resolvedMood) {
    const tint = PORTRAIT_MOOD_TINTS[resolvedMood];
    for (let i = 0; i < output.length; i += 4) {
      if (output[i + 3] === 0) continue;
      for (let channel = 0; channel < 3; channel++) {
        const value = output[i + channel];
        output[i + channel] = Math.round(value + (tint[channel] - value) * 0.1);
      }
    }
  }
  // After the mood tint, so the crest keeps its exact palette.
  paintChiefOfStaffAccent(output, targetSize, resolvedCosScope);
  const png = encodePngRgba(output, targetSize, targetSize);
  const hash = crypto.createHash('sha256').update(png);
  if (resolvedTeamTrim) {
    hash.update('\0trim:');
    hash.update(resolvedTeamTrim);
  }
  if (resolvedMood) hash.update(`\0mood:${resolvedMood}`);
  const digest = hash.digest('base64url');
  const result = {
    png,
    etag: `"sha256-${digest}"`,
    spriteId,
    assetVersion,
    variant: resolvedVariant,
    trimAccent: resolvedTeamTrim,
    chiefOfStaffScope: resolvedCosScope,
  };

  while (portraitLruCache.size >= MAX_PORTRAIT_CACHE_ENTRIES) {
    const oldest = portraitLruCache.keys().next().value;
    if (oldest === undefined) break;
    portraitLruCache.delete(oldest);
  }
  portraitLruCache.set(cacheKey, result);
  return result;
}

function renderAgentPortrait({
  model = '',
  provider = '',
  effort = '',
  agentId = null,
  teamName = null,
  agentColor = null,
  teamTrim = null,
  chiefOfStaffScope = null,
  mood = null,
  size = 64,
  ...expressionFields
} = {}) {
  const identity = getModelVisualIdentity(model, effort, provider, agentId, { chiefOfStaffScope });
  if (!identity.spriteId) return null;
  const providerKey = providerPaletteKey({ model, provider });
  const paletteKey = identity.paletteKey || (providerKey !== 'default' ? providerKey : null);
  const variant = agentPaletteVariant(agentId, model, providerKey);
  return renderSpritePortrait({
    ...expressionFields,
    spriteId: identity.spriteId,
    paletteKey,
    variant,
    teamTrim,
    teamName,
    agentColor,
    chiefOfStaffScope: identity.chiefOfStaffScope,
    mood,
    size,
  });
}

function getPortraitStatus() {
  const metadata = loadMetadata();
  return {
    ok: true,
    portraitApi: true,
    assetVersion: metadata.manifest.assetVersion,
    spriteCount: metadata.manifest.characters.size,
  };
}

function clearPortraitCache() {
  metadataCache = null;
  idleCellCache.clear();
  bustImageCache.clear();
  portraitLruCache.clear();
}

function getPortraitCacheStats() {
  return {
    portraits: portraitLruCache.size,
    portraitLimit: MAX_PORTRAIT_CACHE_ENTRIES,
    idleCells: idleCellCache.size,
  };
}

module.exports = {
  MAX_PNG_DIMENSION,
  MAX_PORTRAIT_CACHE_ENTRIES,
  renderAgentPortrait,
  renderSpritePortrait,
  getPortraitStatus,
  clearPortraitCache,
  getPortraitCacheStats,
  getModelVisualIdentity,
  agentPaletteVariant,
  agentTrimAccent,
  harnessAccent,
  providerPaletteKey,
  robeVariant,
  robeHueTurn,
  shiftRobeColor,
  parseSpriteManifest,
  decodePng,
  encodePngRgba,
  normalizePortraitSize,
};
