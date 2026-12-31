import { footprintFieldRect } from '../FootprintField.js';

const FOOTPRINT_FIELD_RECT = footprintFieldRect();
const FOOTPRINT_FIELD_BYTES = FOOTPRINT_FIELD_RECT.width * FOOTPRINT_FIELD_RECT.height * 2;

// The bands belong to the named host and measurement date. A null field
// means the provenance is unknown or the row is an inferred ceiling.
function effectCost(cost) {
    return Object.freeze({ host: null, measuredAt: null, ...cost });
}

const M5_SEPT_05 = { host: 'Apple M5 Pro', measuredAt: '2026-09-05' };
const M5_SEPT_06 = { host: 'Apple M5 Pro', measuredAt: '2026-09-06' };
const M5_SEPT_25 = { host: 'Apple M5 Pro', measuredAt: '2026-09-25' };

// EFFECT_BUDGET — the optional work the resident renderer ships and what each
// quality level keeps. Key order is the shedding order: embellishment first,
// depth cues and the night's light last. Every level entry states what ships
// at that ladder level (a mode, or for `light-admission` a count), so the
// table is the only authority the renderer reads: there is no second ladder,
// and Shift-D's shed line lists every entry below its FULL value.
//
// Receipt rule (V2, plan 0.1). A band is a K8 slope, not a timer sample:
// interleave K in {0, 1, 8} copies of the candidate per frame in the real
// frame (`node scripts/smoke/world-fps-benchmark.mjs --mode=kslope`; the
// candidate's loop injected into the pass it will live in, so it is priced on
// the cumulative shader), price = (T8 - T0) / 8, with the A/A slope of the
// same session beside it. A receipt resolves only above 2x its A/A spread;
// below that the band is written `[0, ceiling]` — the resolvable limit, not a
// claim of zero cost. Take it at 1920x1080 and 5120x1440, add the
// vsync-unlocked FULL-vs-MINIMAL frame delta (`--mode=unlocked`) and real-frame
// throughput per level (`node scripts/world/gpu-burst.mjs`), on a quiet host
// (load < 4; 3 x 12 s fresh contexts), and state the refresh rate the receipt
// assumes. Isolated per-pass `TIME_ELAPSED` samples are not evidence on
// ANGLE-Metal: the query flushes the command buffer and reports its GPU wall
// span, which grows with contention and DVFS, not with this frame's work.
// Rows dated before 2026-09-28 predate this rule: their bands are per-pass or
// paired timer observations on a shared host (`ANGLE Metal Renderer: Apple M5
// Pro`), upper bounds until re-receipted, never portable entitlements. The
// September 5 rows (bloom, weather and water reflection) are the 0.1 per-pass
// sampler at 1680x1026, fixed 22:00 clear, FULL, 13-24 rotating samples per
// pass, 2026-09-05, spanning the dense-24 and dense-100 observations.
//
// `cost.scope` says how to read the band. `own-pass`: the effect is its own
// pass, so the band is what shedding returns. `shared-scene-envelope` /
// `shared-composite-envelope`: the effect is a branch inside that pass, so
// shedding it returns nothing of its band. A row prices added time as
// `cost.gpuMsBand` or removed time as `cost.gpuMsSavedBand`, never both: work
// that a substitution *removes* is not an optional effect, ships at every
// level, and is never shed. Attachment bytes stay allocated across levels
// (`GpuWorldRenderer._ensureTargets`); `bytes` prices what an effect keeps
// resident, not what it returns when shed.
//
// Unshed CPU cost outside these rows (B.2, for B.1b/B.3 CPU accounting): the
// agent atlases are CPU-backed (GpuSceneBuilder `createAgentAtlasCanvas`), so
// their slot and 4.7 walk-strip patches upload from CPU memory on the main
// thread: +0.18 ms/frame at dense-24 2560x1440 with 17 strips (14.0-14.3 vs
// 3.2-3.5 ms/s GPU-backed; per upload p95 0.3 ms, max 0.6 ms), in exchange
// for 80-150 MB less GPU-process memory at dense-100 1080p.
//
// Phase 5 quiet-host receipts (2026-09-29, Apple M5 Pro, headless Chromium,
// 60 Hz, every context started at load < 4; tables in the local evidence
// `output/waking-isle/Receipts/RECEIPTS-tables.md`). Rows are priced by what
// shedding returns: per-frame interleaved arms, each row forced to its
// MINIMAL mode on its own frames, whole-frame GPU ms, dense-24 forced FULL,
// 3 contexts x 24 s, A/A arms alongside. Resolved (> 2x A/A), ms at
// WebGPU 4880x1392 / WebGPU DPR-2 2544x1868 / WebGL2 4880x1392:
// `light-admission` 0.39 / 0.46 / 0.38; `waterCrests` 0.66 / 0.36 / 0.51;
// `footprint-occlusion` WebGL2 0.40; `aerial-perspective`, `coastSwash`,
// `bodyReflections` WebGPU 4880 0.13-0.16; `cloud-courses` WebGL2 0.29
// (12:00 z2); `bloom` DPR-2 storm 0.82. Every other cell is unresolved
// (ceilings 0.07-2.3 ms; the day scenes' A/A spreads are the widest), and
// no row resolved at 1680x1032 (`light-clusters` has its own receipt
// below). `glitterPath` and `rainRings` shed to
// `static`, which the GPU path reads as on (only `off` gates them): forcing
// either alone changes no pixel, and their static frame at MINIMAL comes
// from `waterCrests` stopping the water clock. Rows with no switch
// (`water-reflection`, `exposure-envelope`, `time-grade`, `wet-reflection`,
// `palette-ramp`, `particle-depth`) cannot be priced this way; their bands
// stand. The rig's own K8 (one composite-sized pass per K, one context per
// run): 0.164 ms at WebGPU 4880, 0.123 at DPR 2, 0.191 at WebGL2 4880;
// 0.066 at WebGPU 1680 is unresolved (A/A 0.041).
export const EFFECT_BUDGET = Object.freeze({
    bloom: Object.freeze({
        id: 'bloom',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'reduced', MINIMAL: 'off' }),
        cost: effectCost({ ...M5_SEPT_05, gpuMsBand: [1.131, 2.232], cpuMsBand: [0.003, 0.085], bytes: 8830080, scope: 'own-pass' }),
        // Headed WebGPU, 24 agents, clear night FULL, 8 s after 8 s warmup.
        // Two-pass timestamp means at each FX backing, not a K8 marginal band.
        halfScreen: effectCost({
            host: 'NVIDIA GeForce RTX 5070 Ti', measuredAt: '2026-12-31', viewport: [2506, 1396], dpr: 1,
            z1: { backing: [2466, 1352], samples: 65, meanMs: 0.018958 },
            z2: { backing: [1234, 677], samples: 58, meanMs: 0.015323 },
        }),
        staticFallback: 'authored-emission',
        canvas: 'authored-emission',
    }),
    'weather-amplitude': Object.freeze({
        id: 'weather-amplitude',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'reduced', MINIMAL: 'off' }),
        cost: effectCost({ ...M5_SEPT_05, gpuMsBand: [1.392, 2.155], cpuMsBand: [0.100, 0.150], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'phase-grade',
        canvas: 'canvas-weather',
    }),
    // 2.2 — the world-locked footprint march substitutes the screen occlusion
    // pass (its 0.375-scale RGBA8 target, 967,680 B at 1680x1032, and its
    // own draw of every occluder): per admitted light, 8 texel fetches (4 at
    // REDUCED, none at MINIMAL) of a static RG8 field along the ground segment
    // receiver foot -> light foot, only where that light already lays a
    // course. Band: LightingGI's prototype in a pass without overdraw (+0.05
    // to +0.17 ms over the loop, 1680x1032 to 5120x1440); the K8 receipt in
    // the real scene pass waits for a quiet host. `bytes`: the field
    // (`FootprintField.footprintFieldRect`, 704x384 RG8), resident from its
    // first night frame at every level.
    'footprint-occlusion': Object.freeze({
        id: 'footprint-occlusion',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'four-steps', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0.05, 0.17], cpuMsBand: [0, 0.01], bytes: FOOTPRINT_FIELD_BYTES, scope: 'shared-scene-envelope' }),
        staticFallback: 'direct-light',
        canvas: 'ground-courses-only',
    }),
    // 1.4 — world-locked cloud shadows: one baked 256x256 noise tile
    // (262,144 B) fetched once per pixel in the composite, cut into three
    // dithered courses. Replaces the three uniform ellipses the scene pass
    // tested per fragment. MINIMAL sheds it (the grade still reads weather).
    // Paired in-session A/B of the present pass (courses + haze on vs both
    // forced off) on `ANGLE Metal Renderer: Apple M5 Pro`, 1920x1080, forced
    // FULL, dense-24, 12:00 partly cloudy, zoom 1, 2026-09-25, 26-28 samples
    // per arm, host shared with ten agents: on 1.853 / 2.129, off 3.280 /
    // 1.889. The branch never resolved above the noise floor; the band is the
    // largest on-minus-off seen, an upper bound for both composite rows.
    'cloud-courses': Object.freeze({
        id: 'cloud-courses',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ ...M5_SEPT_25, gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.01], bytes: 262144, scope: 'shared-composite-envelope' }),
        staticFallback: 'frozen-offset',
        canvas: 'cached-course-tile',
    }),
    // 3.4 — weather on the open sea, in the composite's open-sea branch
    // (3.3): the sunlit course where the cloud field is lowest, C-W3 cat's
    // paws (one bilinear fetch of the 128x128 R8 gust field, 16,384 B,
    // refilled from `Wind.windAt` on 125 ms motion steps) and the forecast
    // squall. The island's cloud courses reach the sea under `cloud-courses`.
    // No receipt yet (V2 quiet host pending): the band is the resolvable
    // limit of the rig that priced `cloud-courses`. SEA-1 (look `sea1`) lives
    // here too and is ALU only: the plane field is a multiply-add before the
    // same two fetches, and the sunlit lift reuses the open sea's field (one
    // extra field read on in-map open water). MINIMAL keeps today's look.
    // SEA-2 / SEA-3 (looks `sea2`, `sea3`) live here as well: ALU and two
    // integer hashes per open-water texel (the streak rows), one cloud-tile
    // fetch per texel only on a calm sea (its lanes); no new texture, no new
    // pass. FULL and REDUCED; MINIMAL keeps today's static sea; Canvas keeps
    // today's sea (declared lower tier).
    'sea-weather': Object.freeze({
        id: 'sea-weather',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.3], bytes: 16384, scope: 'shared-composite-envelope' }),
        staticFallback: 'frozen-offset',
        canvas: 'none',
    }),
    // W6.11 (AW-P13) — the grass gust course: on terrain grass texels at a
    // grass ramp's stop 3 (`GroundBake.GRASS_GUST_STOPS`, verge stems and the
    // meadow's upper course), where the `sea-weather` gust field (no second
    // texture) passes a static ruffle-and-Bayer order, the texel steps one
    // authored stop lighter for that 125 ms gust step. One bilinear gust
    // fetch, one cloud-tile fetch and three exact-colour tests on terrain
    // fragments only. No receipt yet (V2 quiet host pending): the band is
    // [INFERENCE] the sea cat's-paw branch's. FULL only; the static frame is
    // the baked grass (also under reduced motion).
    grassGust: Object.freeze({
        id: 'grassGust',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'off', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.3], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'baked-grass',
        canvas: 'step-overlay',
    }),
    // BI-1 — still water answers the wind: on lagoon water where the
    // `sea-weather` gust field (no second texture) passes the C-W3 paw rule,
    // a static order steps one stop deeper and a baked mirror gives a
    // gust-scaled Bayer share of its texels back to its stop, for that 125 ms
    // gust step. On water fragments one coast-field fetch at the dash origin;
    // inside a lagoon paw one bilinear gust fetch and two cloud-tile fetches;
    // the mirror test reads the coast field (already fetched by the 3.7
    // ripple) before any gust fetch. No receipt yet (V2 quiet host pending):
    // the band is [INFERENCE] the grass gust course's. The static frame is
    // the glassy baked lake (also under reduced motion).
    stillPaws: Object.freeze({
        id: 'stillPaws',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.3], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'baked-mirror',
        canvas: 'step-overlay',
    }),
    // 1.6 — screen-Y aerial perspective toward the C2 horizon haze; ALU only,
    // in the composite, world layer only. Same rig as `cloud-courses`.
    'aerial-perspective': Object.freeze({
        id: 'aerial-perspective',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ ...M5_SEPT_25, gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.005], bytes: 0, scope: 'shared-composite-envelope' }),
        staticFallback: 'none',
        canvas: 'cached-haze-stamp',
    }),
    // MS-1 (look `ms1`) — low mist with a top: in the scene fragment, only
    // while the mist has density, one coast-field fetch and two cloud-tile
    // fetches per fragment (two more mist-top reads, four fetches, on a
    // course seam only) and ~30 ALU; the open sea in the composite the same
    // minus the coast field. It retires the fog-bank `ground:fog` records
    // (up to ~6 full-viewport layers of the scene shader) and the
    // `ground:haze` record on the GPU paths. No receipt yet (quiet host
    // pending; the spike's loaded-host GPU timer read 4.3-6.4 ms against
    // today's fog 3.3-7.1 ms, not a receipt): the band is [INFERENCE] the
    // grass gust course's. MINIMAL keeps today's flat veil and banks; the
    // static frame holds the drift; Canvas keeps today's banks (lower tier).
    // MS-2 (look `ms2`) extends this row: the burn-off is one more uniform
    // (u_mistBurn) and one multiply-add in the same top; the lamp halos are
    // at most 64 small scene records a frame (MistHalos: cached 21-37 px
    // stamps, one texture per radius and colour, placed in painter order),
    // only while the mist runs at night. Loaded-host figures (r2 review,
    // awaiting a quiet-host receipt): at dense-100 in fog, 56 halos add 64
    // draw batches (210 -> 274) and 0.05 ms renderer CPU; on a foggy night
    // about +55 records and +70 batches, main thread 3.6 -> 3.9 ms at
    // 1920x1200 zoom 2 and 5.1 -> 5.4 ms at 5120x1440. MINIMAL: the mist
    // is off, so neither runs; Canvas: neither (declared lower tier).
    'low-mist': Object.freeze({
        id: 'low-mist',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.3], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'frozen-offset',
        canvas: 'fog-banks',
    }),
    // GW-1 / GW-2 (looks `gw1`, `gw2`) — wet ground read from the ground
    // weather field (GroundWetShader.js). While either look is on and the
    // ground is wet or puddled, the RGBA8 field (1280 x 1280, 6,553,600
    // bytes, uploaded once per ground bake) takes the puddle unit in place of
    // the R8 mask (1,638,400 bytes): +4.9 MB resident. Per terrain fragment
    // one texelFetch for the wet step and one for the sheen, a puddle texel
    // as before; per flat-ground fragment a lazy fetch and one column test
    // per wet-reflection light for the lamp mirrors. No receipt yet (quiet
    // host pending): the band is [INFERENCE] the puddle courses' order of
    // cost. FULL mirrors every admitted fixed light (no attention light, no
    // carried lantern), REDUCED 8; the field is built only while a GW look
    // reads it (nothing at looks 0);
    // MINIMAL sheds the field (today's uniform darkening and R8 puddles).
    // Static: no motion. Canvas keeps today's uniform wet darkening and
    // puddle courses (declared lower tier).
    'wet-ground': Object.freeze({
        id: 'wet-ground',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.3], cpuMsBand: [0, 0.01], bytes: 4915200, scope: 'shared-scene-envelope' }),
        staticFallback: 'static',
        canvas: 'uniform-wet',
    }),
    'water-reflection': Object.freeze({
        id: 'water-reflection',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'on' }),
        cost: effectCost({ ...M5_SEPT_05, gpuMsBand: [1.392, 2.155], cpuMsBand: [0.100, 0.150], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'authored-water',
        canvas: 'authored-water',
    }),
    // Wave 3 rows. Same rig as the Wave 0 rows but re-measured at 1920x1080,
    // forced FULL, `dense-24-agents`, fixed 22:00 clear, 30 s per sample,
    // 32 samples per pass, 2026-09-06, on `ANGLE Metal Renderer: Apple M5 Pro`.
    // The host was shared with seven concurrent capture agents: the bands are
    // wide for that reason, and any delta under ~0.35 ms sits inside the noise
    // floor rather than being resolvable.
    //
    // 3.1 is a substitution, not an optional effect: it replaces the stacked
    // `lightBoost` x emissive-phase x beacon products and caps halo area, so
    // its row prices the work it *removes* (`gpuMsSavedBand`) and ships at
    // every ladder level — there is nothing here to shed. Before (neutral
    // envelope, uncapped halos): scene 1.197-1.731, bloom 1.511-2.040,
    // whole-frame 2.335-2.790. After: scene 1.054-1.466, bloom 1.080-1.723,
    // whole-frame 1.560-2.264, with the same 25 admitted lights and the same
    // 124,969,776 texture bytes.
    'exposure-envelope': Object.freeze({
        id: 'exposure-envelope',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'on' }),
        cost: effectCost({ ...M5_SEPT_06, gpuMsSavedBand: [0.143, 0.679], cpuMsBand: [0, 0.005], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'same-envelope',
        canvas: 'same-envelope',
    }),
    // Wave 3 water motion (the Waking Isle plan, M7). Each is a branch in
    // the scene pass on water or coast fragments only; the WaterSea
    // prototype put 3.1 + 3.2 + 3.6 + 3.9 together at +0.3-0.6 ms at FULL
    // [INFERENCE, loaded host], so each band is that ceiling split by ALU
    // share until the V2 K8 receipt lands on a quiet host. Every one has a
    // static frame: reduced motion freezes the water clock (u_waterFx.x 0).
    // 3.1 — palette-true crest cycle: near-shore swell and river current
    // from the R8 cycle-offset field on the 1536x768 coast lattice (unit 7),
    // the deep-sea phase field beyond. MINIMAL sheds the field and freezes
    // the water on today's static dash frame.
    waterCrests: Object.freeze({
        id: 'waterCrests',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.25], cpuMsBand: [0, 0.005], bytes: 1179648, scope: 'shared-scene-envelope' }),
        staticFallback: 'frozen-static-dashes',
        canvas: 'step-overlay',
    }),
    // 3.2 — the sun/moon path on in-map water (replaces the FULL-only moon
    // silver course): sparse seaPath dashes under the body's screen x, one
    // hash per water fragment inside the path. MINIMAL holds a static set.
    glitterPath: Object.freeze({
        id: 'glitterPath',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'static' }),
        cost: effectCost({ gpuMsBand: [0, 0.08], cpuMsBand: [0, 0.005], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'static-speck-set',
        canvas: 'step-overlay',
    }),
    // 3.9 — rain rings on water stops, only while it rains; MINIMAL and
    // reduced motion hold a fixed 20 % ring set.
    rainRings: Object.freeze({
        id: 'rainRings',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'static' }),
        cost: effectCost({ gpuMsBand: [0, 0.08], cpuMsBand: [0, 0.005], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'static-ring-set',
        canvas: 'step-overlay',
    }),
    // 3.6 — lapping swash and the drying wet band on the terrain batch,
    // from the RG8 coast field (unit 8; also read by 3.7's ripple and 3.11's
    // water-only discard). MINIMAL leaves the baked foam lace.
    coastSwash: Object.freeze({
        id: 'coastSwash',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.12], cpuMsBand: [0, 0.005], bytes: 2359296, scope: 'shared-scene-envelope' }),
        staticFallback: 'baked-foam-lace',
        canvas: 'step-overlay',
    }),
    // 3.10 — the clear-day caustic net on the two shallowest stops at zoom
    // >= 2 (the 2x1 seabed specks are static at every level).
    shallowCaustics: Object.freeze({
        id: 'shallowCaustics',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.05], cpuMsBand: [0, 0.005], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'seabed-specks',
        canvas: 'step-overlay',
    }),
    // 1.1/1.2 — the C2 keyframed grade (~20 ALU on the albedo before the
    // light loop) and the multiplicative stepped light pools replace the
    // constant phase multiply and the additive flat discs in the same scene
    // pass. Not optional: every level grades the world by the clock. There is
    // no in-session A/B (the grade is not switchable); scene pass after the
    // change, same rig as `cloud-courses`: 1.763 / 1.835 at noon. The band is
    // the noise-floor ceiling used for other unresolved scene branches.
    'time-grade': Object.freeze({
        id: 'time-grade',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'on' }),
        cost: effectCost({ ...M5_SEPT_25, gpuMsBand: [0, 0.35], cpuMsBand: [0, 0.01], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'same-grade',
        canvas: 'same-grade',
    }),
    // 3.2 lays the real source hue on approved wet cobble/stone/earth. Paired
    // in-session A/B at storm 23:00 forced FULL (`storm-night-reduced-motion`):
    // on scene 0.956 / 2.091, off 2.112 / 2.431; across separate sessions on
    // 1.506-2.234, off 0.870-2.685. The branch never resolved above the host
    // noise floor, so the band is an upper bound, not a measured mean.
    'wet-reflection': Object.freeze({
        id: 'wet-reflection',
        levels: Object.freeze({ FULL: 'eight-sources', REDUCED: 'four-sources', MINIMAL: 'static-wet-darkening' }),
        cost: effectCost({ gpuMsBand: [0, 0.35], cpuMsBand: [0, 0.02], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'static-wet-darkening',
        canvas: 'cached-stepped-stamps',
    }),
    // 3.5 quantizes the Command pilot's admitted light to an authored ramp.
    // The table is 11x3 RGBA (132 B) plus one extra vertex float; the resident
    // texture ceiling is unchanged because `MAX_CACHED_TEXTURE_BYTES` gives up
    // exactly those bytes. Measured at 22:00 clear FULL, zoom 3 on Command:
    // scene 1.054-1.466 with the table, 1.099-1.461 without it.
    'palette-ramp': Object.freeze({
        id: 'palette-ramp',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ ...M5_SEPT_06, gpuMsBand: [0, 0.05], cpuMsBand: [0, 0.005], bytes: 132, scope: 'shared-scene-envelope' }),
        staticFallback: 'authored-albedo',
        canvas: 'authored-albedo',
    }),
    // 0.1 / 2.4 — light admission is a declared row: how many ranked local
    // lights the scene pass admits (`clampGpuLights` ranks attention >
    // aperture > fixture > point; `binGpuLights` then admits in that order
    // while every 64x64 backing-px tile the light reaches has one of its 24
    // slots free; attention lights are admitted past the count, up to their
    // own `attentionLightCap`). The night's
    // pools ship at every level (V2 tier contract: never below 12 at
    // MINIMAL). 2.4 moved the records into the RGBA32F light texture (unit
    // 9, MAX_LIGHT_RECORDS 256, 16 KiB baseline, like the uniform arrays it
    // replaced), so the count now covers every visible window, lamp and
    // opening at 5120x1440. NE P2.6 — LIGHT_TILE_SLOTS 16 -> 24 and
    // FIXTURE_LIGHT_RESERVE 12 -> 24 to hold the wider night pools; a fresh
    // K8 receipt at 1920x1080 and 5120x1440 is pending (`gpu-burst.mjs`).
    // The RTX zoom-1 ceiling covers all 108 lights at 2466x1352. The older
    // 2.47 ms FULL - MINIMAL delta at 4880x1392 also shed bloom and occlusion.
    'light-admission': Object.freeze({
        id: 'light-admission',
        levels: Object.freeze({ FULL: 128, REDUCED: 64, MINIMAL: 24 }),
        cost: effectCost({
            host: 'NVIDIA GeForce RTX 5070 Ti',
            measuredAt: '2026-12-31',
            zoom: 1,
            lights: 108,
            backing: Object.freeze([2466, 1352]),
            gpuMsBand: [0, 0.98],
            cpuMsBand: [0, 0.01],
            bytes: 0,
            scope: 'shared-scene-envelope',
        }),
        staticFallback: 'ranked-admission',
        canvas: 'feed-ranked-48',
    }),
    // 2.4 (M6: clustering only if its receipt pays) — the switch between the
    // two walks of the SAME admitted list: `on`, each fragment walks only
    // its 64x64 tile's <= 24 lights from the R16UI tile index (unit 10,
    // tilesX*25 x tilesY: count, then light indices; NE P2.6 raised slots
    // 16 -> 24); `off`, every fragment walks every admitted light (the flat
    // path). Admission is binned in both, so the admitted set and every lit
    // pixel are identical: `gpuWorld.setLightClusterOverride(true | false | null)`
    // forces a walk (null = this row). M6 receipt (Phase 5 quiet host,
    // 2026-09-29): the gpu-burst method with on / off / on-again arms
    // interleaved (3 fresh contexts x 8 reps x 60 frames), 22:00 clear,
    // dense-24 and dense-100, 1680x1032 and 4880x1392, z1 and z2, WebGPU
    // and WebGL2: the flat walk costs 1.42-16.96 ms more at FULL (A/A <=
    // 0.32) and 1.28-11.46 ms more with MINIMAL's 24 lights (A/A <= 1.45),
    // all 32 cases resolved. So the clustered walk ships at every level
    // (MINIMAL included) and the row is a substitution that prices the time
    // it removes; the flat walk is only the override's A/B arm. Bytes: the
    // index at 4880x1392 (77 x 22 tiles x 25 x 2 B), resident at every
    // level. 60 Hz assumed.
    'light-clusters': Object.freeze({
        id: 'light-clusters',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'on' }),
        cost: effectCost({ host: 'Apple M5 Pro', measuredAt: '2026-09-29', gpuMsSavedBand: [1.28, 16.96], cpuMsBand: [0, 0.1], bytes: 84700, scope: 'shared-scene-envelope' }),
        staticFallback: 'flat-light-walk',
        canvas: 'none',
    }),
    // 0.6 — painter's depth and one instanced particle draw. Opaque sprite
    // records write a DEPTH_COMPONENT16 key from their painter sortY with
    // `depthFunc(ALWAYS)` (painter order still decides every colour), then
    // the <= 240 live particles draw once with LEQUAL and no depth write, so
    // an ember behind a building front or a nearer body is hidden and one in
    // front shows. It substitutes the ungraded, unsorted overlay replay of the
    // open-air layer and draws the foot/hand-height effects layer the resident
    // path used to drop, so it ships at every level and is never shed.
    // `bytes` stays 0 because the depth attachment is baseline, not optional:
    // it scales with the backing store at `attachmentBytesPerPixel` (3.5 MB at
    // 1680x1032, 13.6 MB at 4880x1392; Shift-D `resources.attachments.sceneDepth`).
    // Band: WebPlatformGPU's standalone WebGL2/WebGPU prototype (depth + 240
    // particles, <= 0.15 ms at 4880x1392, ~0 at 1680x1032); the V2 K8 receipt
    // in the real scene pass waits for a quiet host.
    'particle-depth': Object.freeze({
        id: 'particle-depth',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'on' }),
        cost: effectCost({
            gpuMsBand: [0, 0.15],
            cpuMsBand: [0, 0.03],
            bytes: 0,
            attachmentBytesPerPixel: 2,
            scope: 'shared-scene-envelope',
        }),
        staticFallback: 'same-depth-pass',
        canvas: 'depth-sorted-drawables',
    }),
    // RN-1 (look `rn1`, WeatherRenderer `gpuRainField`) — rain in the world:
    // one instanced draw after the particles on the same painter depth, two
    // quads per 32-px ground cell of the view plus the fall height below it
    // (about 5,000-25,000 instances, most of them degenerate, a few hundred to ~2,000 of them drawn,
    // each a streak of <= 11 texels or a 7x4 splash), no attributes, no
    // per-frame packing. It replaces the overlay's 100-1,600 rect fills a
    // frame (CPU, not priced here). `bytes`: the 64-B uniform block and the
    // 40x40 R8 splash mask. MINIMAL hands the whole field back to the overlay
    // (`canvas-weather`), as Canvas keeps it. No receipt yet (quiet host
    // pending): the band is [INFERENCE] the particle-depth prototype's (a
    // depth-tested instanced draw of small quads, <= 0.15 ms at 4880x1392).
    'world-rain': Object.freeze({
        id: 'world-rain',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.15], cpuMsBand: [0, 0.03], bytes: 1664, scope: 'shared-scene-envelope' }),
        staticFallback: 'canvas-weather',
        canvas: 'canvas-weather',
    }),
    // 3.11 (M11) — bodies standing on piers, bridges and banks (feet within
    // 0.3 tiles of water) get a `reflect` twin record in the ground band:
    // water-only, row ripple, dropped rows, three alpha courses. At most 12,
    // nearest the camera centre; FULL only. No render target: +N records
    // (typically 0-10) sharing the agent atlas. Band [INFERENCE] from the
    // WS-7 note (one extra sprite record each); receipt on a quiet host.
    bodyReflections: Object.freeze({
        id: 'bodyReflections',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'off', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.03], cpuMsBand: [0, 0.02], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'none',
        canvas: 'none',
    }),
    // W3-C (Spec 04 §2.4, CarriedArtifact.js) — 6x6 code-drawn carried
    // artifact stamps at z >= 1.6, nearest view centre first, shed before
    // carried-lanterns. No resident GPU attachment or light slot.
    'carried-artifacts': Object.freeze({
        id: 'carried-artifacts',
        levels: Object.freeze({ FULL: 48, REDUCED: 24, MINIMAL: 0 }),
        cost: effectCost({ gpuMsBand: [0, 0.04], cpuMsBand: [0, 0.02], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'static-stamp',
        canvas: 'overlay-stamp',
    }),
    // NL-4 (look `nl4`, CarriedLantern.js) — every eligible carrier keeps its
    // stamp; this caps how many of them, nearest the view centre, lay a
    // pool: one small fixture light each, admitted after every other light
    // (`binGpuLights`), so it only ever spends a leftover slot of
    // `light-admission`. MINIMAL keeps the lit 6x7 stamps (one tiny record
    // per carrier) with no pool. No receipt yet (quiet host pending): the
    // band is [INFERENCE] a dozen more lights in an already-admitted list of
    // up to 128. Canvas lands the pool as it lands every fixture pool
    // (`_drawLightGlowStamps`): the stepped dodge courses over the finished
    // frame, so they also wash the carrier's own lower robe.
    'carried-lanterns': Object.freeze({
        id: 'carried-lanterns',
        // NE v0.67.1 L: lifted from 12/6/0 so moving/scattered carriers keep pools at z1.
        levels: Object.freeze({ FULL: 24, REDUCED: 12, MINIMAL: 0 }),
        cost: effectCost({ gpuMsBand: [0, 0.05], cpuMsBand: [0, 0.02], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'static-stamp',
        canvas: 'frame-pool-courses',
    }),
    // NL-3 (look `nl3`, LampSilhouette.js) — the 2.8 lamp casts as the
    // body's own silhouette (the stepped trails had no row: they ride the
    // contact-shadow stamps). CPU: one inverse-mapped mask per cluster of
    // overlapping shadows (<= 24 bodies, cached by frame cell, foot and
    // lamp), one small ground record each; GPU: those few records. MINIMAL
    // falls back to the stepped trails. No receipt yet (quiet host pending):
    // the bands are [INFERENCE] a handful of ground records.
    'lamp-silhouettes': Object.freeze({
        id: 'lamp-silhouettes',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.05], cpuMsBand: [0, 0.5], bytes: 0, scope: 'shared-scene-envelope' }),
        staticFallback: 'stepped-trails',
        canvas: 'stepped-trails',
    }),
    // SD-1 (look `sd1`, ShadeField.js) — the sun's shade as one `ground:shade`
    // record: the shade field's canvas (1408x1536 RGBA) over its world rect
    // through the scene fragment, in place of the sun trails of the
    // per-building and per-tree stamps. No shader work of its own: an albedo
    // fetch and discard across its rect, the scene shader on the texels it
    // shades. The field is rebuilt each time the sun's sweep leaves its
    // bucket: measured 104 times on 13 November and 187 on 15 July, about
    // once per 5 minutes of daylight (and repainted when the cast colour
    // steps, 9 colours a day). A rebuild runs in idle slices (measured in
    // review with receivers on: 66 slices, 69 ms in all, none over 4 ms,
    // landing 3.5 s or more after the bucket) and ends in one 8.25 MiB
    // canvas upload, which lands in a 25 ms frame against a 16 ms median.
    // Memory, measured on WebGL2: 12.4 MiB at rest (the 4.1 MiB field
    // buffer and the 8.25 MiB canvas; 4.8 MiB more while a rebuild runs)
    // plus the 8.25 MiB texture (`bytes`). Canvas holds the same 12.4 MiB
    // and, while it repaints, 8.25 MiB more of ImageData. MINIMAL sheds the
    // record and its texture and keeps today's sun stamps
    // (`RakingLight.castLightingFor` reads this row). No frame-time receipt
    // yet (quiet host pending): the band is [INFERENCE] the grass gust
    // course's. Canvas draws the same field canvas.
    'sundial-shade': Object.freeze({
        id: 'sundial-shade',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.24], cpuMsBand: [0, 0.01], bytes: 8650752, scope: 'shared-scene-envelope' }),
        staticFallback: 'none',
        canvas: 'shade-field',
    }),
    // SD-2 (look `sd2`, gpu/SunShade.js) — receivers take the sun's shade:
    // per sprite fragment (never terrain; a ground record only if it is a
    // sun trail) texel fetches of the shade field's RGBA8 texels on unit 2,
    // before the grade: none for a right wall or an attention record
    // (`shadeExempt`), one for any other landmark texel (the massing's
    // verdict; a second only where the massing draws nothing there), two or
    // three for a body or prop (what it stands on, the ceiling at its foot,
    // a body's canopy), one for a trail; about 30 ALU. By day it also keeps
    // the occluder companions bound (one more sample a sprite fragment,
    // `resolveOccluderChannel`), which a clear day otherwise skips. Its
    // texture is the field's second upload per rebuild (1408x1536 RGBA8,
    // 8.25 MiB, the frame after the layer's; about once per 5 minutes of
    // daylight, see `sundial-shade`); the build's texel pass and the view
    // plane (once per scenery) stay in the field's idle slices. Memory,
    // measured on WebGL2, over `sundial-shade`: 12.4 MiB of buffers (the
    // 8.25 MiB texels and the 4.1 MiB view plane; 2.1 MiB more while the
    // view plane is built) plus the 8.25 MiB texture (`bytes`), so the two
    // rows together hold 24.8 MiB and two 8.25 MiB textures. MINIMAL sheds
    // the fetches, the texture and the occluder samples
    // (`RakingLight.setFrameCastLighting` reads this row; `sundial-shade`
    // sheds the ground layer at the same level); Canvas keeps the ground
    // layer only. No frame-time receipt yet (quiet host pending): the band
    // is [INFERENCE] the footprint march's, which reads a like field per
    // light per fragment.
    'sundial-receivers': Object.freeze({
        id: 'sundial-receivers',
        levels: Object.freeze({ FULL: 'on', REDUCED: 'on', MINIMAL: 'off' }),
        cost: effectCost({ gpuMsBand: [0, 0.17], cpuMsBand: [0, 0.01], bytes: 8650752, scope: 'shared-scene-envelope' }),
        staticFallback: 'none',
        canvas: 'ground-layer-only',
    }),
});

const EFFECT_LEVEL_NAMES = ['FULL', 'REDUCED', 'MINIMAL'];

/**
 * What the named effect does at a resident quality level: `on`, a named
 * degraded mode, `off`, or a count (`light-admission`). Levels beyond MINIMAL
 * (the minimal-resident override) keep MINIMAL's row; the renderer never
 * renders below it.
 */
export function effectBudgetMode(id, level) {
    const effect = EFFECT_BUDGET[id];
    if (!effect) throw new Error(`unknown effect budget: ${id}`);
    const index = Math.min(EFFECT_LEVEL_NAMES.length - 1, Math.max(0, Math.round(Number(level) || 0)));
    return effect.levels[EFFECT_LEVEL_NAMES[index]];
}

/** Effects not at their FULL mode, in declared shedding order. */
export function shedEffectsForLevel(level) {
    const shed = [];
    for (const effect of Object.values(EFFECT_BUDGET)) {
        const mode = effectBudgetMode(effect.id, level);
        if (mode !== effect.levels.FULL) shed.push({ id: effect.id, mode });
    }
    return shed;
}
