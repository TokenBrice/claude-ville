// 6.6 — the work downbeat: a C4 Minor-tier beat struck by a villager's building
// gesture (see RitualConductor.ritualDownbeat for when). Work family: slashes
// and chips in the ember ramp, one cream strike frame, no residue.
//
// Drawn by AgentSprite._drawToolRitualOverlay on the same context as the
// gesture it punctuates, in world texels (camera transform applied): the Canvas
// world pass, or the ungraded resident overlay, so the beat is visible on both
// backends. Procedural marks use integer texels in the C4 palette.
import { EFFECT_COLORS } from '../../config/artPalette.js';
import { PEAK, chips, snap } from './EffectStamps.js';
import { getActiveMarkGovernor, MarkTier } from './MarkGovernor.js';
import { ritualDownbeat } from './RitualConductor.js';

const WORK = EFFECT_COLORS.work; // dark, mid, light ember

export const RITUAL_FX_ID_PREFIX = 'ritual-fx:';
export const RITUAL_FX_FRAME_SIZE = 32;
export const RITUAL_FX_FRAME_COUNT = 4;
const RITUAL_FX_STRIP_WIDTH = RITUAL_FX_FRAME_SIZE * RITUAL_FX_FRAME_COUNT;

// Explicit literal overlay IDs registered in manifest.yaml (`statusOverlays`).
// Keeping them as static literals guarantees `manifest-id-audit.mjs` and
// `manifest-validator.mjs` verify every authored strip and emissive sidecar.
export const PROVIDER_RITUAL_OVERLAY_IDS = Object.freeze({
    claude: 'overlay.ritual.claude',
    codex: 'overlay.ritual.codex',
    deepseek: 'overlay.ritual.deepseek',
    gemini: 'overlay.ritual.gemini',
    grok: 'overlay.ritual.grok',
    zai: 'overlay.ritual.zai',
    kimi: 'overlay.ritual.kimi',
});

const PROVIDER_RITUAL_ALIASES = Object.freeze({
    claude: 'claude',
    codex: 'codex',
    openai: 'codex',
    deepseek: 'deepseek',
    gemini: 'gemini',
    antigravity: 'gemini',
    grok: 'grok',
    zai: 'zai',
    glm: 'zai',
    zhipu: 'zai',
    kimi: 'kimi',
    moonshot: 'kimi',
});

const PROVIDER_RITUAL_MATERIAL_NAME = Object.freeze({
    claude: 'glass-rune',
    codex: 'metal',
    deepseek: 'glass-rune',
    gemini: 'glass-rune',
    grok: 'glass-rune',
    zai: 'metal',
    kimi: 'glass-rune',
});

const flippedStripCache = new WeakMap();

export function ritualOverlayIdForProvider(provider) {
    const family = PROVIDER_RITUAL_ALIASES[String(provider || '').trim().toLowerCase()];
    return family ? PROVIDER_RITUAL_OVERLAY_IDS[family] : null;
}

export function ritualDownbeatFrameIndex(beat) {
    if (!beat) return -1;
    if (beat.phase === 'anticipation') return 0;
    if (beat.phase === 'peak') return 1;
    if (beat.phase === 'follow') return (Number(beat.step) || 0) >= 2 ? 3 : 2;
    return -1;
}

function flippedHorizontalStrip(source) {
    if (!source || typeof document === 'undefined') return null;
    const cached = flippedStripCache.get(source);
    if (cached) return cached;
    const canvas = document.createElement?.('canvas');
    if (!canvas) return null;
    canvas.width = RITUAL_FX_STRIP_WIDTH;
    canvas.height = RITUAL_FX_FRAME_SIZE;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    for (let f = 0; f < RITUAL_FX_FRAME_COUNT; f++) {
        const fx = f * RITUAL_FX_FRAME_SIZE;
        ctx.save();
        ctx.translate(fx + RITUAL_FX_FRAME_SIZE, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(
            source,
            fx, 0, RITUAL_FX_FRAME_SIZE, RITUAL_FX_FRAME_SIZE,
            0, 0, RITUAL_FX_FRAME_SIZE, RITUAL_FX_FRAME_SIZE,
        );
        ctx.restore();
    }
    canvas.__cvImmutable = true;
    flippedStripCache.set(source, canvas);
    return canvas;
}

function loadedRitualStrip(provider, assets) {
    const family = PROVIDER_RITUAL_ALIASES[String(provider || '').trim().toLowerCase()];
    if (!family || !assets?.get) return null;
    const overlayId = PROVIDER_RITUAL_OVERLAY_IDS[family];
    const image = assets.get(overlayId);
    if (!image || !(image.width >= RITUAL_FX_STRIP_WIDTH) || !(image.height >= RITUAL_FX_FRAME_SIZE)) {
        return null;
    }
    const emissive = assets.getSidecar?.(overlayId, 'emissive')
        || assets.getMaterialSidecar?.(overlayId, 'emissive')
        || null;
    return {
        family,
        overlayId,
        image,
        emissive,
        materialName: PROVIDER_RITUAL_MATERIAL_NAME[family] || 'glass-rune',
    };
}

// Keep provider art through the decay, moving the same frame and emissive
// sidecar together. The three visible 70 ms holds read as an outward ricochet,
// a short tap that settles, or a rising glint. The peak never leaves the joint.
const FOLLOW = Object.freeze({
    slash: [[1, -1], [3, -2], [5, -2]],
    chip: [[0, -1], [1, -2], [2, 0]],
    glint: [[0, -1], [0, -3], [0, -5]],
});

function resolveDownbeat(ritual, x, y, {
    side = 1, scale = 1, now = Date.now(), contact = null, provider = null, assets = null, admitMark = true,
} = {}, resident = false) {
    // A procedural page already has a single moving edge. An authored read
    // never takes a work flash, even on a provider with a loaded FX strip.
    if (contact === 'read' || (!contact && ritual?.pose === 'page')) return null;
    const beat = ritualDownbeat(ritual, now);
    if (!beat) return null;
    const strike = contact ? null : STRIKE_POINT[ritual.pose];
    const kind = STRIP_CONTACT_KIND[contact || ritual.stripGroup] || strike?.kind;
    if (!kind) return null;
    const loaded = loadedRitualStrip(provider, assets);
    // Missing GPU art leaves admission to the procedural overlay.
    if (resident && !loaded) return null;
    const px = snap(x + (strike?.x || 0) * side * scale);
    const py = snap(y + (strike?.y || 0) * scale);
    const gate = admitMark ? getActiveMarkGovernor()?.admit(MarkTier.WORKING, px, py) : null;
    if (gate && !gate.draw) return { shed: true };

    const alpha = beat.alpha * (gate?.alpha ?? 1);
    const forgeContact = ritual.pose === 'hammer' && kind === 'slash' && beat.phase === 'peak';
    if (!loaded) return { beat, kind, px, py, side, alpha, forgeContact };
    const frame = ritualDownbeatFrameIndex(beat);
    const pixelScale = Math.max(1, Math.round(scale));
    const dstSize = RITUAL_FX_FRAME_SIZE * pixelScale;
    const half = dstSize >> 1;
    const mirrored = side < 0;
    const drift = beat.phase === 'follow' ? FOLLOW[kind][beat.step] : null;
    const flippedSource = resident && mirrored ? flippedHorizontalStrip(loaded.image) : null;
    const flippedEmissive = mirrored && flippedSource && loaded.emissive
        ? flippedHorizontalStrip(loaded.emissive)
        : null;
    const source = flippedSource || loaded.image;
    const emissive = mirrored && flippedSource ? flippedEmissive : loaded.emissive;

    return {
        family: loaded.family,
        overlayId: loaded.overlayId,
        materialName: loaded.materialName,
        frame,
        sx: frame * RITUAL_FX_FRAME_SIZE,
        sy: 0,
        sw: RITUAL_FX_FRAME_SIZE,
        sh: RITUAL_FX_FRAME_SIZE,
        x: px - half + (drift ? side * drift[0] * pixelScale : 0),
        y: py - half + (drift ? drift[1] * pixelScale : 0),
        px,
        py,
        width: dstSize,
        height: dstSize,
        scale: pixelScale,
        side,
        mirrored,
        flipX: mirrored && !flippedSource,
        alpha,
        forgeContact,
        source,
        emissive,
        key: `${RITUAL_FX_ID_PREFIX}${loaded.family}:${mirrored && flippedSource ? 'l' : 'r'}:${assets?.assetVersion || 1}`,
    };
}

// A shed record consumes GPU ownership so the overlay cannot retry the gate.
export function resolveWorkDownbeatStrip(ritual, x, y, options) {
    return resolveDownbeat(ritual, x, y, options, true);
}

// Warm lip just below the point of contact. This borrows the strike's
// admission, opacity and lifetime, and never emits a separate light.
export function drawForgeContact(ctx, x, y, alpha) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.fillStyle = WORK[1];
    ctx.fillRect(x - 3, y + 2, 6, 1);
    ctx.fillStyle = WORK[2];
    ctx.fillRect(x - 1, y + 1, 2, 1);
    ctx.restore();
}

// Where each gesture meets its work, in the gesture's local units (the same
// origin and scale AgentSprite draws the gesture with). `x` is mirrored by the
// facing side. Head-height gestures (gaze, signal, scan) use the head origin.
// Hammer and pick strike just under the struck head (its contact point at
// swing 0), so the beat bursts off the tool instead of painting over it.
const STRIKE_POINT = Object.freeze({
    hammer: { x: 4, y: -4, kind: 'slash' },
    pick: { x: 2, y: -1, kind: 'chip' },
    scroll: { x: 0, y: -3, kind: 'slash' },
    gaze: { x: 8, y: 2, kind: 'glint' },
    conjure: { x: 0, y: -3, kind: 'slash' },
    signal: { x: 3, y: -4, kind: 'glint' },
    haul: { x: 0, y: -6, kind: 'chip' },
    scan: { x: 4, y: -2, kind: 'glint' },
});

// Three slash directions fanning out from the strike: up-back, up-forward and
// flat-forward (x is mirrored by the facing side), clear of the tool's own
// handle above the strike. Each slash is a 1-texel staircase so no stroke or
// diagonal line ever anti-aliases.
const SLASHES = Object.freeze([
    Object.freeze({ dx: -1, dy: -1 }),
    Object.freeze({ dx: 1, dy: -1 }),
    Object.freeze({ dx: 1, dy: 0 }),
]);

// 7.3 — an authored work strip passes its group name as `contact`: (x, y) is
// then the contact frame's hand joint itself, so the beat bursts right where
// the empty fist lands (strike), where the hands tap (tinker) or at the
// shading hand (gaze), with no gesture offset.
const STRIP_CONTACT_KIND = Object.freeze({ strike: 'slash', tinker: 'chip', gaze: 'glint' });

// Draw the beat for `ritual` if one is on screen. (x, y) and `scale` are the
// gesture origin and scale; `side` is +1 facing right, -1 facing left.
export function drawWorkDownbeat(ctx, ritual, x, y, options) {
    const mark = resolveDownbeat(ritual, x, y, options);
    if (!mark || mark.shed) return false;
    const { beat, kind, px, py, side, alpha, source } = mark;
    ctx.save();
    ctx.globalAlpha *= alpha;
    if (source) {
        ctx.imageSmoothingEnabled = false;
        if (mark.flipX) {
            ctx.translate(mark.x + mark.width / 2, mark.y + mark.height / 2);
            ctx.scale(-1, 1);
        }
        ctx.drawImage(source, mark.sx, mark.sy, mark.sw, mark.sh,
            mark.flipX ? -mark.width / 2 : mark.x, mark.flipX ? -mark.height / 2 : mark.y, mark.width, mark.height);
    } else if (beat.phase === 'anticipation') {
        // Wind-up: two 2×2 ember specks gather toward the strike point.
        const reach = 4 - beat.step;
        ctx.fillStyle = WORK[1];
        ctx.fillRect(px - reach - 2, py - 1, 2, 2);
        ctx.fillRect(px + reach, py - 1, 2, 2);
    } else if (beat.phase === 'peak') {
        // The one cream action frame: a 4×4 core and three 2-texel rays.
        ctx.fillStyle = PEAK;
        ctx.fillRect(px - 2, py - 2, 4, 4);
        drawSlashes(ctx, px, py, side, 3, 2, PEAK, WORK[2], 2);
    } else {
        // Stepped follow-through: the mark travels one texel per quantum
        // while ALPHA_QUANTA steps it down (alpha applied above).
        const push = 3 + beat.step;
        switch (kind) {
            case 'chip':
                chips(ctx, px, py, beat.t, { count: 4, seed: beat.index + 7, spread: 7, lift: 5, tones: WORK });
                break;
            case 'glint':
                ctx.fillStyle = WORK[2];
                ctx.fillRect(px - 1, py - push, 2, 2);
                ctx.fillRect(px - push - 1, py - 1, 2, 2);
                ctx.fillRect(px + push, py - 1, 2, 2);
                break;
            default:
                drawSlashes(ctx, px, py, side, push, 2, WORK[1], WORK[2], 2);
                break;
        }
    }
    ctx.restore();
    if (mark.forgeContact) drawForgeContact(ctx, px, py, alpha);
    return true;
}

// Three staircase slashes starting `offset` texels out from (px, py), each
// `length` steps of `size`×`size` texels, body tone then a lighter tip.
function drawSlashes(ctx, px, py, side, offset, length, body, tip, size = 1) {
    const step = Math.max(1, size);
    for (const slash of SLASHES) {
        const sx = slash.dx * side;
        for (let i = 0; i < length; i++) {
            const d = offset + i * step;
            ctx.fillStyle = i === length - 1 ? tip : body;
            ctx.fillRect(px + sx * d, py + slash.dy * d, step, step);
        }
    }
}
