import {
    OPEN_SEA_BAND_DEPTH, OPEN_SEA_BAND_TAIL, OPEN_SEA_BAND_WEIGHTS, OPEN_SEA_BAND_MARK_LIFT,
} from '../../SeaContract.js';
import { DEEP_DASH_DENSITY, MIST } from '../GpuFrameState.js';
import { SEA_STATE } from '../GpuWorldPolicy.js';

// 3.3 / 3.4 / 3.2 (outer) — the open sea. Every scene.a < 1 pixel below the
// horizon is shaded here on the world texel grid, under whatever the scene
// drew, with the in-map water's own pipeline so the two meet without a seam
// or hue step: the stop (CoastBake `openSeaStopAt`: stop 2 at the horizon to
// the deepest stop, 4x4 Bayer per texel), static 2:1 swell dashes and 3.1's
// deep crests one stop lighter (a storm whitecap is FOAM), the 3.2 path on
// its seaPath stop, then the water mood, cast and sun band, the C2 grade and
// V6's cap. The top rows take the sky (the plate's haze, then a four-course
// reflection band of its horizon colour, broken on marked texels); then the
// vignette and the scene pass's ground fog, every screen term read at the
// texel's centre. Weather on the sea: the island's own cloud courses and
// aerial haze, the sunlit course and C-W3 cat's paws (SEA_WEATHER_GLSL, the
// same rule the in-map open water runs, so neither fades at the map edge)
// and the forecast squall. The third cloud course fades out with the
// distance from the island by shifting its own threshold (at most two
// courses far out). Every course edge is solid with a 1-2 texel seam.
export const OPEN_SEA_GLSL = `
uniform bool u_seaOn;
uniform float u_time;
uniform vec4 u_weather;
uniform vec4 u_waterFx;
uniform float u_starlight;
uniform vec3 u_glintStops[2];
uniform float u_seaSunBand;
uniform vec3 u_fogColor;
// rgb: the sky plate's haze course, a: haze rows below the horizon (world px).
uniform vec4 u_seaHaze;
const float OPEN_SEA_BAND = ${OPEN_SEA_BAND_DEPTH.toFixed(1)};
vec3 shadeOpenSea(vec2 cell) {
    float order = waterBayer4(cell);
    int skyCourse = u_skyFar.w > 0.0 ? fresnelCourse(cell) : 3;
    // Screen terms (path width, vignette) read the texel's centre pixel, so
    // every texel stays one colour at any zoom (3.3 (c)).
    vec2 texelPx = nativePixel((cell + 0.5 + u_camera.xy) * u_camera.z);
    float t = cell.y - OPEN_SEA_HORIZON_Y;
    float excess = islandExcess(cell + 0.5);
    float clock = u_waterFx.x;
    float storm = step(0.5, u_weather.z);
    float tick = floor(u_time * 0.006 * clock);
    // N3 / N8 — the stop seams wander on the seam contours (the terrain
    // bake's outer shelf and in-map clamp read the same CPU twin, so the
    // handover stays per-texel exact) and the reflection band's course seams
    // on the smooth sea contours, never ruled straight across the frame.
    float contour = seaContourRows(cell);
    float stop = openSeaStop(openSeaDepth(cell), order);
    // The third cloud course fades with the distance from the island by
    // shifting its threshold, so its shapes shrink along their own contours
    // and no line parallel to the map edge appears: 0 within 1.5 tiles, 1
    // past 6.
    float reach = clamp((excess - 1.5) / 4.5, 0.0, 1.0);
    bool needCloudM = (u_cloud.z > 0.0 && (u_cloud.w <= 0.0 || u_seaLift > 0.0)) || u_seaSunlit > 0.0;
    float n = (needCloudM || u_squall.w > 0.0) ? cloudNoiseAt(cell) : 1.0;
    float m = needCloudM ? cloudSeamField(cell, n, order, u_seaSunlit) : n;
    float near = seaNear(excess);
    bool marked = false;
    vec3 c;
    float glint = glintDash(cell, texelPx, u_glint, u_camera.z * u_fxDivisor, tick);
    if (glint > 0.5) {
        vec3 stopColor = u_glintStops[glint > 1.5 ? 0 : 1] * mix(1.0, 0.86, u_seaSunBand);
        c = applyTimeGrade(stopColor, true);
        // NE P3.3b — lift lit moon-path stops out of the night grade like emitters:
        // the ungraded stop is a named seaPath colour, kept silver under V6 and seaPathCap.
        if (u_glint.z > 2.5 && u_waterMood.x > 0.0) {
            c = capSaturation(mix(c, stopColor * MOON_PATH_SILVER_TINT, MOON_PATH_UNGRADE_MIX * u_waterMood.x), waterMaxSat());
        }
        c = seaPathCap(c);
        marked = true;
    } else {
        // The body field (3.3 (a)): the sun-key course and each set's lit
        // slope and trough. Swell caps: static 2:1 sets led by their crest
        // strokes, dense near the island where the swell shoals, with cat's
        // paws laying extra caps (3.4); the deep crests on the shared phase
        // ride over them, two stops lighter near the island. The same rule
        // as the in-map open water.
        float s = swellPhase(cell);
        float horizonStop = stop;
        stop = seaBodyStop(cell, s, stop, excess, order);
        // SEA-2 — a set's lit slope (lighter than the row's own stop).
        bool litSlope = stop < horizonStop;
        // SEA-1 — sunlit water lifts outside the cloud shade.
        if (u_cloud.w > 0.0) stop = seaLiftedStop(stop, u_seaLift, m, order);
        // SEA-3 — a calm sea lays no caps and no deep dashes; a fresh one
        // gathers more cap clusters and runs whitecap streak rows downwind.
        bool calm = seaCalm();
        float paw = calm ? 0.0 : seaPawCaps(cell, order);
        if (seaFresh()) paw += ${SEA_STATE.freshCaps.toFixed(2)};
        float cap = calm ? 0.0 : swellCap(cell, s, near, paw);
        float lighter = cap;
        bool whitecap = false;
        if (clock > 0.0 && !calm) {
            float lit = deepSwellLit(cell, tick, storm, ${DEEP_DASH_DENSITY.toFixed(2)});
            whitecap = lit > 1.5;
            if (lit > 0.5) lighter = max(lighter, near > 0.8 ? 2.0 : 1.0);
        }
        float streak = clock > 0.0 ? seaStreakAt(cell) : 0.0;
        if (streak > 1.5) whitecap = true;
        else if (streak > 0.5) lighter = max(lighter, 1.0);
        marked = lighter > 0.0 || whitecap;
        // Sun on water: one stop lighter where the cloud field is lowest.
        if (u_seaSunlit > 0.0 && m < u_seaSunlit) lighter += 1.0;
        // NE v0.67.1 F — night-dim whitecaps; starlight stays un-dimmed.
        vec3 albedo = whitecap ? WATER_FOAM * foamNightScale() : seaStopRgb(max(stop - lighter, 0.0));
        if (starlightAt(cell, cap, u_starlight, tick)) albedo = WATER_FOAM_CREST;
        // SEA-1 — the sun band's dim fades out with the look (the lift replaces it).
        c = applyWaterMood(albedo) * WATER_CAST * mix(1.0, 0.86, u_seaSunBand * (1.0 - u_cloud.w));
        c = capSaturation(applyWaterSky(applyTimeGrade(c, true), skyCourse), waterMaxSat());
        // SEA-2 / SEA-3 — lit slopes and static caps (never the body, a
        // trough, a moving dash or foam) and a calm sea's glassy lanes take
        // the sky's hue at their own value: the warm horizon inside the
        // sun's road, the cool water sky outside it.
        float take = !whitecap && (litSlope || cap > 0.0) ? u_seaState.x : 0.0;
        if (calm && seaCalmLane(cell)) take = max(take, ${SEA_STATE.laneWeight.toFixed(2)});
        if (take > 0.0 && skyCourse == 3) {
            vec3 sky = inSunRoad(cell, texelPx, u_glint, u_camera.z * u_fxDivisor) ? u_skyFar.rgb : u_waterSky.rgb;
            c = capSaturation(seaSkyHue(c, sky, take), waterMaxSat());
        }
    }
    float hazeRows = u_seaHaze.a;
    // 3.3 (d) / WS-11 — the sky-reflection band: the sky's own horizon colour
    // (warm at golden hour, like the path is the sun's) in four courses fading
    // into the sea, held at HSL L <= 0.70 like the path; V6's cool cap rules
    // the sea body below it. Its seams follow the swell contours, deepening
    // from level at the haze. A swell mark (a cap, a crest) is broken out of
    // its course by catching more of the sky (OPEN_SEA_BAND_MARK_LIFT heavier), so the
    // band carries the sea's texture as light marks; the path keeps its stop.
    // Under the haze courses the band holds its first course, so the haze
    // hands to the band without a darker row between them.
    float band = max(0.0, t - hazeRows) + floor(contour * clamp((t - hazeRows) / 96.0, 0.0, 1.0) + 0.5);
    if (glint < 0.5 && band < OPEN_SEA_BAND) {
        // Four solid courses, each handing to the next in a 2-row seam; the
        // last dithers out into the sea over OPEN_SEA_BAND_TAIL of its depth.
        float p = band / OPEN_SEA_BAND * 4.0;
        float k = floor(p);
        float seam = k > 2.5 ? ${OPEN_SEA_BAND_TAIL.toFixed(2)} : 8.0 / OPEN_SEA_BAND;
        if (p - k > 1.0 - seam && (p - k - (1.0 - seam)) / seam > order) k += 1.0;
        float w = k < 0.5 ? ${OPEN_SEA_BAND_WEIGHTS[0].toFixed(2)} : k < 1.5 ? ${OPEN_SEA_BAND_WEIGHTS[1].toFixed(2)}
            : k < 2.5 ? ${OPEN_SEA_BAND_WEIGHTS[2].toFixed(2)} : k < 3.5 ? ${OPEN_SEA_BAND_WEIGHTS[3].toFixed(2)} : 0.0;
        if (marked && w > 0.0) w += ${OPEN_SEA_BAND_MARK_LIFT.toFixed(2)};
        c = seaPathCap(mix(c, u_seaSky, w));
    }
    if (t < hazeRows) {
        // Three solid haze courses meeting the sky plate, 1-row seams.
        float p = t / hazeRows * 3.0;
        float k = floor(p);
        float seam = min(1.0, 3.0 / hazeRows);
        if (p - k > 1.0 - seam && (p - k - (1.0 - seam)) / seam > order) k += 1.0;
        c = mix(c, u_seaHaze.rgb, k < 0.5 ? 1.0 : k < 1.5 ? 0.6 : k < 2.5 ? 0.28 : 0.0);
    }
    c = applyGradeVignette(c, texelPx, u_nativeResolution);
    if (u_mist.w > 0.0) {
        // MS-1 — the low mist on open water: fair/frosty-dawn radiation mist
        // hugs the island coves and tapers offshore, while fog weather holds;
        // marked swell crests rise one course.
        if (u_mist.x > 0.0) {
            float fogHold = clamp(u_weather.y / 0.55, 0.0, 1.0);
            // Near the island (excess <= 1.5) both factors are 1, the coast
            // water's mistNear, so the handover at the map edge shows no seam.
            float nearIsland = clamp(1.0 - max(0.0, excess - 1.5) / 7.5, 0.0, 1.0);
            float seaMistNear = mix(mix(0.18, 0.82, fogHold), 1.0, nearIsland)
                * mix(clamp((t - hazeRows) / 140.0, 0.28, 1.0), 1.0, max(fogHold, nearIsland));
            float crestH = marked ? clamp((excess - 0.5) / 2.0, 0.0, 1.0) * ${MIST.coursePx.toFixed(1)} : 0.0;
            // NE v0.67.1 M — silver-indigo tint on clear-night water mist; fog keeps u_fogColor.
            float nightWaterMist = smoothstep(0.5, 1.0, u_waterMood.x) * smoothstep(0.45, 0.65, seaMistNear) * (1.0 - clamp(u_weather.y / 0.30, 0.0, 1.0));
            vec3 mistColor = mix(u_fogColor, vec3(0.20, 0.28, 0.42), nightWaterMist);
            float course = mistCourse(cell + 0.5, crestH, seaMistNear, false, waterBayer4(floor(cell * 0.5)));
            vec3 crestTint = course == 1.0 ? mix(mistColor, u_skyFar.rgb, 0.22 * u_dawnShare) : mistColor;
            c = applyMist(c, course, crestTint, false);
        }
    } else {
        // The scene pass's ground fog at elevation 0 (luma rise held at 0.06).
        float groundFog = clamp(u_weather.y, 0.0, 1.0) * smoothstep(0.18, 0.98, 1.0 - texelPx.y / max(1.0, u_nativeResolution.y));
        vec3 fogged = mix(c, u_fogColor, groundFog * 0.48);
        float fogRise = dot(fogged - c, GRADE_LUMA);
        if (fogRise > 0.06) fogged = mix(c, fogged, 0.06 / fogRise);
        c = fogged;
    }
    float shade = 0.0;
    if (u_cloud.z > 0.0) {
        // At most two courses on the open sea: the third fades out past the
        // island as its threshold climbs above the field.
        shade = step(u_cloudThresholds.x, m) + step(u_cloudThresholds.y, m) + step(mix(u_cloudThresholds.z, 1.2, reach), m);
    }
    // SEA-1 — no cloud multiply on open water: its shade is the lift's one
    // stop (seaLiftedStop); the squall keeps its courses.
    if (u_cloud.w > 0.0) shade = 0.0;
    float cloudDark = shade * u_cloud.z;
    shade = max(shade, squallShade(cell, n, order));
    if (shade > 0.0) c *= vec3(1.0) - max(cloudDark, shade * 0.085) * vec3(1.0, 0.96, 0.84);
    // N3 — the aerial haze's courses on water follow the swell contours (the
    // in-map water takes the same rows, SCENE_FRAGMENT), never a ruled line.
    c = applyAerialHaze(c, order, (cell.y + 0.5 + seaContourRows(cell) + u_camera.y) * u_camera.z, false);
    if (skyCourse < 3) { return seaReceiver(c); }
    return c;
}`;
