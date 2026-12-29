import { WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { pulseValue, pulseAlpha } from './PulsePolicy.js';
import { BUOY_TORCH_COLORS } from './ParticleSystem.js';
import { fitLabelText, labelFontRevision, measureLabelText, snapScreenOrigin } from './WorldLabelKit.js';
import { branchPennonKind, repoProfile } from '../shared/RepoColor.js';
import { ledgerBuoyLabel } from '../shared/HarborLedger.js';
import { shortGitLabel } from '../shared/GitEventIdentity.js';
import { ALPHA_QUANTA, GOLD, PixelStampCache, diamond, ellipseArcDots, fillConvex, gradeTone, pixelLine, snap } from './EffectStamps.js';
import { drawPixelFlame, fillPixelEllipse } from './PixelShapes.js';
import { currentPennantTime, currentPennantWind, drawBranchPennon, drawPennant, pennantFrame } from './PixelPennant.js';
import {
    BAYER4,
    WAKE_FOAM,
    drawHullLamps,
    hullGeometry,
    hullLampPoints,
    hullMasthead,
    hullStrip,
    hullWaterlineY,
    rollFrameIndex,
} from './HarborHulls.js';
import { normalizeLightSource } from './LightSourceRegistry.js';
import { applyGradeToRgb } from './GradeEvaluator.js';
import { clamp, harborShipCollisionRadius, stableHash } from './HarborLayout.js';
import { CAST_OFF_MS, isForcePush } from './HarborState.js';
import { trafficProfile } from './HarborEventIngest.js';
import { FALLBACK_SHIP_CLASS } from './HarborMotion.js';

// 5.3 — ship lamp light: warm C1 lantern core, a small pool, dimmer than
// a building window, for at most this many hulls (leads, then the largest).
const HARBOR_LAMP_LIGHT_CAP = 12;
const HARBOR_LAMP_RADIUS = 18;
const HARBOR_LAMP_INTENSITY = 0.9;
const HARBOR_LAMP_HALO = Object.freeze([3, 5]);
const LAMP_SHIMMER_STEP_MS = 250;

const HARBOR_LAMP_COLOR = '#ffcf7a';

export const PUSH_STATUS_STYLE = {
    success: {
        label: 'Push landed',
        shortLabel: 'landed',
        accent: '#6cdb94',
        panel: 'rgba(22, 54, 43, 0.92)',
        glow: 'rgba(108, 219, 148, 0.58)',
    },
    failed: {
        label: 'Push failed',
        shortLabel: 'failed',
        accent: '#f07668',
        panel: 'rgba(62, 31, 34, 0.93)',
        glow: 'rgba(240, 87, 76, 0.55)',
    },
    rejected: {
        label: 'Push rejected',
        shortLabel: 'rejected',
        accent: '#ffd34a',
        panel: 'rgba(60, 50, 22, 0.93)',
        glow: 'rgba(255, 211, 74, 0.55)',
        panelBorder: '#ff755d',
    },
    // 5.11 — cancelled is distinct from failed: muted grey, no red effects.
    cancelled: {
        label: 'Push cancelled',
        shortLabel: 'cancelled',
        accent: '#6c757d',
        panel: 'rgba(40, 44, 48, 0.92)',
        glow: 'rgba(108, 117, 125, 0.45)',
    },
    unknown: {
        label: 'Push sent',
        shortLabel: 'sent',
        accent: '#f6cf60',
        panel: 'rgba(58, 48, 27, 0.92)',
        glow: 'rgba(246, 207, 96, 0.52)',
    },
};

export const CONVOY_PLATE_GAP = 3;
export const CONVOY_PLATE_HEIGHT = 15;
export const CONVOY_PLATE_MAX_W = 260;

// The one world anchor the convoy chevrons and the leader's plate share:
// the hull's x and the chevrons' top row, in whole world texels.
export function convoyCueAnchor(ship, shipClass) {
    const lift = Math.max(0, Number(shipClass?.labelLift || 0));
    return { x: Math.round(ship.x), y: Math.round(ship.y - (49 + lift * 0.55)) };
}

// 3.6 / 6.5 — the untethered broken-rope chevron: two polylines in texels
// from the flag pole's top (x toward the cloth side), a gap between them.
const UNTETHERED_CHEVRON = Object.freeze([
    Object.freeze([[-4, 4], [1, 0], [3, 2]]),
    Object.freeze([[6, 5], [9, 1], [13, 4]]),
]);

// 4.17 / 6.5 — the heraldry shield silhouette as whole-texel row runs
// `[y, x0, x1)` about a centre column: straight sides to the shoulder at
// 72 % of the height, then a stepped taper to a 2-texel point.
const shieldRunCache = new Map();
const shieldStamps = new PixelStampCache(64);
const monogramStamps = new PixelStampCache(64);
const badgeStamps = new PixelStampCache(64);
const pennantStamps = new PixelStampCache(192);
const lampStamps = new PixelStampCache(64);
const mooringStamps = new PixelStampCache(96);

function shieldRuns(w, h) {
    const key = `${w}x${h}`;
    let runs = shieldRunCache.get(key);
    if (runs) return runs;
    const left = -Math.round(w / 2);
    const right = left + w;
    const shoulder = Math.round(h * 0.72);
    runs = [];
    for (let y = 0; y < h; y++) {
        if (y < shoulder) {
            runs.push([y, left, right]);
            continue;
        }
        const k = (y - shoulder + 1) / (h - shoulder + 1);
        const x0 = Math.min(-1, Math.round(left * (1 - k)));
        const x1 = Math.max(1, Math.round(right * (1 - k)));
        runs.push([y, x0, x1]);
    }
    if (shieldRunCache.size > 32) shieldRunCache.clear();
    shieldRunCache.set(key, runs = Object.freeze(runs.map((run) => Object.freeze(run))));
    return runs;
}

// Phase 1.4 — the storm / warning pennant family a force push flies on every
// hull class: `--force` a storm pennant, `--force-with-lease` and
// `--force-if-includes` the warning yellow (`includes` adds its underline).
const FORCE_PENNANT_STYLE = Object.freeze({
    true: Object.freeze({ accent: '#e8843a', rim: '#2a1406' }),
    lease: Object.freeze({ accent: '#ffd34a', rim: '#281c08' }),
    includes: Object.freeze({ accent: '#ffd34a', rim: '#281c08' }),
});
// Phase 1.4 (P1-Fix-B) — the storm / warning pennant flies only on a landed
// force push's departing hull: never on a docked hull back from a failed,
// rejected or cancelled force push (its caution flag owns that masthead),
// nor on any hull whose push carries a status other than `success` (a
// departing payload with no recorded status, as the reducer never leaves
// one, reads as landed).
export function forcePennantFlies(ship = {}, flagged = true) {
    return Boolean(flagged)
        && ship.status === 'departing'
        && (ship.pushStatus == null || ship.pushStatus === 'success')
        && isForcePush(ship.pushForce);
}
const PR_PENNANT_CLOTH = '#e8dcb8';
const PR_PENNANT_RIM = '#3a2c1a';

const CHECKS_PASS_PENNANT_CLOTH = GOLD;
const CHECKS_PASS_PENNANT_RIM = PR_PENNANT_RIM;
// The repo flag's staff foot laps this many texels down the mast top.
const FLAG_MAST_OVERLAP = 3;

// Tying points on the planking, in art pixels from the waterline pivot.
// [sternward, up] for south and north views, inside all five roll frames.
// A stack ties only its nearest boat to the float.
const MOORING_CLEATS = Object.freeze({
    skiff: [7, 6, 9, 4],
    cutter: [11, 7, 12, 5],
    sloop: [12, 9, 14, 5],
    brigantine: [18, 12, 21, 5],
    galleon: [18, 18, 19, 15],
    dreadnought: [12, 16, 22, 8],
    flagship: [26, 17, 29, 12],
    stack5: [20, 10, 23, 7],
    stack10: [34, 12, 27, 18],
    stack20: [39, 22, 38, 12],
    stack30: [46, 19, 48, 16],
    stack40: [47, 23, 38, 29],
    stack50: [58, 17, 56, 18],
});

// The rejected caution beat: one 2 Hz step of four is the lit tone (V4).
const CAUTION_BEAT_STEP_MS = 500;

function parseColorRgba(value) {
    const text = String(value || '').trim();
    const hex = text.match(/^#([0-9a-f]{6})$/i);
    if (hex) {
        const n = parseInt(hex[1], 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
    }
    const match = text.match(/rgba?\(([^)]+)\)/i);
    if (!match) return null;
    const parts = match[1].split(',').map(part => Number(part.trim()));
    if (parts.length < 3) return null;
    return {
        r: clamp(parts[0] || 0, 0, 255),
        g: clamp(parts[1] || 0, 0, 255),
        b: clamp(parts[2] || 0, 0, 255),
        a: Number.isFinite(parts[3]) ? clamp(parts[3], 0, 1) : 1,
    };
}

// Phase 2.3 — a physical mark's CSS colour (hex or rgba) under the frame's
// C2 grade (gradeTone on its rgb, its alpha kept), for the marks painted on
// the ungraded resident overlay. Returns the input unchanged when it can't
// parse or no grade is supplied.
function gradeRgbaTone(value, lightGrade) {
    if (!lightGrade) return value;
    const base = parseColorRgba(value);
    if (!base) return value;
    const hex = `#${[base.r, base.g, base.b].map(c => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
    const graded = parseColorRgba(gradeTone(hex, lightGrade));
    if (!graded) return value;
    return `rgba(${graded.r}, ${graded.g}, ${graded.b}, ${base.a})`;
}

// Phase 2.4 (Medium Contract Rule 1) — whole-texel prop primitives for the
// harbor marks: a box with a one-texel rim (the old fill + 0.5-inset stroke,
// texel for texel), and a lantern halo of Bayer-dithered texels (half within
// `inner`, a quarter within `outer`): light in the pixel grid, never an
// additive wash.
function rimmedBox(ctx, x, y, w, h, body, rim) {
    const left = Math.round(x);
    const top = Math.round(y);
    const width = Math.max(1, Math.round(w));
    const height = Math.max(1, Math.round(h));
    ctx.fillStyle = body;
    ctx.fillRect(left, top, width, height);
    ctx.fillStyle = rim;
    ctx.fillRect(left, top, width, 1);
    ctx.fillRect(left, top + height - 1, width, 1);
    ctx.fillRect(left, top, 1, height);
    ctx.fillRect(left + width - 1, top, 1, height);
}

function bayerHalo(ctx, cx, cy, inner, outer, color, alpha = 1) {
    if (!(alpha > 0.01) || !(outer >= 1)) return;
    const previous = ctx.globalAlpha;
    ctx.globalAlpha = previous * Math.min(1, alpha);
    ctx.fillStyle = color;
    drawHaloTexels(ctx, cx, cy, inner, outer, color);
    ctx.globalAlpha = previous;
}

function drawHaloTexels(ctx, cx, cy, inner, outer, color) {
    const size = 2 * outer + 1;
    const key = `${inner}|${cx & 3}|${cy & 3}|${color}`;
    lampStamps.draw(ctx, key, cx - outer, cy - outer, size, size, (out, left, top) => {
        out.fillStyle = color;
        for (let dy = -outer; dy <= outer; dy++) {
            for (let dx = -outer; dx <= outer; dx++) {
                const d2 = dx * dx + dy * dy;
                if (d2 < 1 || d2 > outer * outer) continue;
                const phase = (((cy + dy) & 3) << 2) | ((cx + dx) & 3);
                if (BAYER4[phase] < (d2 <= inner * inner ? 8 : 4)) {
                    out.fillRect(left + outer + dx, top + outer + dy, 1, 1);
                }
            }
        }
    });
}

// A convoy tow line's dash: texels on, texels off.
const CONVOY_DASH = Object.freeze([6, 5]);
// The convoy cue's two chevrons start this many world texels left of the
// anchor (their pair spans -15..+1); the leader's `CVY N` plate keeps its
// bottom rim this many screen px above the chevrons' top row.
const CONVOY_CHEVRON_LEFT = -15;

// The Canvas passes share stamps, but each painter reads the current
// grade, pose and plate decisions for its own harbor.
export class HarborMarkPainters {
    constructor({ frame, motion, plates }) {
        this.frame = frame;
        this.motion = motion;
        this.plates = plates;
    }

    dispose() {
        shieldStamps.clear();
        monogramStamps.clear();
        badgeStamps.clear();
        pennantStamps.clear();
        lampStamps.clear();
        mooringStamps.clear();
    }

    _applyReadableTextShadow(ctx) {
        ctx.shadowColor = 'rgba(8, 5, 4, 0.88)';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 1;
        ctx.shadowOffsetY = 1;
    }

    _fillReadableText(ctx, text, x, y, maxWidth) {
        ctx.save();
        this._applyReadableTextShadow(ctx);
        if (maxWidth != null) ctx.fillText(text, x, y, maxWidth);
        else ctx.fillText(text, x, y);
        ctx.restore();
    }

    // Phase 2.4 (Rule 1) — the cargo label's repo mark: a rimmed pixel
    // diamond on the plate's whole-pixel grid (no path, no AA stroke).
    _drawRepoLabelIcon(ctx, x, y, size, profile = null) {
        const r = Math.max(2, Math.round(size / 2));
        ctx.save();
        diamond(ctx, Math.round(x), Math.round(y), r, {
            color: '#fff0b8',
            fill: profile?.accent || '#f6d384',
        });
        ctx.restore();
    }

    // A physical mark's `#rrggbb` tone in this pass: graded on the ungraded
    // overlay, authored on the Canvas depth pass (graded whole afterwards).
    _tone(hex) {
        return this.frame.markGrade ? gradeTone(hex, this.frame.markGrade) : hex;
    }

    // The pennant strip's `grade(css)` hook for this pass (null: authored).
    _pennantGrade() {
        const grade = this.frame.markGrade;
        if (!grade) return null;
        if (this._pennantGradeFor !== grade) {
            this._pennantGradeFor = grade;
            this._pennantGradeFn = (css) => gradeTone(css, grade);
        }
        return this._pennantGradeFn;
    }

    _drawShipClassOverlay(ctx, ship, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship), zoom = 1) {
        if (hullStrip(this.frame.sprites?.assets, shipClass.spriteId)) {
            this.plates.drawShipTierBadge(ctx, ship, alpha, profile, shipClass, zoom);
            return;
        }

        // No hull art (asset missing or no sprite system): a procedural
        // stand-in at world texels. Phase 2.4 (Rule 1) — rimmed boxes, a
        // 2-texel mast, fillConvex sails and a pixelLine rail: no path, no
        // AA stroke; graded with the other physical marks.
        const cargoRows = Math.max(0, Number(shipClass.cargoRows || 0));
        const mastCount = Math.max(1, Number(shipClass.mastCount || 1));
        const bob = this.motion._shipBob(ship);
        const sx = Math.round(ship.x);
        const sy = Math.round(ship.y);
        const accent = this._tone(profile.accent);
        ctx.save();
        ctx.globalAlpha = 0.92 * alpha;

        const trim = Number(shipClass.trim || 0);
        const deckY = sy - (8 + bob);
        ctx.fillStyle = trim % 2 === 0 ? accent : this._tone('#f5d98b');
        ctx.fillRect(sx - 15, deckY + 7, 24, 2);
        if (trim >= 2) rimmedBox(ctx, sx - 7, sy - (16 + bob), 7, 6, this._tone('#8a5530'), this._tone('#20140e'));

        for (let i = 0; i < cargoRows; i++) {
            const row = Math.floor(i / 2);
            const side = i % 2 === 0 ? -1 : 1;
            const w = 8 + row * 2;
            const h = 7 + row;
            const x = Math.round(sx + side * (5 + row * 4) - w / 2);
            const y = sy - (19 + row * 7 + bob);
            rimmedBox(ctx, x, y, w, h, this._tone(i === 0 ? '#8a5530' : '#6f472d'), this._tone('#20140e'));
            ctx.fillStyle = accent;
            ctx.fillRect(x + 2, y + 3, Math.max(2, w - 4), 1);
        }

        if (shipClass.key !== 'skiff') for (let i = 0; i < mastCount; i++) {
            const mastX = sx + (i === 0 ? 2 : -13);
            const mastTop = sy - (39 + i * 5 + bob);
            const mastBase = sy - (13 + bob);
            ctx.fillStyle = this._tone('#1e1610');
            ctx.fillRect(mastX - 1, mastTop, 2, mastBase - mastTop);
            ctx.fillStyle = this._tone(i === 0 ? '#eee6bd' : '#b1d1d6');
            fillConvex(ctx, [[mastX + 1, mastTop + 4], [mastX + 15 - i * 3, mastTop + 15 + i * 2], [mastX + 1, mastTop + 22 + i * 3]]);
            ctx.fillStyle = accent;
            ctx.fillRect(mastX + 3, mastTop + 12 + i * 2, 11, 2);
        }

        this.plates.drawShipTierBadge(ctx, ship, alpha, profile, shipClass, zoom);

        if (shipClass.key === 'galleon' || shipClass.key === 'dreadnought' || shipClass.key === 'flagship') {
            const railY = sy - (3 + bob);
            ctx.fillStyle = this._tone('#f4dc97');
            pixelLine(ctx, sx - 28, railY + 11, sx + 33, railY - 3);
            ctx.fillStyle = accent;
            const lanternCount = shipClass.key === 'flagship' ? 5 : 3;
            for (let i = 0; i < lanternCount; i++) {
                const t = lanternCount === 1 ? 0 : i / (lanternCount - 1);
                ctx.fillRect(Math.round(sx - 23 + t * 48), Math.round(railY + 8 - t * 11), 3, 3);
            }
        }

        ctx.restore();
    }

    // 3.8 — plates sit above the hull and its masthead flag at every zoom:
    // screen px (relative to the waterline anchor, zoom cancelled) of the
    // flag's top (the hull's top edge while the strip loads), 4 px up.
    _plateBase(ship, shipClass, zoom) {
        const strip = this.motion._hullStripFor(ship, shipClass);
        const flagTop = strip?.mastheads ? strip.mastheads[2][1] + FLAG_MAST_OVERLAP - 16 : 0;
        const lift = this.motion._hullLift(ship, shipClass) - Math.min(0, flagTop);
        return -Math.round((lift + this.motion._shipBob(ship)) * (zoom || 1)) - 4;
    }

    // At z1 only the repo fleet's lead keeps its pack badge.
    _hasShipBadge(ship, shipClass, zoom = 2) {
        if (ship.prShip) return false;
        if (zoom < 2 && !ship.repoFleetLead) return false;
        return Number(ship.visualPackSize) > 1 && Boolean(shipClass.badge);
    }

    // A titan pack's exact `Nx` count (it stands in for hidden hulls). Class
    // badges (`4+`) and the old `N⚓` fleet banner are retired (V-R4): the
    // lane lead's plate carries the lane's count.
    _drawShipTierBadge(staged, ctx, ship, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship), zoom = 1) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this.plates.deferPlates && this.plates.deferPlate(ctx, '_drawShipTierBadge', [ship, alpha, profile, shipClass, zoom])) return;
        // XP-5 — a postcard frame (or a Pure Stage) flies no plates.
        if (staged || !this.plates.hasShipBadge(ship, shipClass, zoom)) return;
        const badge = shipClass.badge;
        ctx.save();
        ctx.font = WORLD_DISPLAY_FONT_8;
        const width = Math.max(18, measureLabelText(ctx, badge) + 8);
        const height = 14;
        const left = -Math.round(width / 2);
        const top = this.plates.plateBase(ship, shipClass, zoom) - height;
        // A pack badge over the Harbor house or a pier deck stays hidden (the
        // lane lead's plate still carries the count); else it claims its box.
        const z = zoom || 1;
        const box = { x0: ship.x + (left - 1) / z, x1: ship.x + (left + width + 1) / z, y0: ship.y + (top - 1) / z, y1: ship.y + (top + height + 1) / z };
        const hidden = this.plates.plateDecide(() => {
            if (this.plates.plateOverScenery(box)) return true;
            this.plates.plateBoxes.push(box);
            return false;
        });
        if (!hidden && !this.plates.plateRecord) {
            ctx.translate(ship.x, ship.y);
            ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
            const scale = snapScreenOrigin(ctx);
            // Bake the steady plate's per-layer alpha. Fades draw directly
            // so overlapping ink never gets the fade applied as a group.
            ctx.globalAlpha = 1;
            const key = alpha === 1 ? `${labelFontRevision}|${profile.accent}|${badge}` : null;
            badgeStamps.draw(ctx, key, left - 1, top - 1, width + 2, height + 2, (out, x, y) => {
                out.globalAlpha = 0.94 * alpha;
                out.fillStyle = profile.accent;
                out.fillRect(x, y, width + 2, height + 2);
                out.fillStyle = 'rgba(24, 33, 36, 0.92)';
                out.fillRect(x + 1, y + 1, width, height);
                out.fillStyle = '#f4df9f';
                out.font = WORLD_DISPLAY_FONT_8;
                out.textAlign = 'center';
                out.textBaseline = 'alphabetic';
                out.fillText(badge, x + 1 - left, y + 12);
            }, scale);
        }
        ctx.restore();
    }

    // A harbor crate on the quay: the crate sprite (graded on the ungraded
    // overlay), or a rimmed whole-texel box while it loads, and its accent
    // band. Phase 2.4 (Rule 1) — world texels at every zoom: no 1/zoom
    // shrink, no AA stroke.
    _drawHarborCrate(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        const bob = this.motion._shipBob(ship);
        const shipLift = Math.max(0, Number(shipClass.labelLift || 0)) * 0.35;
        const x = Math.round(ship.x - (18 + shipLift * 0.35));
        const y = Math.round(ship.y - (19 + bob + shipLift));
        ctx.save();
        ctx.globalAlpha = 0.94 * alpha;
        const image = this.frame.sprites ? this._gradedSprite('prop.harborCrates') : null;
        if (this.frame.sprites) {
            this.frame.sprites.drawSprite(ctx, 'prop.harborCrates', x, y + 11, image ? { alpha: 0.96 * alpha, image } : { alpha: 0.96 * alpha });
        } else {
            rimmedBox(ctx, x - 9, y - 7, 18, 14, this._tone('#8a5530'), this._tone('#2d1c12'));
        }
        ctx.fillStyle = this._tone(profile.accent);
        ctx.fillRect(x - 7, y - 1, 14, 2);
        ctx.restore();
    }

    // A sprite's graded copy for the ungraded overlay (null: draw the
    // authored art). One copy per sprite, rebuilt when the grade steps.
    _gradedSprite(id) {
        const grade = this.frame.markGrade;
        if (!grade || typeof document === 'undefined') return null;
        const image = this.frame.sprites?.assets?.get?.(id);
        if (!image?.width || !image?.height) return null;
        const cache = this._gradedSprites || (this._gradedSprites = new Map());
        const hit = cache.get(id);
        if (hit && hit.source === image && hit.grade === grade) return hit.canvas;
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const gctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!gctx) return null;
        gctx.drawImage(image, 0, 0);
        const data = gctx.getImageData(0, 0, canvas.width, canvas.height);
        const px = data.data;
        const rgb = [0, 0, 0];
        for (let i = 0; i < px.length; i += 4) {
            if (!px[i + 3]) continue;
            rgb[0] = px[i] / 255;
            rgb[1] = px[i + 1] / 255;
            rgb[2] = px[i + 2] / 255;
            const out = applyGradeToRgb(rgb, grade);
            px[i] = Math.round(out[0] * 255);
            px[i + 1] = Math.round(out[1] * 255);
            px[i + 2] = Math.round(out[2] * 255);
        }
        gctx.putImageData(data, 0, 0);
        cache.set(id, { source: image, grade, canvas });
        return canvas;
    }

    // A brass cage rises on the mast as the sail fills. Its last hold
    // coincides with the ordinary riding light. The emissive sidecar owns
    // the night glow and reflection, on the same budget as before.
    _drawDepartureLantern(ctx, ship, shipClass) {
        if (!(this.frame.motionScale > 0) || ship.pushStatus !== 'success' || ship.lateJoin
            || ship.turnedFromReturn || !(ship.elapsed >= 180 && ship.elapsed < CAST_OFF_MS + 1200)) return;
        const mast = this._flagAnchor(ship, shipClass);
        const drop = Math.round(10 * (1 - clamp((ship.elapsed - 180) / 900, 0, 1)));
        const x = mast.x;
        const y = mast.y + 14 + drop;
        ctx.fillStyle = this._tone('#231821');
        ctx.fillRect(x - 2, y - 2, 5, 6);
        ctx.fillRect(x - 3, y - 2, 7, 1);
        ctx.fillRect(x - 1, y - 3, 3, 1);
        ctx.fillStyle = this._tone('#d4984e');
        ctx.fillRect(x - 2, y - 2, 4, 1);
        ctx.fillRect(x - 1, y + 2, 3, 1);
        ctx.fillStyle = this._tone(HARBOR_LAMP_COLOR);
        ctx.fillRect(x - 1, y - 1, 3, 3);
        ctx.fillStyle = this._tone('#fff1c2');
        ctx.fillRect(x - 1, y - 1, 2, 2);
    }

    // A short hawser dips from the rail to a painted mooring float. It
    // comes in hand over hand during cast-off, leaving a pair of ripples.
    _drawMooringTick(ctx, ship, zoom, profile, shipClass, options, strip, heave) {
        const style = PUSH_STATUS_STYLE[ship.pushStatus] || PUSH_STATUS_STYLE.success;
        const side = -(strip?.bowX || -1);
        const width = strip?.frameWidth || 30;
        const water = Math.round(ship.y) - this.motion._shipTideLift(ship);
        const cleat = MOORING_CLEATS[shipClass.key] || MOORING_CLEATS.skiff;
        const view = strip?.view?.startsWith('n') ? 2 : 0;
        const x = Math.round(ship.x) + side * cleat[view];
        const y = water - cleat[view + 1] - heave;
        const shrink = clamp(options.shrink ?? 1, 0, 1);
        const bx = Math.round(ship.x) + side * (Math.round(width * 0.45) + 5);
        const end = x + Math.round((bx - x) * shrink);
        const base = water + 1;
        const mid = Math.round((x + end) / 2);
        const low = Math.round(y + (base - y) * shrink);
        ctx.save();
        if (shrink > 0.08) {
            // The same three DDA lines recur across the fleet. Key the
            // relative cleat geometry and actual C2 inks, never the ship.
            const rim = this._tone('#231821');
            const rope = this._tone('#c5b086');
            const left = Math.min(x, end);
            const top = Math.min(y - 1, low - 2);
            const key = shrink === 1 && ctx.globalAlpha === 1 ? `${end - x}|${low - y}|${rim}|${rope}` : null;
            mooringStamps.draw(ctx, key, left, top, Math.abs(end - x) + 1, Math.max(y, low) - top + 1, (out, sx, sy) => {
                const dx = sx - left;
                const dy = sy - top;
                out.fillStyle = rim;
                pixelLine(out, x + dx, y + dy, mid + dx, low + dy);
                pixelLine(out, mid + dx, low + dy, end + dx, low - 2 + dy);
                out.fillStyle = rope;
                pixelLine(out, x + dx, y - 1 + dy, mid + dx, low - 1 + dy);
            });
        }
        if (shrink > 0.35) {
            ctx.fillStyle = this._tone('#1e2433');
            ctx.fillRect(bx - 2, base - 4, 5, 5);
            ctx.fillStyle = this._tone(ship.pushStatus ? style.accent : profile.accent);
            ctx.fillRect(bx - 1, base - 4, 3, 3);
            ctx.fillStyle = this._tone('#dcc9a1');
            ctx.fillRect(bx - 1, base - 5, 2, 1);
        }
        const spread = options.puff ? Math.round(7 * (1 - shrink)) : 0;
        ctx.fillStyle = this._tone(WAKE_FOAM);
        ctx.globalAlpha = spread > 4 ? ALPHA_QUANTA[2] : ALPHA_QUANTA[1];
        ctx.fillRect(bx - 3 - spread, base, 3, 1);
        ctx.fillRect(bx + spread, base + 1, 4, 1);
        ctx.restore();
    }

    // 3.1 / 6.5 / Phase 1.4 — the force pennant hoisted above the repo flag
    // on every hull class (the shared pixel strip, flying downwind): the
    // storm pennant for `--force`, the warning yellow for
    // `--force-with-lease` and `--force-if-includes` (FORCE_PENNANT_STYLE).
    _drawForcePennant(ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        const style = FORCE_PENNANT_STYLE[String(ship.pushForce)];
        if (!style) return;
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 14;
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y + 14, {
            accent: style.accent,
            rim: style.rim,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 1 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // W7.9 — the PR cutter's one mark: a parchment pennant hoisted above its
    // repo flag (the shared pixel strip, flying downwind; the rest frame in
    // calm air and under reduced motion), so a PR reads apart from a
    // pull/fetch cutter on the same hull.
    _drawPullRequestPennant(ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        const { x, y } = this._flagAnchor(ship, shipClass);
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y, {
            accent: PR_PENNANT_CLOTH,
            rim: PR_PENNANT_RIM,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 2 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // Spec 04 §3.3 — second pennant hoisted above a PR cutter's parchment
    // pennant when verified checks pass.
    _drawChecksPassPennant(ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        const { x, y } = this._flagAnchor(ship, shipClass);
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y - 9, {
            accent: CHECKS_PASS_PENNANT_CLOTH,
            rim: CHECKS_PASS_PENNANT_RIM,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 3 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // Phase 3.3 — the orphan checks-pass pennant on a repo's jetty slip: the
    // gold cloth of the cutter's checks pennant on its own short staff
    // (physical mark, graded with the others; whole texels).
    _drawChecksJettyPennant(ctx, payload) {
        const x = snap(payload.x);
        const y = snap(payload.y);
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y - 2, {
            accent: CHECKS_PASS_PENNANT_CLOTH,
            rim: CHECKS_PASS_PENNANT_RIM,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 5 }),
            windX,
            withPole: true,
        });
        ctx.restore();
    }

    // 3.1 — thin yellow underline beneath the flag for --force-if-includes.
    _drawForceIncludesUnderline(ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        // One texel under the repo flag's cloth (cloth rows 2-10 of the strip).
        const { x, y } = this._flagAnchor(ship, shipClass);
        ctx.save();
        ctx.fillStyle = this._tone('#ffd34a');
        ctx.fillRect(currentPennantWind() < 0 ? x - 12 : x + 2, y + 11, 11, 1);
        ctx.restore();
    }

    // Secondary pennon hoisted on flagship/dreadnought at cast-off end (6.5:
    // the shared pixel strip, flying downwind).
    _drawSecondaryPennon(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 21;
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y + 14, {
            accent: profile.accent,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 2 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // Caution pennant on a rejected ship (6.5: the shared pixel strip in the
    // rejected status colour). The caution beat is a V4 palette step, not a
    // fade: every 2 s the cloth swaps to its rim tone for one 0.5 s step on
    // the pennant clock; reduced motion holds the rest tones.
    _drawRejectedCautionFlag(ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 7;
        const style = PUSH_STATUS_STYLE.rejected;
        const rim = style.panelBorder || '#ff755d';
        const step = Math.floor(currentPennantTime() / CAUTION_BEAT_STEP_MS) + (Number(ship.berthIndex) || 0);
        const lit = this.frame.motionScale > 0 && ((step % 4) + 4) % 4 === 3;
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y + 14, {
            accent: lit ? rim : style.accent,
            rim: lit ? style.accent : rim,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 3 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    _drawAmendFlash(ctx, ship, profile, step) {
        const x = snap(ship.x);
        const y = snap(ship.y);
        const reach = 16 + step * 4;
        ctx.fillStyle = this._tone(profile.accent);
        for (const side of [-1, 1]) {
            for (let row = -2; row <= 2; row++) {
                const offset = reach - Math.abs(row) * 2;
                ctx.fillRect(x + side * offset - (side < 0 ? 1 : 0), y + row, 2, 1);
            }
        }
    }

    // Red collision flare burst at the boomerang turn point.
    _drawCollisionFlare(ctx, x, y, t) {
        ctx.save();
        const step = Math.min(3, Math.floor(t * 4));
        const radius = 8 + step * 4;
        const style = PUSH_STATUS_STYLE.rejected;
        ellipseArcDots(ctx, snap(x), snap(y) - 12, radius, radius / 2, { step: 3, dot: 2, color: this._tone(style.accent) });
        ctx.fillStyle = this._tone(style.panelBorder || style.accent);
        for (let i = 0; i < 6; i++) {
            const angle = (i / 6) * Math.PI * 2;
            const r = radius + 4;
            ctx.fillRect(Math.round(x + Math.cos(angle) * r), Math.round(y - 12 + Math.sin(angle) * r * 0.5), 2, 2);
        }
        ctx.restore();
    }

    // 3.6 / 6.5 — broken-rope chevron above the repo flag for untethered (no
    // remote): two whole-texel polylines on the art grid, riding the flag's
    // pole and bob and mirrored with the wind like the cloth.
    _drawUntetheredFlag(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 16;
        const dir = currentPennantWind() < 0 ? -1 : 1;
        ctx.save();
        ctx.fillStyle = this._tone('#d6dadf');
        for (const run of UNTETHERED_CHEVRON) {
            for (let i = 1; i < run.length; i++) {
                pixelLine(ctx, x + dir * run[i - 1][0], y + run[i - 1][1], x + dir * run[i][0], y + run[i][1]);
            }
        }
        ctx.restore();
    }

    // 3.6 / 6.5 — checkered black-and-white band across the flag's hoist for
    // detached HEAD: five 2×2-texel cells on the cloth side of the pole.
    _drawDetachedHeadBand(ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        const { x: pole, y: top } = this._flagAnchor(ship, shipClass);
        const y = top + 4;
        const mirror = currentPennantWind() < 0;
        ctx.save();
        for (let i = 0; i < 5; i++) {
            ctx.fillStyle = this._tone(i % 2 === 0 ? '#1a1a1a' : '#f4f0e6');
            ctx.fillRect(mirror ? pole - 2 - i * 2 : pole + 2 + i * 2, y, 2, 2);
        }
        ctx.restore();
    }

    // 3.6 — small superscript on the flag indicating amend count (²).
    _drawAmendSuperscript(staged, ctx, ship, zoom, shipClass = this.motion._shipClass(ship)) {
        const count = Math.max(1, Number(ship.amendCount || 0));
        if (count <= 0 || staged) return;
        const labels = ['', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'];
        const text = count > 1 ? (labels[count] || `^${count}`) : '¹';
        // C5 — screen-fixed glyphs at the repo flag's fly end (world anchor).
        const { x, y } = this._flagAnchor(ship, shipClass);
        ctx.save();
        const west = currentPennantWind() < 0;
        ctx.translate(x + (west ? -14 : 14), y + 2);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.fillStyle = this._tone('#f6cf60');
        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.textAlign = west ? 'right' : 'left';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, text, 0, 7);
        ctx.restore();
    }

    // 3.2 — small crates ride along inbound ships proportional to incoming
    // commit count. Phase 2.4 (Rule 1) — rimmed 4 x 4 texel boxes on the art
    // grid at every zoom (no 1/zoom shrink, no AA stroke), graded with the
    // other physical marks.
    _drawInboundCrates(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        const count = Math.min(4, Math.max(1, Number(ship.inboundCargoCount || 0)));
        const baseY = Math.round(ship.y - Math.max(8, this.motion._hullLift(ship, shipClass) * 0.4) - this.motion._shipBob(ship));
        const body = this._tone('#8a5530');
        const rim = this._tone('#2d1c12');
        const left = Math.round(ship.x - 8);
        ctx.save();
        for (let i = 0; i < count; i++) rimmedBox(ctx, left + i * 5, baseY - i * 2, 4, 4, body, rim);
        ctx.fillStyle = this._tone(profile.accent);
        ctx.fillRect(left, baseY + 5, Math.max(2, count * 5), 1);
        ctx.restore();
    }

    // 3.7 — single channel buoy pulsing in the active storage-transfer repo
    // accent. Phase 2.4 (Rule 1) — whole texels at every zoom: a rimmed
    // pylon and post (graded with the other physical marks on the ungraded
    // overlay), a pennant in the repo accent off the post, and the lantern
    // (its own light, never graded) with a Bayer-dithered stepped halo, not
    // an additive wash. The cast-off flare is the same dithered halo grown.
    _drawLagoonChannelBuoy(ctx, payload, zoom) {
        const profile = payload.profile;
        const muted = !profile;
        const accent = muted ? '#8c95a0' : profile.accent;
        // 3.9 — lantern pulse snapped onto the shared 'harbor' band; muted or
        // reduced-motion buoys hold the legacy static alpha.
        const pulse = (!muted && this.frame.motionScale > 0)
            ? pulseAlpha('harbor', this.frame.number, this.frame.motionScale, 0.55, 0.95)
            : 0.65;
        const x = Math.round(payload.x);
        const y = Math.round(payload.y);
        ctx.save();
        // Base — pylon rooted into the water, rimmed on the art grid.
        ctx.globalAlpha = 0.95;
        rimmedBox(ctx, x - 4, y - 2, 8, 6, this._tone('#26323a'), this._tone('#0f161c'));
        // Post and pennant (physical: graded).
        ctx.globalAlpha = 1;
        ctx.fillStyle = this._tone('#1a1209');
        ctx.fillRect(x + 3, y - 15, 1, 13);
        ctx.fillStyle = this._tone(accent);
        fillConvex(ctx, [[x + 4, y - 15], [x + 9, y - 13], [x + 4, y - 11]]);
        ctx.restore();
        this._drawLagoonBuoyLantern(ctx, payload, pulse);
    }

    // The channel buoy's lantern, its Bayer halo and the cast-off flare: its
    // own light, never graded. On the Canvas depth pass (graded whole by the
    // atmosphere multiply afterwards) it is held, like a plate, and replayed
    // by drawPostGradePlates on the ungraded overlay, so the night grade
    // never darkens it; on the resident overlay and direct calls it paints
    // at once.
    _drawLagoonBuoyLantern(ctx, payload, pulse) {
        if (this.plates.deferPlate(ctx, '_drawLagoonBuoyLantern', [payload, pulse])) return;
        const profile = payload.profile;
        const muted = !profile;
        const accent = muted ? '#8c95a0' : profile.accent;
        const x = Math.round(payload.x);
        const y = Math.round(payload.y);
        ctx.save();
        // Lantern — pulses in the active repo accent (or muted when idle).
        ctx.globalAlpha = pulse;
        ctx.fillStyle = accent;
        ctx.fillRect(x - 3, y - 10, 6, 7);
        ctx.globalAlpha = Math.min(1, pulse * 1.2);
        ctx.fillStyle = muted ? '#8c95a0' : '#fff6c8';
        ctx.fillRect(x - 2, y - 9, 4, 5);
        // Glow halo when active: Bayer-dithered lantern texels, half within
        // 5 texels, a quarter within 9.
        if (!muted) bayerHalo(ctx, x, y - 7, 5, 9, accent, 0.55 * pulse);
        // v0.23 A5 — cast-off flare: the dithered halo grown in the departing
        // push's accent, even when the buoy is otherwise idle. Reduced motion
        // leaves castOff at 0 so nothing is drawn.
        const castOff = Math.max(0, Number(payload.castOff) || 0);
        if (castOff > 0) {
            const outer = Math.round(8 + 9 * castOff);
            bayerHalo(ctx, x, y - 7, Math.round(outer / 2), outer, payload.castOffAccent || accent, 0.6 * castOff);
        }
        ctx.restore();
    }

    // 6.5 / 3.8 — the flag hoist: the repo flag's pole stands on the hull's
    // masthead (the manifest `masthead` of the strip, turned with the roll
    // frame it draws, riding its bob), its foot FLAG_MAST_OVERLAP texels down
    // the mast so staff and mast read as one spar. Returns the pennant box
    // top-left x at the pole and its top row (the pole foot is y + 16); every
    // other mark on the flag hangs off this. A hull still loading its strip
    // falls back to the class offsets.
    _flagAnchor(ship, shipClass = this.motion._shipClass(ship)) {
        const bob = this.motion._shipBob(ship);
        const strip = this.motion._hullStripFor(ship, shipClass);
        if (!strip?.mastheads) {
            return {
                x: Math.round(ship.x + 13 + (shipClass.flagOffsetX || 0)),
                y: Math.round(ship.y - 31 - (shipClass.flagOffsetY || 0) - bob),
            };
        }
        const frame = rollFrameIndex(this.motion._shipRoll(ship));
        const [mx, my] = strip.mastheads[frame];
        return {
            x: Math.round(ship.x) - strip.anchorX + mx,
            y: Math.round(ship.y) - strip.anchorY - bob + my + FLAG_MAST_OVERLAP - 16,
        };
    }

    // U-P1 — the masthead pennon: its cloth is the repo colour (the hue every
    // surface gives the repo) and its SHAPE is the branch: swallowtail for
    // the default branch, burgee for a feature branch, notched triangle for a
    // branch checked out in a linked worktree. Stepped at 4 fps downwind with
    // the one wind; the rest frame in calm air and under reduced motion.
    _drawRepoFlag(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        const { x, y } = this._flagAnchor(ship, shipClass);
        const windX = currentPennantWind();
        const phase = this.motion._shipPhases(ship).idHash % 4;
        ctx.save();
        ctx.globalAlpha = 0.94 * alpha;
        drawBranchPennon(ctx, x, y + 16, {
            accent: profile.accent,
            lightGrade: this.frame.markGrade,
            kind: ship.pennonKind || branchPennonKind(ship.branch, ship.worktree),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase }),
            windX,
        });
        ctx.restore();
    }

    // U-P6 / V-R4 — the repo's heraldry: one small shield (16 texels tall)
    // per fleet, on its lead, beside the hull at deck height so it never
    // covers the sails. Whole-texel row runs (no path): a dark field, a chief
    // and rim in the repo colour, and the collision-checked monogram (`CV`,
    // `CV2`) as a screen-fixed C5 glyph run.
    _drawRepoShield(staged, ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this.plates.deferPlates && this.plates.deferPlate(ctx, '_drawRepoShield', [ship, zoom, alpha, profile, shipClass])) return;
        if (this.plates.plateRecord) return; // No placement decision to record.
        const label = String(ship.monogram || '').slice(0, 3);
        const h = 16;
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        const z = Math.max(1, zoom || 1);
        const labelWidth = label ? measureLabelText(ctx, label) : 0;
        const w = Math.max(12, Math.min(20, Math.ceil(labelWidth / z) + 4));
        const radius = harborShipCollisionRadius(ship);
        const cx = Math.round(ship.x - radius * 0.72 - w / 2);
        const top = Math.round(ship.y) - h - 6 - this.motion._shipBob(ship);
        const accent = profile.accent || '#f6d384';
        const panel = profile.panel || 'rgba(24, 33, 36, 0.94)';
        const key = alpha === 1 ? `${accent}|${panel}` : null;
        const offset = Math.round(w / 2) + 1;
        ctx.globalAlpha = 1;
        shieldStamps.draw(ctx, key, cx - offset, top - 1, w + 2, h + 2, (out, left, y0) => {
            const x = left + offset;
            const y = y0 + 1;
            const runs = shieldRuns(w, h);
            out.globalAlpha = Math.max(0, alpha) * 0.96;
            out.fillStyle = 'rgba(8, 12, 16, 0.55)';
            for (const [row, x0, x1] of runs) out.fillRect(x + x0 + 1, y + row + 1, x1 - x0, 1);
            out.fillStyle = accent;
            out.fillRect(x + runs[0][1] - 1, y - 1, w + 2, 1);
            for (const [row, x0, x1] of runs) out.fillRect(x + x0 - 1, y + row, x1 - x0 + 2, 1);
            out.fillRect(x - 1, y + h, 2, 1);
            out.fillStyle = panel;
            for (const [row, x0, x1] of runs) if (row >= 3) out.fillRect(x + x0, y + row, x1 - x0, 1);
            out.fillStyle = accent;
            for (const [row, x0, x1] of runs) if (row < 3) out.fillRect(x + x0, y + row, x1 - x0, 1);
        });
        // The monogram keeps its screen scale independently of the world
        // shield and disappears in Theatre and on postcards.
        if (label && !staged) {
            ctx.translate(cx, top + Math.round(h * 0.62));
            ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
            const scale = snapScreenOrigin(ctx);
            const ink = profile.labelText || '#f4df9f';
            const half = Math.ceil(labelWidth / 2) + 3;
            const glyphKey = alpha === 1 ? `${labelFontRevision}|${ink}|${label}` : null;
            monogramStamps.draw(ctx, glyphKey, -half, -9, half * 2, 19, (out, x, y) => {
                out.globalAlpha = Math.max(0, alpha) * 0.96;
                out.font = WORLD_BODY_FONT_11;
                out.fillStyle = ink;
                out.textAlign = 'center';
                out.textBaseline = 'alphabetic';
                this._applyReadableTextShadow(out);
                out.fillText(label, x + half, y + 13);
            }, scale);
        }
        ctx.restore();
    }

    // 4.17 / 6.5: static bunting line between two adjacent docked ships in
    // the same squad, on the art grid: a sagging line of whole texels (each
    // step joined by pixelLine, no stroke) with a hanging pixel pennant at
    // its lowest point. No animation — reduced motion shows the same line.
    _drawSquadBunting(ctx, ship, neighbor, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch)) {
        if (!neighbor || !Number.isFinite(neighbor.x) || !Number.isFinite(neighbor.y)) return;
        const lift = 28; // anchor lift above each ship's deck, texels
        const ax = Math.round(ship.x);
        const ay = Math.round(ship.y - lift);
        const bx = Math.round(neighbor.x);
        const by = Math.round(neighbor.y - lift);
        const sag = Math.round(Math.min(14, Math.hypot(bx - ax, by - ay) * 0.18));
        const steps = Math.max(1, Math.abs(bx - ax), Math.abs(by - ay));
        const at = (t) => [Math.round(ax + (bx - ax) * t), Math.round(ay + (by - ay) * t + 4 * sag * t * (1 - t))];
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.82;
        ctx.fillStyle = this._tone(profile.accent || '#f6d384');
        let [px0, py0] = at(0);
        for (let i = 1; i <= steps; i++) {
            const [px1, py1] = at(i / steps);
            if (px1 !== px0 || py1 !== py0) pixelLine(ctx, px0, py0, px1, py1);
            px0 = px1;
            py0 = py1;
        }
        // Small pennant at the lowest point for a flag-line feel: a hanging
        // triangle, rows filled on whole texels.
        const [px, py] = at(0.5);
        fillConvex(ctx, [[px - 3, py + 1], [px + 3, py + 1], [px, py + 6]]);
        ctx.restore();
    }

    // A release convoy's tow line to the next hull astern: Phase 2.4 (Rule 1)
    // — a dashed run of whole texels on the art grid (6 on, 5 off, by
    // pixelLine), at a fixed world height at every zoom, graded with the
    // other physical marks. No setLineDash, no AA stroke.
    _drawReleaseConvoyLine(ctx, ship, neighbor, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch)) {
        if (!neighbor || !Number.isFinite(neighbor.x) || !Number.isFinite(neighbor.y)) return;
        const ax = Math.round(ship.x);
        const ay = Math.round(ship.y - 18);
        const bx = Math.round(neighbor.x);
        const by = Math.round(neighbor.y - 18);
        const distance = Math.hypot(bx - ax, by - ay);
        if (distance < 8) return;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.5;
        ctx.fillStyle = this._tone(profile.accent || '#f6d384');
        const steps = Math.max(1, Math.round(Math.max(Math.abs(bx - ax), Math.abs(by - ay))));
        const at = (i) => [Math.round(ax + (bx - ax) * i / steps), Math.round(ay + (by - ay) * i / steps)];
        for (let start = 0; start < steps; start += CONVOY_DASH[0] + CONVOY_DASH[1]) {
            const end = Math.min(steps, start + CONVOY_DASH[0] - 1);
            const [x0, y0] = at(start);
            const [x1, y1] = at(end);
            pixelLine(ctx, x0, y0, x1, y1);
        }
        ctx.restore();
    }

    // The convoy cue: two whole-texel chevrons over a convoy hull (physical,
    // graded) and, on the convoy's leader, its `CVY N` plate (semantic:
    // ungraded, held for drawPostGradePlates on Canvas). Phase 2.4 (Rule 1)
    // — fillConvex rows at world texels, no path, no 1/zoom shrink.
    _drawReleaseConvoyCue(staged, ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        const anchor = convoyCueAnchor(ship, shipClass);
        ctx.save();
        ctx.translate(anchor.x, anchor.y);
        ctx.globalAlpha = Math.max(0, alpha) * 0.88;
        ctx.fillStyle = this._tone(profile.accent || '#f6d384');
        for (let i = 0; i < 2; i++) {
            const dx = CONVOY_CHEVRON_LEFT + i * 9;
            fillConvex(ctx, [[dx, 0], [dx + 7, 4], [dx, 8]]);
        }
        ctx.restore();
        if (ship.convoyLeader && !staged) {
            this.plates.drawReleaseConvoyPlate(ctx, ship, zoom, alpha, profile, shipClass);
        }
    }

    // Phase 3.4 — the convoy leader's reserved lead plate, `repo →
    // origin/main · N`: C5 screen-fixed, whole screen px, hung from the
    // chevrons' own world anchor (convoyCueAnchor) with the zoom cancelled
    // only after that translate, so at its home slot its bottom rim sits
    // CONVOY_PLATE_GAP screen px above the chevrons' top row at every zoom
    // (it never drops across them at z2). Its box is claimed like a fleet
    // lead's (beginPlateFrame reserves it through _claimPlate, forced: a
    // convoy always names itself), so no other plate covers it; it stands
    // down in postcards and Theatre, and on Canvas replays after the grade
    // on the placement its depth pass recorded (_plateDecide).
    _drawReleaseConvoyPlate(staged, ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        if (this.plates.deferPlate(ctx, '_drawReleaseConvoyPlate', [ship, zoom, alpha, profile, shipClass])) return;
        if (staged) return;
        const z = zoom || 1;
        const anchor = convoyCueAnchor(ship, shipClass);
        const claim = this.plates.plateDecide(() => this.plates.convoyPlates.get(ship.id) || this.plates.reserveConvoyPlate(ship, z, shipClass));
        if (!claim) return;
        const { place } = claim;
        const height = CONVOY_PLATE_HEIGHT;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.94;
        ctx.translate(anchor.x, anchor.y);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_BODY_FONT_11;
        // The reservation's estimate, widened to the measured text (as the
        // fleet lead plates are), never past CONVOY_PLATE_MAX_W.
        const label = fitLabelText(ctx, claim.label, CONVOY_PLATE_MAX_W - 12);
        const width = Math.min(CONVOY_PLATE_MAX_W, Math.max(claim.width, Math.ceil(measureLabelText(ctx, label)) + 12));
        const left = -Math.round(width / 2) + place.dx;
        // Rim bottom (top + height + 1) CONVOY_PLATE_GAP above the anchor.
        const base = -(height + 1 + CONVOY_PLATE_GAP);
        const top = base - place.lift;
        ctx.fillStyle = profile.accent || '#f6d384';
        ctx.fillRect(left - 1, top - 1, width + 2, height + 2);
        ctx.fillStyle = profile.panel || 'rgba(24, 42, 39, 0.9)';
        ctx.fillRect(left, top, width, height);
        ctx.fillStyle = profile.accent || '#f6d384';
        ctx.fillRect(left, top, 2, height);
        ctx.fillStyle = profile.labelText || '#fff0b8';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, label, left + 6, top + 11);
        // A 1-px stem down to the chevrons for a plate lifted off its slot.
        if (place.lift > 0) {
            const stemX = Math.max(left + 2, Math.min(left + width - 3, 0));
            ctx.fillStyle = profile.accent || '#f6d384';
            ctx.fillRect(stemX, top + height + 1, 1, place.lift);
        }
        ctx.restore();
    }

    // U-P6 / V-R4 — plates carry meaning, not hashes. A repo fleet's lead
    // flies `repo · branch` and its lane count; from z2 the other lane leads
    // fly `branch` and their count, and the other hulls their short SHA. A
    // failed or rejected hull always shows its plate in the failure ink. No
    // plate overlaps another: lead plates reserve theirs first
    // (beginPlateFrame), the rest take the first free lift or stay hidden.
    _drawCommitPennant(staged, ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this.plates.deferPlates && this.plates.deferPlate(ctx, '_drawCommitPennant', [ship, zoom, alpha, profile, shipClass])) return;
        const spec = staged ? null : this.plates.plateSpec(ship, zoom);
        if (!spec) return;
        const z = zoom || 1;
        const bob = this.motion._shipBob(ship);
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        const text = fitLabelText(ctx, spec.text, spec.lead ? 168 : spec.pinned ? 120 : 70);
        const countText = spec.lead ? String(spec.count) : '';
        const countWidth = countText ? Math.ceil(measureLabelText(ctx, countText)) + 8 : 0;
        const width = Math.ceil(measureLabelText(ctx, text)) + 12 + countWidth;
        const height = 15;
        const centred = -Math.round(width / 2);
        const base = this.plates.plateBase(ship, shipClass, z) + Math.round(bob * z) - (this.plates.hasShipBadge(ship, shipClass, z) ? 18 : 0) - height;
        const place = this.plates.plateDecide(() => this.plates.claimPlate(ship, centred, base, width, height, z, spec));
        if (!place || this.plates.plateRecord) {
            ctx.restore();
            return;
        }
        ctx.translate(ship.x, ship.y - bob);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        const scale = snapScreenOrigin(ctx);
        const { lift } = place;
        const left = centred + place.dx;
        const top = base - lift;
        const failedAccent = spec.failed ? (PUSH_STATUS_STYLE[ship.pushStatus] || PUSH_STATUS_STYLE.failed).accent : null;
        const accent = failedAccent || profile.accent;
        const panel = profile.panel || 'rgba(24, 42, 39, 0.9)';
        const ink = failedAccent || (spec.lead ? (profile.labelText || profile.accent) : 'rgba(244, 232, 190, 0.86)');
        const key = alpha === 1 ? `${labelFontRevision}|${accent}|${panel}|${ink}|${countText}|${text}` : null;
        ctx.globalAlpha = 1;
        pennantStamps.draw(ctx, key, left - 1, top - 1, width + 2, height + 2, (out, x, y) => {
            out.globalAlpha = 0.94 * alpha;
            out.fillStyle = accent;
            out.fillRect(x, y, width + 2, height + 2);
            out.fillStyle = panel;
            out.fillRect(x + 1, y + 1, width, height);
            out.fillStyle = accent;
            out.fillRect(x + 1, y + 1, 2, height);
            out.font = WORLD_BODY_FONT_11;
            out.textAlign = 'left';
            out.textBaseline = 'alphabetic';
            out.fillStyle = ink;
            this._fillReadableText(out, text, x + 7, y + 12);
            if (countText) {
                const cellLeft = x + 1 + width - countWidth;
                out.fillStyle = accent;
                out.fillRect(cellLeft, y + 1, countWidth, height);
                out.fillStyle = panel;
                out.fillText(countText, cellLeft + 4, y + 12);
            }
        }, scale);
        // A 1-px stem from the plate's foot down to the masthead (for a
        // plate set aside, from its nearer edge).
        if (lift > 0) {
            ctx.globalAlpha = 0.94 * alpha;
            ctx.fillStyle = accent;
            const stemX = Math.max(left + 2, Math.min(left + width - 3, 0));
            ctx.fillRect(stemX, top + height + 1, 1, lift);
        }
        ctx.restore();
    }

    // z1 — a failed or rejected hull, or a PR cutter, carries a 7 × 9
    // screen-px glyph over its masthead instead of a plate: `!` on the
    // failure (or caution) colour, a parchment tab for a pull request.
    _drawCompactGlyph(ctx, ship, zoom, alpha = 1, shipClass = this.motion._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this.plates.deferPlate(ctx, '_drawCompactGlyph', [ship, zoom, alpha, shipClass])) return;
        const failed = ship.status === 'docked' && (ship.pushStatus === 'failed' || ship.pushStatus === 'rejected');
        if (!failed && !ship.prShip) return;
        const z = zoom || 1;
        ctx.save();
        ctx.globalAlpha = 0.96 * alpha;
        ctx.translate(ship.x, ship.y - this.motion._shipBob(ship));
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        const top = this.plates.plateBase(ship, shipClass, z) + Math.round(this.motion._shipBob(ship) * z) - 9;
        const fill = failed ? (PUSH_STATUS_STYLE[ship.pushStatus] || PUSH_STATUS_STYLE.failed).accent : PR_PENNANT_CLOTH;
        ctx.fillStyle = failed ? 'rgba(20, 12, 10, 0.92)' : PR_PENNANT_RIM;
        ctx.fillRect(-4, top - 1, 9, 11);
        ctx.fillStyle = fill;
        ctx.fillRect(-3, top, 7, 9);
        ctx.fillStyle = failed ? 'rgba(20, 12, 10, 0.92)' : PR_PENNANT_RIM;
        if (failed) {
            ctx.fillRect(0, top + 1, 1, 5);
            ctx.fillRect(0, top + 7, 1, 1);
        } else {
            ctx.fillRect(-1, top + 2, 3, 1);
            ctx.fillRect(-1, top + 4, 3, 1);
            ctx.fillRect(-1, top + 6, 2, 1);
        }
        ctx.restore();
    }

    // 3.6 — hover lore: cargo label above the hovered ship carrying the commit subject.
    _drawHoverCargoLabel(staged, ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this.motion._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this.plates.deferPlate(ctx, '_drawHoverCargoLabel', [ship, zoom, alpha, profile, shipClass])) return;
        const label = shortGitLabel(this.plates.hoverCargoText(ship), 44, '…');
        if (!label || staged) return;
        const base = this.plates.plateBase(ship, shipClass, zoom) - (this.plates.hasShipBadge(ship, shipClass, zoom) ? 18 : 0);
        ctx.save();
        ctx.globalAlpha = Math.min(1, 0.96 * alpha);
        // C5 — screen-fixed plate: zoom cancelled, whole screen px, width
        // measured.
        ctx.translate(ship.x, ship.y);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_BODY_FONT_11;
        const width = Math.max(54, measureLabelText(ctx, label) + 26);
        const height = 16;
        const left = -Math.round(width / 2);
        const top = base - 38 - height;
        ctx.fillStyle = profile.accent;
        ctx.fillRect(left - 1, top - 1, width + 2, height + 2);
        ctx.fillStyle = profile.panel || 'rgba(24, 42, 39, 0.92)';
        ctx.fillRect(left, top, width, height);
        this._drawRepoLabelIcon(ctx, left + 9, top + height / 2, 6, profile);
        ctx.fillStyle = profile.labelText || profile.accent;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, label, left + 17, top + 12);
        // Short stem tying the cargo label to its ship.
        ctx.fillStyle = profile.accent;
        ctx.fillRect(-1, top + height, 2, 6);
        ctx.restore();
    }

    // #18 — small flickering flame atop an active repo buoy; colours come
    // from ParticleSystem's shared `buoyTorch` palette. 5.8 — reduced motion
    // draws a single static frame instead of suppressing the flame entirely.
    _drawBuoyTorch(ctx, x, topY, slot = 0) {
        // A 2-texel pixel flame on the shared buoyTorch palette whose height
        // steps between three frames; neighbours are phase-offset by slot so
        // the anchorage never flickers in lockstep. Reduced motion holds one.
        const moving = this.frame.motionScale > 0;
        const phase = (moving ? this.frame.number * 0.32 : 0) + slot * 1.7;
        const height = 5 + Math.round(Math.sin(phase));
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        drawPixelFlame(ctx, x, topY, height, 2, {
            outer: BUOY_TORCH_COLORS[0],
            inner: BUOY_TORCH_COLORS[1] || BUOY_TORCH_COLORS[0],
            tip: BUOY_TORCH_COLORS[2] || BUOY_TORCH_COLORS[BUOY_TORCH_COLORS.length - 1],
        });
        ctx.restore();
    }

    _drawRepoAnchorage(staged, ctx, payload, zoom) {
        const x = payload.x;
        const y = payload.y;

        // Overflow chip — repos that did not get their own anchorage slot.
        if (payload.overflowMore) {
            // Phase 2.3 — the overflow chip is a semantic plate.
            if (this.plates.deferPlate(ctx, '_drawRepoAnchorage', [payload, zoom])) return;
            if (staged) return;
            const text = payload.repoName || `+${payload.overflowMore}`;
            // C5 — screen-fixed chip: zoom cancelled, whole screen px.
            ctx.save();
            ctx.translate(x, y);
            ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
            snapScreenOrigin(ctx);
            ctx.font = WORLD_BODY_FONT_11;
            const w = Math.max(30, measureLabelText(ctx, text) + 12);
            const h = 14;
            let left = -Math.round(w / 2);
            let top = -Math.round(h / 2);
            const vp = this.plates.plateViewport;
            const cam = this.plates.plateCamera;
            if (cam?.worldToScreen && vp?.width > 0 && vp?.height > 0) {
                const pt = cam.worldToScreen(x, y);
                if (pt.x >= -w && pt.x <= vp.width + w && pt.y >= -h && pt.y <= vp.height + h) {
                    const margin = 8;
                    const sLeft = pt.x + left;
                    const cLeft = Math.max(margin, Math.min(Math.max(margin, vp.width - margin - w), sLeft));
                    left += Math.round(cLeft - sLeft);
                    const sTop = pt.y + top;
                    const cTop = Math.max(margin, Math.min(Math.max(margin, vp.height - margin - h), sTop));
                    top += Math.round(cTop - sTop);
                }
            }
            ctx.globalAlpha = 0.78;
            ctx.fillStyle = 'rgba(159, 185, 181, 0.7)';
            ctx.fillRect(left - 1, top - 1, w + 2, h + 2);
            ctx.fillStyle = 'rgba(20, 30, 34, 0.82)';
            ctx.fillRect(left, top, w, h);
            ctx.globalAlpha = 1;
            ctx.fillStyle = '#cdd9d6';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            this._fillReadableText(ctx, fitLabelText(ctx, text, w - 6), left + Math.round(w / 2), top + 11);
            ctx.restore();
            return;
        }

        // An empty berth's marker and label fade with its fleet.
        const fade = this.plates.markerFade(payload.project, payload.present !== false);
        if (fade <= 0.02) return;
        const profile = payload.profile || repoProfile(payload.project);
        const lively = payload.lively !== false;
        const failed = Number(payload.failed || 0) > 0;
        const moving = this.frame.motionScale > 0;

        // #18 — phase-offset vertical bob so neighbouring buoys never bob in
        // lockstep. Slot index seeds the phase; failed repos sit low ("droop")
        // and bob with a smaller amplitude. Whole texels; reduced motion = none.
        const slot = Number(payload.slot) || 0;
        // D2 — a pier berth's marker stands on the deck: no bob, no water.
        const deckLift = Number(payload.deckLift) || 0;
        const bobBand = pulseValue('harbor', this.frame.number + slot * 11, this.frame.motionScale) - 0.62;
        const bobAmp = failed ? 0.7 : 1.6;
        const bob = moving && !deckLift ? Math.round(bobBand * bobAmp) : 0;
        const droop = failed && !deckLift ? 3 : 0;
        const bx = snap(x);
        const buoyY = snap(y) - deckLift + bob + droop;

        ctx.save();
        ctx.globalAlpha = fade;
        // Tinted water patch — the repo's "sea area", one flat stepped course.
        // Failed repos lose their colour: a muted grey wash reads as a sunken,
        // troubled anchorage.
        if (!deckLift) {
            const rx = lively ? 17 : 13;
            // Opus Minor 4 — a physical wash: authored on the Canvas depth
            // pass (the frame's multiply grades it once afterwards), C2
            // graded only on the ungraded resident overlay (`_markGrade`).
            const authoredGlow = failed ? 'rgba(96, 104, 110, 0.30)' : (profile.glow || 'rgba(122, 200, 216, 0.32)');
            const waterGlow = this.frame.markGrade ? gradeRgbaTone(authoredGlow, this.frame.markGrade) : authoredGlow;
            ctx.globalAlpha = (failed ? 0.5 : (lively ? 0.85 : 0.45)) * fade;
            fillPixelEllipse(ctx, bx, snap(y), rx, Math.round(rx / 2), waterGlow);
            ctx.globalAlpha = fade;
        }

        // Mooring buoy post + pennant in the repo accent (rides the bob):
        // physical marks, graded on the ungraded overlay (Phase 2.3).
        const topY = buoyY - 13;
        ctx.fillStyle = this._tone('#18100a');
        ctx.globalAlpha = 0.85 * fade;
        ctx.fillRect(bx, topY, 1, 13);
        ctx.globalAlpha = fade;
        // Failed pennant droops — a slack triangle hanging off the post tip.
        ctx.fillStyle = this._tone(failed ? PUSH_STATUS_STYLE.failed.accent : profile.accent);
        fillConvex(ctx, failed
            ? [[bx + 1, topY], [bx + 7, topY + 6], [bx + 1, topY + 7]]
            : [[bx + 1, topY], [bx + 10, topY + 3], [bx + 1, topY + 6]]);

        // #18 — active-repo signal flame: a small flickering torch atop the post
        // whenever the repo is lively (live agent or fresh push). Drawn inline
        // (HarborTraffic owns no particle pool) using the shared buoyTorch
        // palette. Reduced motion draws a single static flame frame instead of
        // suppressing it (5.8).
        if (lively && !failed) {
            this._drawBuoyTorch(ctx, bx, topY, slot);
        }

        // Crest float at the waterline (rides the bob): a rimmed pixel diamond.
        diamond(ctx, bx, buoyY - 2, lively ? 4 : 3, {
            color: this._tone('#fff0b8'),
            fill: this._tone(profile.accent || '#f6d384'),
        });
        ctx.restore();

        // The name and count plate: semantic, ungraded on both backends.
        this.plates.drawRepoAnchoragePlate(ctx, payload, zoom, { fade, lively, failed, deckLift, profile });
    }

    // U-P4 / U-P7 — the repo's name and its whole fleet's count in the
    // ledger grammar (`claude-ville · 7`: the name shrinks from the middle,
    // the count never does), set on the fleet's leading edge (under its lead
    // hull) so it sits with its ships, not off the slot. Phase 2.3 — a
    // semantic plate: held for drawPostGradePlates on Canvas.
    _drawRepoAnchoragePlate(staged, ctx, payload, zoom, { fade = 1, lively = true, failed = false, deckLift = 0, profile = repoProfile(payload.project) } = {}) {
        if (this.plates.deferPlate(ctx, '_drawRepoAnchoragePlate', [payload, zoom, { fade, lively, failed, deckLift, profile }])) return;
        const x = payload.x;
        const y = payload.y;
        const label = ledgerBuoyLabel(payload.repoName || profile.shortName || 'repo', payload.docked);
        const at = payload.docked > 0 && payload.labelAt ? payload.labelAt : null;
        // A one-lane fleet's lead plate already reads `repo · branch N`; a
        // label that would cover a plate, a pier deck or the house is left
        // out (the lead plate and the ledgers still say it).
        // At z1 that plate carries the repo's total (`repo 18 · 3 br`).
        if (at && (payload.laneCount <= 1 || (zoom || 1) < 2)) return;
        const anchorX = at ? at.x : x;
        const anchorY = at ? at.y : y - deckLift;
        const vp = this.plates.plateViewport;
        const cam = this.plates.plateCamera;
        const clampOffset = (w, h, baseLeft, baseTop) => {
            if (!cam?.worldToScreen || !(vp?.width > 0 && vp?.height > 0)) return { dx: 0, dy: 0 };
            const pt = cam.worldToScreen(anchorX, anchorY);
            if (pt.x < -w || pt.x > vp.width + w || pt.y < -80 || pt.y > vp.height + 80) return { dx: 0, dy: 0 };
            const margin = 8;
            const sLeft = pt.x + baseLeft;
            const cLeft = Math.max(margin, Math.min(Math.max(margin, vp.width - margin - w), sLeft));
            const sTop = pt.y + baseTop;
            const cTop = Math.max(margin, Math.min(Math.max(margin, vp.height - margin - h), sTop));
            return { dx: Math.round(cLeft - sLeft), dy: Math.round(cTop - sTop) };
        };
        if (at) {
            const z = zoom || 1;
            const estW = Math.max(40, label.length * this.plates.plateCharWidth() + 12);
            const { dx, dy } = clampOffset(estW, 14, -Math.round(estW / 2), 10);
            const halfW = (estW / 2 + 1) / z;
            const box = {
                x0: at.x - halfW + dx / z,
                x1: at.x + halfW + dx / z,
                y0: at.y + (9 + dy) / z,
                y1: at.y + (25 + dy) / z,
            };
            const hidden = this.plates.plateDecide(() => {
                if (this.plates.plateBoxesHit(box) || this.plates.plateOverScenery(box)) return true;
                this.plates.plateBoxes.push(box);
                return false;
            });
            if (hidden) return;
        }
        if (staged) return;
        // C5 screen-fixed plate: zoom cancelled, whole screen px.
        ctx.save();
        ctx.translate(anchorX, anchorY);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_BODY_FONT_11;
        const w = Math.max(40, measureLabelText(ctx, label) + 12);
        const h = 14;
        const baseLeft = -Math.round(w / 2);
        const baseTop = at ? 10 : 9;
        const { dx, dy } = clampOffset(w, h, baseLeft, baseTop);
        const left = baseLeft + dx;
        const top = baseTop + dy;
        ctx.globalAlpha = (lively ? 0.95 : 0.7) * fade;
        ctx.fillStyle = failed ? PUSH_STATUS_STYLE.failed.accent : (profile.panelBorder || profile.accent);
        ctx.fillRect(left - 1, top - 1, w + 2, h + 2);
        ctx.fillStyle = profile.panel || 'rgba(20, 30, 34, 0.85)';
        ctx.fillRect(left, top, w, h);
        ctx.globalAlpha = fade;
        ctx.fillStyle = lively ? (profile.labelText || profile.accent) : 'rgba(180, 196, 192, 0.78)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, label, left + Math.round(w / 2), top + 11);
        ctx.restore();
    }

    // A hull still loading its strip: a whole-texel stand-in (Phase 2.4,
    // Rule 1: fillConvex hull and sail, rimmed crates; graded with the marks).
    _drawFallbackBoat(ctx, x, y, alpha, shipClass = FALLBACK_SHIP_CLASS, profile = { accent: '#9fb9b5' }) {
        const sx = Math.round(x);
        const sy = Math.round(y);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = this._tone('#6a3f2a');
        fillConvex(ctx, [[sx - 20, sy + 5], [sx + 17, sy - 4], [sx + 10, sy + 10], [sx - 13, sy + 14]]);
        if ((shipClass.cargoRows || 0) > 0) {
            for (let i = 0; i < Math.min(3, shipClass.cargoRows); i++) {
                rimmedBox(ctx, sx - (8 - i * 7), sy - (9 + i * 2), 7, 6, this._tone('#8a5530'), this._tone('#2d1c12'));
            }
        }
        ctx.fillStyle = this._tone('#d9c99a');
        ctx.fillRect(sx - 3, sy - 23, 3, 22);
        ctx.fillStyle = this._tone('#9fb9b5');
        fillConvex(ctx, [[sx, sy - 22], [sx + 13, sy - 9], [sx + 1, sy - 7]]);
        if (shipClass.badge) {
            ctx.fillStyle = this._tone(profile.accent || '#f4df9f');
            ctx.fillRect(sx - 14, sy - 2, 24, 2);
        }
        ctx.restore();
    }

    // 5.3 — the lamps' own light: a small warm fixture per lit hull (a soft
    // halo on the hull and the water round it, and, as every fixture does,
    // a broken lamp column on the water below it on both backends; 2.9).
    // Budgeted: the fleet leads first, then the largest hulls, at most
    // HARBOR_LAMP_LIGHT_CAP, each far dimmer than a window, so a moored
    // fleet glimmers without outshining the Harbor or the Lighthouse.
    // `core` is the frame's source-energy core.
    lampLightSources(core = 1) {
        if (!this.frame.lampsLit || !(core > 0.02)) return [];
        const lit = this._litLampItems();
        const out = [];
        for (const item of lit) {
            const pose = item.pose;
            const lamp = hullLampPoints(pose)[0] || { x: pose.x, y: pose.y - 10 };
            // The lamp column stands on the water the tide lifted with it.
            const foot = { x: Math.round(pose.x), y: hullWaterlineY(pose) };
            out.push(normalizeLightSource({
                id: `harbor-lamp:${item.id}`,
                kind: 'point',
                role: 'fixture',
                x: lamp.x,
                y: lamp.y,
                ground: foot,
                height: Math.max(2, foot.y - lamp.y),
                color: HARBOR_LAMP_COLOR,
                radius: HARBOR_LAMP_RADIUS,
                intensity: HARBOR_LAMP_INTENSITY * core * pose.alpha * pose.lamps.strength,
            }));
        }
        return out;
    }

    // The lit hulls whose lamps get light and halo, budget-capped: fleet
    // leads first, then the largest hulls (a calm harbor lights them all).
    _litLampItems() {
        const lit = [];
        for (const item of this.frame.hullItems || []) {
            const pose = item.pose;
            if (!pose?.lamps || !(pose.alpha >= 0.5) || this._marksHidden(item)) continue;
            lit.push(item);
        }
        lit.sort((a, b) => (Number(b.fleetLead) - Number(a.fleetLead))
            || (b.pose.strip.frameWidth - a.pose.strip.frameWidth)
            || String(a.id).localeCompare(String(b.id)));
        if (lit.length > HARBOR_LAMP_LIGHT_CAP) lit.length = HARBOR_LAMP_LIGHT_CAP;
        return lit;
    }

    // 5.3 — the lamp glow both backends draw on the ungraded overlay:
    // - every lit lamp's core as a 2x2-texel lamp at z >= 2 (a single texel
    //   reads as a speck there);
    // - for the budgeted hulls (HARBOR_LAMP_LIGHT_CAP, leads first), a small
    //   halo of Bayer-dithered lamp texels round each lamp (half the texels
    //   within 3, a quarter within 5: glow in the pixel grid, never a wash);
    // - under each of those hulls, the lamp's reflection: 2-4 broken warm
    //   runs on the water below its waterline, shimmering on the 4 Hz water
    //   step (the lamp columns' tick; held under reduced motion).
    // A hull the Harbor hides shows none; a dissolving hull carries no lamps.
    drawLampGlow(ctx, zoom = 1, core = 1) {
        if (!this.frame.lampsLit || !(core > 0.02)) return;
        const haloed = this._litLampItems();
        const showCores = (zoom || 1) >= 2;
        const tick = this.frame.motionScale > 0 ? Math.floor(this.frame.number * 16 / LAMP_SHIMMER_STEP_MS) : 0;
        ctx.save();
        for (const item of this.frame.hullItems || []) {
            const pose = item.pose;
            if (!pose?.lamps || !(pose.alpha > 0.02)) continue;
            const halo = haloed.includes(item);
            if (!halo && (!showCores || this._marksHidden(item))) continue;
            const points = hullLampPoints(pose);
            if (!points.length) continue;
            const alpha = Math.min(1, pose.alpha * core);
            if (halo) {
                for (const point of points) this._drawLampHalo(ctx, Math.floor(point.x), Math.floor(point.y), alpha);
                this._drawLampReflection(ctx, pose, points[0], alpha, tick, item.id);
            }
            if (showCores) {
                ctx.globalAlpha = alpha;
                ctx.fillStyle = HARBOR_LAMP_COLOR;
                for (const point of points) ctx.fillRect(Math.floor(point.x), Math.floor(point.y) - 1, 2, 2);
            }
        }
        ctx.restore();
    }

    _drawLampHalo(ctx, cx, cy, alpha) {
        ctx.globalAlpha = 0.7 * alpha;
        ctx.fillStyle = HARBOR_LAMP_COLOR;
        drawHaloTexels(ctx, cx, cy, HARBOR_LAMP_HALO[0], HARBOR_LAMP_HALO[1], HARBOR_LAMP_COLOR);
    }

    _drawLampReflection(ctx, pose, lamp, alpha, tick, id) {
        // W6.3 — the shimmer lies on the water the tide lifted with the hull
        // (hullWaterlineY), so it never parts from the hull at L ≠ 0.
        const water = hullWaterlineY(pose);
        const waterline = water + 2;
        const reach = Math.max(3, Math.min(14, Math.round(water - lamp.y) >> 1));
        const seed = stableHash(`${id}:lamp-shimmer`);
        const x = Math.floor(lamp.x);
        ctx.fillStyle = HARBOR_LAMP_COLOR;
        const runs = 2 + ((seed + tick) % 3);
        for (let i = 0; i < runs; i++) {
            const t = (i + 0.5) / runs;
            const y = waterline + Math.round(t * reach);
            const wobble = ((seed >> (i * 3)) + tick * (i + 1)) % 3 - 1;
            const width = Math.max(1, 3 - i);
            ctx.globalAlpha = alpha * (0.62 - 0.4 * t);
            ctx.fillRect(x + wobble - (width >> 1), y, width, 1);
        }
    }

    // Canvas (and hybrid PostFx) path: lit lamps as emitter cuts on the
    // ungraded overlay, and on the bloom source when there is one. `core` is
    // the frame's source-energy core (EmitterCuts). A hull the Harbor hides
    // takes its lamps with it.
    drawLampCuts(ctx, core = 1, bloomCtx = null) {
        if (!this.frame.lampsLit) return;
        for (const item of this.frame.hullItems || []) {
            const pose = item.pose;
            if (!pose?.lamps || this._marksHidden(item)) continue;
            const alpha = pose.alpha * core;
            drawHullLamps(ctx, pose, alpha);
            if (bloomCtx) drawHullLamps(bloomCtx, pose, alpha);
        }
    }
    // Phase 2.5 — one answer per hull per frame to "does scenery in front
    // of it hide its marks and lamps?", stored on `item.marksHidden` and read
    // by the marks pass (_drawShip), the lamp budget (_litLampItems, so
    // lampLightSources), drawLampGlow and drawLampCuts alike. Two occluder
    // families:
    // - DrawablePass sorts a hull behind a split building by depth
    //   (`behindBuilding`, with the building drawable that sorts over it);
    // - `behindOccludingProps`: the standing props sorted in front of it
    //   (the Terrace apron and pillars, the World Ash in its live lean
    //   frame), each a descriptor with a `hitTest(x, y)` (its own alpha
    //   mask, lean included), or a sprite id (`id` / `entry.id`) at
    //   `wx`/`wy` (+ `dx`/`dy`, the lean offset) tested against that
    //   sprite's mask, or failing both its `bounds` box.
    // Either hides the marks only where its drawn pixels cover the hull on
    // screen: the masthead (where flag and anchor light fly) or most of a
    // 3 x 3 grid over the frame. A hull beside the slim Lighthouse tower
    // keeps its flag, plate and night lamps.
    //
    // The verdict is cached per frame on everything it reads; the occluder
    // list is a pooled array DrawablePass refills in place, so its
    // `behindOccludingPropsVersion` (bumped on every write) is part of the
    // stamp. Each fresh verdict also gates the hull's native record
    // emission (_gateHullEmissive), so GPU and Canvas drop the same lamps.
    _marksHidden(item) {
        if (!item) return false;
        const props = Array.isArray(item.behindOccludingProps) && item.behindOccludingProps.length ? item.behindOccludingProps : null;
        const propsVersion = item.behindOccludingPropsVersion || 0;
        const behind = item.behindBuilding === true;
        const building = behind ? item.behindBuildingDrawable || null : null;
        const stamp = item._marksHiddenStamp;
        if (stamp && stamp.serial === this.frame.hullSerial && stamp.pose === item.pose
            && stamp.behind === behind && stamp.building === building && stamp.props === props
            && stamp.propsVersion === propsVersion) {
            return item.marksHidden === true;
        }
        let hidden = false;
        if (behind || props) {
            const hit = [];
            if (behind) hit.push(this._buildingMaskTest(building));
            if (props) for (const prop of props) hit.push(this._propMaskTest(prop));
            hidden = hit.some(test => this._poseCovered(item.pose, test));
        }
        item.marksHidden = hidden;
        item._marksHiddenStamp = { serial: this.frame.hullSerial, pose: item.pose, behind, building, props, propsVersion };
        this._gateHullEmissive(item, hidden);
        return hidden;
    }

    // Phase 2 — the native `harbor:hull:*` record's emissive gate follows
    // the verdict: 0 while the hull's marks hide (no uncovered stern lamp
    // on GPU while Canvas drops every lamp of the hull), the lamp strength
    // again once they show.
    _gateHullEmissive(item, hidden) {
        const lamps = item?.pose?.lamps;
        const records = item?.records;
        if (!lamps || !records?.length) return;
        const gate = hidden ? 0 : lamps.strength;
        for (const record of records) {
            if (record && record.emissiveSource !== undefined) record.emissiveGate = gate;
        }
    }

    // (x, y) → covered by the building's drawn pixels; `true` (covers all)
    // when no mask can be read, as a body behind a building drops its name.
    // That includes a mask still loading: SpriteRenderer.hitTest answers
    // false without one, which would fly the marks through the building.
    _buildingMaskTest(building) {
        const sprites = this.frame.sprites;
        if (!building?.entry?.id || typeof sprites?.hitTest !== 'function') return true;
        const id = building.entry.id;
        if (sprites.assets?.getMask?.(id) == null) return true;
        const [ax, ay] = sprites.assets?.getAnchor?.(id) || [0, 0];
        const dx = Math.round(building.wx - ax);
        const dy = Math.round(building.wy - ay);
        return (x, y) => sprites.hitTest(id, x, y, dx, dy);
    }

    // (x, y) → covered by an occluding prop's drawn pixels, or null when the
    // descriptor names no mask, sprite or box (it hides nothing).
    _propMaskTest(prop) {
        if (!prop || typeof prop !== 'object') return null;
        if (typeof prop.hitTest === 'function') return (x, y) => prop.hitTest(x, y) === true;
        if (typeof prop.getMask === 'function') {
            const alpha = prop.getMask();
            const w = Number(alpha?.w ?? alpha?.width);
            const h = Number(alpha?.h ?? alpha?.height);
            const ox = Number(alpha?.x ?? prop.x);
            const oy = Number(alpha?.y ?? prop.y);
            if (alpha?.mask && w > 0 && h > 0 && Number.isFinite(ox) && Number.isFinite(oy)) {
                const rx = Math.round(ox);
                const ry = Math.round(oy);
                const mask = alpha.mask;
                return (x, y) => {
                    const lx = Math.floor(x) - rx;
                    const ly = Math.floor(y) - ry;
                    if (lx < 0 || lx >= w || ly < 0 || ly >= h) return false;
                    return mask[ly * w + lx] > 0;
                };
            }
        }
        const id = prop.id || prop.entry?.id || prop.spriteId || null;
        const sprites = this.frame.sprites;
        if (id && typeof sprites?.hitTest === 'function' && Number.isFinite(Number(prop.wx)) && Number.isFinite(Number(prop.wy))
            && sprites.assets?.getMask?.(id) != null) {
            const [ax, ay] = sprites.assets?.getAnchor?.(id) || [0, 0];
            const dx = Math.round(Number(prop.wx) - ax + (Number(prop.dx) || 0));
            const dy = Math.round(Number(prop.wy) - ay + (Number(prop.dy) || 0));
            return (x, y) => sprites.hitTest(id, x, y, dx, dy);
        }
        const b = prop.bounds;
        if (b && [b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)) {
            return (x, y) => x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1;
        }
        if (Number.isFinite(prop.x) && Number.isFinite(prop.y) && prop.width > 0 && prop.height > 0) {
            const x0 = prop.x;
            const y0 = prop.y;
            const x1 = x0 + prop.width;
            const y1 = y0 + prop.height;
            return (x, y) => x >= x0 && x < x1 && y >= y0 && y < y1;
        }
        return null;
    }

    // Whether a mask test covers a hull pose's masthead or 5 of 9 grid
    // points over its frame.
    _poseCovered(pose, test) {
        if (test === true) return true;
        if (typeof test !== 'function') return false;
        if (!pose?.strip) return true;
        const mast = hullMasthead(pose);
        if (test(mast.x, mast.y)) return true;
        const g = hullGeometry(pose);
        let covered = 0;
        for (let j = 1; j <= 3; j++) {
            for (let i = 1; i <= 3; i++) {
                if (test(g.x + g.width * i / 4, g.y + g.height * j / 4)) covered++;
            }
        }
        return covered >= 5;
    }
}
