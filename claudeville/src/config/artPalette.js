// Master palette and value ladder (contract C1 of
// the Opus 5.5 aesthetic plan).
//
// Plain data, importable from the browser and from Node scripts. Ramps run
// dark -> light and shift hue as they climb: shadows lean cool (blue/teal),
// highlights lean warm (gold). Authoring, terrain bakes, accents and the
// offline analyzer (`npm run art:analyze`) read these values instead of
// inventing private colours. Export names are stable; values may be tuned.
//
// Metrics used in every comment and threshold below:
//   S  = HSV saturation (max-min)/max, the measure the evidence notes use.
//   L  = sRGB relative luminance (the value-ladder "luma").
//   okL / okC = OKLab lightness / chroma (ramp spacing, nearest-stop checks).
//
// Brightest-thing rule (value budget):
//   Tier A  L > 0.70 or S > 0.65  unresolved status marks, the selected-agent
//                                 ring (2-texel palette gold with #140e0a
//                                 keyline), authored emissive light at
//                                 dusk/night.
//   Tier B  L 0.45-0.70           lit building faces, faces/hands, label text,
//                                 foam, static working/waiting ground arcs
//                                 (relaxed 2026-11-23, operator decision).
//   Tier C  L 0.15-0.45           shadow faces, roofs, props, foliage.
//   Tier D  L < 0.15              ground body, water body, void.
// No ramp below reaches Tier A except `emissive`; status hues live in theme.js.
// At night Tier A belongs to authored emitters and unresolved action-needed
// marks only: a lit receiver (ground, wall or prop under a light pool, a wet
// or water reflection) stays at or below RECEIVER_LUMA_CEILING, encoded
// Rec.709 luma 0.74 (okL 0.80): above it a receiver keeps a quarter of the
// excess, easing into a small headroom, and no lit receiver passes okL 0.836
// (the V5 receiver knee and okL cap in GpuWorldPolicy `stepPool`; they take
// value, not colour). A warm pool lands each course on its `emissive` stop
// (rim #ff9d4a, core #ffcf7a) at the receiver's own value, so pools stay warm
// on grass and stone alike. A lamp always reads brighter than the ground it
// lights, and pool cores keep their texture.
//
// Ramp roles:
//   void          Beyond the sea at the frame edge. Darkest plane, cool slate;
//                 never lighter than deepWater[1] (okL 0.17-0.23, S <= 0.35).
//   deepWater     Open sea body, 3 depth stops, coastal blue-teal (relaxed
//                 2026-11-23, operator decision: brighter daytime coastal blue
//                 with dark deepWater[0..1] preserved for night and storm).
//   shallowWater  Lagoon/shore turquoise-aqua band -> clean seafoam. Foam is
//                 the only Tier-B bright water. Stops 0-1 toned back
//                 2026-11-24 (operator decision: OKLCH chroma -25 %, same
//                 lightness and hue) so the shore ring stops glowing.
//   grass         Ground base. The LOWEST land value so the floor recedes, but
//                 kept green and alive (D5 moderate mute: S 0.46-0.51, okL
//                 0.36-0.60). Shadow step leans teal, highlight leans olive.
//   dirt          Worn earth paths and road shoulders: about +1.5 grass steps
//                 brighter (mid okL 0.57 vs 0.48), so paths read by value, not
//                 hue alone. S 0.39-0.47.
//   road          Avenue cobble: warm neutral grey-taupe held strictly above
//                 grass[2] in daylight and night grades, no blue cast (S <= 0.11).
//   plaza         Dressed plaza stone: warm taupe-limestone focal floor around
//                 Command (mid okL ~0.615), ~1 step above road and clearly below
//                 sunlit ashlar so landmark masonry separates cleanly.
//   sand          Beach and dry shore; lighter than plaza, low chroma.
//   foliage       Tree/bush sprites (sage family): wider value range than
//                 grass so canopies model form; S <= 0.47.
//   stone         Building masonry and props: cool blue-grey shadow to neutral
//                 lit face (S <= 0.19).
//   ashlar        The landmarks' own coursed masonry (sampled from the
//                 Command and Archive base art): the village wall, gatehouse
//                 and sea tower. Warm grey lit faces, mauve shade, plum
//                 crevice, the landmark ink at 0. SW faces take 5-7, SE faces
//                 2-4, top planes 7-8, joints one stop below their block.
//   domeSlate     The Command dome's slate (joint, shade, body, lit, glint):
//                 the gatehouse and sea tower cones, so the civic roofs share
//                 one blue.
//   trimGold      The Command's gilt trim, dark -> light: finials and the
//                 gate's sign (its letters and frame).
//   timber        Beams, planks, hulls, bridge decks.
//   slate         Iron and glass slate, blue-violet shadow family: wall and
//                 gate ironwork, slate glass, the eave-drip shade. No roof.
//   roofSlate     THE landmark roof tile (dark -> light), sampled from the
//                 family reference, building.tavern + building.harbor; the
//                 Tavern's main tile is stop 6. Every landmark roof but the
//                 Command's gilt dome (domeSlate) sits on it, and
//                 `scripts/sprites/harmonize-roofs.mjs --check` holds it.
//   clothCrimson  Banners and awnings; the only red allowed on buildings.
//   clothOchre    Awnings, pennant fringes, brass-toned cloth (S <= 0.63).
//   emissive      RESERVED: authored lamp/fire/window light (Tier A allowed).
//   seaPath       The sun and moon path on the water (3.2, M7): the sky
//                 body's specular reflection, three (lo, hi) pairs: gold at
//                 sunrise and golden hour, pale by day, silver under a moon
//                 at least half full. The only water above S 0.40 (gold
//                 S 0.56); graded, and held at HSL L <= 0.70 on screen.
//   beaconFire    The Lighthouse fire (2.7): warm mirror light, never an
//                 electric-white optic. Stops 0..2 are subdued warm cream
//                 receivers on water (okL <= 0.83; S < 0.40, so seaPath alone
//                 owns saturated gold); stops 3..6 are the ember rim, flame
//                 mid, hot glass and core of its dithered air shaft/halo.
//   surfGlow      BI-8, the summer surf glow: the dim sea-green a breaking
//                 crest front takes on a calm, moonless summer night, laid
//                 over the graded crest (natural light, never bloom; Tier D,
//                 L 0.14, S 0.59), so it stays far below the lamp pools.
//
// Ground (grass+dirt+road+plaza as they cover the island, grass-majority)
// lands at median S ~0.46-0.50: inside GROUND_SATURATION.

import { THEME } from './theme.js';

export const ART_RAMPS = Object.freeze({
    void: ['#0c0f12', '#101418', '#171d21'],
    deepWater: ['#1c2d3a', '#244157', '#396f96'],
    shallowWater: ['#4d848f', '#5c999d', '#96c7be'],
    grass: ['#26572d', '#346e30', '#4f823b', '#689146', '#7f9e51'],
    dirt: ['#6a5038', '#7c6043', '#8e7050', '#9f805d', '#ae8f6a'],
    // W1.1 — paving as units: cool plum mortar -> warm limestone lip
    // (top held 0.043 under ashlar[8]; dark stops calibrated so 02:00 moon=0
    // land-above-water stays > +6.5 L* unmodified).
    road: ['#4a4b52', '#5f6168', '#717378', '#8c8781', '#9f9b92'],
    plaza: ['#63565e', '#7c6e69', '#928473', '#a79984', '#b7ad99'],
    // W1.1 — cool limestone sibling of `plaza` (same okL ladder): ~30 %
    // of plaza stones and the medallion's compass rays.
    plazaCool: ['#54505b', '#6c6c75', '#82878c', '#9d9b93', '#b2aea3'],
    // W1.1 — the Forge hearth yard: violet-black basalt -> rust-dust tops.
    cinder: ['#2e2d34', '#3e3c42', '#544b49', '#675b54', '#7c6d61'],
    sand: ['#a8936c', '#b7a279', '#c5b086', '#d2bd93', '#dcc9a1'],
    // W1.2 — coastal limestone-slate (CoastBake cliff, Lighthouse plinth,
    // riprap): blue slate crevice -> warm limestone rim.
    cliff: ['#292e38', '#40454e', '#5b5d63', '#7a756e', '#938b7e', '#a9a090'],
    // W1.2 — wet band of every bank face: wet slate, wet slate lit, algae, algae lit.
    tideline: ['#1e282c', '#2b383b', '#2e4332', '#445d41'],
    // W2.4 — seasonal turf on the grass value ladder (same okL +-0.012).
    grassDormant: ['#454f37', '#5b6346', '#727657', '#858666', '#969374'],
    grassSpring: ['#30572a', '#476d2f', '#638138', '#7d9042', '#949c4d'],
    // W2.4 — hawthorn/apple blossom: lilac-grey shade -> cream (Tier B top).
    blossomIvory: ['#8b838f', '#ab9f97', '#c2b9aa', '#d8d1bb'],
    // W2.4 — late-autumn marcescent oak leaves (bronze/umber, never pink).
    leafMarcescent: ['#3f271e', '#583725', '#6f482c', '#875b36', '#9b7043'],
    foliage: ['#1c2b24', '#2a3e2c', '#3e5634', '#5a723d', '#86944f'],
    stone: ['#25262d', '#373944', '#4d4f5a', '#686a72', '#8c8b8a'],
    timber: ['#2a1c14', '#45301f', '#654629', '#8a6337'],
    slate: ['#1e2433', '#2c3650', '#3e4d6c', '#5a6c8c'],
    roofSlate: ['#1c2139', '#272b4f', '#2f355e', '#37436a', '#42567f', '#536f93', '#5f80a1', '#6f8eb0'],
    ashlar: ['#050302', '#231821', '#4c3a4c', '#685c67', '#7f767f', '#9b8c82', '#a99f9a', '#b4aaa6', '#c4baad'],
    domeSlate: ['#0c2246', '#1e2433', '#2d4467', '#375676', '#547793', '#6d94ad'],
    trimGold: ['#8a5a28', '#d4984e', '#ebb754', '#fae174'],
    // 6.6 wet slate: the 1-art-px wet course on upper-left-facing slate
    // edges, one stop per wetness quantum (dry-most first), and the eave drips.
    wetSlate: ['#5a6c8c', '#6b7ea0', '#7d91b0', '#8fa3c0'],
    clothCrimson: ['#732a31', '#a4463f'],
    clothOchre: ['#987638', '#c9a04a'],
    emissive: ['#ff9d4a', '#ffcf7a', '#ffe9b8'],
    seaPath: ['#c48054', '#ecb068', '#a8cbd0', '#dcece8', '#849ab0', '#c4d6e2'],
    beaconFire: ['#928575', '#b3a58f', '#d0c1a7', '#c8743a', '#f0a850', '#ffd88a', '#fff4d6'],
    surfGlow: ['#2f7466'],
    // Seasonal and per-tree ramps (plan items 5.1 and 5.3 of
    // the Waking Isle plan). FoliageRenderer
    // remaps canopy pixels onto them by luminance rank, dark -> light; the
    // eight-stop canopy ramps follow the authored tree value ladder (lum
    // 34-170), so a remap keeps the painted form. `npm run art:analyze`
    // checks their rules and that every remapped canopy pixel is on-ramp.
    //   snow         5.2 ground and roof snow (achromatic; its top stops are
    //                the M9 winter exception to Tier A).
    //   leafAutumn   baked leaf litter under deciduous crowns (S <= 0.65).
    //   canopyRusset autumn oak, plum shadow -> rust -> amber.
    //   canopyOchre  autumn oak and the turning crown, brown -> burnt amber,
    //                lifted a step (turning leaves read lighter than summer
    //                green). Its lit stops stay under hue 36 (S <= 0.62).
    //   willowGold   autumn willow, olive -> muted straw, lifted like ochre;
    //                its lit stops keep S <= 0.43.
    //   canopyScarlet autumn maple (Living Isle W8.3d), wine shadow ->
    //                crimson -> coral, hue 348-18 deg so it reads apart from
    //                the russet/ochre oaks; S <= 0.64 above V 0.55, kept a
    //                step under the failure red (S 0.73, V 0.85).
    //   All four leave the 40-60 deg high-S / high-V band (S >= 0.45 at
    //   V > 0.55) to the status hues: a NEEDS YOU plate never competes with
    //   a crown.
    //   blossom      spring blossom speckle and fallen petals.
    //   foliageDeep  variant 1: the authored ladder one value step darker,
    //                hue +8 deg (mid hue 90-110, S <= 0.5).
    //   foliageSun   variant 2: one value step lighter, hue -8 deg.
    snow: ['#98a5b4', '#b0bcc7', '#c7d0d6', '#d9dfe1', '#e6e9e6'],
    leafAutumn: ['#5a2a1c', '#7a3b22', '#a4563a', '#987638', '#c9a04a'],
    canopyRusset: ['#311b20', '#4a2125', '#652f26', '#7b412c', '#945535', '#ab6c41', '#c38650', '#d7a461'],
    canopyOchre: ['#40251b', '#573721', '#6f4e28', '#896830', '#ad7f42', '#c79554', '#dbac69', '#efc386'],
    willowGold: ['#293119', '#3e4420', '#585a28', '#767230', '#918852', '#aa9e64', '#c1b376', '#d8c98d'],
    canopyScarlet: ['#33161c', '#4d1b23', '#6b2228', '#863130', '#a2413a', '#b55745', '#c6705a', '#d68f73'],
    blossom: ['#9c5a78', '#b76f8c', '#c98aa3', '#dcb4c0'],
    foliageDeep: ['#121e19', '#17291c', '#203822', '#2c4828', '#3c5932', '#526e3d', '#6b8448', '#899c54'],
    foliageSun: ['#213627', '#2a482b', '#3a5a33', '#506f3e', '#698548', '#869d53', '#abb85f', '#cfcf68'],
});

// Ramps that make up the ground plane (terrain bakes, off-ramp analysis).
export const GROUND_RAMP_KEYS = Object.freeze([
    'grass', 'dirt', 'road', 'plaza', 'plazaCool', 'cinder', 'sand', 'grassDormant', 'grassSpring',
]);

// Tier A (L > 0.70 or S > 0.65) is reserved for these roles only. Values are
// the live status authority (theme.js THEME), not copies, so the palette
// checks measure exactly what the renderer draws.
export const RESERVED_STATUS = Object.freeze({
    working: THEME.working,
    needsYou: THEME.waitingOnUser,
    error: THEME.error,
    waiting: THEME.waiting,
    idle: THEME.idle,
    rateLimited: THEME.rateLimited,
});

// D2 (2026-11-26) — ground median saturation band per season. Summer is the
// D5 moderate mute; winter allows dormant straw turf, spring a fresh flush.
export const GROUND_SATURATION_BY_SEASON = Object.freeze({
    spring: Object.freeze({ min: 0.48, max: 0.56 }),
    summer: Object.freeze({ min: 0.45, max: 0.50 }),
    autumn: Object.freeze({ min: 0.40, max: 0.50 }),
    winter: Object.freeze({ min: 0.22, max: 0.36 }),
});
export const GROUND_SATURATION = GROUND_SATURATION_BY_SEASON.summer;
// W1.1 — applies to the mean of >= 8x8-texel windows (macro value), never
// to a single stone's bevel (micro).
export const GROUND_LOCAL_CONTRAST_MAX_RATIO = 0.6;
export const GROUND_LOCAL_CONTRAST_WINDOW = 8;
// Relaxed 2026-11-23 (operator decision: clearly blue daytime water, night/storm <= 0.37).
export const WATER_VOID_SATURATION_MAX = 0.50;
// V5 receiver ceiling (see the brightest-thing rule above). Attention
// courses are exempt: they are always the brightest pool.
export const RECEIVER_LUMA_CEILING = 0.74;

// Status-free identity hues (repo pennants, Harbor ships, Sidebar rails).
// None may read as a status colour: every entry sits at okL 0.54-0.62,
// okC <= 0.106 and HSV S <= 0.55 (status is okL 0.67-0.90, mostly okC >=
// 0.13), at OKLab distance >= 0.10 from every RESERVED_STATUS hue and >= 0.085
// from each other. HSL hues are >= 35° apart (340 18 62 100 155 192 227 265);
// the widest gap (265-340) holds the rate-limited orchid (307). Lightness
// alternates so neighbours also split by value. RepoColor.js resolves hash
// collisions among the repos on screen.
// Order: wine, brick, olive, moss, jade, petrol, cornflower, violet.
export const PENNANT_PALETTE = Object.freeze([
    '#b3647e', '#985e45', '#898c3f', '#517c3c',
    '#489877', '#437e8c', '#6f82c6', '#7a5fa1',
]);

// Contract C4: effect language colours.
export const EFFECT_COLORS = Object.freeze({
    magic: ['#5b3fa0', '#a78bfa', '#e6dcff'],
    work: ['#7a2e12', '#e8762b', '#ffd27a'],
    success: '#f2c14e',
    bell: '#ffb347',
    failure: '#d94a3a',
    failureOutline: '#3a1410',
    returnStone: '#b9ad96',
    peak: '#fff3bf',
});

// Contract C1: falling snow flake body and cool-slate underside rim
// (WeatherRenderer._drawSnow; keeps falling flakes readable over snowy roofs).
export const WEATHER_SNOW_COLORS = Object.freeze({
    body: '#eef6ff',
    shadow: '#6e8296',
});

// The terrain cache's far-row haze (GroundBake): six flat multiply courses,
// far apex first, half-strength cool tint toward white.
const HAZE_PROFILE = [[0, [196, 214, 232]], [0.5, [232, 240, 248]], [1, [255, 255, 255]]];
export const TERRAIN_HAZE_COURSES = Object.freeze(Array.from({ length: 6 }, (_, course) => {
    const t = (course + 0.5) / 6;
    const k = t < 0.5 ? 0 : 1;
    const [t0, c0] = HAZE_PROFILE[k];
    const [t1, c1] = HAZE_PROFILE[k + 1];
    const f = (t - t0) / (t1 - t0);
    return Object.freeze(c0.map((c, i) => Math.round(255 - (255 - (c + (c1[i] - c) * f)) * 0.5)));
}));

// Every colour a snow texel can hold in the albedo: the snow ramp, bare or
// under a haze course. The GPU grade matches these exactly (only while snow
// lies) to give snow its own light: no pale cloth, foam or limestone does.
export const SNOW_ALBEDOS = Object.freeze([...new Map(ART_RAMPS.snow.flatMap((hex) => {
    const rgb = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    return [rgb, ...TERRAIN_HAZE_COURSES.map((h) => rgb.map((c, i) => Math.round(c * h[i] / 255)))];
}).map((rgb) => [rgb.join(), Object.freeze(rgb)])).values()]);
