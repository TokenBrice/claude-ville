const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { isContainedPath } = require('../server/httpStatic');
const {
  DATE_KEY_RE,
  SceneValidationError,
  compileChronicleStory,
  validateAndSanitizeSceneInput,
} = require('../src/application/ChronicleStoryCompiler.js');

const DEFAULT_ILLUMINATOR_MODEL = 'gemini-nano-banana-3';
const SAFE_MODEL_ID_RE = /^[a-z0-9._-]{3,64}$/i;
const SAFE_PLATE_ID_RE = /^\d{4}-\d{2}-\d{2}-[a-z]+-[a-f0-9]{8}$/;
const API_KEY_RE = /^[\x21-\x7e]{10,256}$/;
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
// Base64-encoded 12 MB image + JSON envelope (~4/3x + overhead).
const MAX_RESPONSE_BYTES = 18 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4096;
const READ_CACHE_TTL_MS = 5_000;

function resolveIlluminatorModel(env) {
  const override = typeof env?.CLAUDEVILLE_ILLUMINATOR_MODEL === 'string'
    ? env.CLAUDEVILLE_ILLUMINATOR_MODEL.trim()
    : '';
  return override && SAFE_MODEL_ID_RE.test(override) ? override : DEFAULT_ILLUMINATOR_MODEL;
}

function geminiApiUrlForModel(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class IlluminatorError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'IlluminatorError';
    this.statusCode = statusCode;
  }
}

function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
  if (buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  return null;
}

function sanitizeErrorText(text, secretKey) {
  let clean = String(text || '');
  if (secretKey) {
    clean = clean.split(secretKey).join('[redacted]');
  }
  return clean.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240);
}

async function readResponseBufferCapped(response, maxBytes) {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new IlluminatorError(502, 'Upstream response exceeded maximum allowed size.');
  }

  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const rawChunk of response.body) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      total += chunk.length;
      if (total > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw new IlluminatorError(502, 'Upstream response exceeded maximum allowed size.');
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  if (typeof response.arrayBuffer === 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new IlluminatorError(502, 'Upstream response exceeded maximum allowed size.');
    }
    return buf;
  }

  if (typeof response.text === 'function') {
    const buf = Buffer.from(await response.text(), 'utf8');
    if (buf.length > maxBytes) {
      throw new IlluminatorError(502, 'Upstream response exceeded maximum allowed size.');
    }
    return buf;
  }

  throw new IlluminatorError(502, 'Upstream response body was empty.');
}

function writeFileAtomic(filePath, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const dirStat = fs.statSync(dir);
    if (typeof process.getuid === 'function' && dirStat.uid === process.getuid() && (dirStat.mode & 0o077) !== 0) {
      fs.chmodSync(dir, 0o700);
    }
  } catch { /* best-effort on non-POSIX */ }
  const tempPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, data, { mode, flag: 'wx' });
    try { fs.chmodSync(tempPath, mode); } catch { /* best-effort on non-POSIX */ }
    fs.renameSync(tempPath, filePath);
    try { fs.chmodSync(filePath, mode); } catch { /* best-effort on non-POSIX */ }
  } catch (err) {
    try { fs.unlinkSync(tempPath); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

// A single entry per read type. Drop large buffers even if the client never
// polls again, and check the deadline on access in case the timer runs late.
function createReadCache() {
  let entry = null;
  function clear() {
    clearTimeout(entry?.timer);
    entry = null;
  }
  return {
    get(key) {
      if (entry?.key === key && Date.now() < entry.expiresAt) return entry.value;
    },
    set(key, value) {
      clear();
      const timer = setTimeout(clear, READ_CACHE_TTL_MS).unref();
      entry = { key, value, timer, expiresAt: Date.now() + READ_CACHE_TTL_MS };
      return value;
    },
    clear,
  };
}

function createIlluminatorService({
  baseDir = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  spritesRoot = path.join(__dirname, '..', 'assets', 'sprites'),
} = {}) {
  const pinnedBaseDir = baseDir ? path.resolve(baseDir) : null;
  function getStoragePaths() {
    const resolvedBaseDir = pinnedBaseDir || path.resolve(
      env?.CLAUDEVILLE_ILLUMINATOR_DIR || path.join(os.homedir(), '.claudeville'),
    );
    return {
      baseDir: resolvedBaseDir,
      keyFilePath: path.join(resolvedBaseDir, 'illuminator-key.json'),
      platesDir: path.join(resolvedBaseDir, 'plates'),
    };
  }
  const resolvedSpritesRoot = path.resolve(spritesRoot);
  const charactersRoot = path.join(resolvedSpritesRoot, 'characters');
  const buildingsRoot = path.join(resolvedSpritesRoot, 'buildings');

  let busy = false;
  // The GET routes consume synchronous results. Share one sorted index across
  // dates and status polls, and retain at most one recently served image.
  const plateIndex = createReadCache();
  const lastPlate = createReadCache();
  const localKeyStatus = createReadCache();

  function readLocalKeyFile() {
    const { keyFilePath } = getStoragePaths();
    let fd;
    try {
      const entry = fs.lstatSync(keyFilePath);
      if (!entry.isFile()) return null;
      fd = fs.openSync(keyFilePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.dev !== entry.dev || st.ino !== entry.ino) return null;
      if (process.platform !== 'win32' && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid())) return null;
      const raw = fs.readFileSync(fd, 'utf8');
      const parsed = JSON.parse(raw);
      const candidate = typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '';
      return API_KEY_RE.test(candidate) ? candidate : null;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function getEnvApiKey() {
    // Only honor explicit ClaudeVille opt-in env var or the local 0600 key file;
    // never silently bill an ambient GEMINI_API_KEY belonging to another CLI.
    return typeof env?.CLAUDEVILLE_GEMINI_API_KEY === 'string'
      ? env.CLAUDEVILLE_GEMINI_API_KEY.trim()
      : '';
  }

  async function listKnownCharacterDirs() {
    const known = new Set();
    try {
      for (const entry of await fs.promises.readdir(charactersRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) known.add(entry.name);
      }
    } catch {
      // Missing sprites dir fails closed in sprite validation.
    }
    return known;
  }

  function findPlateImagePath(platesDir, id, meta = null) {
    const candidates = [];
    if (meta?.ext === '.png' || meta?.ext === '.jpg') {
      candidates.push({ filePath: path.join(platesDir, `${id}${meta.ext}`), ext: meta.ext });
    }
    candidates.push(
      { filePath: path.join(platesDir, `${id}.png`), ext: '.png' },
      { filePath: path.join(platesDir, `${id}.jpg`), ext: '.jpg' },
    );
    const seen = new Set();
    for (const item of candidates) {
      if (seen.has(item.filePath)) continue;
      seen.add(item.filePath);
      if (!isContainedPath(platesDir, item.filePath)) continue;
      try {
        if (fs.statSync(item.filePath).isFile()) return item;
      } catch { /* continue */ }
    }
    return null;
  }

  function formatPublicMeta(meta) {
    const isJpeg = meta.ext === '.jpg' || meta.mimeType === 'image/jpeg';
    return {
      id: meta.id,
      url: `/api/illuminator/plate?id=${meta.id}`,
      dateKey: meta.dateKey,
      style: meta.style,
      styleLabel: meta.styleLabel,
      detailMode: meta.detailMode === 'personalized' ? 'personalized' : 'symbolic',
      projects: Array.isArray(meta.projects) ? meta.projects : [],
      fable: meta.fable,
      cast: Array.isArray(meta.cast) ? meta.cast : [],
      ext: isJpeg ? 'jpg' : 'png',
      mimeType: isJpeg ? 'image/jpeg' : 'image/png',
      createdAt: meta.createdAt,
    };
  }

  function statIdentity(filePath, { lstat = false } = {}) {
    try {
      const st = (lstat ? fs.lstatSync : fs.statSync)(filePath, { bigint: true });
      const mtime = st.mtimeNs ?? st.mtimeMs;
      const ctime = st.ctimeNs ?? st.ctimeMs;
      return `${st.dev}:${st.ino}:${st.mode}:${st.size}:${mtime}:${ctime}`;
    } catch (err) {
      return err?.code === 'ENOENT' ? 'ENOENT' : null;
    }
  }

  function readPlateIndex(platesDir) {
    let entries;
    try {
      entries = fs.readdirSync(platesDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const dirStamp = statIdentity(platesDir);
    const names = [];
    for (const entry of entries) {
      if (entry.isFile()) names.push(entry.name);
    }
    names.sort();
    const indexKey = `${platesDir}|${dirStamp ?? ''}|${names.join('\0')}`;
    const cached = plateIndex.get(indexKey);
    if (cached) return cached;

    const plates = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if (!SAFE_PLATE_ID_RE.test(id)) continue;
      try {
        const metaPath = path.join(platesDir, entry.name);
        if (!isContainedPath(platesDir, metaPath)) continue;
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (!meta || meta.id !== id) continue;
        if (!findPlateImagePath(platesDir, id, meta)) continue;
        plates.push(formatPublicMeta(meta));
      } catch {
        // Ignore corrupt plate metadata files.
      }
    }

    plates.sort((a, b) => {
      const aTime = Date.parse(a.createdAt || '') || 0;
      const bTime = Date.parse(b.createdAt || '') || 0;
      if (bTime !== aTime) return bTime - aTime;
      return String(b.id).localeCompare(String(a.id));
    });
    return plateIndex.set(indexKey, plates);
  }

  function listPlates({ dateKey = null } = {}) {
    if (dateKey !== null && dateKey !== undefined && dateKey !== '') {
      if (typeof dateKey !== 'string' || !DATE_KEY_RE.test(dateKey)) {
        throw new IlluminatorError(400, 'dateKey must match YYYY-MM-DD.');
      }
    }
    const plates = readPlateIndex(getStoragePaths().platesDir);
    return structuredClone(dateKey ? plates.filter(plate => plate.dateKey === dateKey) : plates);
  }

  function getStatus() {
    const { keyFilePath, platesDir } = getStoragePaths();
    // Only cache presence keyed by live lstat identity (catches unlink/chmod/replace).
    // Generation always checks current permissions and key directly.
    let keySource;
    if (getEnvApiKey()) {
      keySource = 'env';
    } else {
      const keyStamp = statIdentity(keyFilePath, { lstat: true });
      const keyCacheKey = keyStamp ? `${keyFilePath}|${keyStamp}` : null;
      keySource = (keyCacheKey ? localKeyStatus.get(keyCacheKey) : undefined)
        ?? (() => {
          const resolved = readLocalKeyFile() ? 'local-file' : 'none';
          return keyCacheKey ? localKeyStatus.set(keyCacheKey, resolved) : resolved;
        })();
    }
    const model = resolveIlluminatorModel(env);
    return {
      configured: keySource !== 'none',
      keySource,
      model,
      plateCount: readPlateIndex(platesDir).length,
      busy,
    };
  }

  function saveApiKey(rawKey) {
    if (typeof rawKey !== 'string') {
      throw new IlluminatorError(400, 'apiKey must be a string.');
    }
    const trimmed = rawKey.trim();
    if (!API_KEY_RE.test(trimmed)) {
      throw new IlluminatorError(
        400,
        'API key must be 10 to 256 printable ASCII characters with no whitespace.',
      );
    }
    const { keyFilePath } = getStoragePaths();
    writeFileAtomic(keyFilePath, JSON.stringify({ apiKey: trimmed }, null, 2) + '\n', { mode: 0o600 });
    localKeyStatus.clear();
    return getStatus();
  }

  function clearApiKey() {
    const { keyFilePath } = getStoragePaths();
    try {
      fs.unlinkSync(keyFilePath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    localKeyStatus.clear();
    return getStatus();
  }

  function getPlateFile(id) {
    if (typeof id !== 'string' || !SAFE_PLATE_ID_RE.test(id)) {
      throw new IlluminatorError(400, 'Invalid plate id.');
    }
    const { platesDir } = getStoragePaths();
    const metaPath = path.join(platesDir, `${id}.json`);
    const cached = lastPlate.get(metaPath);
    if (cached) {
      const imageStamp = statIdentity(cached.realImagePath);
      const metaStamp = statIdentity(metaPath);
      if (imageStamp && imageStamp === cached.imageStamp && metaStamp === cached.metaStamp) {
        return { id, buffer: Buffer.from(cached.buffer), contentType: cached.contentType };
      }
      lastPlate.clear();
    }
    let meta = null;
    if (isContainedPath(platesDir, metaPath)) {
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { meta = null; }
    }
    const found = findPlateImagePath(platesDir, id, meta);
    if (!found) return null;

    const realPlatesDir = fs.realpathSync(platesDir);
    const realImagePath = fs.realpathSync(found.filePath);
    if (!isContainedPath(realPlatesDir, realImagePath)) {
      throw new IlluminatorError(400, 'Invalid plate path.');
    }
    const imageStamp = statIdentity(realImagePath);
    const metaStamp = statIdentity(metaPath);
    const buffer = fs.readFileSync(realImagePath);
    const detected = detectImageFormat(buffer);
    const contentType = detected?.mimeType || (found.ext === '.jpg' ? 'image/jpeg' : 'image/png');
    if (buffer.length <= MAX_IMAGE_BYTES && imageStamp && imageStamp !== 'ENOENT') {
      lastPlate.set(metaPath, {
        buffer: Buffer.from(buffer),
        contentType,
        realImagePath,
        imageStamp,
        metaStamp,
      });
    }
    return { id, buffer, contentType };
  }

  function deletePlate(id) {
    if (typeof id !== 'string' || !SAFE_PLATE_ID_RE.test(id)) {
      throw new IlluminatorError(400, 'Invalid plate id.');
    }
    const { platesDir } = getStoragePaths();
    let deleted = false;
    plateIndex.clear();
    lastPlate.clear();
    for (const ext of ['.json', '.png', '.jpg']) {
      const target = path.join(platesDir, `${id}${ext}`);
      if (!isContainedPath(platesDir, target)) continue;
      try {
        fs.unlinkSync(target);
        deleted = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
    return { ok: true, id, deleted };
  }

  async function loadReferenceImageParts(sanitized) {
    const parts = [];
    for (const spriteId of sanitized.cast.slice(0, 4)) {
      const portraitPath = path.resolve(charactersRoot, spriteId, 'portrait.png');
      if (!isContainedPath(charactersRoot, portraitPath)) continue;
      try {
        const bytes = await fs.promises.readFile(portraitPath);
        if (bytes.length > 0 && bytes.length <= 2 * 1024 * 1024) {
          parts.push({
            inlineData: {
              mimeType: 'image/png',
              data: bytes.toString('base64'),
            },
          });
        }
      } catch {
        // Optional reference portrait missing on disk.
      }
    }

    const landmarkDir = (sanitized.counts.releases > 0 || sanitized.arc === 'release_day' || sanitized.counts.pushes >= 10)
      ? 'building.harbor'
      : (sanitized.counts.mends > 0 || sanitized.counts.commits >= 5)
        ? 'building.forge'
        : (sanitized.counts.errors > 0 && sanitized.counts.commits === 0)
          ? 'building.watchtower'
          : 'building.archive';
    const landmarkPath = path.resolve(buildingsRoot, landmarkDir, 'base.png');
    if (isContainedPath(buildingsRoot, landmarkPath)) {
      try {
        const bytes = await fs.promises.readFile(landmarkPath);
        if (bytes.length > 0 && bytes.length <= 2 * 1024 * 1024) {
          parts.push({
            inlineData: {
              mimeType: 'image/png',
              data: bytes.toString('base64'),
            },
          });
        }
      } catch {
        // Optional landmark sprite missing on disk.
      }
    }

    return parts;
  }

  function extractGeneratedImageBuffer(payload) {
    const candidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
    for (const candidate of candidates) {
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      for (const part of parts) {
        const inline = part?.inlineData || part?.inline_data || null;
        if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
          const decoded = Buffer.from(inline.data, 'base64');
          if (decoded.length === 0 || decoded.length > MAX_IMAGE_BYTES) {
            throw new IlluminatorError(502, 'Generated image exceeded maximum allowed size (12 MB).');
          }
          const format = detectImageFormat(decoded);
          if (!format) {
            throw new IlluminatorError(502, 'Generated image was not a valid PNG or JPEG.');
          }
          return { buffer: decoded, ...format };
        }
      }
    }
    throw new IlluminatorError(502, 'Model response did not contain a valid generated image.');
  }

  async function generatePlate(rawScene) {
    // 1. Strict server-side zero-PII validation (rejects unknown keys / PII with 400).
    let sanitized;
    try {
      sanitized = validateAndSanitizeSceneInput(rawScene);
    } catch (err) {
      if (err instanceof SceneValidationError || err?.statusCode === 400) {
        throw new IlluminatorError(400, err.message);
      }
      throw err;
    }

    // 2. Reserve the single generation slot before the first async read.
    if (busy) {
      throw new IlluminatorError(429, 'An illuminated plate is already being painted.');
    }
    busy = true;
    try {
      // 3. Verify every cast spriteId against known local character sprite directories.
      if (sanitized.cast.length > 0) {
        const knownDirs = await listKnownCharacterDirs();
        for (const spriteId of sanitized.cast) {
          if (!knownDirs.has(spriteId)) {
            throw new IlluminatorError(400, `Unknown character sprite ID: "${spriteId}".`);
          }
        }
      }

      // 4. Resolve local/env API key — zero network calls when unconfigured.
      const apiKey = getEnvApiKey() || readLocalKeyFile();
      if (!apiKey) {
        throw new IlluminatorError(400, 'Gemini API key is not configured. Configure one in Settings.');
      }
      if (typeof fetchImpl !== 'function') {
        throw new IlluminatorError(500, 'HTTP fetch client is unavailable.');
      }

      const compiled = compileChronicleStory(sanitized);
      const refParts = await loadReferenceImageParts(sanitized);

      // Recheck key right before network dispatch: clearing or rotating the
      // key during async reference reads must never send a stale key upstream.
      const currentKey = getEnvApiKey() || readLocalKeyFile();
      if (!currentKey) {
        throw new IlluminatorError(400, 'Gemini API key is not configured. Configure one in Settings.');
      }
      if (currentKey !== apiKey) {
        throw new IlluminatorError(409, 'Gemini API key configuration changed while preparing the request.');
      }

      const requestBody = {
        contents: [
          {
            role: 'user',
            parts: [
              ...refParts,
              { text: compiled.prompt },
            ],
          },
        ],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: {
            aspectRatio: '16:9',
            imageSize: '1K',
          },
        },
      };

      let response;
      const model = resolveIlluminatorModel(env);
      const endpointUrl = geminiApiUrlForModel(model);
      try {
        response = await fetchImpl(endpointUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(requestBody),
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        throw new IlluminatorError(
          isTimeout ? 504 : 502,
          isTimeout
            ? 'Image generation timed out.'
            : 'Could not reach the Gemini image service.',
        );
      }

      if (!response.ok) {
        let upstreamDetail = '';
        try {
          const errBuf = await readResponseBufferCapped(response, MAX_ERROR_BODY_BYTES);
          const parsedErr = JSON.parse(errBuf.toString('utf8'));
          upstreamDetail = sanitizeErrorText(parsedErr?.error?.message || '', apiKey);
        } catch {
          await response.body?.cancel?.().catch(() => {});
        }
        const status = response.status === 401 || response.status === 403
          ? 401
          : (response.status === 429 ? 429 : 502);
        const msg = status === 401
          ? 'Gemini API key was rejected.'
          : status === 429
            ? 'Gemini API rate limit reached. Try again shortly.'
            : (upstreamDetail
              ? `Image generation failed (${response.status}): ${upstreamDetail}`
              : `Image generation failed with HTTP ${response.status}.`);
        throw new IlluminatorError(status, msg);
      }

      const rawBuffer = await readResponseBufferCapped(response, MAX_RESPONSE_BYTES);
      let payload;
      try {
        payload = JSON.parse(rawBuffer.toString('utf8'));
      } catch {
        throw new IlluminatorError(502, 'Model returned invalid JSON.');
      }

      const { buffer: imageBuffer, mimeType, ext } = extractGeneratedImageBuffer(payload);
      const id = `${sanitized.dateKey}-${sanitized.style}-${crypto.randomBytes(4).toString('hex')}`;
      const createdAt = new Date().toISOString();
      const metadata = {
        id,
        url: `/api/illuminator/plate?id=${id}`,
        dateKey: sanitized.dateKey,
        style: sanitized.style,
        styleLabel: compiled.styleLabel,
        detailMode: sanitized.detailMode,
        projects: Array.isArray(compiled.projects) ? [...compiled.projects] : [],
        fable: compiled.fable,
        cast: [...sanitized.cast],
        mimeType,
        ext,
        createdAt,
      };

      const { platesDir } = getStoragePaths();
      fs.mkdirSync(platesDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(path.join(platesDir, `${id}${ext}`), imageBuffer, { mode: 0o600 });
      writeFileAtomic(path.join(platesDir, `${id}.json`), JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600 });
      plateIndex.clear();
      lastPlate.clear();

      return formatPublicMeta(metadata);
    } finally {
      busy = false;
    }
  }

  return {
    getStatus,
    saveApiKey,
    clearApiKey,
    listPlates,
    getPlateFile,
    deletePlate,
    generatePlate,
  };
}

module.exports = {
  GEMINI_API_URL: geminiApiUrlForModel(DEFAULT_ILLUMINATOR_MODEL),
  ILLUMINATOR_MODEL: DEFAULT_ILLUMINATOR_MODEL,
  IlluminatorError,
  MAX_IMAGE_BYTES,
  SAFE_PLATE_ID_RE,
  createIlluminatorService,
};
