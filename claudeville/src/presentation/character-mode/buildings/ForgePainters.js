import { workerTier } from '../BuildingPartGates.js';
import { getBuildingEffectAnchor, getBuildingWorkloadProfile } from '../BuildingVisualRegistry.js';

export const RESULT_TILE_SETTLE_MS = 260;

// The hearth's light is the pool path's (the Forge static sources scaled by
// `_forgeGlow`, plus `_forgeSpillLightSources` on the apron at night) and
// the emissive sidecar's. This ungraded overlay draws no heat bloom, no
// chimney or anvil discs and no molten smear across the wall: only the
// anvil sparks that say work is being struck.
export function drawForgeEnhancement(ctx, localPoint, building = null) {
    const anvil = localPoint(...getBuildingEffectAnchor('forge', 'anvil', [104, 200]));
    const hearth = localPoint(...getBuildingEffectAnchor('forge', 'hearth', [73, 162]));
    const activity = building ? this._buildingActivityInfo(building) : { intensity: 0, occupancy: { ratio: 0 } };
    this._drawForgeActivityMarks(ctx, anvil, activity, building, hearth);
}

// Crisp pixel-stamp anvil & hearth sparks while Forge is actively working,
// scaled by worker tier (1 / 2–4 / 5+ workers) and silent when banked.
// Stepped at 4 fps (reduced motion holds frame 0), with a 1-texel hot-rust
// rim so sparks remain legible in bright noon daylight at zoom 1–2.
export function drawForgeActivityMarks(ctx, anvil, activity, building = null, hearth = null) {
    if (building && this._restMaskShowing(building)) return;
    const workers = this.partGates?.workingCount?.('forge')
        ?? (building ? this._workingVisitorCountFor(building) : 0);
    const wTier = workerTier(workers);
    const signal = Math.max(activity?.intensity || 0, activity?.occupancy?.ratio || 0);
    if (wTier === 0 && signal <= 0.14) return;
    const count = wTier > 0
        ? (wTier === 1 ? 4 : wTier === 2 ? 6 : 8)
        : Math.max(2, Math.min(4, Math.ceil(signal * 4)));
    const step = this.motionScale > 0 ? (Math.floor(this.frame / 15) % 4) : 0;
    const rim = activity?.alert ? '#992b1d' : '#b84214';
    const body = activity?.alert ? '#ff755d' : '#ffb347';
    const core = '#fff4c2';
    // Offsets relative to anvil (and upper hearth arch for crowded tiers).
    const offsets = [
        [-6, -8], [4, -12], [12, -6], [-12, -4],
        [16, -13], [-2, -16], [8, -19], [-10, -14],
    ];
    const stepDrift = [
        [0, 0], [1, -2], [-1, -4], [2, -1],
    ];
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    for (let i = 0; i < count; i++) {
        const [ox, oy] = offsets[i % offsets.length];
        const [dx, dy] = stepDrift[(step + i) % stepDrift.length];
        const x = Math.round(anvil.x + ox + dx);
        const y = Math.round(anvil.y + oy + dy);
        ctx.fillStyle = rim;
        ctx.fillRect(x - 1, y - 1, 4, 4);
        ctx.fillStyle = body;
        ctx.fillRect(x - 1, y, 2, 2);
        ctx.fillRect(x + 1, y - 1, 1, 2);
        ctx.fillStyle = core;
        ctx.fillRect(x, y - 1, 2, 2);
    }
    if (hearth && wTier > 0) {
        const embers = wTier >= 2 ? 3 : 2;
        for (let i = 0; i < embers; i++) {
            const phase = (step + i) % 4;
            const ex = Math.round(hearth.x - 4 + i * 5 + (phase & 1 ? 1 : -1));
            const ey = Math.round(hearth.y - 4 - phase * 3 - i * 2);
            ctx.fillStyle = rim;
            ctx.fillRect(ex - 1, ey - 1, 3, 3);
            ctx.fillStyle = body;
            ctx.fillRect(ex, ey, 2, 2);
            ctx.fillStyle = core;
            ctx.fillRect(ex, ey, 1, 1);
        }
    }
    ctx.restore();
}

// 4.4 — the workload. Three stepped billets by the anvil, one per observed
// count tier, and the exact `12 edit calls · last 60s` on inspection.
// These are *calls the classifier routed here*, never successful edits.
export function drawForgeWorkload(ctx, localPoint, selected) {
    const profile = getBuildingWorkloadProfile('forge');
    const workload = this._forgeWorkload;
    if (!profile || !workload) return;
    const tier = Math.max(0, Math.min(3, Number(workload.tier) || 0));
    // On the GPU path, the anvil billets are emitted as a depth-sorted GPU
    // record (forgeWorkloadSpriteFor) so foreground villagers paint over them.
    if (tier > 0 && !this._ungradedOverlay) {
        const [ax, ay] = profile.billets.at;
        const [stepX, stepY] = profile.billets.step || [10, -5];
        const w = Math.max(4, Math.round(profile.billets.w || 8));
        const h = Math.max(3, Math.round(profile.billets.h || 4));
        ctx.save();
        for (let index = 0; index < tier; index++) {
            const at = localPoint(ax + index * stepX, ay + index * stepY);
            ctx.globalCompositeOperation = 'source-over';
            ctx.globalAlpha = 1;
            ctx.fillStyle = '#2b1d13';
            ctx.fillRect(at.x - 1, at.y - 1, w + 2, h + 2);
            ctx.fillStyle = index === 2 ? '#ffd36a' : index === 1 ? '#f08a4b' : '#c2601f';
            ctx.fillRect(at.x, at.y, w, h);
            ctx.globalCompositeOperation = 'screen';
            ctx.globalAlpha = 0.5;
            ctx.fillStyle = '#ffb347';
            ctx.fillRect(at.x, at.y, w, 1);
        }
        ctx.restore();
    }
    if (selected && Array.isArray(profile.countAt)) {
        const at = localPoint(profile.countAt[0], profile.countAt[1]);
        this._drawInstrumentPlate(ctx, at.x, at.y, workload.label, { color: '#ffd36a', type: 'forge' });
    }
}

// The shelf itself: the newest few finished commands keep their own
// stamped tile — intact for `exit 0`, cracked for a non-zero exit, blank
// while the exit is unknown — and everything older is coalesced into an
// exact `xN`. Selecting a tile opens that session's detail record.
export function drawForgeResultShelf(ctx, localPoint, selected, registerHit) {
    const profile = getBuildingWorkloadProfile('forge');
    if (!profile?.shelf || !this._resultShelf.length) return;
    const shelf = profile.shelf;
    const max = Math.max(1, Math.round(shelf.max || 4));
    const w = Math.max(5, Math.round(shelf.w || 9));
    const h = Math.max(4, Math.round(shelf.h || 8));
    const step = Math.max(w + 1, Math.round(shelf.step || 11));
    const shown = this._resultShelf.slice(0, max);
    const now = Date.now();
    const origin = localPoint(shelf.at[0], shelf.at[1]);
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    // On the GPU path, the plank and result tiles are emitted as a depth-sorted
    // GPU record (forgeWorkloadSpriteFor); keep hit registration and inspection
    // count plates here.
    if (!this._ungradedOverlay) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(38, 32, 30, 0.9)';
        ctx.fillRect(origin.x - 2, origin.y + h, step * shown.length + 2, 2);
    }
    shown.forEach((entry, index) => {
        const x = origin.x + index * step;
        const y = origin.y;
        if (!this._ungradedOverlay) {
            const settle = this.motionScale
                ? Math.min(1, Math.max(0, (now - entry.placedAt) / RESULT_TILE_SETTLE_MS))
                : 1;
            ctx.globalAlpha = 0.25 + settle * 0.75;
            this._drawResultTile(ctx, x, y, w, h, entry.exitCode);
        }
        if (registerHit) {
            registerHit({
                kind: 'result-tile',
                agentId: entry.agentId,
                left: x - 1,
                top: y - 1,
                right: x + w + 1,
                bottom: y + h + 1,
            });
        }
    });
    ctx.globalAlpha = 1;
    const coalesced = this._resultShelf.length - shown.length;
    if (coalesced > 0 && selected) {
        this._drawInstrumentPlate(ctx, origin.x + shown.length * step, origin.y + h / 2, `x${coalesced}`, {
            align: 'left',
        });
    }
    ctx.restore();
}

export function drawResultTile(ctx, x, y, w, h, exitCode) {
    ctx.fillStyle = 'rgba(26, 22, 20, 0.94)';
    ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
    if (exitCode === null) {
        // Blank while the outcome is unknown: a tile with no stamp on it.
        ctx.fillStyle = 'rgba(120, 114, 108, 0.85)';
        ctx.fillRect(x, y, w, h);
        ctx.fillStyle = 'rgba(58, 54, 50, 0.9)';
        ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
        return;
    }
    const failed = exitCode !== 0;
    ctx.fillStyle = failed ? '#8c4a3a' : '#c9b183';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = failed ? '#5a2c22' : '#8d7a52';
    ctx.fillRect(x, y + h - 2, w, 2);
    if (failed) {
        // Cracked stamp: one stepped fracture across the tile.
        ctx.fillStyle = '#28100c';
        for (let index = 0; index < h; index++) {
            ctx.fillRect(x + Math.round((index * (w - 1)) / Math.max(1, h - 1)), y + index, 1, 1);
        }
        return;
    }
    // Intact stamp: a struck seal, centred.
    ctx.fillStyle = '#f2e2b6';
    ctx.fillRect(x + Math.round(w / 2) - 2, y + Math.round(h / 2) - 2, 4, 3);
    ctx.fillStyle = '#6a5a3a';
    ctx.fillRect(x + Math.round(w / 2) - 1, y + Math.round(h / 2) - 1, 2, 1);
}
