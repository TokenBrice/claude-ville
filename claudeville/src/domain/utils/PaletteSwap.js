// W2.3 — crowd individuation. Variant identity inside a family is the
// authored robe taking a value step and a bounded hue rotation (OKLab, L kept)
// on the sheet's declared `paletteSource.robe` pixels only; skin, hair, trim
// and metal stay as authored. ROBE_HUE_LIMIT_DEG is the hard clamp that keeps
// the provider family legible (Codex stays steel-blue, DeepSeek stays green).
// A rotation's visible shift grows with chroma, so the turn is tuned per
// garment for roughly equal visibility: a saturated robe (Sonnet violet,
// GLM vermilion) turns less than the band (it would read magenta or pink at
// the full band), and a near-neutral one (Codex plate, OKLCH C≈0.03) also
// takes a bounded chroma lift toward ROBE_CHROMA_FLOOR so the turn reads at
// all. The variant index is 0..ROBE_VARIANT_COUNT-1. `index % 4` is the
// historical variant, so every agent keeps its value step and trim colour;
// `index / 4` selects the hue band.
const ROBE_VALUE_STEPS = Object.freeze([1, 1.1, 0.9, 1.2]);
const ROBE_HUE_BANDS = Object.freeze([0, 16, -16]);
export const ROBE_HUE_LIMIT_DEG = 18;
export const ROBE_VALUE_RANGE = Object.freeze([0.9, 1.2]);
export const ROBE_VARIANT_COUNT = ROBE_VALUE_STEPS.length * ROBE_HUE_BANDS.length;
// Above this source chroma the band turn scales down by TURN_CHROMA / C.
const ROBE_TURN_CHROMA = 0.09;
// Rotated near-neutral garments lift toward this chroma, by at most LIFT_MAX.
const ROBE_CHROMA_FLOOR = 0.09;
const ROBE_CHROMA_LIFT_MAX = 0.04;
const ROBE_VARIANTS = Object.freeze(Array.from({ length: ROBE_VARIANT_COUNT }, (_, index) => Object.freeze({
    value: ROBE_VALUE_STEPS[index % ROBE_VALUE_STEPS.length],
    hue: Math.max(-ROBE_HUE_LIMIT_DEG, Math.min(ROBE_HUE_LIMIT_DEG,
        ROBE_HUE_BANDS[Math.floor(index / ROBE_VALUE_STEPS.length)])),
})));
// 0.5 — normalize a manifest paletteSource role (string or short string list)
// to a source color list. A role the sheet does not declare swaps nothing.
export function sourceList(value, max = 3) {
    const list = Array.isArray(value) ? value : [value];
    return list.filter((v) => /^#[0-9a-fA-F]{6}$/.test(String(v || ''))).slice(0, max);
}

// A sheet that declares `paletteSource.robeTurns` names every shade of the
// garment it turns, so its source list is not cut to three.
export function robeSourceList(paletteSource) {
    return sourceList(paletteSource?.robe, paletteSource?.robeTurns ? 31 : 3);
}

// Authored hue turns (`[degrees, chromaScale, lightnessScale]` in OKLab) replace
// the bounded band for one sheet: claude.sonnet's mantle, hatband and crescent,
// an owner-approved exception to ROBE_HUE_LIMIT_DEG.
export function robeTurn(variant, turns) {
    return turns?.length ? turns[variantIndex(variant) % turns.length] : null;
}

export function robeShifts(variant, turns = null) {
    const { value, hue } = robeVariant(variant);
    return Boolean(turns?.length) || value !== 1 || hue !== 0;
}

// W2.3 — the agent's crowd variant, 0..ROBE_VARIANT_COUNT-1, deterministic
// from (agent id, model, provider). The world body and the dashboard avatar
// both call this, so they land on the same compositor cache entry. The 32-bit
// string hash is the historical one: `variant % 4` equals the old 0..3 variant.
export function agentPaletteVariant(agentId, model, providerKey) {
    const text = `${agentId ?? ''}:${model || ''}:${providerKey || ''}`;
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) - hash) + text.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash) % ROBE_VARIANT_COUNT;
}

// `{ value, hue }` for a variant index (out-of-range wraps). `hue` is the
// band in degrees; the turn a garment actually takes is robeHueTurn().
export function robeVariant(variant) {
    return ROBE_VARIANTS[variantIndex(variant)];
}

export function variantIndex(variant) {
    return Math.max(0, Math.floor(Number(variant) || 0)) % ROBE_VARIANT_COUNT;
}

// Trim follows the historical 0..3 variant so every agent keeps its sash.
export function trimIndex(index, rampLength) {
    return (index % ROBE_VALUE_STEPS.length) % Math.max(1, rampLength);
}

// The hue turn (degrees) a garment whose declared source colour is `source`
// takes in `variant`: the band, scaled down for saturated sources so every
// family shows about the same visible shift. Never beyond ±ROBE_HUE_LIMIT_DEG.
export function robeHueTurn(variant, source) {
    const { hue } = robeVariant(variant);
    if (hue === 0) return 0;
    const [, sa, sb] = srgbToOklab(source[0], source[1], source[2]);
    const scale = Math.min(1, ROBE_TURN_CHROMA / Math.max(1e-4, Math.hypot(sa, sb)));
    return Math.max(-ROBE_HUE_LIMIT_DEG, Math.min(ROBE_HUE_LIMIT_DEG, hue * scale));
}

// Shifts one robe texel into a variant: rotate its OKLab hue by the garment's
// turn (lightness and chroma kept), lift a near-neutral garment's chroma along
// the rotated hue of its declared source colour (so its texels move together
// instead of scattering by their own noisy hue), then take the historical
// sRGB value step.
export function shiftRobeColor(rgb, variant, source = rgb, turns = null) {
    const { value, hue } = robeVariant(variant);
    let [r, g, b] = rgb;
    const turn = robeTurn(variant, turns);
    if (turn) {
        const [degrees, chroma, light] = turn;
        if (degrees !== 0 || chroma !== 1 || light !== 1) {
            const [L, A, B] = srgbToOklab(r, g, b);
            const theta = (degrees * Math.PI) / 180;
            const cos = Math.cos(theta);
            const sin = Math.sin(theta);
            [r, g, b] = oklabToSrgb(L * light, (A * cos - B * sin) * chroma, (A * sin + B * cos) * chroma);
        }
    } else if (hue !== 0) {
        const [L, A, B] = srgbToOklab(r, g, b);
        const theta = (robeHueTurn(variant, source) * Math.PI) / 180;
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);
        let a = A * cos - B * sin;
        let bb = A * sin + B * cos;
        const [, sa, sb] = srgbToOklab(source[0], source[1], source[2]);
        const sc = Math.hypot(sa, sb);
        const lift = Math.min(ROBE_CHROMA_LIFT_MAX, Math.max(0, ROBE_CHROMA_FLOOR - sc));
        if (lift > 0 && sc > 1e-4) {
            a += lift * ((sa * cos - sb * sin) / sc);
            bb += lift * ((sa * sin + sb * cos) / sc);
        }
        // Fit into sRGB by shrinking chroma at the turned hue: a channel
        // clipped at 0 or 255 would otherwise swing the hue past the clamp.
        [r, g, b] = oklabToSrgb(L, a, bb);
    }
    return [
        Math.max(0, Math.min(255, Math.round(r * value))),
        Math.max(0, Math.min(255, Math.round(g * value))),
        Math.max(0, Math.min(255, Math.round(b * value))),
    ];
}

function srgbToLinear(c) {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(v) {
    const c = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, c * 255));
}

export function srgbToOklab(r8, g8, b8) {
    const r = srgbToLinear(r8), g = srgbToLinear(g8), b = srgbToLinear(b8);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
}

function oklabToLinear(L, a, b) {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
    return [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
    ];
}

function inGamut(linear) {
    return linear.every((c) => c >= -1e-4 && c <= 1 + 1e-4);
}

export function oklabToSrgb(L, a, b) {
    let lin = oklabToLinear(L, a, b);
    for (let k = 0.85; k >= 0 && !inGamut(lin); k -= 0.15) lin = oklabToLinear(L, a * k, b * k);
    return lin.map(linearToSrgb);
}

// 4.14: accept "#rrggbb" only (TeamColor accents are 7-char hex strings).
// Returns [r, g, b] or null if not recognized — callers then skip the override.
export function parseTrimColor(value) {
    if (!value || typeof value !== 'string') return null;
    const text = value.trim().replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(text)) return null;
    return [parseInt(text.slice(0, 2), 16), parseInt(text.slice(2, 4), 16), parseInt(text.slice(4, 6), 16)];
}

// The ±12 tolerance includes nearby shading steps of the same garment.
export function nearPaletteColor(r, g, b, source) {
    return Math.abs(r - source[0]) <= 12 && Math.abs(g - source[1]) <= 12 && Math.abs(b - source[2]) <= 12;
}

export function shiftTrimColor(r, g, b, source, target) {
    return [
        Math.max(0, Math.min(255, target[0] + r - source[0])),
        Math.max(0, Math.min(255, target[1] + g - source[1])),
        Math.max(0, Math.min(255, target[2] + b - source[2])),
    ];
}

export function paletteSwapColors(paletteSource, trimRamp, variant, teamTrim) {
    const targetTrim = parseTrimColor(teamTrim)
        || parseTrimColor(trimRamp?.[trimIndex(variant, trimRamp.length)]);
    return {
        robe: robeSourceList(paletteSource).map(parseTrimColor),
        turns: paletteSource?.robeTurns || null,
        trim: targetTrim ? sourceList(paletteSource?.trim).map(parseTrimColor) : [],
        targetTrim,
    };
}

// Northern Envoy Livery (remote peer villagers): projects garment, cloak,
// hood, and armor plate onto frost-silver and glacier-blue in OKLab while
// keeping dark outlines, warm skin tones, and gilded brass/gold accents
// untouched so remote villagers read natively across World and portraits.
const ENVOY_HUE_RAD = (242 * Math.PI) / 180;
const ENVOY_COS = Math.cos(ENVOY_HUE_RAD);
const ENVOY_SIN = Math.sin(ENVOY_HUE_RAD);

export function shiftEnvoyLiveryRgb([r, g, b]) {
    const [L, a, bb] = srgbToOklab(r, g, b);
    if (L < 0.21) return [r, g, b];
    const C = Math.hypot(a, bb);
    let hueDeg = Math.atan2(bb, a) * (180 / Math.PI);
    if (hueDeg < 0) hueDeg += 360;
    // Preserve natural skin/flesh tones.
    if (hueDeg >= 22 && hueDeg <= 62 && L >= 0.42 && L <= 0.90 && C >= 0.028 && C <= 0.14) {
        return [r, g, b];
    }
    // Preserve gilded gold/brass trim, crowns, and clasps.
    if (hueDeg >= 62 && hueDeg <= 104 && C >= 0.068 && L >= 0.45) {
        return [r, g, b];
    }
    const isPaleCloth = L >= 0.72 && C < 0.068;
    let nextL;
    let targetC;
    if (isPaleCloth) {
        nextL = Math.min(0.95, L + 0.04);
        targetC = 0.022;
    } else {
        nextL = Math.min(0.92, Math.max(0.25, 0.16 + L * 0.92));
        const midWeight = Math.sin(Math.max(0, Math.min(1, (nextL - 0.22) / 0.72)) * Math.PI);
        targetC = Math.min(0.072, 0.024 + midWeight * 0.048 + Math.min(0.016, C * 0.14));
    }
    return oklabToSrgb(nextL, targetC * ENVOY_COS, targetC * ENVOY_SIN).map(Math.round);
}

export function applyEnvoyLivery(rgba) {
    const shifted = new Map();
    for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] < 16) continue;
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        const key = (r << 16) | (g << 8) | b;
        let out = shifted.get(key);
        if (!out) {
            out = shiftEnvoyLiveryRgb([r, g, b]);
            shifted.set(key, out);
        }
        rgba[i] = out[0];
        rgba[i + 1] = out[1];
        rgba[i + 2] = out[2];
    }
}

// Sovereign Alabaster-Gold Livery (the Global Chief of Staff's Neon body):
// `agent.gemini.neon` re-dressed from obsidian, silver and cyan glass to
// sunlit ivory, burnished gold and solar light. Each material of the authored
// sheet is a band of OKLab lightness, chroma and hue, so one rule covers the
// sheet, its action strips and the busts. Ink, skin and warm tones, the royal
// azure eye and the silver-white hair stay as authored.
const SOVEREIGN_INK_L = 0.145;
const SOVEREIGN_CLOTH_L = 0.5;
const SOVEREIGN_SILVER_L = 0.71;
// `[source lightness, target colour]` stops, dark -> light. Gold is
// ART_RAMPS.trimGold (artPalette.js); the coat's deepest folds and the cape's
// shaded lining fall to royal azure, clear of the cyan it replaces.
const SOVEREIGN_CLOTH = sovereignRamp([
    [0.145, '#241d2e'], [0.171, '#232447'], [0.216, '#3b4679'], [0.234, '#978a80'], [0.29, '#cfc2aa'],
    [0.315, '#dfd3bd'], [0.341, '#e8decb'], [0.366, '#eee5d5'], [0.392, '#f4ede0'], [0.5, '#fbf6ec'],
]);
const SOVEREIGN_GOLD = sovereignRamp([
    [0.5, '#8a5a28'], [0.541, '#a86f33'], [0.636, '#d4984e'], [0.683, '#ebb754'], [0.71, '#fae174'],
]);
const SOVEREIGN_PIPING = sovereignRamp([
    [0.71, '#d4984e'], [0.79, '#ebb754'], [0.885, '#fae174'], [1, '#fff6d8'],
]);
const SOVEREIGN_SOLAR = sovereignRamp([
    [0.42, '#8a5a28'], [0.52, '#b8782f'], [0.65, '#d99a3c'], [0.72, '#ebb754'], [0.8, '#fae174'],
    [0.88, '#ffeca6'], [0.935, '#fff6d8'], [1, '#fffaec'],
]);
const SOVEREIGN_GLOW = sovereignRamp([
    [0.4, '#d4984e'], [0.7, '#ebb754'], [0.81, '#fae174'], [0.88, '#ffeca6'], [0.935, '#fff6d8'],
]);
// Counts over a 7x7 window. This much flesh in its middle five columns, above
// and below, makes a cool texel an eye or a brow; this much silver, net of
// glass, makes it hair or cape lining, and less makes it a line of trim.
const SOVEREIGN_FACE_TEXELS = 7;
const SOVEREIGN_SILVER_TEXELS = 16;

function sovereignRamp(stops) {
    return stops.map(([light, hex]) => [light, srgbToOklab(...parseTrimColor(hex))]);
}

function sampleSovereignRamp(ramp, L) {
    let next = ramp.findIndex(([light]) => light >= L);
    if (next < 0) next = ramp.length - 1;
    const [l1, to] = ramp[next];
    const [l0, from] = ramp[Math.max(0, next - 1)];
    const t = l1 > l0 ? Math.max(0, Math.min(1, (L - l0) / (l1 - l0))) : 1;
    return oklabToSrgb(...from.map((v, i) => v + (to[i] - v) * t)).map(Math.round);
}

function hueDegrees(a, b) {
    const hue = Math.atan2(b, a) * (180 / Math.PI);
    return hue < 0 ? hue + 360 : hue;
}

function sovereignMaterial(rgb) {
    const [L, a, b] = srgbToOklab(rgb[0], rgb[1], rgb[2]);
    if (L < SOVEREIGN_INK_L) return { name: 'ink', L };
    const C = Math.hypot(a, b);
    const hue = hueDegrees(a, b);
    if (C >= 0.045 && hue >= 15 && hue <= 50) return { name: 'flesh', L };
    if (C >= 0.012 && hue <= 125) return { name: 'warm', L };
    // Prism glass runs from green-cyan to the crystal's blue shade; past it is
    // the royal azure of the iris.
    if (C >= 0.035) return { name: hue >= 150 && hue <= 262 ? 'glass' : 'azure', L };
    return { name: L < SOVEREIGN_CLOTH_L ? 'cloth' : L < SOVEREIGN_SILVER_L ? 'steel' : 'silver', L };
}

const SOVEREIGN_RAMPS = { cloth: SOVEREIGN_CLOTH, steel: SOVEREIGN_GOLD, glass: SOVEREIGN_SOLAR };

export function shiftSovereignLiveryRgb([r, g, b]) {
    const { name, L } = sovereignMaterial([r, g, b]);
    return SOVEREIGN_RAMPS[name] ? sampleSovereignRamp(SOVEREIGN_RAMPS[name], L) : [r, g, b];
}

// Colour alone cannot tell the hair's shading from steel trim, or an iris from
// the coat: they share swatches. Given the row `width`, each texel is also read
// by what surrounds it, so the hair keeps its silver and the face its eyes, and
// fine piping turns gold to its highlight.
export function applySovereignLivery(rgba, width = 0) {
    if (!width) {
        shiftOpaquePixels(rgba, 16, shiftSovereignLiveryRgb);
        return;
    }
    const materials = new Map();
    const texels = new Array(rgba.length / 4);
    for (let i = 0; i < texels.length; i++) {
        const j = i * 4;
        if (rgba[j + 3] < 16) continue;
        const key = (rgba[j] << 16) | (rgba[j + 1] << 8) | rgba[j + 2];
        let material = materials.get(key);
        if (!material) {
            material = sovereignMaterial([rgba[j], rgba[j + 1], rgba[j + 2]]);
            const ramp = material.name === 'silver' ? SOVEREIGN_PIPING : SOVEREIGN_RAMPS[material.name];
            material.out = ramp ? sampleSovereignRamp(ramp, material.L) : null;
            materials.set(key, material);
        }
        texels[i] = material;
    }
    for (let i = 0; i < texels.length; i++) {
        const texel = texels[i];
        if (texel?.out && (texel.name === 'glass' || !keepsAuthoredColor(texels, i, width))) rgba.set(texel.out, i * 4);
    }
}

function keepsAuthoredColor(texels, i, width) {
    const x = i % width;
    let above = 0;
    let below = 0;
    let silver = 0;
    for (let dy = -3; dy <= 3; dy++) {
        for (let dx = Math.max(-3, -x); dx <= 3 && x + dx < width; dx++) {
            const name = texels[i + dy * width + dx]?.name;
            if (name === 'silver' || name === 'steel') silver++;
            else if (name === 'glass') silver--;
            else if (name === 'flesh' && Math.abs(dx) < 3) {
                if (dy < 0) above++;
                else if (dy > 0) below++;
            }
        }
    }
    return (above > 0 && below > 2 && above + below >= SOVEREIGN_FACE_TEXELS)
        || (texels[i].name !== 'cloth' && silver >= SOVEREIGN_SILVER_TEXELS);
}

// The sidecar's cyan light, re-lit as Imperial Gold and starlight ivory. Warm
// texels stay, so a re-lit sidecar is a fixed point too.
export function shiftSovereignEmissiveRgb([r, g, b]) {
    const [L, A, B] = srgbToOklab(r, g, b);
    const hue = hueDegrees(A, B);
    if (Math.hypot(A, B) < 0.012 || hue < 125 || hue > 300) return [r, g, b];
    return sampleSovereignRamp(SOVEREIGN_GLOW, L);
}

// Alpha is the emission strength: it stays, and any lit texel is re-lit.
export function applySovereignEmissive(rgba) {
    shiftOpaquePixels(rgba, 1, shiftSovereignEmissiveRgb);
}

function shiftOpaquePixels(rgba, minAlpha, shift) {
    const shifted = new Map();
    for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] < minAlpha) continue;
        const key = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
        let out = shifted.get(key);
        if (!out) {
            out = shift([rgba[i], rgba[i + 1], rgba[i + 2]]);
            shifted.set(key, out);
        }
        rgba[i] = out[0];
        rgba[i + 1] = out[1];
        rgba[i + 2] = out[2];
    }
}

export function applyPaletteSwap(rgba, variant, { robe = [], turns = null, trim = [], targetTrim = null } = {}, { envoy = false, sovereign = false, width = 0 } = {}) {
    if (sovereign) {
        // A team sash still wins over the livery.
        const sash = [];
        if (targetTrim && trim.length) {
            for (let i = 0; i < rgba.length; i += 4) {
                const [r, g, b, alpha] = [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]];
                const source = alpha >= 16 && trim.find(color => nearPaletteColor(r, g, b, color));
                if (source) sash.push([i, shiftTrimColor(r, g, b, source, targetTrim)]);
            }
        }
        applySovereignLivery(rgba, width);
        for (const [i, rgb] of sash) rgba.set(rgb, i);
        return;
    }
    if (envoy) {
        const shifted = new Map();
        for (let i = 0; i < rgba.length; i += 4) {
            if (rgba[i + 3] < 16) continue;
            const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            const trimSource = targetTrim && trim.length
                ? trim.find(source => nearPaletteColor(r, g, b, source))
                : null;
            let out;
            if (trimSource) {
                out = shiftTrimColor(r, g, b, trimSource, targetTrim);
            } else {
                const key = (r << 16) | (g << 8) | b;
                out = shifted.get(key);
                if (!out) {
                    out = shiftEnvoyLiveryRgb([r, g, b]);
                    shifted.set(key, out);
                }
            }
            rgba[i] = out[0];
            rgba[i + 1] = out[1];
            rgba[i + 2] = out[2];
        }
        return;
    }
    if (!robe.length && !trim.length) return;
    // One OKLab shift per distinct garment colour.
    const shifted = new Map();
    for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] < 16) continue;
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        const robeSource = robe.find(source => nearPaletteColor(r, g, b, source));
        let out;
        if (robeSource) {
            const key = (r << 16) | (g << 8) | b;
            out = shifted.get(key);
            if (!out) {
                out = shiftRobeColor([r, g, b], variant, robeSource, turns);
                shifted.set(key, out);
            }
        } else {
            const trimSource = trim.find(source => nearPaletteColor(r, g, b, source));
            if (!trimSource) continue;
            out = shiftTrimColor(r, g, b, trimSource, targetTrim);
        }
        rgba[i] = out[0];
        rgba[i + 1] = out[1];
        rgba[i + 2] = out[2];
    }
}
