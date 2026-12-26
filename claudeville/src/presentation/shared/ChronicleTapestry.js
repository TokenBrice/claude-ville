// Wave 4 (Spec 04 §4.11) — Chronicle Illustrated Tapestry PNG builder.
//
// Deterministic 1200x1600 canvas composition summarizing one Chronicle day with
// ZERO PII by construction:
//   - Band 0 (0..1600)    24 px carved walnut border + corner ornaments
//   - Band 1 (48..128)    Masthead (`CLAUDEVILLE CHRONICLE · THU 19 NOV 2026`)
//   - Band 2 (152..800)   1152x648 label-free diorama slot
//   - Band 3 (824..896)   2x Sun-arc ribbon slot (1152x72)
//   - Band 4 (920..1100)  6-stat ledger (integer over fixed label)
//   - Band 5 (1124..1340) 24-hour Loom frieze slot (12x2 panels; graceful empty
//                         warp grid before Wave 6 Loom wires in)
//   - Band 6 (1364..1552) Cast sprite busts with ZERO captions
//
// ZERO PII GUARD: every single `ctx.fillText` call flows exclusively through
// `tapestryText(ctx, text, x, y)`, which accepts ONLY:
//   1. a frozen structural label from `TAPESTRY_ALLOWED_LABELS`,
//   2. a formatted uppercase date (`THU 19 NOV 2026`) or masthead
//      (`CLAUDEVILLE CHRONICLE · THU 19 NOV 2026`), or
//   3. a pure formatted integer (`/^\d[\d,]*$/`).
// Any other string (agent name, repo name, branch, path, prompt, commit
// message) throws synchronously before touching the canvas context.

import { chronicleDateKey } from '../../application/ChronicleLog.js';
import { ART_RAMPS, EFFECT_COLORS, PENNANT_PALETTE } from '../../config/artPalette.js';
import {
    THEME,
    WORLD_BODY_FONT_22,
    WORLD_DISPLAY_FONT_8,
    WORLD_DISPLAY_FONT_16,
} from '../../config/theme.js';
import {
    LOOM_TAPESTRY_BAND,
    decodeCoverageBits,
    drawLoomToCanvas,
    renderLoomTapestryGrid,
    weaveDay,
} from './ChronicleLoom.js';
import { UI_FRAME_PATHS, getCachedUiImage, loadUiImage } from './UiAssets.js';

/** Load the pixel-art corner rosettes, brass clasps, and wax seal for Tapestry export. */
export async function loadTapestryFrameAssets() {
    const [woodcutCorner, brassCorner, waxSeal] = await Promise.all([
        loadUiImage(UI_FRAME_PATHS.woodcutCorner),
        loadUiImage(UI_FRAME_PATHS.brassCorner),
        loadUiImage(UI_FRAME_PATHS.waxSeal),
    ]);
    return { woodcutCorner, brassCorner, waxSeal };
}

function resolveTapestryFrameAssets(frameAssets) {
    if (frameAssets) return frameAssets;
    return {
        woodcutCorner: getCachedUiImage(UI_FRAME_PATHS.woodcutCorner),
        brassCorner: getCachedUiImage(UI_FRAME_PATHS.brassCorner),
        waxSeal: getCachedUiImage(UI_FRAME_PATHS.waxSeal),
    };
}

function stampMirroredCorner(ctx, image, x, y, size, flipX, flipY) {
    if (!image || !image.width || !image.height || typeof ctx.translate !== 'function' || typeof ctx.scale !== 'function') {
        return false;
    }
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(flipX ? x + size : x, flipY ? y + size : y);
    ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);
    ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, size, size);
    ctx.restore();
    return true;
}

function drawPixelWaxSealFallback(ctx, cx, cy) {
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(cx - 10, cy - 10, 20, 20);
    ctx.fillStyle = '#732a31';
    ctx.fillRect(cx - 8, cy - 8, 16, 16);
    ctx.fillStyle = '#a4463f';
    ctx.fillRect(cx - 6, cy - 6, 12, 12);
    ctx.fillStyle = PALETTE.gold;
    ctx.fillRect(cx - 4, cy - 2, 8, 6);
    ctx.fillRect(cx - 4, cy - 4, 2, 2);
    ctx.fillRect(cx - 1, cy - 5, 2, 3);
    ctx.fillRect(cx + 2, cy - 4, 2, 2);
    ctx.fillStyle = '#732a31';
    ctx.fillRect(cx - 1, cy + 1, 2, 3);
}

export const TAPESTRY_WIDTH = 1200;
export const TAPESTRY_HEIGHT = 1600;
const TAPESTRY_BORDER_PX = 24;

export const TAPESTRY_BANDS = Object.freeze({
    border: Object.freeze({ x: 0, y: 0, width: 1200, height: 1600, inset: 24 }),
    masthead: Object.freeze({ x: 24, y: 48, width: 1152, height: 80 }),
    diorama: Object.freeze({ x: 24, y: 152, width: 1152, height: 648 }),
    sunArc: Object.freeze({ x: 24, y: 824, width: 1152, height: 72 }),
    ledger: Object.freeze({ x: 24, y: 920, width: 1152, height: 180 }),
    loom: Object.freeze({ x: 24, y: 1124, width: 1152, height: 216 }),
    cast: Object.freeze({ x: 24, y: 1364, width: 1152, height: 188 }),
});

const TAPESTRY_LEDGER_LABELS = Object.freeze([
    'COMMITS',
    'PUSHES',
    'MENDS',
    'TURNS',
    'HOURS',
    'VILLAGERS',
]);

export const TAPESTRY_ALLOWED_LABELS = Object.freeze(new Set([
    'CLAUDEVILLE CHRONICLE',
    ...TAPESTRY_LEDGER_LABELS,
    'EVENTS',
    'WAITS',
    'ERRORS',
    'RELEASES',
    'COMPACTIONS',
]));

export const TAPESTRY_DATE_RE = /^(MON|TUE|WED|THU|FRI|SAT|SUN) \d{1,2} (JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC) \d{4}$/;
export const TAPESTRY_MASTHEAD_RE = /^CLAUDEVILLE CHRONICLE · (MON|TUE|WED|THU|FRI|SAT|SUN) \d{1,2} (JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC) \d{4}$/;
export const TAPESTRY_INT_RE = /^\d[\d,]*$/;

const WEEKDAYS = Object.freeze(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']);
const MONTHS = Object.freeze(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']);

const PALETTE = Object.freeze({
    ground: '#18120e',
    field: '#211913',
    walnutDark: '#24160c',
    walnutMid: '#3b2616',
    walnutBevel: '#5c3d22',
    outline: '#0e0906',
    brass: '#b8893f',
    gold: '#ebb754',
    parchment: '#eadfc8',
    parchmentDim: '#b8aa8f',
    linenWarp: '#32261c',
    linenThread: '#473627',
    selvedge: '#5c3d22',
    skyNight: ART_RAMPS.deepWater[0],
    skyDawn: '#6b4d57',
    skyDay: ART_RAMPS.deepWater[2],
    skyDusk: '#7a5240',
});

/**
 * Return true iff `value` is strictly allowed on a Chronicle Tapestry:
 * a frozen structural label, a formatted uppercase date / masthead, or a
 * non-negative comma-grouped integer.
 */
export function isAllowedTapestryText(value) {
    if (typeof value !== 'string' || !value.length) return false;
    if (/[\r\n\t]/.test(value)) return false;
    if (TAPESTRY_ALLOWED_LABELS.has(value)) return true;
    if (TAPESTRY_INT_RE.test(value)) return true;
    if (TAPESTRY_DATE_RE.test(value) || TAPESTRY_MASTHEAD_RE.test(value)) {
        const dayMatch = value.match(/(?:MON|TUE|WED|THU|FRI|SAT|SUN) (\d{1,2}) /);
        const day = dayMatch ? Number(dayMatch[1]) : 0;
        return day >= 1 && day <= 31;
    }
    return false;
}

/**
 * Sole permitted text drawing gate for Chronicle Tapestry. Throws on ANY
 * string outside the zero-PII allowlist so no agent name, repo name, branch,
 * path, or prompt can ever reach `ctx.fillText`.
 */
export function tapestryText(ctx, text, x, y) {
    const normalized = (typeof text === 'number' && Number.isInteger(text) && text >= 0)
        ? formatTapestryInt(text)
        : text;
    if (typeof normalized !== 'string' || !isAllowedTapestryText(normalized)) {
        throw new Error(`ChronicleTapestry zero-PII guard rejected text: ${JSON.stringify(text)}`);
    }
    ctx.fillText(normalized, Math.round(x), Math.round(y));
    return normalized;
}

function resolveDate(dateOrKey) {
    if (dateOrKey instanceof Date && !Number.isNaN(dateOrKey.getTime())) {
        return new Date(dateOrKey.getFullYear(), dateOrKey.getMonth(), dateOrKey.getDate());
    }
    if (typeof dateOrKey === 'string') {
        const match = dateOrKey.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
        const parsed = new Date(dateOrKey);
        if (!Number.isNaN(parsed.getTime())) {
            return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
        }
    }
    if (typeof dateOrKey === 'number' && Number.isFinite(dateOrKey)) {
        const d = new Date(dateOrKey);
        if (!Number.isNaN(d.getTime())) {
            return new Date(d.getFullYear(), d.getMonth(), d.getDate());
        }
    }
    return new Date(2026, 0, 1);
}

/** Locale-independent uppercase date: e.g. `THU 19 NOV 2026`. */
export function formatTapestryDate(dateOrKey) {
    const d = resolveDate(dateOrKey);
    return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** Locale-independent masthead: `CLAUDEVILLE CHRONICLE · THU 19 NOV 2026`. */
export function formatTapestryMasthead(dateOrKey) {
    return `CLAUDEVILLE CHRONICLE · ${formatTapestryDate(dateOrKey)}`;
}

/** Locale-independent non-negative integer formatting matching `/^\d[\d,]*$/`. */
export function formatTapestryInt(value) {
    const n = Math.max(0, Math.floor(Number(value) || 0));
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Zero-PII download file name: `claudeville-chronicle-YYYY-MM-DD.png`. */
export function tapestryFileName(dateOrKey) {
    const d = resolveDate(dateOrKey);
    const pad2 = (v) => String(v).padStart(2, '0');
    return `claudeville-chronicle-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}.png`;
}

function nonNegInt(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Decode a Chronicle coverage mask into 96 quarter-hour flags (0/1), delegating
 * to `ChronicleLoom.decodeCoverageBits`. Returns null when missing/unrecognized.
 */
export function decodeTapestryCoverage(coverage) {
    return decodeCoverageBits(coverage);
}

/** Collapse a decoded 96-quarter coverage mask into 24 hour flags (0/1), or null. */
export function decodeTapestryCoverageHours(coverage) {
    const quarters = decodeTapestryCoverage(coverage);
    if (!quarters) return null;
    const hours = new Uint8Array(24);
    for (let h = 0; h < 24; h++) {
        const base = h * 4;
        hours[h] = (quarters[base] || quarters[base + 1] || quarters[base + 2] || quarters[base + 3]) ? 1 : 0;
    }
    return hours;
}

/**
 * Pure integer-only stat rollup. Strips all string identities (names, repos,
 * branches, paths, prompts) and produces strictly non-negative integer counts.
 */
export function extractTapestryStats({ summary = null, events, roster = null, cast = [], coverage = null } = {}) {
    const hasExplicitEvents = Array.isArray(events);
    const list = hasExplicitEvents ? events : [];
    const distinctHours = new Set();
    const distinctAgents = new Set();
    let commits = 0;
    let pushes = 0;
    let mends = 0;
    let turns = 0;

    for (const ev of list) {
        if (!ev || typeof ev !== 'object') continue;
        const kind = String(ev.kind || ev.type || '').toLowerCase();
        if (kind === 'commit') commits++;
        else if (kind === 'push' && !ev.outcome) pushes++;
        else if (kind === 'mended') mends++;
        else if (kind === 'completed') turns++;
        if (ev.agentId || ev.agentName) distinctAgents.add(String(ev.agentId || ev.agentName));
        const ts = Number(ev.ts);
        if (Number.isFinite(ts)) distinctHours.add(new Date(ts).getHours());
    }

    const coverageHours = decodeTapestryCoverageHours(coverage);
    let coveredHours = 0;
    if (coverageHours) {
        for (let h = 0; h < 24; h++) {
            if (coverageHours[h]) coveredHours++;
        }
    }

    let villagers;
    if (summary?.villagers != null) {
        villagers = nonNegInt(summary.villagers);
    } else if (summary?.agentCount != null) {
        villagers = nonNegInt(summary.agentCount);
    } else if (Array.isArray(roster)) {
        villagers = roster.length;
    } else if (Array.isArray(summary?.roster)) {
        villagers = summary.roster.length;
    } else if (Array.isArray(summary?.agents)) {
        villagers = Math.max(summary.agents.length, distinctAgents.size);
    } else if (hasExplicitEvents) {
        villagers = distinctAgents.size;
    } else {
        villagers = Array.isArray(cast) ? cast.length : 0;
    }

    return Object.freeze({
        commits: summary?.commits != null ? nonNegInt(summary.commits) : commits,
        pushes: summary?.pushes != null ? nonNegInt(summary.pushes) : pushes,
        mends: summary?.mends != null ? nonNegInt(summary.mends) : mends,
        turns: summary?.completed != null
            ? nonNegInt(summary.completed)
            : (summary?.turns != null ? nonNegInt(summary.turns) : turns),
        hours: summary?.hours != null
            ? Math.min(24, nonNegInt(summary.hours))
            : (coveredHours > 0 ? coveredHours : distinctHours.size),
        villagers,
    });
}

function drawWalnutBorder(ctx, frameAssets = null) {
    const W = TAPESTRY_WIDTH;
    const H = TAPESTRY_HEIGHT;
    const B = TAPESTRY_BORDER_PX;

    // Base background & inner parchment-walnut field.
    ctx.fillStyle = PALETTE.ground;
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = PALETTE.field;
    ctx.fillRect(B, B, W - B * 2, H - B * 2);

    // 24 px carved walnut border around all four sides.
    ctx.fillStyle = PALETTE.walnutMid;
    ctx.fillRect(0, 0, W, B);
    ctx.fillRect(0, H - B, W, B);
    ctx.fillRect(0, B, B, H - B * 2);
    ctx.fillRect(W - B, B, B, H - B * 2);

    // Outer & inner dark outline rules + bevel courses.
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(0, 0, W, 2);
    ctx.fillRect(0, H - 2, W, 2);
    ctx.fillRect(0, 0, 2, H);
    ctx.fillRect(W - 2, 0, 2, H);

    ctx.fillStyle = PALETTE.walnutBevel;
    ctx.fillRect(2, 2, W - 4, 2);
    ctx.fillRect(2, 2, 2, H - 4);
    ctx.fillStyle = PALETTE.walnutDark;
    ctx.fillRect(2, H - 4, W - 4, 2);
    ctx.fillRect(W - 4, 2, 2, H - 4);

    // Carved brass inlay hairline inside the 24 px frame.
    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(10, 10, W - 20, 2);
    ctx.fillRect(10, H - 12, W - 20, 2);
    ctx.fillRect(10, 10, 2, H - 20);
    ctx.fillRect(W - 12, 10, 2, H - 20);

    // Inner frame lip.
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(B - 2, B - 2, W - (B - 2) * 2, 2);
    ctx.fillRect(B - 2, H - B, W - (B - 2) * 2, 2);
    ctx.fillRect(B - 2, B - 2, 2, H - (B - 2) * 2);
    ctx.fillRect(W - B, B - 2, 2, H - (B - 2) * 2);

    // Brass mid-rail clasps flanking the outer walnut border.
    for (const mx of [Math.round(W * 0.25), Math.round(W * 0.5), Math.round(W * 0.75)]) {
        for (const my of [4, H - 20]) {
            ctx.fillStyle = PALETTE.outline;
            ctx.fillRect(mx - 10, my, 20, 16);
            ctx.fillStyle = PALETTE.brass;
            ctx.fillRect(mx - 8, my + 2, 16, 12);
            ctx.fillStyle = PALETTE.walnutDark;
            ctx.fillRect(mx - 6, my + 4, 12, 8);
            ctx.fillStyle = PALETTE.gold;
            ctx.fillRect(mx - 2, my + 6, 4, 4);
        }
    }
    for (const my of [Math.round(H * 0.25), Math.round(H * 0.5), Math.round(H * 0.75)]) {
        for (const mx of [4, W - 20]) {
            ctx.fillStyle = PALETTE.outline;
            ctx.fillRect(mx, my - 10, 16, 20);
            ctx.fillStyle = PALETTE.brass;
            ctx.fillRect(mx + 2, my - 8, 12, 16);
            ctx.fillStyle = PALETTE.walnutDark;
            ctx.fillRect(mx + 4, my - 6, 8, 12);
            ctx.fillStyle = PALETTE.gold;
            ctx.fillRect(mx + 6, my - 2, 4, 4);
        }
    }

    // Four pixel-art corner rosettes (woodcut/brass PNG at integer 2x = 64px when loaded, else stepped rosette).
    const cornerImg = frameAssets?.woodcutCorner || frameAssets?.brassCorner || null;
    const cornerSize = 64;
    const stamped = cornerImg
        && stampMirroredCorner(ctx, cornerImg, 0, 0, cornerSize, false, false)
        && stampMirroredCorner(ctx, cornerImg, W - cornerSize, 0, cornerSize, true, false)
        && stampMirroredCorner(ctx, cornerImg, 0, H - cornerSize, cornerSize, false, true)
        && stampMirroredCorner(ctx, cornerImg, W - cornerSize, H - cornerSize, cornerSize, true, true);
    if (!stamped) {
        const corners = [
            [4, 4],
            [W - 20, 4],
            [4, H - 20],
            [W - 20, H - 20],
        ];
        for (const [cx, cy] of corners) {
            ctx.fillStyle = PALETTE.outline;
            ctx.fillRect(cx, cy, 16, 16);
            ctx.fillStyle = PALETTE.brass;
            ctx.fillRect(cx + 2, cy + 2, 12, 12);
            ctx.fillStyle = PALETTE.walnutDark;
            ctx.fillRect(cx + 4, cy + 4, 8, 8);
            ctx.fillStyle = PALETTE.gold;
            ctx.fillRect(cx + 6, cy + 6, 4, 4);
        }
    }
}

function drawMasthead(ctx, masthead, textDrawn, frameAssets = null) {
    const band = TAPESTRY_BANDS.masthead;
    ctx.fillStyle = PALETTE.walnutDark;
    ctx.fillRect(band.x, band.y, band.width, band.height);
    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(band.x, band.y, band.width, 2);
    ctx.fillRect(band.x, band.y + band.height - 2, band.width, 2);

    // Heraldic wax seal flanking left & right at integer 2x = 64px.
    const sealImg = frameAssets?.waxSeal || null;
    const sealSize = 64;
    const sealY = Math.round(band.y + (band.height - sealSize) / 2);
    if (sealImg && sealImg.width && sealImg.height) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(sealImg, 0, 0, sealImg.width, sealImg.height, band.x + 28, sealY, sealSize, sealSize);
        ctx.drawImage(sealImg, 0, 0, sealImg.width, sealImg.height, band.x + band.width - 28 - sealSize, sealY, sealSize, sealSize);
    } else {
        drawPixelWaxSealFallback(ctx, band.x + 52, Math.round(band.y + band.height / 2));
        drawPixelWaxSealFallback(ctx, band.x + band.width - 52, Math.round(band.y + band.height / 2));
    }

    // Stepped ornamental brass rules inside the wax seals.
    ctx.fillStyle = PALETTE.gold;
    ctx.fillRect(band.x + 104, band.y + 38, 24, 4);
    ctx.fillRect(band.x + band.width - 128, band.y + 38, 24, 4);

    ctx.font = WORLD_DISPLAY_FONT_16;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = PALETTE.gold;
    textDrawn.push(tapestryText(ctx, masthead, band.x + band.width / 2, band.y + band.height / 2));
}

/**
 * Compute centered aspect-cover source rectangle (`sx, sy, sw, sh`) so an
 * arbitrary image fills `dstW x dstH` without distortion.
 */
export function computeAspectCoverRect(srcW, srcH, dstW, dstH) {
    const sw0 = Math.max(0, Math.floor(Number(srcW) || 0));
    const sh0 = Math.max(0, Math.floor(Number(srcH) || 0));
    const dw = Math.max(1, Math.floor(Number(dstW) || 1));
    const dh = Math.max(1, Math.floor(Number(dstH) || 1));
    if (!sw0 || !sh0) return { sx: 0, sy: 0, sw: 0, sh: 0 };

    const lhs = sw0 * dh;
    const rhs = sh0 * dw;
    if (lhs === rhs) {
        return { sx: 0, sy: 0, sw: sw0, sh: sh0 };
    }
    if (lhs > rhs) {
        const cropW = Math.min(sw0, Math.max(1, Math.round((sh0 * dw) / dh)));
        const sx = Math.floor((sw0 - cropW) / 2);
        return { sx, sy: 0, sw: cropW, sh: sh0 };
    }
    const cropH = Math.min(sh0, Math.max(1, Math.round((sw0 * dh) / dw)));
    const sy = Math.floor((sh0 - cropH) / 2);
    return { sx: 0, sy, sw: sw0, sh: cropH };
}

function drawDioramaSlot(ctx, diorama) {
    const band = TAPESTRY_BANDS.diorama;
    ctx.fillStyle = PALETTE.outline;
    ctx.fillRect(band.x, band.y, band.width, band.height);

    const srcW = Number(diorama?.naturalWidth || diorama?.width) || 0;
    const srcH = Number(diorama?.naturalHeight || diorama?.height) || 0;
    if (diorama && srcW > 0 && srcH > 0) {
        const crop = computeAspectCoverRect(srcW, srcH, band.width, band.height);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(diorama, crop.sx, crop.sy, crop.sw, crop.sh, band.x, band.y, band.width, band.height);
    } else {
        // Serene label-free horizon tapestry placeholder when no live snapshot is attached.
        ctx.fillStyle = PALETTE.skyNight;
        ctx.fillRect(band.x + 2, band.y + 2, band.width - 4, 240);
        ctx.fillStyle = PALETTE.skyDawn;
        ctx.fillRect(band.x + 2, band.y + 242, band.width - 4, 140);
        ctx.fillStyle = ART_RAMPS.grass[1];
        ctx.fillRect(band.x + 2, band.y + 382, band.width - 4, 160);
        ctx.fillStyle = ART_RAMPS.deepWater[1];
        ctx.fillRect(band.x + 2, band.y + 542, band.width - 4, band.height - 544);
    }

    // Crisp 2 px brass inner frame around the 1152x648 diorama.
    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(band.x, band.y, band.width, 2);
    ctx.fillRect(band.x, band.y + band.height - 2, band.width, 2);
    ctx.fillRect(band.x, band.y, 2, band.height);
    ctx.fillRect(band.x + band.width - 2, band.y, 2, band.height);
}

function drawSunArcSlot(ctx, sunArc, events, coverage) {
    const band = TAPESTRY_BANDS.sunArc;
    ctx.fillStyle = PALETTE.walnutDark;
    ctx.fillRect(band.x, band.y, band.width, band.height);

    if (sunArc && sunArc.width && sunArc.height) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(sunArc, 0, 0, sunArc.width, sunArc.height, band.x, band.y, band.width, band.height);
    } else {
        // 24 hour columns at 2x (48 px wide x 72 px tall -> 1152x72 exact).
        const colW = 48;
        const hourCommits = new Uint16Array(24);
        const hourPushes = new Uint16Array(24);
        const hourIncidents = new Uint16Array(24);
        const hourObserved = new Uint8Array(24);

        for (const ev of Array.isArray(events) ? events : []) {
            const ts = Number(ev?.ts);
            if (!Number.isFinite(ts)) continue;
            const h = new Date(ts).getHours();
            hourObserved[h] = 1;
            const kind = String(ev.kind || ev.type || '').toLowerCase();
            if (kind === 'commit') hourCommits[h]++;
            else if (kind === 'push' && !ev.outcome) hourPushes[h]++;
            else if (kind === 'waiting' || kind === 'errored' || kind === 'rate_limited') hourIncidents[h]++;
        }
        const coverageHours = decodeTapestryCoverageHours(coverage);
        if (coverageHours) {
            for (let h = 0; h < 24; h++) {
                if (coverageHours[h]) hourObserved[h] = 1;
            }
        }

        for (let h = 0; h < 24; h++) {
            const cx = band.x + h * colW;
            const sky = (h < 5 || h >= 21)
                ? PALETTE.skyNight
                : (h < 8 ? PALETTE.skyDawn : (h < 18 ? PALETTE.skyDay : PALETTE.skyDusk));
            ctx.fillStyle = hourObserved[h] ? sky : PALETTE.linenWarp;
            ctx.fillRect(cx + 1, band.y + 4, colW - 2, band.height - 8);

            // Bare warp lines on uncovered hours.
            if (!hourObserved[h]) {
                ctx.fillStyle = PALETTE.linenThread;
                for (let wx = cx + 6; wx < cx + colW - 2; wx += 8) {
                    ctx.fillRect(wx, band.y + 6, 2, band.height - 12);
                }
            }
            // Brass ticks for commits/pushes, status pip for wait/error (zero text).
            if (hourCommits[h] > 0) {
                ctx.fillStyle = PALETTE.gold;
                ctx.fillRect(cx + 10, band.y + 42, 6, 22);
            }
            if (hourPushes[h] > 0) {
                ctx.fillStyle = EFFECT_COLORS.success;
                ctx.fillRect(cx + 22, band.y + 24, 6, 40);
            }
            if (hourIncidents[h] > 0) {
                ctx.fillStyle = THEME.waitingOnUser;
                ctx.fillRect(cx + 34, band.y + 12, 6, 6);
            }
        }
    }

    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(band.x, band.y, band.width, 2);
    ctx.fillRect(band.x, band.y + band.height - 2, band.width, 2);
}

function drawLedgerBand(ctx, stats, repoColors, textDrawn) {
    const band = TAPESTRY_BANDS.ledger;
    ctx.fillStyle = PALETTE.walnutDark;
    ctx.fillRect(band.x, band.y, band.width, band.height);
    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(band.x, band.y, band.width, 2);
    ctx.fillRect(band.x, band.y + band.height - 2, band.width, 2);

    const items = [
        { label: 'COMMITS', value: stats.commits },
        { label: 'PUSHES', value: stats.pushes },
        { label: 'MENDS', value: stats.mends },
        { label: 'TURNS', value: stats.turns },
        { label: 'HOURS', value: stats.hours },
        { label: 'VILLAGERS', value: stats.villagers },
    ];
    const colW = band.width / items.length; // 192 px exact

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < items.length; i++) {
        const colX = band.x + i * colW;
        const centerX = colX + colW / 2;
        if (i > 0) {
            ctx.fillStyle = PALETTE.walnutBevel;
            ctx.fillRect(Math.round(colX), band.y + 24, 2, band.height - 48);
        }

        // Integer count above fixed structural label.
        ctx.font = WORLD_BODY_FONT_22;
        ctx.fillStyle = items[i].value > 0 ? PALETTE.parchment : PALETTE.parchmentDim;
        textDrawn.push(tapestryText(ctx, formatTapestryInt(items[i].value), centerX, band.y + 68));

        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.fillStyle = PALETTE.gold;
        textDrawn.push(tapestryText(ctx, items[i].label, centerX, band.y + 118));
    }

    // Repos appear strictly as pennant colour swatches along the ledger foot — never names.
    const swatches = (Array.isArray(repoColors) ? repoColors : [])
        .filter((c) => typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c))
        .slice(0, 12);
    if (swatches.length) {
        const swW = 16;
        const swGap = 8;
        const total = swatches.length * swW + (swatches.length - 1) * swGap;
        const startX = Math.round(band.x + (band.width - total) / 2);
        for (let i = 0; i < swatches.length; i++) {
            ctx.fillStyle = PALETTE.outline;
            ctx.fillRect(startX + i * (swW + swGap) - 1, band.y + 148, swW + 2, 12);
            ctx.fillStyle = swatches[i];
            ctx.fillRect(startX + i * (swW + swGap), band.y + 149, swW, 10);
        }
    }
}

function drawLoomBand(ctx, loom, {
    dateKey = null,
    events = [],
    coverage = null,
    sky = null,
    resolveMiniature = null,
    loomOptions = null,
} = {}) {
    const band = TAPESTRY_BANDS.loom;
    ctx.fillStyle = PALETTE.walnutDark;
    ctx.fillRect(band.x, band.y, band.width, band.height);

    let wovenDay = null;
    if (loom && !Array.isArray(loom) && loom.data && loom.width && loom.height) {
        // Pre-rendered ChronicleLoom RGBA surface (1152x216).
        drawLoomToCanvas(ctx, loom, {
            x: band.x,
            y: band.y,
            layout: 'tapestry',
        });
    } else if (loom && !Array.isArray(loom) && Array.isArray(loom.panels)) {
        // Pre-woven ChronicleLoom day model.
        wovenDay = loom;
        const rgba = renderLoomTapestryGrid(wovenDay, {
            ...(loomOptions || {}),
            ...(typeof resolveMiniature === 'function' ? { resolveMiniature } : {}),
        });
        drawLoomToCanvas(ctx, rgba, {
            x: band.x,
            y: band.y,
            layout: 'tapestry',
        });
    } else if (loom && !Array.isArray(loom) && loom.width && loom.height) {
        // Explicit canvas/image surface override.
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(loom, 0, 0, loom.width, loom.height, band.x, band.y, band.width, band.height);
    } else if (Array.isArray(loom) && loom.length > 0) {
        // Explicit array of per-hour panel canvases (12x2 grid).
        const panelW = 96;
        const panelH = 72;
        const rowGap = LOOM_TAPESTRY_BAND.rowGap;
        const padY = LOOM_TAPESTRY_BAND.padY;
        for (let idx = 0; idx < 24; idx++) {
            const col = idx % LOOM_TAPESTRY_BAND.cols;
            const row = Math.floor(idx / LOOM_TAPESTRY_BAND.cols);
            const px = band.x + col * panelW;
            const py = band.y + padY + row * (panelH + rowGap);
            const panel = loom[idx] || null;
            if (panel && panel.width && panel.height) {
                ctx.imageSmoothingEnabled = false;
                ctx.drawImage(panel, 0, 0, panel.width, panel.height, px, py, panelW, panelH);
            }
        }
    } else {
        // Live Wave 6-B ChronicleLoom band: 1152x216 px (12 panels x 2 rows per
        // LOOM_TAPESTRY_BAND), strictly woven from this selected day's events,
        // coverage mask, and hourly sky codes (zero fillText, zero live-agent leak).
        wovenDay = weaveDay(Array.isArray(events) ? events : [], coverage ?? null, sky ?? null, {
            ...(dateKey ? { dateKey } : {}),
            ...(loomOptions || {}),
        });
        const rgba = renderLoomTapestryGrid(wovenDay, {
            ...(loomOptions || {}),
            ...(typeof resolveMiniature === 'function' ? { resolveMiniature } : {}),
        });
        drawLoomToCanvas(ctx, rgba, {
            x: band.x,
            y: band.y,
            layout: 'tapestry',
        });
    }

    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(band.x, band.y, band.width, 2);
    ctx.fillRect(band.x, band.y + band.height - 2, band.width, 2);
    return wovenDay;
}

function drawCastBand(ctx, cast, resolveBust = null) {
    const band = TAPESTRY_BANDS.cast;
    ctx.fillStyle = PALETTE.walnutDark;
    ctx.fillRect(band.x, band.y, band.width, band.height);
    ctx.fillStyle = PALETTE.brass;
    ctx.fillRect(band.x, band.y, band.width, 2);
    ctx.fillRect(band.x, band.y + band.height - 2, band.width, 2);

    // Strictly visual sprite busts — ZERO captions, ZERO names, ZERO text calls.
    const entries = (Array.isArray(cast) ? cast : []).filter(Boolean).slice(0, 12);
    if (!entries.length) return;

    const bustSize = 72;
    const framePad = 4;
    const cellW = bustSize + framePad * 2;
    const gap = entries.length > 10 ? 12 : 16;
    const totalW = entries.length * cellW + (entries.length - 1) * gap;
    const startX = Math.round(band.x + (band.width - totalW) / 2);
    const topY = Math.round(band.y + (band.height - cellW) / 2);

    ctx.imageSmoothingEnabled = false;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const cx = startX + i * (cellW + gap);
        ctx.fillStyle = PALETTE.outline;
        ctx.fillRect(cx, topY, cellW, cellW);
        ctx.fillStyle = PALETTE.walnutMid;
        ctx.fillRect(cx + 2, topY + 2, cellW - 4, cellW - 4);
        ctx.fillStyle = PALETTE.brass;
        ctx.fillRect(cx + 2, topY + 2, cellW - 4, 2);
        // Brass corner studs on each cast portrait niche.
        ctx.fillStyle = PALETTE.gold;
        ctx.fillRect(cx + 2, topY + 2, 2, 2);
        ctx.fillRect(cx + cellW - 4, topY + 2, 2, 2);
        ctx.fillRect(cx + 2, topY + cellW - 4, 2, 2);
        ctx.fillRect(cx + cellW - 4, topY + cellW - 4, 2, 2);

        const resolved = entry.bust || (typeof resolveBust === 'function' ? resolveBust(entry) : null);
        const img = resolved || entry.image || entry.canvas || null;
        const bx = cx + framePad;
        const by = topY + framePad;
        if (img && img.width && img.height) {
            const isDedicatedBust = Boolean(resolved) || (img.width === 64 && img.height === 64 && !Number.isFinite(entry.sx));
            const sx = !isDedicatedBust && Number.isFinite(entry.sx) ? entry.sx : 0;
            const sy = !isDedicatedBust && Number.isFinite(entry.sy) ? entry.sy : 0;
            const sw = !isDedicatedBust && Number.isFinite(entry.sw) ? entry.sw : img.width;
            const sh = !isDedicatedBust && Number.isFinite(entry.sh) ? entry.sh : img.height;
            if (isDedicatedBust && img.width <= bustSize && img.height <= bustSize) {
                // Crisp 1:1 64x64 NB3 bust anchored cleanly to the niche floor.
                const drawX = bx + Math.floor((bustSize - img.width) / 2);
                const drawY = by + (bustSize - img.height);
                ctx.drawImage(img, 0, 0, img.width, img.height, drawX, drawY, img.width, img.height);
            } else {
                ctx.drawImage(img, sx, sy, sw, sh, bx, by, bustSize, bustSize);
            }
        } else {
            // Silent pawn silhouette when no sprite bust surface is supplied.
            const trim = (typeof entry.trimColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(entry.trimColor))
                ? entry.trimColor
                : PENNANT_PALETTE[i % PENNANT_PALETTE.length];
            ctx.fillStyle = PALETTE.outline;
            ctx.fillRect(bx + 24, by + 12, 24, 24);
            ctx.fillRect(bx + 14, by + 36, 44, 28);
            ctx.fillStyle = trim;
            ctx.fillRect(bx + 26, by + 14, 20, 20);
            ctx.fillRect(bx + 16, by + 38, 40, 24);
        }
    }
}

/**
 * Render a deterministic 1200x1600 Chronicle Illustrated Tapestry.
 * Every text draw routes strictly through `tapestryText()`.
 */
export function renderChronicleTapestry({
    date = null,
    dateKey = null,
    summary = null,
    events,
    roster = null,
    diorama = null,
    dioramaImage = null,
    sunArc = null,
    loom = null,
    cast = [],
    coverage = null,
    sky = null,
    repoColors = [],
    resolveMiniature = null,
    resolveBust = null,
    frameAssets = null,
    loomOptions = null,
    canvas = null,
    ctx = null,
    documentRef = globalThis.document,
} = {}) {
    let targetCanvas = canvas;
    let targetCtx = ctx;
    if (!targetCtx) {
        if (!targetCanvas) {
            if (!documentRef || typeof documentRef.createElement !== 'function') {
                throw new Error('renderChronicleTapestry requires a canvas, ctx, or documentRef');
            }
            targetCanvas = documentRef.createElement('canvas');
        }
        targetCanvas.width = TAPESTRY_WIDTH;
        targetCanvas.height = TAPESTRY_HEIGHT;
        targetCtx = targetCanvas.getContext('2d');
    } else if (targetCanvas) {
        targetCanvas.width = TAPESTRY_WIDTH;
        targetCanvas.height = TAPESTRY_HEIGHT;
    }

    const effectiveDate = date ?? dateKey ?? '2026-11-19';
    const resolvedDate = resolveDate(effectiveDate);
    const effectiveDateKey = typeof dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateKey.trim())
        ? dateKey.trim()
        : `${resolvedDate.getFullYear()}-${String(resolvedDate.getMonth() + 1).padStart(2, '0')}-${String(resolvedDate.getDate()).padStart(2, '0')}`;
    const dateLabel = formatTapestryDate(effectiveDate);
    const masthead = formatTapestryMasthead(effectiveDate);
    const dayEvents = Array.isArray(events) ? events : [];
    const stats = extractTapestryStats({ summary, events, roster, cast, coverage });
    const effectiveCast = stats.villagers > 0 ? cast : [];
    const textDrawn = [];

    // Pre-weave when live loom inputs are supplied so ledger repo swatches can
    // also display deterministic pennant colors (zero repo names, zero PII).
    const preWovenLoom = loom == null
        ? weaveDay(dayEvents, coverage ?? null, sky ?? null, {
            dateKey: effectiveDateKey,
            ...(loomOptions || {}),
        })
        : (loom && !Array.isArray(loom) && Array.isArray(loom.panels) ? loom : null);
    const effectiveRepoColors = (Array.isArray(repoColors) && repoColors.length > 0)
        ? repoColors
        : (preWovenLoom?.stats?.repos?.map((r) => r.color) || []);

    const resolvedFrameAssets = resolveTapestryFrameAssets(frameAssets);
    targetCtx.save();
    targetCtx.imageSmoothingEnabled = false;
    drawWalnutBorder(targetCtx, resolvedFrameAssets);
    drawMasthead(targetCtx, masthead, textDrawn, resolvedFrameAssets);
    // An explicit plate belongs to the selected day. A live World frame
    // belongs only to today, even if midnight passed during the export.
    const liveFrame = effectiveDateKey === chronicleDateKey() ? diorama : null;
    drawDioramaSlot(targetCtx, dioramaImage || liveFrame);
    drawSunArcSlot(targetCtx, sunArc, dayEvents, coverage);
    drawLedgerBand(targetCtx, stats, effectiveRepoColors, textDrawn);
    const loomDay = drawLoomBand(targetCtx, preWovenLoom ?? loom, {
        dateKey: effectiveDateKey,
        events: dayEvents,
        coverage,
        sky,
        resolveMiniature,
        loomOptions,
    });
    drawCastBand(targetCtx, effectiveCast, resolveBust);
    targetCtx.restore();

    return {
        canvas: targetCanvas,
        width: TAPESTRY_WIDTH,
        height: TAPESTRY_HEIGHT,
        dateLabel,
        masthead,
        stats,
        loom: loomDay || preWovenLoom,
        textDrawn,
        fileName: tapestryFileName(effectiveDate),
    };
}
