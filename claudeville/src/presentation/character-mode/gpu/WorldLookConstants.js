import { ART_RAMPS } from '../../../config/artPalette.js';
import { capSaturation } from '../GradeEvaluator.js';
import { offshorePlacements } from '../OffshoreScenery.js';

// 2.9 — the water column's shared ripple clock: the 4 Hz water step of the
// reflection row ripple (u_time * 0.004 x the water clock; frozen at 0 under
// reduced motion and at MINIMAL).
export const WATER_COLUMN_TICK_RATE = 0.004;
// 2.9 — the column's form (columnLift in SCENE_FRAGMENT, its Canvas twin in
// CanvasWaterState): a row is present on a hashed draw thinning from
// ROW_NEAR at the column's start to ROW_FAR at its end, re-drawn every
// ROW_HOLD ticks on its own phase; a hashed GLINT share of the rows in the
// near half take one stop more.
export const WATER_COLUMN_ROW_NEAR = 0.64;
export const WATER_COLUMN_ROW_FAR = 0.22;
export const WATER_COLUMN_ROW_HOLD = 3;
export const WATER_COLUMN_GLINT = 0.22;
// R3 — how far in front of a window's face line (iso world px, the ground
// plane with y doubled) a wall's ground point must stand to take its light:
// clear of the 4 px height quantization of the surface code on the window's
// own facade.
export const APERTURE_WALL_AHEAD = 8;
// Projected canal bends, in downstream order. The spring's turning pool
// joins the main river at (8.3125,25), then the narrows follow WATER_POLYLINES
// to (30,24). The last reach follows the dredged channel to (33.5,22).
export const CANAL_BENDS = [
    [-666, 401], [-534, 533], [-384, 608], [-304, 632],
    [-112, 728], [-64, 768], [192, 864], [368, 888],
];
// Integer numerator before division keeps the same staircase on both GPUs
// and Canvas. Both shader languages accept these return statements.
export const CANAL_ROW_SHADER = CANAL_BENDS.slice(1).map(([x, y], i) => {
    const [a, b] = CANAL_BENDS[i];
    return `if (x < ${x}.0) { return ${b}.0 + floor((x - (${a}.0)) * ${y - b}.0 / ${x - a}.0); }`;
}).join('\n    ') + '\n    return 888.0;';

// The five exposed courses of CivicMasonry.embankment, excluding lamps,
// vegetation and openings. Runoff only replaces exact stone texels.
export const QUAY_STONE = [2, 3, 5, 7, 8].map(k =>
    [1, 3, 5].map(at => parseInt(ART_RAMPS.ashlar[k].slice(at, at + 2), 16)));

// 3.1 — dash presence of the palette cycle: near-shore swell and river
// current dashes, and deep-stop swell dashes inside a set (storm raises both
// to 0.7); SWELL_SET_SHARE of each deep crest's DEEP_CREST_RUN-texel runs
// carry dashes (short runs, so a level crest spreads its lit share evenly
// over a 100 px box). Tuned against M7 (<= 35 % of deep water ever changes
// over 3 s, 2-5 % per step): see docs/motion-budget.md.
export const NEAR_SHORE_DASH_DENSITY = 0.3;
export const SWELL_SET_SHARE = 0.5;
export const DEEP_CREST_RUN = 24;
// 3.2 — peak presence of path dashes at the path's centre, full strength.
export const GLINT_DASH_DENSITY = 0.3;
// 3.2 — water ticks (6 Hz) a moon-path or noon-path dash holds before re-rolling.
export const MOON_DASH_HOLD = 6;
export const NOON_DASH_HOLD = 3;
// NE P3.3b — share of the ungraded silver-tinted seaPath stop mixed back over
// the night-graded stop (under the V6 cap and seaPathCap), lifting lit moon
// glints out of the night grade like emitters while keeping named palette stops.
export const MOON_PATH_UNGRADE_MIX = 0.65;
export const MOON_PATH_SILVER_TINT = Object.freeze([0.86, 0.92, 1.02]);
export function liftMoonPathRgb(graded, ungraded, night, maxS) {
    if (!(night > 0)) return graded;
    const mixW = MOON_PATH_UNGRADE_MIX * Math.min(1, night);
    const lifted = [
        graded[0] + (ungraded[0] * MOON_PATH_SILVER_TINT[0] - graded[0]) * mixW,
        graded[1] + (ungraded[1] * MOON_PATH_SILVER_TINT[1] - graded[1]) * mixW,
        graded[2] + (ungraded[2] * MOON_PATH_SILVER_TINT[2] - graded[2]) * mixW,
    ];
    return maxS > 0 ? capSaturation(lifted, maxS) : lifted;
}
// 3.6 — swash step width in signed-distance tiles (relaxed 2026-11-23).
export const SWASH_STEP_TILES = 0.05;
// Starlight samples existing swell caps, never a separate glitter field.
// Two-texel silver tips hold four water ticks (~667 ms), out of phase.
export const STARLIGHT_DENSITY = 0.12;
export const STARLIGHT_HOLD = 4;
// 3.2 — the pale day path (kind 2) is a broad sparse sparkle: its half-width
// starts at this many texels and grows GpuFrameState NOON_GLINT_GROW_GAIN x
// faster down the frame than the gold and silver paths.
export const GLINT_NOON_BASE = 14;
// The pale path keeps its full dash density up to this many backing px per
// world texel, and thins as 1/texelPx past it (z2 x0.75, z3 x0.5).
export const NOON_GLINT_FULL_TEXEL = 1.5;
// 3.3 / N3 — long swell contours (`seaContourRows`): lattice cell of the
// smooth field (world px along x, y) and its amplitude (world rows).
export const SEA_CONTOUR_CELL = Object.freeze([520, 170]);
export const SEA_CONTOUR_ROWS = 14;
// 3.4 — a cat's paw: where the ruffled gust passes SEA_PAW_THRESHOLD, the
// wind lays extra swell caps (`swellCap`): presence + SEA_PAW_CAP_BASE +
// SEA_PAW_CAP_GAIN x gust, so a paw reads as a patch of wave caps in the
// sea's own grammar, never a separate speckle.
export const SEA_PAW_THRESHOLD = 0.12;
export const SUN_SPARK_SHARE = 0.06;
export const SEA_PAW_CAP_BASE = 0.06;
export const SEA_PAW_CAP_GAIN = 0.5;
// 3.3 (a) — swell sets (`swellPhase`, `swellCap`, `seaBodyStop`): the sea
// rolls in long sets SWELL_SET_PERIOD world rows apart along the swell's
// normal, bent on two octaves of a slow field (SWELL_SET_WARP and
// SWELL_SET_WARP_FINE set periods over the SWELL_WARP_CELL lattices), so a
// set wanders, spaces unevenly and never rules a line across the frame. The
// static caps gather over each set's lit slope and crest (SWELL_SET_SHARE_OPEN
// of the period, starting SWELL_SET_LEAD before the crest) at SWELL_SET_GAIN
// x presence, with calm gaps at SWELL_GAP_GAIN x (the mean stays the plan's
// presence). One cap per SWELL_CAP_CELL texel cell; the near-island ramp
// fades over SWELL_NEAR_FADE tiles past the shelf.
export const SWELL_SET_PERIOD = 150;
export const SWELL_SET_SHARE_OPEN = 0.38;
export const SWELL_SET_LEAD = 0.28;
export const SWELL_SET_GAIN = 2.2;
export const SWELL_GAP_GAIN = 0.26;
export const SWELL_CAP_CELL = Object.freeze([12, 5]);
export const SWELL_NEAR_FADE = 8;
// Crest clusters: one 2.5:1 cluster cell (world texels), the share of cap
// cells inside a cluster that carry a cap, the lone-cap presence between
// clusters (far, near), and the sets' normal (x per unit y: near level, like
// swell seen toward a horizon, off the iso axes so a set never echoes the
// map diamond).
export const SWELL_CLUSTER_CELL = Object.freeze([40, 16]);
export const SWELL_CLUSTER_CAPS = 0.45;
export const SWELL_LONE_CAPS = Object.freeze([0.012, 0.03]);
export const SWELL_SET_NORMAL = Object.freeze([0.08, 1]);
export const SWELL_SET_WARP = 1.2;
export const SWELL_SET_WARP_FINE = 0.35;
export const SWELL_SET_WARP_MID = 0.24;
export const SWELL_WARP_CELL = Object.freeze([1100, 500]);
export const SWELL_WARP_FINE_CELL = Object.freeze([341, 185]);
export const SWELL_WARP_MID_CELL = Object.freeze([196, 88]);
// A set's form (`seaBodyStop`): its swell height along the set is value noise
// over SWELL_AMP_RUN world px modulated by a staggered wave-packet envelope
// (`SWELL_PACKET_RUN`), calm below SWELL_AMP_FLOOR and full
// SWELL_AMP_SPAN above it. A set's crest rides on its lit slope (rows above
// it, one stop lighter, facing the upper-left key) over its trough (rows
// below it, one stop darker), each [far, near] the sun-key ring (SEA_KEY_*)
// and scaled by the height; the trough stills toward the island over
// SWELL_CALM_TILES (tiles past the map edge: none, full). Each feathers across
// SWELL_TURN_ROWS at the crest turnaround and Bayer-fades over its tail.
export const SWELL_AMP_RUN = 340;
export const SWELL_AMP_FLOOR = 0.28;
export const SWELL_AMP_SPAN = 0.4;
export const SWELL_PACKET_RUN = 680;
export const SWELL_PACKET_FLOOR = 0.28;
export const SWELL_PACKET_SPAN = 0.38;
export const SWELL_TURN_ROWS = 3.5;
export const SWELL_CALM_TILES = Object.freeze([1, 4]);
export const SWELL_FAR_CALM_TILES = Object.freeze([4.5, 8.5]);
export const SWELL_LIT_ROWS = Object.freeze([16, 56]);
// E2-02 — a lit slope (the set's or the chop's) steps SWELL_LIT_STEPS stops
// lighter than the body, a full deep-ramp step (DEEP[1] -> DEEP[2]) where the
// half step read as one flat field at zoom 1, but never lighter than
// SWELL_LIT_FLOOR (DEEP[2], the deep ramp's lightest stop) unless the body
// already is.
export const SWELL_LIT_STEPS = 2;
export const SWELL_LIT_FLOOR = 3;
export const SWELL_TROUGH_ROWS = Object.freeze([64, 16]);
// The chop (`seaBodyStop`): a shorter swell under the sets that fills their
// calm with its own lit slopes and troughs (never over a set's form):
// SWELL_CHOP_PERIOD rows along the same normal, bent SWELL_CHOP_WARP chop
// periods over the SWELL_CHOP_WARP_CELL lattice, its height value noise over
// SWELL_CHOP_RUN world px (calm below SWELL_CHOP_FLOOR, full SWELL_AMP_SPAN
// above it), its lit and trough rows [far, near] the sun key.
export const SWELL_CHOP_PERIOD = 46;
export const SWELL_CHOP_WARP = 0.7;
export const SWELL_CHOP_WARP_CELL = Object.freeze([600, 260]);
export const SWELL_CHOP_RUN = 190;
export const SWELL_CHOP_FLOOR = 0.3;
export const SWELL_CHOP_LIT_ROWS = Object.freeze([4, 10]);
export const SWELL_CHOP_TROUGH_ROWS = Object.freeze([16, 6]);
// The eastern stack group shelters a pocket on its downwave (-Y) side.
// Anchor it to the same world foot used by the standing prop and its mirror.
const harborStack = offshorePlacements().find(placement => placement.key === 'prop.seaStack.a');
export const SWELL_LEE = Object.freeze([harborStack.worldX, harborStack.worldY - 34]);
// A set's crest (`swellCap`): SWELL_CREST_ROWS rows (SWELL_CREST_RISE stops
// lighter: the lead, the underline) broken along the set into SWELL_CREST_RUN
// cells, each drawing one stroke of 0.34-0.80 of its cell (37-88 world px) or
// none (SWELL_CREST_GAPS of them), its ends stepping down 2:1 into the
// trough, where the set runs high (height above SWELL_CREST_HEIGHT).
export const SWELL_CREST_ROWS = 2;
export const SWELL_CREST_RISE = Object.freeze([3, 2]);
export const SWELL_CREST_RUN = 110;
export const SWELL_CREST_GAPS = 0.55;
export const SWELL_CREST_HEIGHT = 0.35;
// 3.3 (a) — the sea's sun-key gradient (`seaKeyReach`, `seaBodyStop`), told
// through the swell rather than a painted blob: each set's lit slope widens
// and its trough narrows toward a ring around the island whose centre sits
// SEA_KEY_SHIFT world px toward the upper-left key, SEA_KEY_REACH iso px
// across (x, 2y from that centre, an iso circle that never echoes the map
// diamond), its edge wandering SEA_KEY_WOBBLE px on value noise; the key
// runs from 1 inside to 0 over SEA_KEY_SPAN iso px across that edge, and a
// set's lit slope and trough rows go from SWELL_LIT_ROWS / SWELL_TROUGH_ROWS
// [far, near] with it. So the sea reads lighter toward the key and the
// island and deeper away, in the sea's own grammar. The sea body field takes
// over from the horizon's stops between SEA_BODY_ROWS world rows below the
// horizon (clear of the sky band).
export const SEA_KEY_SHIFT = Object.freeze([-450, -225]);
export const SEA_KEY_REACH = 1750;
export const SEA_KEY_WOBBLE = 220;
export const SEA_KEY_SPAN = 2400;
export const SEA_BODY_ROWS = Object.freeze([190, 350]);
// The sea's shelf takes swell caps only this far (tiles) off the beach, so
// the swash and the near-shore cycle keep the shore band to themselves.
export const SWELL_SHORE_SD = 0.8;

// 0.6 — an emissive particle's bloom share, scaled by the same source-energy
// core as authored emission (fire props without a sidecar sit at 0.35).
export const PARTICLE_EMISSION = 0.5;

// BI-8 — the summer surf glow's crest stop (C1 `surfGlow`), 0..255.
export const SURF_GLOW_RGB = Object.freeze([1, 3, 5].map(at => parseInt(ART_RAMPS.surfGlow[0].slice(at, at + 2), 16)));

// W6.11 (AW-P13) — the grass gust course. On the terrain batch a texel at a
// grass ramp's hazed stop 3 (GroundBake.GRASS_GUST_STOPS, exact cache
// albedo: the verge stems and the meadow's upper course) steps to that ramp's
// hazed stop 4
// while the C-W3 gust field (the sea's R8 grid, `seaGustAt`) passes it: per
// 2x1 world texel, a static order (half the cloud tile's ruffle stretched
// 3:1 along the wind, half Bayer) under GRASS_GUST_ORDER_BASE +
// GRASS_GUST_ORDER_GAIN x gust (capped at GRASS_GUST_ORDER_CAP). The order
// is world-locked, so a texel lifts and drops only as a gust front crosses
// it (one decision per 125 ms gust step), never a re-hashed shimmer.
// `u_grassGust` 0 (REDUCED, MINIMAL, reduced motion, calm air) is the baked
// grass. Needs sameColour, waterBayer4, seaGustAt and u_cloudTile.
export const GRASS_GUST_ORDER_BASE = 0.12;
export const GRASS_GUST_ORDER_GAIN = 0.6;
export const GRASS_GUST_ORDER_CAP = 0.55;
// BI-3 — the swash's step clock: a 12-step wave (in 4, out 3, rest 5) of
// 208 ms steps (2.5 s), every fourth wave of a set reaching one lattice step
// further. 4800 steps fill the 1000 s shader-clock wrap with 100 whole sets,
// so the wrap never cuts a wave. Each band of SWASH_PEEL_ROWS world rows
// meets the wave one step before the band above it, so a front runs up
// every shore from the island's south point.
export const SWASH_STEP_RATE = 0.0048;
export const SWASH_PEEL_ROWS = 6;
// BI-1 — still water's cat's paws (the C-W3 paw rule, `seaPawAt`, on
// lagoon water): inside a paw a static order (half a fine cloud-tile octave
// stretched 3:1, half Bayer) under base + gain x gust (capped) steps one
// stop deeper; a static 1-in-20 set of those texels a stop lighter are the
// ripples; a baked mirror gives this share of its texels back to its stop.
export const STILL_PAW_ORDER = Object.freeze({ base: 0.38, gain: 1.3, cap: 0.82 });
export const STILL_PAW_RIPPLE = 0.05;
export const STILL_MIRROR_BREAK = Object.freeze({ base: 0.35, gain: 1.5, cap: 0.75 });

// V9 sampler table: one fixed texture unit per field per program, never
// reassigned (WebGL2 guarantees 16 fragment units). A `reserved` unit is held
// for the named item and bound only by it; see the channel contract doc.
export const SCENE_SAMPLER_UNITS = Object.freeze({
    albedo: 0,
    material: 1,
    // SD-2 — the sun's shade field (gpu/SunShade.js), on the unit 2.2's
    // deleted screen occlusion target left free.
    shadeField: 2,
    emissive: 3,
    occluder: 4,
    paletteLut: 5,
    footprint: 6,
    cycleOffset: 7,
    coastField: 8,
    lightData: 9,
    lightTiles: 10,
    puddleMask: 11,
    cloudTile: 12,
    // 3.3 / 3.4 — the C-W3 gust field the in-map open water shares with the
    // composite's open sea (cat's paws).
    seaGust: 13,
    // B.1b — the albedo texture-array page (GpuAlbedoPage): a paged batch's
    // albedo, a record's layer at loc3.x.
    albedoPage: 14,
});
