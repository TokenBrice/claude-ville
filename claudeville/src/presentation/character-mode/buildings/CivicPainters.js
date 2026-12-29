import { clamp01 } from '../../../domain/utils/ColorMath.js';
import {
    WORLD_BODY_FONT_11,
    WORLD_BODY_FONT_22,
    WORLD_DISPLAY_FONT_8,
    WORLD_DISPLAY_FONT_16,
} from '../../../config/theme.js';
import { fitLabelText, measureLabelText, snapScreenOrigin } from '../WorldLabelKit.js';
import { getBuildingEffectAnchor } from '../BuildingVisualRegistry.js';
import { ART_RAMPS } from '../../../config/artPalette.js';
import { pennantFrame, pennantWind } from '../PixelPennant.js';
import { fillConvex, gradeTone, pixelLine, snap } from '../EffectStamps.js';
import { postcardFrame } from '../Postcard.js';

export const MAX_TASKBOARD_PAPERS = 4;

const TASKBOARD_PHASE_MARKERS = Object.freeze(['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII']);

// 4.5 — the re-authored board's slate, measured on base.png: `x`/`y` is the
// top-left texel of the leftmost slate column, `w`/`h` the flat chalk area,
// and `shear` the whole-pixel drop per column of the 2:1 plane (the slate
// descends to the right, facing the lower-left entrance).
export const TASKBOARD_SLATE = Object.freeze({ x: 82, y: 59, w: 86, h: 57, shear: 0.5 });

export function taskboardPhaseMarker(index) {
    return TASKBOARD_PHASE_MARKERS[index] || String(index + 1);
}

export function drawTaskboardBoard(ctx, localPoint) {
    const board = this._taskboardBoard();
    const view = board?.fleet
        ? this._taskboardFleetView(board.fleet)
        : this._taskboardViewFor(board?.agent || null, 3);
    if (!view) return false;
    const zoom = this._restZoom || (this._zoom > 0 ? this._zoom : 1);
    // XP-5 — a postcard frame shows the slate wiped (its own cache key):
    // the chalk names tasks and agents.
    if (postcardFrame()) this._drawOnTaskboardSlate(ctx, localPoint, 'board|postcard', () => {}, { stepped: true });
    else this._drawOnTaskboardSlate(ctx, localPoint, view, (slateCtx, slateTopLeft) => (
        this._paintTaskboardChalk(slateCtx, slateTopLeft, view, zoom)
    ), { stepped: true });
    return true;
}

// The chalk layout in flat slate space, written onto the angled board.
// Chalk is type on the C5 grid (5.4): the frame cancels camera zoom so the
// header is 8 px Press Start 2P and the rows 11 px Departure Mono at every
// zoom. S11 — every glyph stays upright and whole on the pixel grid: a
// line follows the slate's slope by stepping each glyph (and each rule
// segment) down by whole screen pixels, never by shearing glyph pixels.
// A row on the 2:1 slope falls several pitches across the slate, so rows
// sit on a wide pitch (18 px; 30 px for the doubled z3 type) with a faint ruled line
// in the gap beneath each: the eye follows one row's rule, never a
// neighbour's glyphs. The slate's size in screen pixels decides how many
// rows fit; rows that do not fit fold into one exact `+N more` line of
// their own, never a bare ellipsis.
export function paintTaskboardChalk(ctx, slateTopLeft, view, zoom, fillGlyph) {
    const chalk = 'rgba(231, 234, 216, 0.94)';
    const dimChalk = 'rgba(211, 218, 201, 0.5)';
    const accent = '#8bd7ff';
    const unit = zoom > 0 ? zoom : 1;
    const shear = TASKBOARD_SLATE.shear;
    const inset = 3;
    const k = unit >= 3 ? 2 : 1;
    const lineHeight = k === 2 ? 30 : 18;
    const ruleColor = 'rgba(211, 218, 201, 0.16)';
    const drop = x => Math.round(x * shear);
    // One upright glyph at a time, each dropped to the slope at its left edge.
    const steppedText = (text, x, baseline, strike = null) => {
        let cursor = x;
        for (const glyph of String(text)) {
            const advance = measureLabelText(ctx, glyph);
            const y = baseline + drop(cursor);
            fillGlyph(glyph, cursor, y);
            if (strike && glyph.trim()) {
                const fill = ctx.fillStyle;
                ctx.fillStyle = strike;
                ctx.fillRect(cursor, y - 4 * k, Math.ceil(advance), k);
                ctx.fillStyle = fill;
            }
            cursor += advance;
        }
    };
    // A horizontal slate rule, stepped down the slope one whole pixel at a time.
    const steppedRule = (x, y, width, thickness) => {
        const step = Math.max(1, Math.round(1 / Math.max(0.01, shear)));
        for (let px = 0; px < width; px += step) {
            ctx.fillRect(x + px, y + drop(x + px), Math.min(step, width - px), thickness);
        }
    };
    ctx.save();
    ctx.translate(slateTopLeft.x, slateTopLeft.y);
    ctx.scale(1 / unit, 1 / unit);
    snapScreenOrigin(ctx);
    // Chalk never leaves the slate: clip to the art's 2:1 slate quad
    // (measured on building.taskboard/base.png: x82–167, top y59 at the
    // left stile, falling one pixel per two across).
    const slateW = Math.floor(TASKBOARD_SLATE.w * unit);
    const slateH = Math.floor(TASKBOARD_SLATE.h * unit);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(slateW, drop(slateW));
    ctx.lineTo(slateW, drop(slateW) + slateH);
    ctx.lineTo(0, slateH);
    ctx.closePath();
    ctx.clip();
    // The top inset clears the slope under a glyph's width, so upright
    // header glyphs stay whole below the slate's falling top edge.
    const inner = {
        x: inset,
        y: inset + 2 * k,
        w: slateW - inset * 2,
        h: slateH - inset * 2 - 2 * k,
    };
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.font = k === 2 ? WORLD_DISPLAY_FONT_16 : WORLD_DISPLAY_FONT_8;
    ctx.fillStyle = chalk;
    // A line that ends in an exact count (` · 3/24`) shortens its words,
    // never the count.
    const fitKeepingCount = (text, maxWidth) => {
        if (measureLabelText(ctx, text) <= maxWidth) return text;
        const cut = text.lastIndexOf(' · ');
        if (cut < 0) return fitLabelText(ctx, text, maxWidth);
        const tail = text.slice(cut);
        const room = maxWidth - measureLabelText(ctx, tail);
        if (room < measureLabelText(ctx, 'Ab…')) return fitLabelText(ctx, text.slice(cut + 3), maxWidth);
        return fitLabelText(ctx, text.slice(0, cut), room).replace(/\s+…$/, '…') + tail;
    };
    steppedText(fitKeepingCount(view.header, inner.w), inner.x, inner.y + 8 * k);
    ctx.fillStyle = 'rgba(139, 215, 255, 0.42)';
    steppedRule(inner.x, inner.y + 10 * k, inner.w, k);
    const contentTop = inner.y + 13 * k;
    const capacity = Math.max(0, Math.floor((inner.h - 13 * k) / lineHeight));
    const requestedRows = view.layout.rows;
    let rows = requestedRows;
    if (requestedRows.length > capacity) {
        const kept = capacity > 0 ? requestedRows.slice(0, capacity - 1) : [];
        const hidden = requestedRows.slice(kept.length);
        let items = 0;
        let phases = 0;
        for (const row of hidden) {
            if (row.kind === 'item') items += 1;
            else if (row.kind === 'phase') phases += 1;
            else if (row.kind === 'plan') items += 1;
            else if (row.kind === 'more') items += Number(row.count) || 0;
        }
        const parts = [];
        if (items > 0) parts.push(`+${items} more`);
        if (phases > 0) parts.push(`+${phases} phase${phases === 1 ? '' : 's'}`);
        // When both counts do not fit one row, the row still states an
        // exact number: every hidden row, items and phases together.
        rows = capacity > 0 ? [...kept, { kind: 'more', text: parts.join(' · '), compact: `+${items + phases} more` }] : [];
    }
    ctx.font = k === 2 ? WORLD_BODY_FONT_22 : WORLD_BODY_FONT_11;
    let phaseIndex = 0;
    rows.forEach((row, index) => {
        const itemIndent = row.kind === 'item' || row.kind === 'more' ? 6 : 0;
        const x = inner.x + itemIndent;
        const baseline = contentTop + 9 * k + index * lineHeight;
        let rowText = row.kind === 'phase'
            ? `${taskboardPhaseMarker(phaseIndex++)}. ${row.text} · ${row.done}/${row.total}`
            : row.kind === 'plan'
                ? `${row.text} · ${row.done}/${row.total}`
                : row.text;
        if (row.compact && measureLabelText(ctx, rowText) > inner.w - itemIndent) rowText = row.compact;
        const text = row.kind === 'phase' || row.kind === 'plan'
            ? fitKeepingCount(rowText, inner.w - itemIndent)
            : fitLabelText(ctx, rowText, inner.w - itemIndent);
        if ((row.kind === 'phase' && row.active) || row.status === 'in_progress') {
            ctx.fillStyle = accent;
            const markX = x - (itemIndent ? 5 : 3);
            ctx.fillRect(markX, baseline - 6 * k + drop(markX), 2, 4 * k);
        }
        ctx.fillStyle = row.status === 'completed'
            ? dimChalk
            : row.status === 'in_progress'
                ? accent
                : chalk;
        steppedText(text, x, baseline, row.status === 'completed' ? dimChalk : null);
        ctx.fillStyle = ruleColor;
        steppedRule(inner.x, baseline + 3 * k + 1, inner.w, k);
    });
    ctx.restore();
}

// A completed sheet lifts at the loose edge, then settles under its pin.
const PAPER_LIFT = [0, 2, 3, 2, 0, -1, 0, 1];

export function drawTaskboardRitual(ctx, localPoint) {
    const papers = this._taskboardPapers
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-MAX_TASKBOARD_PAPERS);
    if (!papers.length) return;
    const now = Date.now();
    const pinned = papers.map((paper) => {
        const completed = paper.status === 'completed';
        const completeAge = completed ? Math.max(0, now - paper.completedAt) : 0;
        const flutter = completed && this.motionScale ? PAPER_LIFT[Math.floor(completeAge / 160)] || 0 : 0;
        return { paper, completed, flutter };
    });
    const signature = `papers|${pinned.map(({ paper, completed, flutter }) =>
        `${paper.slotSeed}:${completed ? 1 : 0}:${flutter}`).join(',')}${postcardFrame() ? '|postcard' : ''}`;
    this._drawOnTaskboardSlate(ctx, localPoint, signature, (slateCtx, origin) => {
        pinned.forEach(({ paper, completed, flutter }, index) => {
            const col = index % 2;
            const row = Math.floor(index / 2);
            const x = Math.round(origin.x) + 16 + col * 34;
            const y = Math.round(origin.y) + 6 + row * 22;
            slateCtx.save();
            slateCtx.globalAlpha = completed ? 0.88 : 1;
            const rim = completed ? ART_RAMPS.foliage[1] : ART_RAMPS.timber[1];
            slateCtx.fillStyle = rim;
            slateCtx.fillRect(x, y, 20, 15 - flutter);
            slateCtx.fillStyle = completed ? ART_RAMPS.sand[2] : ART_RAMPS.sand[4];
            slateCtx.fillRect(x + 1, y + 1, 18, 13 - flutter);
            if (flutter > 0) {
                slateCtx.fillStyle = ART_RAMPS.sand[1];
                slateCtx.fillRect(x + 1, y + 13 - flutter, 18, 1);
            }
            slateCtx.fillStyle = completed ? ART_RAMPS.foliage[2] : ART_RAMPS.clothCrimson[1];
            slateCtx.fillRect(x + 9, y - 2, 3, 4);
            slateCtx.fillStyle = rim;
            for (let i = 0; i < 3; i++) {
                slateCtx.fillRect(x + 4, y + 4 + i * 3 - Math.round(flutter * i / 2), 12, 1);
            }
            if (completed) {
                slateCtx.fillStyle = ART_RAMPS.foliage[2];
                pixelLine(slateCtx, x + 3, y + 7, x + 7, y + 10 - flutter, 2);
                pixelLine(slateCtx, x + 7, y + 10 - flutter, x + 16, y + 3, 2);
            }
            slateCtx.restore();
        });
    });
}

export function drawCommandRitual(ctx, localPoint) {
    const rituals = this._ritualsFor('command');
    const commandWorking = Boolean(this.partGates?.isOpen?.('work.command'));
    if (!rituals.length && !commandWorking) return;
    const keep = localPoint(...getBuildingEffectAnchor('command', 'keep', [174, 24]));
    const standard = localPoint(...getBuildingEffectAnchor('command', 'standard', [174, 4]));
    let standardAlpha = commandWorking ? 1 : 0;
    for (const ritual of rituals) {
        const fade = this._ritualFade(ritual);
        if (ritual.action === 'message') {
            drawCarrierBird(this, ctx, keep, ritual, fade);
            continue;
        }
        standardAlpha = Math.max(standardAlpha, fade);
    }
    if (standardAlpha > 0) {
        ctx.save();
        ctx.globalAlpha = standardAlpha;
        const sx = Math.round(standard.x);
        const sy = Math.round(standard.y);
        const wind = pennantWind(this.atmosphereState?.weather);
        const frame = pennantFrame(this._partClockMs(), wind, { motion: this.motionScale > 0 });
        const tipY = sy - 31 + [-2, 0, 2, 1][frame];
        const dir = wind < 0 ? -1 : 1;
        const grade = this._overlayLightGrade();
        ctx.fillStyle = gradeTone(ART_RAMPS.timber[0], grade);
        ctx.fillRect(sx - 1, sy - 39, 3, 36);
        ctx.fillStyle = gradeTone(ART_RAMPS.timber[3], grade);
        ctx.fillRect(sx, sy - 38, 1, 34);
        const hoist = sx + dir * 2;
        ctx.fillStyle = gradeTone(ART_RAMPS.timber[1], grade);
        fillConvex(ctx, [[hoist, sy - 39], [sx + dir * 30, tipY], [hoist, sy - 23]]);
        ctx.fillStyle = gradeTone(ART_RAMPS.trimGold[2], grade);
        fillConvex(ctx, [[hoist, sy - 38], [sx + dir * 26, tipY], [hoist, sy - 24]]);
        ctx.restore();
    }
}

function drawCarrierBird(sprite, ctx, source, ritual, fade) {
    const target = sprite._chatTargetForRitual(ritual) || { x: source.x + 52, y: source.y + 2 };
    const progress = ritual.motionEnabled === false ? 1 : clamp01(sprite._ritualProgress(ritual) / 0.72);
    const control = { x: (source.x + target.x) / 2, y: Math.min(source.y, target.y) - 70 };
    const inv = 1 - progress;
    const x = inv * inv * source.x + 2 * inv * progress * control.x + progress * progress * target.x;
    const y = inv * inv * (source.y - 24) + 2 * inv * progress * control.y + progress * progress * (target.y - 42);
    if (ritual.motionEnabled === false) {
        sprite._drawRitualLabel(ctx, source.x, source.y - 54, 'MSG', '#f2d36b', fade, ritual.building || 'command');
        return;
    }
    // A pixel gull-post: a 5×3 body with a dark rim and two stepped wings
    // that beat between two poses on the slow band.
    const bx = snap(x);
    const by = snap(y);
    const up = sprite.motionScale > 0 ? Math.floor(sprite._partClockMs() / 180) % 2 : 0;
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.fillStyle = '#45311c';
    ctx.fillRect(bx - 3, by - 2, 7, 5);
    ctx.fillStyle = '#f1ead0';
    ctx.fillRect(bx - 2, by - 1, 5, 3);
    ctx.fillStyle = '#f2d36b';
    for (let i = 1; i <= 4; i++) {
        const lift = up ? Math.min(i, 3) : Math.max(0, 2 - i);
        ctx.fillRect(bx - 3 - i * 2, by - 1 - lift, 2, 1);
        ctx.fillRect(bx + 2 + i * 2, by - 1 - lift, 2, 1);
    }
    ctx.restore();
}

// 4.6 — the slate between shifts: the authored rack with nothing pinned to
// it, instead of the last run's papers left hanging as phantom work.
export function drawTaskboardEmptyRack(ctx, localPoint) {
    this._drawOnTaskboardSlate(ctx, localPoint, 'empty-rack', (slateCtx, origin) => {
        const { w, h } = TASKBOARD_SLATE;
        const railY = origin.y + Math.round(h * 0.34);
        slateCtx.save();
        slateCtx.globalCompositeOperation = 'source-over';
        slateCtx.fillStyle = 'rgba(24, 28, 26, 0.55)';
        slateCtx.fillRect(origin.x + 4, origin.y + 4, w - 8, h - 8);
        slateCtx.fillStyle = 'rgba(120, 104, 74, 0.85)';
        slateCtx.fillRect(origin.x + 8, railY, w - 16, 1);
        slateCtx.fillStyle = 'rgba(196, 178, 132, 0.9)';
        for (let i = 0; i < 3; i++) {
            const x = origin.x + 14 + i * Math.round((w - 28) / 2);
            slateCtx.fillRect(x, railY - 2, 2, 3);
        }
        slateCtx.restore();
    });
}
