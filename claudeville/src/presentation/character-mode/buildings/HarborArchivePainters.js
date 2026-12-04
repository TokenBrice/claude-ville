import { getBuildingEffectAnchor } from '../BuildingVisualRegistry.js';
import { drawPennant, pennantFrame, pennantWind } from '../PixelPennant.js';
import { GOLD, GOLD_RAMP, gradeTone } from '../EffectStamps.js';

// 6.5 — the Harbor mast pennants: [y offset from the signal anchor, cloth,
// shaded hem]. Albedo, so they take the C2 grade on the overlay. The top
// hoist flies white: gold is verified success only.
const HARBOR_SIGNAL_PENNANTS = Object.freeze([
    [-18, '#d2dcd8', '#7a929c'],
    [-8, '#5bc0c9', '#356f74'],
    [2, '#c23f36', '#71251f'],
]);

// 8.2 (M16) — on the local day of a verified release the top hoist flies the
// release's gold pennant (the sloop's and the 6.7 bunting's pennant family)
// in place of the white: the same flag slot, no added flag.
const HARBOR_RELEASE_PENNANT = Object.freeze([GOLD, GOLD_RAMP[0]]);

// The Harbor's light is the pool path's (its static lamp sources) and the
// emissive sidecar's; this ungraded overlay draws no screen-blend discs or
// wake arcs. What remains is cloth and cargo, snapped to the art grid and
// taken through the frame's C2 grade so it sits in the island's light.
export function drawHarborMasterOffice(ctx, localPoint, building = null) {
    // 5.A — the signals hoist on the outer bunting mast of the north pier;
    // the cargo stands on the quay deck between the door and the coping.
    const signal = localPoint(341, 116);
    const pier = localPoint(140, 205);
    const lightGrade = this._overlayLightGrade();
    const grade = lightGrade ? (tone) => gradeTone(tone, lightGrade) : null;
    const windX = pennantWind(this.atmosphereState?.weather);
    const tMs = this.frame * 16;

    // 6.5 — signal pennants on the mast: three cloths of the shared pixel
    // pennant strip (PixelPennant), hoisted on the mast's own line, flying
    // downwind at 4 fps and hanging on the rest frame in calm air.
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    const releaseDay = this.releaseDay?.dayPennantUp?.(Date.now()) === true;
    HARBOR_SIGNAL_PENNANTS.forEach(([dy, color, shade], index) => {
        const release = index === 0 && releaseDay;
        drawPennant(ctx, signal.x + 3, signal.y + dy + 14, {
            accent: release ? HARBOR_RELEASE_PENNANT[0] : color,
            shade: release ? HARBOR_RELEASE_PENNANT[1] : shade,
            grade,
            frame: pennantFrame(tMs, windX, { motion: this.motionScale > 0, phase: index }),
            windX,
            withPole: false,
        });
    });
    ctx.restore();
    this._drawHarborActivityMarkers(ctx, pier, building, lightGrade);
}

// Quay cargo, one static crate per activity quarter (`static` motion band;
// no bob). The failure itself is the HarborTraffic broken bracket on the
// jetty (C4); a failed push only turns the crate tags to failure red here.
export function drawHarborActivityMarkers(ctx, pier, building, lightGrade = null) {
    const activity = building ? this._buildingActivityInfo(building) : { intensity: 0, occupancy: { ratio: 0 }, alert: false };
    const activeWorking = this._watchtowerActiveCount();
    const failed = this.harborStatus?.failedPushActive;
    const signal = Math.max(activity.intensity, activity.occupancy.ratio, Math.min(1, activeWorking / 6));
    if (signal <= 0.16 && !failed) return;

    const cargoCount = Math.max(1, Math.min(4, Math.ceil(signal * 4)));
    // The failure tag is a reserved status colour and stays ungraded; the
    // ordinary gold tag is cloth and takes the grade.
    const tagColor = failed ? '#ff755d' : gradeTone('#ffd37a', lightGrade);
    const rim = gradeTone('#1f140c', lightGrade);
    const litTop = gradeTone('#a87a46', lightGrade);
    const strap = gradeTone('#3d2a1b', lightGrade);

    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    for (let i = 0; i < cargoCount; i++) {
        // One static crate per 16 px along the coping's 2:1 run.
        const x = Math.round(pier.x - 28 + i * 16);
        const y = Math.round(pier.y - 15 - i * 8);
        // Crate: 1-texel dark rim, lit top plank, timber body, iron strap.
        ctx.fillStyle = rim;
        ctx.fillRect(x - 5, y - 6, 10, 9);
        ctx.fillStyle = gradeTone(i < activeWorking ? '#8a5a32' : '#5e4228', lightGrade);
        ctx.fillRect(x - 4, y - 4, 8, 6);
        ctx.fillStyle = litTop;
        ctx.fillRect(x - 4, y - 5, 8, 1);
        ctx.fillStyle = strap;
        ctx.fillRect(x - 1, y - 5, 2, 7);
        ctx.fillStyle = tagColor;
        ctx.fillRect(x - 3, y - 8, 6, 2);
    }
    ctx.restore();
}

// The re-authored hall carries its lanterns and rose window in authored
// art and the emissive sidecar, and busy reading already lights the steps
// through the pool path (`_archiveSpillLightSources`) and drifts
// `archiveMote` dust through the door (`_spawnEmittersFor`). This ungraded
// overlay adds no screen-blend window, door or lamp discs over the face.
export function drawArchiveEnhancement(ctx, localPoint) {
    const doorway = localPoint(...getBuildingEffectAnchor('archive', 'doorway', [168, 130]));
    // Reduced motion: ParticleSystem is muted so the high-intensity
    // doorway archiveMote burst would be invisible. Stamp a small fixed
    // dot cluster so the read signal still reads at the door.
    if (!this.motionScale && (this._archiveReadIntensity || 0) > 0.6) {
        this._drawArchiveStaticDoorBurst(ctx, doorway);
    }
    this._drawArchiveRitual(ctx, doorway, this._latestRitual('archive'));
}

export function drawArchiveStaticDoorBurst(ctx, doorway) {
    const dots = [
        [0, -8], [-7, -2], [7, -2], [-3, 6], [3, 6],
    ];
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#fff1bd';
    for (const [dx, dy] of dots) {
        ctx.fillRect(doorway.x + dx, doorway.y + dy, 2, 2);
    }
    ctx.restore();
}

export function drawArchiveRitual(ctx, doorway, ritual) {
    const archiveWorking = Boolean(this.partGates?.isOpen?.('work.archive'));
    if (!ritual && !archiveWorking) return;
    const fade = ritual ? this._ritualFade(ritual) : 1;
    let flip;
    if (ritual) {
        const progress = this._ritualProgress(ritual);
        flip = ritual.motionEnabled === false
            ? 0.5
            : Math.abs(Math.sin(Math.min(1, progress / 0.42) * Math.PI));
    } else if (this.motionScale > 0) {
        // Persistent turning folio while `work.archive` is open: 4 stepped phases on the 600 ms medium band.
        const steps = [0.05, 0.45, 0.82, 0.35];
        flip = steps[Math.floor(this._partClockMs() / 600) % steps.length];
    } else {
        flip = 0.5;
    }
    const pageWidth = 18 * (1 - flip * 0.72);
    const left = Math.round(doorway.x - 19);
    const top = Math.round(doorway.y - 22);
    const page = Math.max(2, Math.round(pageWidth));
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.fillStyle = '#2f1d12';
    ctx.fillRect(left - 1, top - 1, 40, 26);
    ctx.fillStyle = '#5e3c25';
    ctx.fillRect(left, top, 38, 24);
    ctx.fillStyle = '#e9d7a7';
    ctx.fillRect(left + 3, top + 3, 15, 18);
    ctx.fillStyle = '#f6e8bd';
    ctx.fillRect(left + 21, top + 3, page, 18);
    ctx.fillStyle = '#8a6a48';
    for (let i = 0; i < 3; i++) {
        const row = top + 7 + i * 5;
        ctx.fillRect(left + 7, row, 9, 1);
        if (page > 7) ctx.fillRect(left + 24, row, page - 7, 1);
    }
    if (ritual?.label) this._drawRitualLabel(ctx, doorway.x, doorway.y - 38, ritual.label, '#b3d68c', fade, ritual.building || 'archive');
    ctx.restore();
}
