import { ornamentPlan } from './MarkGovernor.js';
import { DRAGONFLY_POOL_MAX } from './ParticleSystem.js';

// Songbirds: 3 from z0.9 (wide shot), 5 from z2 (relaxed 2026-11-23, operator
// decision); none in rain, storm or at night, and they settle into the trees
// once the forecast squall is on the sea (W6.4); one perched bird under
// reduced motion.
const SONGBIRD_ZOOM_CAPS = Object.freeze([[2, 5], [0.9, 3]]);
const FIREFLY_ZOOM_CAPS = Object.freeze([[3, 16], [2, 12], [0.9, 12]]);
const ASH_MOTE_COUNT = 12;
const DRAGONFLY_ZOOM_CAPS = Object.freeze([[2, 8], [0, 5]]);
const LIVESTOCK_ZOOM_CAPS = Object.freeze([[0.9, 7], [0, 3]]);

function zoomCap(caps, zoom) {
    for (const [minZoom, cap] of caps) if (zoom >= minZoom) return cap;
    return 0;
}

// Settling birds still use the zoom cap while the weather gate is closed.
export function songbirdZoomCap(zoom) {
    return zoomCap(SONGBIRD_ZOOM_CAPS, zoom);
}

// W0.2 / W6.1 — the pure budget rules the draw path, the Shift-D ambient
// audit and `world:validate-ambient` share: `{ cap, reason }`, where
// `reason` names the gate that zeroed the cap (null while open).
export function songbirdBudget({ zoom = 1, weatherType = 'clear', phase = 'day', motionScale = 1, approach = false,
    wet = weatherType === 'rain' || weatherType === 'storm' } = {}, out = {}) {
    out.cap = 0;
    out.reason = null;
    if (wet || approach) {
        out.reason = 'weather';
    } else if (phase === 'night') {
        out.reason = 'phase';
    } else if (!(Number(motionScale) > 0)) {
        out.cap = 1;
        out.reason = 'reduced-motion';
    } else {
        out.cap = songbirdZoomCap(Number(zoom) || 1);
        if (out.cap <= 0) out.reason = 'zoom';
    }
    return out;
}

export function fireflyBudget({ zoom = 1, month = null, weatherType = 'clear', phase = 'day', motionScale = 1, level = 0 } = {}, out = {}) {
    out.cap = 0;
    out.reason = null;
    if (!(Number(motionScale) > 0)) out.reason = 'reduced-motion';
    else if (month == null || month < 3 || month > 9) out.reason = 'month';
    else if (phase !== 'dusk' && phase !== 'night') out.reason = 'phase';
    else if (weatherType === 'rain' || weatherType === 'storm') out.reason = 'weather';
    else if (ornamentPlan({ level, calm: false, motionScale: 1 }).faunaCadence !== 'on') out.reason = 'pressure';
    else {
        out.cap = zoomCap(FIREFLY_ZOOM_CAPS, Number(zoom) || 1);
        if (out.cap <= 0) out.reason = 'zoom';
    }
    return out;
}

export function ashMoteBudget({ zoom = 1, weatherType = 'clear', phase = 'day', motionScale = 1, level = 0 } = {}, out = {}) {
    out.cap = 0;
    out.reason = null;
    if (phase !== 'night') out.reason = 'phase';
    else if (weatherType === 'storm') out.reason = 'weather';
    else if (Number(zoom) < 0.9) out.reason = 'zoom';
    else if (ornamentPlan({ level, calm: false, motionScale: 1 }).ambientParticles !== 'on') out.reason = 'pressure';
    else {
        out.cap = ASH_MOTE_COUNT;
        if (!(Number(motionScale) > 0)) out.reason = 'reduced-motion';
    }
    return out;
}

// AW-P8a — dragonflies fly on dry summer days. Zoom sets their cap within
// the particle pool. Frame pressure can drop the cap to zero, while reduced
// motion keeps the same population and holds it still.
export function dragonflyBudget({ zoom = 1, month = null, weatherType = 'clear', phase = 'day', motionScale = 1, level = 0, calm = false } = {}, out = {}) {
    out.cap = 0;
    out.reason = null;
    if (month == null || month < 5 || month > 7) out.reason = 'month';
    else if (phase !== 'day') out.reason = 'phase';
    else if (weatherType === 'rain' || weatherType === 'storm') out.reason = 'weather';
    else if (!(Number(motionScale) > 0)) {
        out.cap = Math.min(DRAGONFLY_POOL_MAX, zoomCap(DRAGONFLY_ZOOM_CAPS, Number(zoom) || 1));
        out.reason = 'reduced-motion';
    } else if (ornamentPlan({ level, calm, motionScale: 1 }).faunaCadence !== 'on') out.reason = 'pressure';
    else out.cap = Math.min(DRAGONFLY_POOL_MAX, zoomCap(DRAGONFLY_ZOOM_CAPS, Number(zoom) || 1));
    return out;
}

// W8.4a — the livestock budget: `{ cap, walking, reason }`. The cap is the
// zoom's (LIVESTOCK_ZOOM_CAPS, reason 'zoom' when it is 0); `walking` is
// false (and `reason` names why) under reduced motion, frame pressure (the
// fauna cadence), rain or storm, and at night — the actors stay, standing.
export function livestockBudget({ zoom = 1, motionScale = 1, level = 0, calm = false, phase = 'day', weatherType = 'clear',
    wet = weatherType === 'rain' || weatherType === 'storm' } = {}, out = {}) {
    out.cap = zoomCap(LIVESTOCK_ZOOM_CAPS, Number(zoom) || 1);
    out.walking = false;
    out.reason = null;
    if (!(Number(motionScale) > 0)) out.reason = 'reduced-motion';
    else if (ornamentPlan({ level, calm, motionScale: 1 }).faunaCadence !== 'on') out.reason = 'pressure';
    else if (wet) out.reason = 'weather';
    else if (phase === 'night') out.reason = 'night';
    else out.walking = true;
    if (out.cap <= 0) out.reason = 'zoom';
    return out;
}
