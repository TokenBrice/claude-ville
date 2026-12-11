// World-x phase repeats on every 32 px half-tile, including the sluice cheeks.
export function wallCourseStop(x, row, height, east) {
    if (row === height - 1) return 1;
    if (row === 0) return 6;
    const joint = (x + (row >> 2) * 4) & 7;
    if ((row & 3) === 3) return 2;
    if (joint === 0) return 1;
    if ((row & 3) === 0 || (joint === 1 && east)) return 5;
    return east ? 3 : 4;
}

// Phase 2-B — the NB3 dressed-ashlar face grain (`terrain.grain.ashlar`, a
// z-scored 128x128 toroidal luma plate from `readTerrainMacroLuma`) nudges a
// dressed course texel (ashlar stops 3..5) one stop up or down where the
// plate stands past +-ASHLAR_GRAIN_Z deviations: zero-mean, so a run's
// overall value holds. Joints (1, 2), the lit lip (6) and the coping row
// never move; without a plate (unloaded, Node) the stop is returned as is.
export const ASHLAR_GRAIN_Z = 1.2;

export function ashlarGrainStop(stop, grain, x, y) {
    if (!grain || stop < 3 || stop > 5) return stop;
    const z = grain[((y & 127) << 7) | (x & 127)];
    return z > ASHLAR_GRAIN_Z ? stop + 1 : z < -ASHLAR_GRAIN_Z ? stop - 1 : stop;
}

export const TERRACE_ANCHORS = Object.freeze({
    stair: Object.freeze([32, 24]), corner: Object.freeze([16, 16]), spill: Object.freeze([32, 82]),
});
