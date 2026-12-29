import { clamp01 } from '../../../domain/utils/ColorMath.js';
import { WORLD_BODY_FONT_11 } from '../../../config/theme.js';
import { measureLabelText } from '../WorldLabelKit.js';
import { getBuildingEffectAnchor, getBuildingAssayProfile } from '../BuildingVisualRegistry.js';
import { ART_RAMPS } from '../../../config/artPalette.js';
import { dottedCurve, fillConvex, gradeTone, pixelLine, ringDots, snap } from '../EffectStamps.js';

const MINE_CARGO_CRYSTAL_COLORS = ['#bfe9ff', '#8fd0f4', '#e6f8ff'];

const MINE_CARGO_ORE_COLORS = ['#5c554b', '#3f3a33', '#7e6a50'];

// The ore-cart track, from the tunnel threshold (`railA`) out to the last
// sleeper (`railB`); the ritual cart rolls along it in that direction.
export function mineRailSpan(localPoint) {
    const railA = localPoint(...getBuildingEffectAnchor('mine', 'railFrom', [102, 181]));
    const railB = localPoint(...getBuildingEffectAnchor('mine', 'railTo', [158, 172]));
    const rdx = railB.x - railA.x;
    const rdy = railB.y - railA.y;
    const railLen = Math.hypot(rdx, rdy) || 1;
    const ux = rdx / railLen;
    const uy = rdy / railLen;
    return { railA, railB, railLen, ux, uy, nx: -uy, ny: ux };
}

export function mineCargoMix(cargo) {
    if (!cargo || !Number.isFinite(Number(cargo.ratio))) {
        return { ratio: 0, bucket: 0, crystalSlots: 0 };
    }
    const ratio = clamp01(cargo.ratio);
    const bucket = Math.round(ratio * 8) / 8;
    return { ratio, bucket, crystalSlots: Math.round(6 * bucket) };
}

function drawMineCargoHeap(sprite, ctx, x, y, cargo, alpha = 1) {
    const mix = sprite._mineCargoMix(cargo);
    const lightGrade = sprite._overlayLightGrade?.();
    const tone = (hex) => (lightGrade ? gradeTone(hex, lightGrade) : hex);
    const ink = tone('#060402');
    // Nested on the upper ore bed of prop.oreCart (anchor [24, 36]; top ore
    // pile spans dy = -30..-20, keeping the wrought-iron body intact).
    const slots = [
        [-7, -22], [0, -21], [7, -22],
        [-4, -26], [3, -26], [0, -29],
    ];
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = alpha;
    for (let i = 0; i < slots.length; i++) {
        const px = Math.round(x + slots[i][0]);
        const py = Math.round(y + slots[i][1]);
        const crystal = i < mix.crystalSlots;
        const palette = crystal ? MINE_CARGO_CRYSTAL_COLORS : MINE_CARGO_ORE_COLORS;
        if (crystal) {
            ctx.fillStyle = ink;
            ctx.fillRect(px - 1, py - 3, 3, 6);
            ctx.fillRect(px - 2, py - 2, 5, 4);
            ctx.fillStyle = tone('#487f9c');
            ctx.fillRect(px - 1, py - 1, 3, 3);
            ctx.fillStyle = tone(palette[i % palette.length]);
            ctx.fillRect(px - 1, py - 2, 2, 3);
            ctx.fillStyle = tone('#e6f8ff');
            ctx.fillRect(px, py - 2, 1, 1);
        } else {
            ctx.fillStyle = ink;
            ctx.fillRect(px - 3, py - 2, 6, 4);
            ctx.fillStyle = tone('#2d2924');
            ctx.fillRect(px - 2, py - 1, 4, 2);
            ctx.fillStyle = tone(palette[i % palette.length]);
            ctx.fillRect(px - 2, py - 1, 3, 1);
            ctx.fillStyle = tone('#7e6a50');
            ctx.fillRect(px - 1, py - 1, 1, 1);
        }
    }
    ctx.globalCompositeOperation = 'source-over';
}

// Head, blade heel and tip offsets at each held pose, from windup to recoil.
const PICK_POSES = [
    [-17, -12, -24, -5, -8, -19],
    [-10, -18, -20, -14, 1, -21],
    [-3, -21, -13, -22, 9, -18],
    [-11, -18, -21, -14, 0, -21],
    [-19, -9, -24, 0, -12, -19],
    [-21, 3, -21, 13, -17, -8],
    [-20, -4, -24, 6, -15, -14],
];

export function drawMineRitual(ctx, mouth, rail, ritual) {
    if (!ritual) {
        if (!this.partGates?.isOpen?.('work.mine')) return;
        // Occupied Mine daytime cue: park a loaded ore cart on the outer rail
        // while `work.mine` is open (no sine bob; static while working).
        const cartX = Math.round(rail.railA.x + rail.ux * rail.railLen * 0.78);
        const cartY = Math.round(rail.railA.y + rail.uy * rail.railLen * 0.78);
        const lightGrade = this._overlayLightGrade();
        const tone = (hex) => gradeTone(hex, lightGrade);
        ctx.save();
        ctx.globalAlpha = 1;
        if (this.assets?.get?.('prop.oreCart')) {
            this.sprites.drawSprite(ctx, 'prop.oreCart', cartX, cartY);
        } else {
            ctx.fillStyle = tone('#2f2119');
            ctx.fillRect(cartX - 15, cartY - 10, 30, 14);
            ctx.fillStyle = tone('#5a3927');
            ctx.fillRect(cartX - 14, cartY - 9, 28, 12);
        }
        // Stepped pixel ore and crystal chunks nested atop the cart's ore bed.
        const chunks = [
            [-6, -24, 4, 2, MINE_CARGO_ORE_COLORS[0]],
            [-1, -26, 3, 3, MINE_CARGO_CRYSTAL_COLORS[1]],
            [4, -24, 4, 2, MINE_CARGO_ORE_COLORS[2]],
            [0, -29, 3, 2, MINE_CARGO_CRYSTAL_COLORS[0]],
        ];
        for (const [dx, dy, w, h, color] of chunks) {
            ctx.fillStyle = tone('#060402');
            ctx.fillRect(cartX + dx - 1, cartY + dy - 1, w + 2, h + 2);
            ctx.fillStyle = tone(color);
            ctx.fillRect(cartX + dx, cartY + dy, w, h);
        }
        ctx.restore();
        return;
    }
    const progress = this._ritualProgress(ritual);
    const fade = this._ritualFade(ritual);
    const motion = ritual.motionEnabled !== false && this.motionScale !== 0;
    const pose = motion ? Math.floor(clamp01(progress / 0.62) * (PICK_POSES.length + 1)) : 1;
    const [hx, hy, ax, ay, bx, by] = PICK_POSES[pose] || PICK_POSES[0];
    const x = snap(mouth.x) - 4;
    const y = snap(mouth.y) + 2;
    const grade = this._overlayLightGrade();
    const tone = hex => gradeTone(hex, grade);
    ctx.save();
    ctx.globalAlpha = fade;
    // Inset the lit strokes inside a one-pixel ink silhouette.
    const stroke = (x1, y1, x2, y2, color) => {
        ctx.fillStyle = tone(ART_RAMPS.ashlar[0]);
        for (let dx = -1; dx <= 1; dx++) pixelLine(ctx, x1 + dx, y1 - 1, x2 + dx, y2 - 1, 3);
        ctx.fillStyle = tone(color);
        pixelLine(ctx, x1, y1, x2, y2);
    };
    stroke(x - Math.round(hx / 4), y - Math.round(hy / 4), x + hx, y + hy, ART_RAMPS.timber[3]);
    stroke(x + ax, y + ay, x + bx, y + by, ART_RAMPS.ashlar[8]);
    ctx.restore();

    const rollProgress = motion ? 1 - Math.pow(1 - clamp01(progress), 3) : 0.6;
    const cartX = snap(rail.railA.x + rail.ux * rail.railLen * rollProgress);
    const cartY = snap(rail.railA.y + rail.uy * rail.railLen * rollProgress);
    ctx.save();
    ctx.globalAlpha = fade;
    if (this.assets?.get?.('prop.oreCart')) {
        this.sprites.drawSprite(ctx, 'prop.oreCart', cartX, cartY);
    } else {
        ctx.fillStyle = tone(ART_RAMPS.timber[0]);
        ctx.fillRect(cartX - 15, cartY - 10, 30, 14);
        ctx.fillStyle = tone(ART_RAMPS.timber[2]);
        ctx.fillRect(cartX - 14, cartY - 9, 28, 12);
    }
    if (ritual.cargo && (ritual.motionEnabled === false || this._zoom >= 1)) {
        drawMineCargoHeap(this, ctx, cartX, cartY, ritual.cargo, fade);
    }
    ctx.restore();

    const oreProgress = !motion ? 0.5 : clamp01((progress - 0.18) / 0.58);
    if (oreProgress > 0 && oreProgress < 1) {
        const mix = this._mineCargoMix(ritual.cargo);
        const shardCount = ritual.cargo ? 2 : 1;
        for (let i = 0; i < shardCount; i++) {
            const shardProgress = Math.round(clamp01(oreProgress - i * 0.08) * 16) / 16;
            // Ore arcs out of the tunnel and lands where the cart stops.
            const ox = mouth.x + (rail.railB.x - mouth.x) * shardProgress;
            const oy = mouth.y + (rail.railB.y - 12 - mouth.y) * shardProgress
                - 4 * shardProgress * (1 - shardProgress) * (28 - i * 5);
            const crystal = ritual.cargo && i < Math.round(2 * mix.bucket);
            ctx.save();
            ctx.globalAlpha = fade;
            const px = snap(ox);
            const py = snap(oy);
            ctx.fillStyle = tone(ART_RAMPS.ashlar[0]);
            fillConvex(ctx, [[px - 6, py], [px + 1, py - 6], [px + 8, py - 1], [px + 3, py + 6]]);
            ctx.fillStyle = tone(crystal
                ? MINE_CARGO_CRYSTAL_COLORS[i % MINE_CARGO_CRYSTAL_COLORS.length]
                : (ritual.cargo ? MINE_CARGO_ORE_COLORS[i % MINE_CARGO_ORE_COLORS.length] : this._mineSeamColor()));
            fillConvex(ctx, [[px - 4, py], [px + 1, py - 4], [px + 6, py - 1], [px + 3, py + 4]]);
            ctx.restore();
        }
    }
    if (ritual.label) this._drawRitualLabel(ctx, mouth.x, mouth.y - 40, ritual.label, this._mineSeamColor(), fade, 'mine');
    // No percentage on the Mine (4.3): the cart's crystal/ore mix carries
    // the class split and the selected bench carries the exact counts.
}

// 4.3 — the assay bench. Two shallow trays retain the last 60 s of
// observed fresh-input ore and cache-read crystal, an assay rack states
// provenance one coin stamp at a time (solid = provider, hollow = estimate,
// half-filled = mixed), and the ledger carries exact counts. A class the
// provider does not report reads `unknown`; nothing here is a percentage.
// S5 — an empty tray or rack is not drawn (the ledger already says `0`);
// furniture gives way to T1 plates and bodies; the ledger rows stack on
// one column with no overlap, inside the visible canvas, and step off any
// plate or body.
export function drawMineAssayBench(ctx, localPoint) {
    const profile = getBuildingAssayProfile('mine');
    const assay = this._mineAssay;
    if (!profile || !assay) return;
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    for (const tray of profile.trays) {
        const at = localPoint(tray.at[0], tray.at[1]);
        const value = tray.kind === 'cacheRead' ? assay.tokens.cacheRead : assay.tokens.input;
        if (value !== null && value !== undefined && !(value > 0)) continue;
        const w = Math.max(10, Math.round(tray.w || 26));
        const h = Math.max(6, Math.round(tray.h || 10));
        if (this._rectHitsSignalOrBody({ x: at.x, y: at.y, w, h })) continue;
        drawAssayTray(this, ctx, at, tray, value);
    }
    const rackAt = localPoint(profile.rack.at[0], profile.rack.at[1]);
    const stamps = Array.isArray(assay.cost?.stamps) ? assay.cost.stamps.length : 0;
    const rackRect = {
        x: rackAt.x,
        y: rackAt.y,
        w: Math.max(12, Math.round(profile.rack.w || 30)),
        h: Math.max(8, Math.round(profile.rack.h || 12)),
    };
    if ((stamps > 0 || assay.cost?.stampOverflow > 0) && !this._rectHitsSignalOrBody(rackRect)) {
        this._drawAssayRack(ctx, rackAt, profile.rack, assay.cost);
    }
    const rows = [];
    if (Array.isArray(profile.countAt)) {
        rows.push({ text: assay.tokens.label, color: MINE_CARGO_CRYSTAL_COLORS[0] });
    }
    if (Array.isArray(profile.costAt)) {
        const note = assay.cost.note ? ` · ${assay.cost.note}` : '';
        rows.push({ text: `${assay.cost.label}${note}`, color: assay.cost.coverage === 'ok' ? '#f6d384' : '#c9c2b4' });
    }
    const anchor = profile.countAt || profile.costAt;
    if (rows.length && anchor && this._chitsVisible('mine')) {
        drawAssayLedger(this, ctx, localPoint(anchor[0], anchor[1]), rows);
    }
    ctx.restore();
}

// The assay ledger: one centred column of instrument plates, 17 screen px
// apart (16 px plate + 1 px gap), placed at the first candidate slot that
// is inside the canvas and clear of T1 plates and bodies.
function drawAssayLedger(sprite, ctx, at, rows) {
    const zoom = sprite._zoom > 0 ? sprite._zoom : 1;
    const pitch = 17;
    ctx.save();
    ctx.font = WORLD_BODY_FONT_11;
    let width = 0;
    for (const row of rows) width = Math.max(width, measureLabelText(ctx, String(row.text || '')) + 10);
    ctx.restore();
    const height = rows.length * pitch;
    const view = sprite._plaqueWorldViewport(ctx, 1 / zoom);
    const blockAt = (dx, dy) => ({
        x: at.x + (dx - width / 2) / zoom,
        y: at.y + (dy - 8) / zoom,
        w: width / zoom,
        h: height / zoom,
    });
    const inView = rect => !view || (rect.x >= view.left && rect.y >= view.top
        && rect.x + rect.w <= view.right && rect.y + rect.h <= view.bottom);
    const candidates = [[0, 0], [0, 24], [0, -height - 8], [width / 2 + 24, 0], [-width / 2 - 24, 0], [0, 48], [0, -height - 32]];
    let chosen = null;
    for (const [dx, dy] of candidates) {
        const rect = blockAt(dx, dy);
        if (inView(rect) && !sprite._rectHitsSignalOrBody(rect)) {
            chosen = rect;
            break;
        }
    }
    if (!chosen) {
        // Nowhere clear: keep the home slot, clamped into view; any row
        // that would still cover a T1 plate is dropped by the plate itself.
        chosen = blockAt(0, 0);
        if (view) {
            chosen.x = Math.min(Math.max(chosen.x, view.left), view.right - chosen.w);
            chosen.y = Math.min(Math.max(chosen.y, view.top), view.bottom - chosen.h);
        }
    }
    const centerX = chosen.x + chosen.w / 2;
    rows.forEach((row, index) => {
        sprite._drawInstrumentPlate(ctx, centerX, chosen.y + (8 + index * pitch) / zoom, row.text, {
            color: row.color,
            type: 'mine',
        });
    });
}

// Quantized fill only: six nugget slots on a documented log ladder, so a
// tray reads as more or less at a glance while the exact number stays on
// the slate. `null` is an explicitly unknown class, not an empty tray.
function drawAssayTray(sprite, ctx, at, tray, value) {
    const w = Math.max(10, Math.round(tray.w || 26));
    const h = Math.max(6, Math.round(tray.h || 10));
    const left = Math.round(at.x);
    const top = Math.round(at.y);
    ctx.fillStyle = 'rgba(36, 28, 20, 0.92)';
    ctx.fillRect(left, top, w, h);
    ctx.fillStyle = 'rgba(126, 106, 80, 0.9)';
    ctx.fillRect(left, top, w, 1);
    ctx.fillRect(left, top + h - 1, w, 1);
    ctx.fillRect(left, top, 1, h);
    ctx.fillRect(left + w - 1, top, 1, h);
    if (value === null || value === undefined) {
        sprite._drawInstrumentPlate(ctx, left + w / 2, top + h / 2, 'unknown', { color: '#c6beb2', type: 'mine' });
        return;
    }
    const nuggets = value <= 0 ? 0 : Math.max(1, Math.min(6, 1 + Math.floor(Math.log2(value / 100))));
    const crystal = tray.kind === 'cacheRead';
    const palette = crystal ? MINE_CARGO_CRYSTAL_COLORS : MINE_CARGO_ORE_COLORS;
    for (let index = 0; index < nuggets; index++) {
        const col = index % 3;
        const row = index < 3 ? 0 : 1;
        const x = left + 5 + col * 8;
        const y = top + h - 3 - row * 4;
        ctx.fillStyle = palette[index % palette.length];
        if (crystal) {
            fillConvex(ctx, [[x, y - 3], [x + 3, y], [x, y + 2], [x - 3, y]]);
        } else {
            ctx.fillRect(x - 3, y - 2, 6, 4);
        }
    }
}

// One coin stamp per covered session. The measured window on the slate gives the amount.
export function drawAssayRack(ctx, at, rack, cost) {
    const w = Math.max(12, Math.round(rack.w || 30));
    const h = Math.max(8, Math.round(rack.h || 12));
    const left = Math.round(at.x);
    const top = Math.round(at.y);
    ctx.fillStyle = 'rgba(30, 24, 18, 0.9)';
    ctx.fillRect(left, top, w, h);
    ctx.fillStyle = 'rgba(126, 106, 80, 0.85)';
    ctx.fillRect(left, top + h - 1, w, 1);
    const stamps = Array.isArray(cost?.stamps) ? cost.stamps : [];
    stamps.forEach((source, index) => {
        const cx = left + 4 + index * 5;
        const cy = top + Math.round(h / 2);
        ctx.fillStyle = source === 'provider' ? '#f6d384' : 'rgba(246, 211, 132, 0.42)';
        if (source === 'provider') {
            ctx.fillRect(cx - 2, cy - 2, 4, 4);
        } else {
            ctx.fillRect(cx - 2, cy - 2, 4, 1);
            ctx.fillRect(cx - 2, cy + 1, 4, 1);
            ctx.fillRect(cx - 2, cy - 1, 1, 2);
            ctx.fillRect(cx + 1, cy - 1, 1, 2);
            if (source === 'mixed') {
                ctx.fillStyle = '#f6d384';
                ctx.fillRect(cx - 2, cy - 2, 2, 4);
            }
        }
    });
    if (cost?.stampOverflow > 0) {
        this._drawInstrumentPlate(ctx, left + 4 + stamps.length * 5, top + h / 2, `+${cost.stampOverflow}`, {
            align: 'left',
            type: 'mine',
        });
    }
}

export function drawPortalRitual(ctx, gate, ritual) {
    const portalWorking = Boolean(this.partGates?.isOpen?.('work.portal'));
    if (!ritual && !portalWorking) return;
    const fade = ritual ? this._ritualFade(ritual) : 1;
    const action = ritual?.action || 'portal';
    const progress = ritual
        ? (ritual.motionEnabled === false ? 1 : this._ritualProgress(ritual))
        : (this.motionScale > 0 ? ((this._partClockMs() % 1280) / 1280) : 0.5);
    // Distinguish browser-preview vs Playwright-active by re-classifying
    // the ritual's source tool. `action === 'summon'` (and other lifecycle
    // actions) keep the full-stack rings unchanged.
    const reason = ritual && action === 'portal' ? this._portalReasonFor(ritual) : null;
    const color = action === 'dismiss'
        ? '#f08a8a'
        : action === 'familiar-wait'
            ? '#f2d36b'
            : action === 'familiar-return'
                ? '#bda7ff'
                : reason === 'portal-preview'
                    ? '#7dd3ff'
                    : '#8feaff';

    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = fade;
    // Ceremony rings as snapped dots that step outward (inward on dismiss)
    // in four frames; reduced motion holds mid-ring.
    const reduced = ritual ? ritual.motionEnabled === false : !(this.motionScale > 0);
    const ringPhase = reduced ? 0.5 : Math.min(1, Math.floor(progress * 4) / 3);
    // portal-preview = single inner ring (cool blue); other states keep the
    // 3-ring stack so summon/dismiss/familiar/active read as full ceremony.
    const ringCount = reason === 'portal-preview' ? 1 : 3;
    for (let i = 0; i < ringCount; i++) {
        const offset = action === 'dismiss' ? (1 - ringPhase) * 13 : ringPhase * 12;
        ringDots(ctx, gate.x, gate.y + 2, Math.round(23 + i * 8 + offset), {
            count: 12 + i * 2,
            dot: 1,
            color,
            phase: i * 0.7,
        });
    }

    if (!ritual) {
        ctx.restore();
        return;
    }

    const targetSprite = this._targetSpriteForRitual(ritual);
    if (targetSprite && action !== 'summon') {
        const target = { x: targetSprite.x, y: targetSprite.y - 42 };
        const control = {
            x: (gate.x + target.x) / 2,
            y: Math.min(gate.y, target.y) - 46,
        };
        const travel = action === 'dismiss' || action === 'familiar-return'
            ? 1 - progress
            : progress;
        const inv = 1 - travel;
        const pulseX = inv * inv * gate.x + 2 * inv * travel * control.x + travel * travel * target.x;
        const pulseY = inv * inv * gate.y + 2 * inv * travel * control.y + travel * travel * target.y;
        ctx.globalAlpha = fade * 0.5;
        dottedCurve(ctx, gate.x, gate.y, control.x, control.y, target.x, target.y, { step: 5, color });
        ctx.globalAlpha = fade;
        ctx.fillStyle = color;
        ctx.fillRect(snap(pulseX) - 1, snap(pulseY) - 2, 3, 5);
        ctx.fillRect(snap(pulseX) - 2, snap(pulseY) - 1, 5, 3);
    }

    ctx.globalCompositeOperation = 'source-over';
    // Procedural 16x12 floating screen for portal-active. Drawn before the
    // label so the parchment tag sits above it.
    if (reason === 'portal-active') {
        drawPortalActiveScreen(this, ctx, gate, fade);
    }
    ctx.globalAlpha = fade;
    this._drawInstrumentPlate(ctx, gate.x, gate.y - 46, this._portalRitualLabel(ritual), {
        color: '#d9fbff',
        border: color,
        type: 'portal',
    });
    ctx.restore();
}

// Canvas-drawn 16x12 rounded screen hovering above the gate.
// Scanline drift uses `frame` so it pauses under reduced motion. No PixelLab.
function drawPortalActiveScreen(sprite, ctx, gate, fade) {
    const w = 16;
    const h = 12;
    const x = Math.round(gate.x - w / 2);
    const y = Math.round(gate.y - 34);
    ctx.save();
    ctx.globalAlpha = fade * 0.9;
    // A 1-texel cyan bezel around the dark screen, corners notched.
    ctx.fillStyle = '#8feaff';
    ctx.fillRect(x + 1, y, w - 2, h);
    ctx.fillRect(x, y + 1, w, h - 2);
    ctx.fillStyle = '#121c2a';
    ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
    // Faint scanline that drifts top-to-bottom; static at row 5 when motion is off.
    const drift = sprite.motionScale ? Math.floor((sprite.frame * 0.18) % (h - 2)) : 5;
    ctx.globalAlpha = fade * 0.45;
    ctx.fillStyle = '#bff2ff';
    ctx.fillRect(x + 1, y + 1 + drift, w - 2, 1);
    ctx.restore();
}
