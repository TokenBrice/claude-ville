import { clamp01, hexToRgbObj } from '../../domain/utils/ColorMath.js';
import { BUILDING_DEFS } from '../../config/buildings.js';
import { fillPixelEllipse } from './PixelShapes.js';
import { groundCourseHeight, normalizeLightSource } from './LightSourceRegistry.js';
import { dayShiftFor, sourceEnergyFor } from './AtmosphereState.js';
import { buildingCenterToWorld } from './Projection.js';
import { liquidPrecipitation } from './GroundState.js';
import { lampCourseAt } from './GradeEvaluator.js';
import { lampRoundFor } from './LamplighterRound.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { frontEdgeFoot, landmarkFootprint } from './FootprintField.js';
import { GPU_LANDMARK_IDS } from './gpu/GpuSceneBuilder.js';
import { DAYTIME_WORK_BLOOM_CORE, isDaytimeHighEnergyBuilding } from './gpu/GpuWorldPolicy.js';
import {
    KEEPER_ROOM_GATE,
    ROUTING_ROOM_GATE,
    advanceNightOccupancyGate,
    buildingEmissiveGate,
    nightWindowGate,
} from './NightOccupancyGate.js';
import {
    getBuildingBeaconBase,
    getBuildingDoorSpillDescriptor,
    getBuildingEffectAnchor,
    getBuildingWindowColor,
    getBuildingWindowRects,
    windowRectBounds,
} from './BuildingVisualRegistry.js';
import { readPixels } from './RoomGlass.js';
import { mirrorRowOf, waterlineProfile } from './CoastBake.js';
import {
    APERTURE_GLASS_SNAP,
    APERTURE_REGISTRY_CLEARANCE,
    apertureIntensity,
    aperturePoolColor,
    apertureOverRoof,
    apertureRadius,
} from './ApertureLights.js';
import { pharosFlashCourseAt } from './buildings/WatchtowerPainters.js';

export const FORGE_GLOW_BASELINE = 0.22;

// 4.6 / NE P1.2 — architecture that stays lit through a sleeping town: the
// Pharos and the Harbor quay lantern are safety lights, not work signals, on
// GPU and Canvas alike.
const REST_SAFETY_LIGHT_TYPES = new Set(['watchtower', 'harbor']);

export const WATCHTOWER_LANTERN_FIRE = Object.freeze(getBuildingEffectAnchor('watchtower', 'lanternFire', {
    flame: [200, 68],
    light: [200, 66],
    particle: [200, 66],
}));

// Missing-manifest light fallbacks aligned with manifest.yaml. Consulted ONLY
// when an asset entry omits manifest light definitions (never layered over
// manifest lights).
const BUILDING_LIGHT_FALLBACKS = Object.freeze({
    forge: Object.freeze({ at: [73, 190], color: '#ff8a33', radius: 80, overlay: 'atmosphere.light.fire-glow', fire: true }),
    mine: Object.freeze({ at: [76, 178], color: '#ffb84d', radius: 80, overlay: 'atmosphere.light.lantern-glow' }),
    taskboard: Object.freeze({ at: [124, 108], color: '#ffb347', radius: 80, overlay: 'atmosphere.light.fire-glow' }),
    archive: Object.freeze({ at: [245, 178], color: '#ffcf7a', radius: 108, overlay: 'atmosphere.light.lantern-glow' }),
    harbor: Object.freeze({ at: [18, 150], color: '#ffd37a', radius: 96, overlay: 'atmosphere.light.lantern-glow' }),
});

const LIGHT_SOURCE_REGISTRY = Object.freeze({
    watchtower: Object.freeze([
        Object.freeze({
            kind: 'point',
            role: 'fixture',
            at: WATCHTOWER_LANTERN_FIRE.light,
            foot: WATCHTOWER_LANTERN_FIRE.foot,
            color: '#f0a850',
            fire: true,
            // 2.7 — a 2.5D ground radius from the tower base: the gallery
            // masonry near the lantern is lit and the base takes one course.
            radius: 200,
            overlay: 'atmosphere.light.fire-glow',
        }),
    ]),
});

// 2.6 — `fire: true` marks flame sources that breathe in stepped quanta. A
// `torch` emitter is fire only where its building's manifest declares an
// emissive `kind: fire` source on that emitter geometry (the Command gate
// braziers); glazed flameless lanterns stay steady.
const EMITTER_LIGHTS = Object.freeze({
    torch: Object.freeze({ color: '#ffbc62', radius: 42, overlay: 'atmosphere.light.fire-glow' }),
    signal: Object.freeze({ color: '#ffd37a', radius: 48, overlay: 'atmosphere.light.lantern-glow' }),
    forgeEmber: Object.freeze({ color: '#ff8a33', radius: 42, overlay: 'atmosphere.light.fire-glow', fire: true }),
    forgeSpark: Object.freeze({ color: '#ff9f3f', radius: 34, overlay: 'atmosphere.light.fire-glow', fire: true }),
});

// Water reflection shares the lantern's warm fire ramp (`beaconFire[4]`) and
// flashes in step with the lantern across WebGPU, WebGL2, and Canvas.
export const LIGHTHOUSE_COLUMN_COLOR = ART_RAMPS.beaconFire[4];
const LIGHTHOUSE_COLUMN_GAIN = 1.4;
const LIGHTHOUSE_COLUMN_REACH = 1.2;
export const LIGHTHOUSE_COLUMN_FLASH_GAINS = Object.freeze([1, 1.15, 1.3, 1.45]);

// AD-6 — no flash by day. The Lighthouse lamps draw only once the lamp course
// reaches `settling` (GradeEvaluator.lampCourseAt), the same minutes at which
// the grade keys hand the island to its lamps. Weather never promotes it (a
// stormy noon is still day) and neither does distress: action-needed agents
// live on T1 plates and the top bar (V3).
const LAMP_COURSE_SETTLING = 1;

// 2.7 — the Pharos flash and column wait for full lamplight (course 2): none
// through the dusk settling course and none at dawn once the lamps start dropping.
export const LAMP_COURSE_LAMPLIGHT = 2;

export function lampCourseFor(atmosphere) {
    const minute = Number(atmosphere?.clock?.minuteOfDay);
    if (!Number.isFinite(minute)) return 0;
    return lampCourseAt(minute, dayShiftFor(atmosphere));
}

export function lampsLitAt(atmosphere) {
    return lampCourseFor(atmosphere) >= LAMP_COURSE_SETTLING;
}

// D4 — a building's `lamps` cycle (the Pharos lens, Command's braziers)
// catches on the Lamplighter's Round at the building's centre tile: the
// Pharos first. Only reached with motion on (reduced motion runs no cycle).
export function lampCycleCaught(atmosphere, type) {
    const def = BUILDING_DEFS.find(building => building.type === type);
    if (!def) return true;
    return lampRoundFor(atmosphere)(def.x + def.width / 2, def.y + def.height / 2);
}

// Work tier (V8, `_workTierFor`) -> (emitter chance ×, light radius ×,
// occupancy scalar 0..1). Occupancy feeds window warmth via 0.45 + 0.55 * scalar.
// Observed-tool recency drives the activity plate via `_buildingActivityInfo`.
export const PRESENCE_TIER_TABLE = Object.freeze({
    dormant:  { emitter: 0.3, radius: 0.85, occupancy: 0 },
    occupied: { emitter: 1.0, radius: 1.0, occupancy: 0.7 },
    busy:     { emitter: 1.6, radius: 1.15, occupancy: 1 },
});

// 3.1 — halo area is capped by authored source geometry, not by how dark the
// sky is. The widest authored lamps (Pharos 108 px, Harbor/Lighthouse 96 px)
// used to reach ~140 px of soft halo at night and rivalled the work they lit;
// the cap keeps every ambient halo inside one reviewed ceiling while the
// emissive core and near-receiver spill keep their full energy (D4).
export const SOURCE_HALO_RADIUS_CAP = 76;

// Keep the Command gate between its watchfires and the Tavern hearth
// inside the arcade. Only their primary pools contract, never room light.
const FRONTAGE_RADIUS = Object.freeze({ command: 46, tavern: 42 });

// The light point can be on a painted tread or a recessed hearth. Its
// surface code there describes the floor. Stand the pool at the opening
// instead, with the facing of the masonry either side of it. All points
// are sprite-local and take the building's actual rise in toWorld.
const SW = Object.freeze([-Math.SQRT1_2, Math.SQRT1_2]);
const SE = Object.freeze([Math.SQRT1_2, Math.SQRT1_2]);
const ARCHIVE_STEP = getBuildingEffectAnchor('archive', 'step');
const DOORS = Object.freeze({
    command: { foot: getBuildingEffectAnchor('command', 'hall'), normal: SW, color: '#ffad65' },
    archive: { foot: ARCHIVE_STEP, normal: SE, color: '#ffbf80' },
    forge: { foot: getBuildingEffectAnchor('forge', 'spill'), normal: SW, color: ART_RAMPS.emissive[0] },
    mine: { foot: getBuildingEffectAnchor('mine', 'railFrom'), normal: SW, color: '#ffb269' },
    portal: { foot: getBuildingEffectAnchor('portal', 'gate'), normal: SW },
    // The hearth faces the open arcade. The pool starts just inside the arch.
    tavern: { foot: [180, 211], normal: SW, color: '#ffa963' },
});
// The counting-house door is on the SE face below the sign, west of the bay.
const HARBOR_DOOR = Object.freeze({
    at: [137, 149], foot: [137, 162], normal: SE, role: 'aperture', radius: 40, color: '#ffb978',
});

function lerp(a, b, t) {
    return a + (b - a) * t;
}

function hexToRgb(hex) {
    const text = String(hex || '').replace('#', '');
    const normalized = text.length === 3
        ? text.split('').map(char => char + char).join('')
        : text.padEnd(6, '0').slice(0, 6);
    return hexToRgbObj(`#${normalized}`);
}

export function mixHex(a, b, t) {
    const from = hexToRgb(a);
    const to = hexToRgb(b);
    return `rgb(${Math.round(lerp(from.r, to.r, t))}, ${Math.round(lerp(from.g, to.g, t))}, ${Math.round(lerp(from.b, to.b, t))})`;
}

export function nightShiftLit(type) {
    return this._litGateByType.get(type)?.value || 0;
}

export function buildingNightWindowGate() {
    return nightWindowGate(lampCourseFor(this.atmosphereState));
}

export function emissiveGateFor(building) {
    // B3-03' — a banked hearth emits nothing: the mask covers the painted
    // fire, so no emitter cut or light may restate it. The mask's ember
    // floor carries its own part gate (VQ-8, `partDrawsFor`).
    if (this._restMaskShowing(building)) return 0;
    const gate = buildingEmissiveGate(
        lampCourseFor(this.atmosphereState),
        this._nightShiftLit(building?.type),
    );
    // NE v0.67.1 PT — calm the awake Portal's night emission/bloom 30% so
    // the central plaza holds first glance; daytime stays unchanged.
    if (building?.type === 'portal') return gate * (1 - 0.30 * this._nightWindowGate());
    return gate;
}

// Shared ungraded warm crown halo and Pharos light characteristic on the
// Canvas/GPU overlay.
export function drawLanternLight(ctx) {
    for (const building of this.buildings) {
        if (building.type !== 'watchtower') continue;
        const entry = this.assets.getEntry(`building.${building.type}`);
        const center = this._buildingScreenCenter(building);
        const [anchorX, anchorY] = this.assets.getAnchor(entry?.id || `building.${building.type}`);
        const [flameX, flameY] = WATCHTOWER_LANTERN_FIRE.flame;
        this._drawWatchtowerFire(ctx, {
            x: Math.round(center.x - anchorX + flameX),
            y: Math.round(center.y - anchorY + flameY),
        });
    }
}

export function forgeGlowIntensity() {
    return clamp01(this._forgeGlow);
}

// Global beacon intensity (0..1): emitters/window-warmth/light glow all
// breathe with it as night deepens or a storm rolls in. Slow band, driven by
// AtmosphereState's time-of-day/weather lighting. Reduced motion holds a
// static mid value so the village stays lit without per-frame change.
function beaconIntensity(sprite, lightingState = sprite.lightingState) {
    if (!sprite.motionScale) return 0.5;
    const value = lightingState?.beaconIntensity
        ?? sprite.atmosphereState?.lighting?.beaconIntensity;
    return Number.isFinite(value) ? clamp01(value) : 0.5;
}

// Per-building beacon multiplier (0..1) blending the global intensity with a
// per-type base so strong emitters react fully and quiet ones hold back.
export function beaconScaleFor(buildingType, lightingState = this.lightingState) {
    if (!buildingType) return 1;
    return beaconIntensity(this, lightingState) * getBuildingBeaconBase(buildingType);
}

// True while a working visitor keeps the watch at the Lighthouse (V8).
// Reads only the watchtower's own work signal; never errored, attention,
// or other buildings' state.
export function lighthouseWatched() {
    const building = this.buildings?.find?.(b => b.type === 'watchtower');
    if (!building) return false;
    const count = this.partGates?.workingCount?.('watchtower')
        ?? this._workingVisitorCountFor?.(building) ?? 0;
    return count > 0;
}

// Water-only reflection of the lantern fire, clock-gated at full lamplight
// and flashing in step with the lantern on all three backends.
export function lighthouseColumnSource(lightingState = this.lightingState) {
    if (lampCourseFor(this.atmosphereState) < LAMP_COURSE_LAMPLIGHT) return null;
    const energy = sourceEnergyFor(lightingState ?? this.atmosphereState?.lighting);
    if (!(energy.core > 0.02)) return null;
    const source = this._staticLightSources().find(light => light.buildingType === 'watchtower');
    const drop = this._lighthouseMirrorDrop();
    if (!source || drop == null) return null;
    const ms = typeof this._partClockMs === 'function' ? this._partClockMs() : 0;
    const flash = pharosFlashCourseAt(ms, this._lighthouseWatched(), this.motionScale ?? 1);
    return normalizeLightSource({
        ...source,
        id: `${source.id}:column`,
        color: LIGHTHOUSE_COLUMN_COLOR,
        intensity: energy.core * LIGHTHOUSE_COLUMN_GAIN * LIGHTHOUSE_COLUMN_FLASH_GAINS[flash],
        radius: Math.min(source.radius * energy.halo, SOURCE_HALO_RADIUS_CAP),
        height: drop,
        waterOnly: true,
        columnReach: LIGHTHOUSE_COLUMN_REACH,
        origin: source.origin || { x: source.x, y: source.y },
    }, {
        buildingType: source.buildingType,
        building: source.building,
    });
}

// 2.9 — where the lamp sits in its tower's mirror, in world px below the
// lamp's foot: CoastBake mirrors each sprite column about its own
// waterline (`waterlineProfile`), a tall tower squashed so the whole
// shaft and lantern fit its reach (`mirrorRowOf`), so the lamp's column
// starts under the mirrored lantern, never a full tower height below the
// waterline. Read once from the tower sprite (null until it has loaded).
export function lighthouseMirrorDrop() {
    if (this._lighthouseMirrorDropValue != null) return this._lighthouseMirrorDropValue;
    const entry = this.assets.getEntry('building.watchtower');
    const image = this.assets.get(entry?.id || 'building.watchtower');
    const w = image?.naturalWidth || image?.width || 0;
    const h = image?.naturalHeight || image?.height || 0;
    const data = w && h ? readPixels(image, w, h) : null;
    const foot = WATCHTOWER_LANTERN_FIRE.foot;
    if (!data || !foot) return null;
    const [lampX, lampY] = WATCHTOWER_LANTERN_FIRE.light;
    const axis = waterlineProfile({ w, h, data }, 0).axis[Math.round(lampX)];
    if (axis == null) return null;
    this._lighthouseMirrorDropValue = Math.max(0, axis + mirrorRowOf(h, axis - lampY) - foot[1]);
    return this._lighthouseMirrorDropValue;
}

// Light sources for water/wall additive light passes (Phase 2.5.5).
// `overlay` is the atmosphere sprite id used for the additive reflection.
//
// 3.1 — every source reads the shared exposure envelope instead of the old
// stack of continuous boosts (`lightBoost` x window warmth x beacon x
// presence). Occupancy still decides *whether* and *how strongly* a place
// is lit; the envelope decides how much energy that light may spend, and
// `SOURCE_HALO_RADIUS_CAP` caps halo area by authored source geometry, so
// the wide Lighthouse and Harbor lamps stop out-glowing the work (D4).
// 2.4 — plus every lit window, lantern and opening of the landmarks'
// emissive art (`_apertureSources`), each gated by its own room.
export function getLightSources(lightingState = this.lightingState) {
    const energy = sourceEnergyFor(lightingState ?? this.atmosphereState?.lighting);
    const windowWarmth = this.atmosphereState?.reactions?.windowWarmth || 0;
    // A wet sill picks up one extra course of reflected light. Hold three
    // widths so the Canvas stamps stay stable.
    const wetRim = Math.round(liquidPrecipitation(this.atmosphereState) * 2) * 2;
    const staticSources = this._staticLightSources();
    const apertures = this._apertureSources();
    const standIns = this._apertureStandIns;
    const nightGate = this._nightWindowGate();
    const lampsLit = lampsLitAt(this.atmosphereState);
    const harborLightAt = this.assets?.getEntry?.('building.harbor')?.lightSource
        || BUILDING_LIGHT_FALLBACKS.harbor?.at;
    const harborLightId = Array.isArray(harborLightAt)
        ? `building.harbor.point.${Math.round(harborLightAt[0])}.${Math.round(harborLightAt[1])}`
        : null;
    const out = [];
    for (const source of staticSources) {
        // The Lighthouse fire lights no ground, apron, steps or masonry.
        // Its own light is the stepped Bayer-dithered crown halo and Pharos
        // light characteristic (_drawWatchtowerFire); 2.9 adds its flashing
        // warm column on the water through `lighthouseColumnSource`, fed to
        // the resident loop only (no pool, cast or wet reflection reads it).
        if (source.buildingType === 'watchtower') continue;
        // NE P1.2 — Command's gate braziers (`emitters.torch`/`torch2`,
        // `fire: true`) and the Harbor quay lantern (`lightSource`,
        // REST_SAFETY_LIGHT_TYPES) are lamp-clock fixtures gated by the
        // Lamplighter's Round, never occupancy, on GPU and Canvas alike.
        const isCommandBrazier = source.buildingType === 'command' && source.fire === true;
        const isHarborQuayLamp = REST_SAFETY_LIGHT_TYPES.has(source.buildingType)
            && (!harborLightId
                || source.id === harborLightId
                || !String(source.id || '').startsWith('building.harbor.point.'));
        const isLampFixture = isCommandBrazier || isHarborQuayLamp;
        // V8 — only real work (isWorkingVisitor) warms a building's light;
        // seated, queued or passing bodies leave it exactly as empty.
        const working = !isLampFixture && source.building ? this._workingVisitorCountFor(source.building) : 0;
        let activity = working > 0 ? 1.12 : 1;
        let alpha = source.alpha;
        if (source.buildingType === 'forge') {
            activity = 0.58 + this._forgeGlowIntensity() * 0.74;
        }
        const warmthBoost = source.kind === 'beam' ? 0 : windowWarmth * 0.16;
        const typeResponse = source.kind === 'beam'
            ? 1
            : 0.62 + 0.38 * getBuildingBeaconBase(source.buildingType);
        const presenceRadiusMult = !isLampFixture && source.building
            ? PRESENCE_TIER_TABLE[this._workTierFor(source.building)].radius
            : 1;
        const rim = !isLampFixture && source.role === 'aperture' && nightGate > 0 ? wetRim : 0;
        const halo = Math.min(source.radius * energy.halo + rim, SOURCE_HALO_RADIUS_CAP);
        const radius = Math.min(halo * presenceRadiusMult, SOURCE_HALO_RADIUS_CAP);
        // A registry point standing on a room's glass (`_apertureSources`)
        // is that room's light: it takes the room's gate, never the
        // building's, so a lit room lights and a dark room stays dark.
        const standIn = isLampFixture ? 0 : (standIns?.get(source) || 0);
        const emissiveGate = isLampFixture
            ? (lampsLit && (this.motionScale <= 0 || lampCycleCaught(this.atmosphereState, source.buildingType)) ? 1 : 0)
            : standIn > 0
                ? 1 - nightGate + this._roomApertureGate(source.buildingType, standIn - 1)
                : source.buildingType ? this._emissiveGateFor(source.building) : 1;
        const workOpen = !isLampFixture && source.buildingType
            ? (this.partGates?.isOpen?.(`work.${source.buildingType}`) ?? (working > 0))
            : false;
        const sourceCore = energy.bucket === 'daylight'
            && standIn === 0
            && !isLampFixture
            && isDaytimeHighEnergyBuilding(source.buildingType, workOpen, emissiveGate)
            ? DAYTIME_WORK_BLOOM_CORE
            : energy.core;
        const intensity = (activity + warmthBoost) * typeResponse * sourceCore * emissiveGate;
        if (intensity < 0.02) continue;
        if (alpha != null) alpha *= sourceCore * emissiveGate;
        out.push(normalizeLightSource({
            ...source,
            ...(isLampFixture ? { role: 'fixture', normal: null } : {}),
            intensity,
            radius,
            alpha,
            origin: source.origin || { x: source.x, y: source.y },
        }, {
            buildingType: source.buildingType,
            building: source.building,
        }));
    }
    // NE v0.67.1 K — Keeper's cottage hearth: steady lamp-clock fixture at the cottage door.
    if (lampsLit && (this.motionScale <= 0 || lampCycleCaught(this.atmosphereState, 'watchtower'))) {
        const intensity = 0.55 * energy.core;
        if (intensity >= 0.02) {
            for (const building of this.buildings || []) {
                if (building.type !== 'watchtower') continue;
                const entry = this.assets?.getEntry?.('building.watchtower');
                const center = this._buildingScreenCenter?.(building);
                const baseAnchor = this.assets?.getAnchor?.(entry?.id || 'building.watchtower');
                if (!center || !baseAnchor) continue;
                const origin = { x: center.x - baseAnchor[0] + 96, y: center.y - baseAnchor[1] + 314 };
                const ground = { x: center.x - baseAnchor[0] + 90, y: center.y - baseAnchor[1] + 334 };
                out.push(normalizeLightSource({
                    id: `building.watchtower.cottage-hearth.${building.position?.tileX ?? 0}.${building.position?.tileY ?? 0}`,
                    kind: 'point',
                    role: 'fixture',
                    x: origin.x,
                    y: origin.y,
                    origin,
                    ground,
                    height: Math.max(0, ground.y - origin.y),
                    normal: null,
                    landmarkId: GPU_LANDMARK_IDS.watchtower || 0,
                    color: '#ffc95e',
                    radius: 64,
                    intensity,
                    overlay: 'atmosphere.light.lantern-glow',
                    buildingType: 'watchtower',
                    building,
                }, {
                    buildingType: 'watchtower',
                    building,
                }));
            }
        }
    }
    for (const source of this._ritualLightSources(energy.core)) out.push(withLightFoot(this, source, 'point'));
    for (const source of this._forgeSpillLightSources(energy.core)) out.push(source);
    for (const source of this._archiveSpillLightSources(energy.core)) out.push(source);
    // 2.4 / NE P3.1 — the lit panes and openings of each landmark's
    // emissive art: a room's glass emits its aperture pool only when its
    // roomGate exceeds ROOM_APERTURE_GATE_MIN (0.5), so a keeper pane at
    // 0.40 lights glass only while routing (0.6) and arrived work (1.0)
    // lay street pools; off-glass lanterns/openings follow the building's
    // night shift (a real worker inside, V8), each on its own wall base.
    for (const aperture of apertures) {
        const type = aperture.building.type;
        const template = aperture.template;
        const gate = template.group > 0
            ? this._roomApertureGate(type, template.group - 1)
            : this._nightShiftLit(type) * nightGate;
        if (!(gate > 0)) continue;
        const intensity = apertureIntensity(template.area, energy.core, gate);
        if (intensity < 0.02) continue;
        out.push(normalizeLightSource({
            ...aperture.source,
            intensity,
            radius: apertureRadius(template.area, aperture.drop, template.group > 0 ? wetRim : 0),
        }, {
            buildingType: type,
            building: aperture.building,
        }));
    }
    return out;
}

// Heavy reading warms just the inner steps of the occupied door's pool.
// The counter is village-wide, so only an arrived reader can raise it.
export function archiveSpillLightSources(coreEnergy = 1) {
    const readIntensity = this._archiveReadIntensity || 0;
    if (readIntensity <= 0.4) return [];
    const strength = clamp01((readIntensity - 0.4) / 0.6);
    const sources = [];
    for (const building of this.buildings) {
        if (building.type !== 'archive') continue;
        const gate = this._nightShiftLit(building.type) * this._nightWindowGate();
        if (!(gate > 0)) continue;
        const entry = this.assets.getEntry(`building.${building.type}`);
        const center = this._buildingScreenCenter(building);
        const baseAnchor = this.assets.getAnchor(entry?.id || `building.${building.type}`);
        const [stepX, stepY] = ARCHIVE_STEP;
        sources.push(normalizeLightSource({
            id: `archive:${building.position?.tileX ?? 0}.${building.position?.tileY ?? 0}:spill`,
            kind: 'spark',
            role: 'aperture',
            normal: SE,
            landmarkId: GPU_LANDMARK_IDS.archive,
            origin: {
                x: center.x - baseAnchor[0] + stepX,
                y: center.y - baseAnchor[1] + stepY,
            },
            color: '#ffd98a',
            radius: 32 + strength * 8,
            intensity: (0.32 + strength * 0.36) * coreEnergy * gate,
            alpha: (0.12 + strength * 0.16) * coreEnergy * gate,
            overlay: 'atmosphere.light.lantern-glow',
            buildingType: building.type,
            building,
        }, {
            buildingType: building.type,
            building,
        }));
    }
    return sources;
}

// Ground-spill light from the forge molten pool: when the smithy is hot and
// the world is dark, the apron glow bleeds onto adjacent tiles/water via the
// screen-composite light path. Brightness tracks _forgeGlow (#11); as a
// fire source it breathes in the stepped quanta of 2.6 (`fire: true`,
// applied once per frame by the renderer), never a continuous sine. V8 —
// it stands on the Forge's own night shift, like its registry hearth.
export function forgeSpillLightSources(coreEnergy = 1) {
    const night = clamp01(this.atmosphereState?.reactions?.nightReflection ?? 0);
    const heat = clamp01((this._forgeGlowIntensity() - FORGE_GLOW_BASELINE) / (1 - FORGE_GLOW_BASELINE));
    const sources = [];
    for (const building of this.buildings) {
        if (building.type !== 'forge') continue;
        const strength = night * heat * this._emissiveGateFor(building);
        if (strength <= 0.05) continue;
        const entry = this.assets.getEntry(`building.${building.type}`);
        const center = this._buildingScreenCenter(building);
        const baseAnchor = this.assets.getAnchor(entry?.id || `building.${building.type}`);
        sources.push(normalizeLightSource({
            id: `forge:${building.position?.tileX ?? 0}.${building.position?.tileY ?? 0}:spill`,
            kind: 'spark',
            role: 'aperture',
            normal: SW,
            landmarkId: GPU_LANDMARK_IDS.forge,
            origin: {
                x: center.x - baseAnchor[0] + DOORS.forge.foot[0],
                y: center.y - baseAnchor[1] + DOORS.forge.foot[1],
            },
            color: '#ff9a4d',
            intensity: strength * coreEnergy,
            radius: 52 + strength * 18,
            alpha: strength * 0.4 * 0.9 * coreEnergy,
            fire: true,
            overlay: 'atmosphere.light.fire-glow',
            buildingType: building.type,
            building,
        }, {
            buildingType: building.type,
            building,
        }));
    }
    return sources;
}

// V5 / 2.1 — a building light's foot, height and facing. An authored
// `foot` (sprite px, the space of `at`) stands a free fixture on its own
// base (the Lighthouse lamp on its tower); otherwise the source is a
// facade aperture whose foot lies straight below it, facing the face it
// is on, so it lights the street in front of that face and never its own
// wall. On a 2.3 surface-coded landmark the occluder sidecar at the
// source pixel says how high above the ground it is (R) and which face it
// is on (B): a window's foot is its wall's base, a lamp on steps or a
// deck stands on them. Otherwise the foot is the footprint's front edge
// (BUILDING_DEFS through tileToWorld), and a source already at or in
// front of that edge (a doorstep, an apron spill) stands on its own point.
export function lightFootFor(building, origin, source = null, toWorld = null) {
    const landmarkId = GPU_LANDMARK_IDS[building?.type] || 0;
    if (Array.isArray(source?.foot) && toWorld) {
        const ground = toWorld(source.foot);
        return { ground, height: Math.max(0, ground.y - origin.y), normal: source.normal || null, role: source.role || (source.normal ? 'aperture' : 'fixture'), landmarkId };
    }
    const surface = Array.isArray(source?.at) ? this._surfaceCodeAt(building?.type, source.at) : null;
    if (surface) {
        const wall = surface.face === 1 || surface.face === 2;
        const role = source?.role && (wall || source.role !== 'aperture') ? source.role : wall ? 'aperture' : 'fixture';
        return {
            ground: { x: origin.x, y: origin.y + surface.height },
            height: surface.height,
            normal: wall ? [surface.face === 1 ? -Math.SQRT1_2 : Math.SQRT1_2, Math.SQRT1_2] : null,
            role,
            landmarkId,
        };
    }
    const foot = frontEdgeFoot(landmarkFootprint(building), origin.x);
    // The plan footprint is at sea level. Roof windows and the first frame
    // before a sidecar loads must use the same support as the drawn sprite.
    foot.y += this._buildingScreenCenter(building).y - buildingCenterToWorld(building, null).y;
    if (origin.y >= foot.y - 1) {
        // On or in front of the edge there is no face to emit from: an
        // aperture there (a doorstep spill) lights all round like a fixture.
        const role = source?.role && source.role !== 'aperture' ? source.role : 'fixture';
        return { ground: { x: origin.x, y: origin.y }, height: 0, normal: null, role, landmarkId };
    }
    return {
        ground: { x: foot.x, y: foot.y },
        height: foot.y - origin.y,
        normal: foot.normal,
        role: source?.role || 'aperture',
        landmarkId,
    };
}

// 2.3 — the surface code under one sprite px of a surface-coded landmark:
// `{ height, face }` (R = true height above ground, B >> 6 = face class,
// docs/material-channel-contract.md), or null (not coded, transparent
// there, or no pixel access). While the occluder is still loading, marks
// the static light cache pending so it is rebuilt once the pixels land.
// Canvas mode loads no material companions: the occluder sidecar is then
// fetched once beside the versioned albedo (as EmitterCuts and RoofWeather
// do), so both backends stand a light on the same foot.
export function surfaceCodeAt(type, at) {
    const id = `building.${type}`;
    const entry = this.assets?.getEntry?.(id);
    if (entry?.surfaceCode !== true) return null;
    const lx = Math.round(at[0]);
    const ly = Math.round(at[1]);
    const key = `${this.assets.assetVersion ?? ''}|${id}|${lx},${ly}`;
    const cache = this._surfaceCodeCache || (this._surfaceCodeCache = new Map());
    if (cache.has(key)) return cache.get(key);
    let image = this.assets.getCompanion?.(id, 'occluder') || null;
    let ox = 0;
    let oy = 0;
    if (!image) {
        const frame = this.assets.getAtlasFrame?.(id);
        image = frame ? this.assets.getAtlas?.(frame.atlas, 'occluder') : null;
        ox = frame?.rect?.x ?? 0;
        oy = frame?.rect?.y ?? 0;
    }
    let loading = false;
    if (!image) {
        const sidecar = occluderSidecar(this, id, entry);
        loading = sidecar === undefined;
        image = sidecar || null;
        ox = 0;
        oy = 0;
    }
    const scratch = this._surfaceCodeCanvas || (this._surfaceCodeCanvas = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(1, 1)
        : typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: 1, height: 1 }) : null);
    if (!image || !(image.width > 0) || !scratch) {
        if (scratch && loading) this._lightFootPending = true;
        return null;
    }
    const ctx = scratch.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.drawImage(image, ox + lx, oy + ly, 1, 1, 0, 0, 1, 1);
    const [r, , b, a] = ctx.getImageData(0, 0, 1, 1).data;
    const code = a > 0 ? { height: r, face: b >> 6 } : null;
    cache.set(key, code);
    return code;
}

// 2.3 — the whole R channel (true height above ground, sprite px) of a
// surface-coded landmark as one Uint8Array (`dims.w × dims.h`), read once
// per asset version from the same occluder sources as `_surfaceCodeAt`;
// null until those pixels are readable.
export function surfaceHeights(type) {
    const id = `building.${type}`;
    const entry = this.assets?.getEntry?.(id);
    const dims = this.assets?.getDims?.(id);
    if (entry?.surfaceCode !== true || !dims) return null;
    const key = `${this.assets.assetVersion ?? ''}|${id}`;
    if (this._surfaceHeightsKey?.[type] === key) return this._surfaceHeightsCache[type];
    let image = this.assets.getCompanion?.(id, 'occluder') || null;
    let ox = 0;
    let oy = 0;
    if (!image) {
        const frame = this.assets.getAtlasFrame?.(id);
        image = frame ? this.assets.getAtlas?.(frame.atlas, 'occluder') : null;
        ox = frame?.rect?.x ?? 0;
        oy = frame?.rect?.y ?? 0;
    }
    if (!image) {
        image = occluderSidecar(this, id, entry) || null;
        ox = 0;
        oy = 0;
    }
    if (!image || !(image.width > 0)) return null;
    const canvas = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(dims.w, dims.h)
        : typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: dims.w, height: dims.h }) : null;
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, ox, oy, dims.w, dims.h, 0, 0, dims.w, dims.h);
    const data = ctx.getImageData(0, 0, dims.w, dims.h).data;
    const heights = new Uint8Array(dims.w * dims.h);
    for (let i = 0; i < heights.length; i++) heights[i] = data[i * 4];
    (this._surfaceHeightsKey || (this._surfaceHeightsKey = {}))[type] = key;
    (this._surfaceHeightsCache || (this._surfaceHeightsCache = {}))[type] = heights;
    return heights;
}

// The `.occluder.png` sidecar of `id` fetched beside its albedo: the
// image, null (no sidecar, failed or no albedo url) or undefined while
// it loads.
function occluderSidecar(sprite, id, entry) {
    const key = `${sprite.assets.assetVersion ?? ''}|${id}`;
    const sidecars = sprite._occluderSidecars || (sprite._occluderSidecars = new Map());
    const cached = sidecars.get(key);
    if (cached !== undefined) return cached === 'loading' ? undefined : cached;
    const src = typeof sprite.assets.get?.(id)?.src === 'string' ? sprite.assets.get(id).src : '';
    if (entry?.occluderSidecar !== true || !src || typeof Image === 'undefined') {
        sidecars.set(key, null);
        return null;
    }
    const image = new Image();
    sidecars.set(key, 'loading');
    image.onload = () => sidecars.set(key, image);
    image.onerror = () => sidecars.set(key, null);
    image.src = src.replace(/\.png(?=([?#]|$))/, '.occluder.png');
    return undefined;
}

// The per-frame building sources (rituals, spills) stand on the same feet.
function withLightFoot(sprite, source, role) {
    if (!source?.building || !Number.isFinite(source.x) || !Number.isFinite(source.y)) return source;
    return Object.assign(source, sprite._lightFootFor(source.building, source, { role }));
}

export function staticLightSources() {
    if (this._lightSourcesCache) return this._lightSourcesCache;
    this._lightFootPending = false;
    const out = [];
    for (const b of this.buildings) {
        const entry = this.assets.getEntry(`building.${b.type}`);
        const c = this._buildingScreenCenter(b);
        const seen = new Set();
        const baseAnchor = this.assets.getAnchor(entry?.id || `building.${b.type}`);
        const toWorld = ([lx, ly]) => ({ x: c.x - baseAnchor[0] + lx, y: c.y - baseAnchor[1] + ly });
        const pushSource = (source) => {
            if (!source?.at) return;
            const [lx, ly] = source.at;
            const key = `${source.kind || 'point'}|${Math.round(lx)},${Math.round(ly)}|${source.overlay || ''}`;
            if (seen.has(key)) return;
            seen.add(key);
            const origin = toWorld(source.at);
            out.push(normalizeLightSource({
                id: source.id || `building.${b.type}.${source.kind || 'point'}.${Math.round(lx)}.${Math.round(ly)}`,
                origin,
                ...this._lightFootFor(b, origin, source, toWorld),
                fire: source.fire === true,
                color: source.color || entry?.lightColor || '#ffcc66',
                radius: source.radius || entry?.lightRadius || 64,
                overlay: source.overlay || entry?.lightOverlay || 'atmosphere.light.lantern-glow',
                buildingType: b.type,
                kind: source.kind || 'point',
                building: b,
                length: source.length,
                width: source.width,
                alpha: source.alpha,
                ttl: source.ttl,
                createdAt: source.createdAt,
                endpoints: source.endpoints,
                controlPoint: source.controlPoint,
                parent: source.parent,
            }, {
                buildingType: b.type,
                building: b,
            }));
        };

        if (Array.isArray(entry?.lightSources)) {
            for (const source of entry.lightSources) pushSource(source);
        }
        // The board has only its two eave lamps. A point in the middle of
        // the slate would cast a third pool between their posts.
        const eaves = b.type === 'taskboard' && entry?.emitters?.torch && entry.emitters.torch2;
        if (entry?.lightSource && !eaves) {
            const watchtower = b.type === 'watchtower';
            pushSource({
                at: watchtower ? WATCHTOWER_LANTERN_FIRE.light : entry.lightSource,
                foot: watchtower ? WATCHTOWER_LANTERN_FIRE.foot : undefined,
                color: entry.lightColor || 'rgba(255,210,140,0.4)',
                ...DOORS[b.type],
                radius: Math.min(entry.lightRadius || 64, FRONTAGE_RADIUS[b.type] ?? Infinity),
                overlay: entry.lightOverlay || 'atmosphere.light.lantern-glow',
                fire: entry.lightOverlay === 'atmosphere.light.fire-glow',
            });
        }
        for (const source of LIGHT_SOURCE_REGISTRY[b.type] || []) {
            pushSource(source);
        }
        if (entry?.emitters) {
            // 2.6 — an emitter breathes when its light is a flame kind or
            // the manifest declares a `kind: fire` emissive on its geometry.
            const fireGeometry = new Set((entry.emissive?.sources || [])
                .filter(source => source?.kind === 'fire')
                .map(source => source.geometry));
            for (const [name, at] of Object.entries(entry.emitters)) {
                const baseName = name.replace(/\d+$/, '');
                const light = EMITTER_LIGHTS[baseName] || EMITTER_LIGHTS[name];
                if (!light) continue;
                // Harbor's torch and lightSource are the same quay lantern
                // one texel apart. Spend its second, work-gated slot at the
                // counting house while the safety lantern keeps its clock.
                if (b.type === 'harbor' && name === 'torch' && entry.lightSource) {
                    pushSource(HARBOR_DOOR);
                    continue;
                }
                const fire = light.fire === true || fireGeometry.has(`emitters.${baseName}`);
                // The gate flames sit on an overlay. The empty space
                // above the bowls has no usable height in the base sidecar.
                if (b.type === 'command' && baseName === 'torch') {
                    pushSource({ ...light, at, fire, foot: [at[0], at[1] + 13] });
                } else if (eaves && baseName === 'torch') {
                    pushSource({ ...light, at, fire, color: '#ffb978', radius: 52 });
                } else {
                    pushSource({ ...light, at, fire });
                }
            }
        }
        const hasManifestLight = Boolean(entry?.lightSource || entry?.lightSources?.length || eaves);
        const fallback = BUILDING_LIGHT_FALLBACKS[b.type];
        if (fallback && !hasManifestLight) pushSource({ ...fallback, ...DOORS[b.type] });
    }
    // A landmark whose surface code has not loaded yet keeps its analytic
    // foot for this frame only.
    if (!this._lightFootPending) this._lightSourcesCache = out;
    return out;
}

// 2.4 — every landmark's aperture templates (ApertureLights) placed in the
// world: `{ building, template, source }` where `source` is the static
// part of the light record (V5 foot, height, face normal and role from
// `_lightFootFor` at the template's centroid, plus the colour on stone).
// A registry point standing on a room's glass (inside the room's glass
// box grown by APERTURE_GLASS_SNAP px) stands in for that room: the room
// template is skipped and `_apertureStandIns` maps the point to the room's
// glass group, so `getLightSources` gates the point by that room (its
// authored radius, height and normal kept). Any other room's glass lays
// its own aperture however near a registry point stands; an off-glass
// template within APERTURE_REGISTRY_CLEARANCE px of a building-gated
// registry point is skipped: that point already lights it on the same
// gate. Rebuilt when a template list lands or the static sources rebuild.
export function apertureSources() {
    const statics = this._staticLightSources();
    const key = this.apertureLights.revision;
    if (this._apertureSourcesCache && this._apertureSourcesKey === key
        && this._apertureSourcesStatics === statics && this._lightSourcesCache === statics) {
        return this._apertureSourcesCache;
    }
    const pendingBefore = this._lightFootPending;
    this._lightFootPending = false;
    const out = [];
    const standIns = new Map();
    let loading = false;
    for (const b of this.buildings) {
        const templates = this.apertureLights.templates(b.type);
        if (templates === null) {
            loading = true;
            continue;
        }
        if (!templates.length) continue;
        const entry = this.assets.getEntry(`building.${b.type}`);
        const c = this._buildingScreenCenter(b);
        const baseAnchor = this.assets.getAnchor(entry?.id || `building.${b.type}`);
        const toWorld = ([lx, ly]) => ({ x: c.x - baseAnchor[0] + lx, y: c.y - baseAnchor[1] + ly });
        const registry = statics.filter(source => source.building === b);
        const stoodIn = new Set();
        for (const source of registry) {
            const room = templates.find(template => {
                if (!(template.group > 0)) return false;
                const a = toWorld([template.x0 - APERTURE_GLASS_SNAP, template.y0 - APERTURE_GLASS_SNAP]);
                const z = toWorld([template.x1 + 1 + APERTURE_GLASS_SNAP, template.y1 + 1 + APERTURE_GLASS_SNAP]);
                return source.x >= a.x && source.x <= z.x && source.y >= a.y && source.y <= z.y;
            });
            if (!room) continue;
            standIns.set(source, room.group);
            stoodIn.add(room.group);
        }
        const clearing = registry.filter(source => !standIns.has(source));
        for (const template of templates) {
            const origin = toWorld([template.cx, template.cy]);
            if (template.group > 0
                ? stoodIn.has(template.group)
                : clearing.some(source => Math.hypot(source.x - origin.x, source.y - origin.y) < APERTURE_REGISTRY_CLEARANCE)) continue;
            // A window over its own roofs stands on the footprint's front
            // edge below it (the analytic foot, facing that edge): its
            // light reaches the street in front of its own face.
            const at = apertureOverRoof(b.type, template) ? null : [template.cx, template.cy];
            const placement = this._lightFootFor(b, origin, { at, role: 'aperture' }, toWorld);
            out.push({
                building: b,
                template,
                drop: template.group > 0 ? groundCourseHeight(placement) : 0,
                source: {
                    id: `aperture:${b.type}:${template.key}`,
                    kind: 'point',
                    origin,
                    x: origin.x,
                    y: origin.y,
                    ...placement,
                    color: aperturePoolColor(template),
                    overlay: 'atmosphere.light.lantern-glow',
                    buildingType: b.type,
                    building: b,
                },
            });
        }
    }
    const pending = this._lightFootPending;
    this._lightFootPending = pendingBefore || pending;
    if (!loading && !pending && this._lightSourcesCache === statics) {
        this._apertureSourcesCache = out;
        this._apertureSourcesKey = key;
        this._apertureSourcesStatics = statics;
    }
    this._apertureStandIns = standIns;
    return out;
}

export function drawAtmosphereBuildingReactions(sprite, ctx, building, entry, wx, wy, splitPass, horizonY, column, hashText) {
    const reactions = sprite.atmosphereState?.reactions || {};
    const windowWarmth = reactions.windowWarmth || 0;
    // EN-6 — the low sun on a roof is RoofWeather's glint run (the shared
    // roof patch, every backend), not a stroke here.
    if (windowWarmth <= 0.035) return;
    const baseAnchor = sprite.assets.getAnchor(entry.id);
    const dims = sprite.assets.getDims(entry.id);
    if (!dims) return;
    const localPoint = (lx, ly) => ({ x: Math.round(wx - baseAnchor[0] + lx), y: Math.round(wy - baseAnchor[1] + ly) });
    const shouldDrawLocalY = (localY) => (
        splitPass === 'whole'
        || splitPass === 'column'
        || !Number.isFinite(horizonY)
        || (splitPass === 'back' ? localY < horizonY : localY >= horizonY)
    );
    const seed = hashText(`${building.type}|${building.position?.tileX ?? 0}|${building.position?.tileY ?? 0}`);
    const pulse = sprite.motionScale ? (Math.sin(sprite.frame * 0.045 + seed * 0.011) + 1) / 2 : 0.56;

    ctx.save();
    sprite._clipToSplitPass(ctx, entry, wx, wy, splitPass, horizonY, dims, baseAnchor, column);
    ctx.globalCompositeOperation = 'screen';
    if (windowWarmth > 0.035) {
        // Dusk crossfades the work-tier warmth into the live night-shift
        // gate; at night only a physically present working agent (V8)
        // lights it.
        const occupancy = PRESENCE_TIER_TABLE[sprite._workTierFor(building)].occupancy;
        const lit = sprite._nightShiftLit(building.type);
        const nightGate = sprite._nightWindowGate();
        // 4.6 — at canonical rest the work buildings go dark and only the
        // safety architecture (Pharos, harbour lantern) keeps its warmth:
        // an empty village should read as between shifts, not as a lit
        // workplace with nobody in it.
        const restDark = sprite._villageAtRest() && !REST_SAFETY_LIGHT_TYPES.has(building.type);
        const buildingWarmth = restDark
            ? windowWarmth * 0.12
            : windowWarmth * lerp(0.45 + 0.55 * occupancy, lit, nightGate);
        // Window warmth breathes with the building beacon so lit windows
        // brighten together as night deepens (static floor under reduced motion).
        const beaconWarm = 0.82 + sprite._beaconScaleFor(building.type) * 0.4;
        const warmthAlpha = Math.min(0.3, buildingWarmth * (0.12 + pulse * 0.05) * beaconWarm);
        // 6.2 — buildings with calibrated windowRects get crisp lit windows
        // instead of the generic mid-wall warmth blobs. 4.2 — while the
        // selected building assigns a room per working occupant, the
        // aggregate warmth stands down entirely: two answers to "who is in
        // there" must never be lit at once. The doorstep spill below is a
        // door, not a room, so it stays. 0.8 / 6.3 — a building with an
        // authored emissive sidecar is lit by its art-shaped glass texels
        // instead, room by room (RoomGlass; the Canvas emitter cut,
        // `drawCanvasEmitterCuts`, as the scene pass does on WebGL): amber
        // panes with the muntins left dark, so no flat rect is stamped
        // over them here.
        const windowRects = getBuildingWindowRects(building.type);
        const sidecarLit = sprite.assets.getEntry?.(entry.id)?.emissiveSidecar === true;
        if (sidecarLit) {
            // the authored glass carries the window read, room by room
        } else if (windowRects) {
            drawWarmthWindows(
                sprite,
                ctx,
                windowRects,
                localPoint,
                shouldDrawLocalY,
                warmthAlpha,
                getBuildingWindowColor(building.type),
            );
        } else {
            // Pixel grammar: two stepped scanline courses (outer haze,
            // inner warm core) instead of a radial-gradient AA ellipse.
            const lightPoints = buildingReactionLightPoints(building, entry, dims);
            for (const point of lightPoints) {
                if (!shouldDrawLocalY(point.y)) continue;
                const p = localPoint(point.x, point.y);
                const r = point.r || 18;
                fillPixelEllipse(ctx, p.x, p.y, r, r * 0.48, `rgba(255, 162, 78, ${warmthAlpha * 0.34})`);
                fillPixelEllipse(ctx, p.x, p.y, r * 0.58, r * 0.58 * 0.48, `rgba(255, 206, 116, ${warmthAlpha * 0.66})`);
            }
        }

        const doorSpill = getBuildingDoorSpillDescriptor(building.type, {
            occupancy: lerp(occupancy, lit, nightGate),
            beaconIntensity: sprite._beaconScaleFor(building.type),
            weatherWetness: liquidPrecipitation(sprite.atmosphereState),
            atmosphereWarmth: windowWarmth,
        });
        if (doorSpill?.alpha > 0) {
            drawDoorSpill(ctx, doorSpill, localPoint, shouldDrawLocalY);
        }
    }

    ctx.restore();
}

export function buildingReactionLightPoints(building, entry, dims) {
    const points = [];
    const push = (at, radius = 18) => {
        if (!Array.isArray(at) || !Number.isFinite(Number(at[0])) || !Number.isFinite(Number(at[1]))) return;
        points.push({ x: Number(at[0]), y: Number(at[1]), r: radius });
    };
    if (building.type === 'watchtower') {
        push(WATCHTOWER_LANTERN_FIRE.light, 20);
        return points;
    }
    if (Array.isArray(entry?.lightSources)) {
        for (const source of entry.lightSources.slice(0, 3)) push(source.at, Math.min(28, Math.max(14, (source.radius || 42) * 0.28)));
    }
    if (entry?.lightSource) push(entry.lightSource, 20);
    if (entry?.emitters) {
        for (const at of Object.values(entry.emitters).slice(0, 3)) push(at, 16);
    }
    if (!points.length) {
        const fallback = BUILDING_LIGHT_FALLBACKS[building.type];
        if (fallback) push(fallback.at, 20);
    }
    if (!points.length) {
        points.push({ x: dims.w * 0.48, y: dims.h * 0.58, r: 18 });
    }
    return points.slice(0, 4);
}

// 6.2 — crisp lit-window stamps for buildings with calibrated windowRects.
// Each window is a stepped two-course pixel halo + a pixel-snapped warm
// core (rect or scanline ellipse) + a hot center line, so the sprite reads
// as *lit windows* at zoom 2/3 rather than a mid-wall blob. Caller already
// set the 'screen' composite; alpha derives from the shared warmthAlpha math.
function drawWarmthWindows(sprite, ctx, rects, localPoint, shouldDrawLocalY, warmthAlpha, color = null) {
    // Crisp cores punch much harder than the legacy blobs: the point is
    // windows that stay visibly lit through the night atmosphere multiply
    // (~50% at deep night), so the core carries an explicit night
    // compensation (the same beacon night factor the PRIMARY re-stamps
    // scale by). Only fires when windowWarmth is active (dusk/night), so
    // the strong core never shows in daylight; the occupancy factor in
    // warmthAlpha still keeps empty buildings dim.
    const night = clamp01(sprite.lightingState?.beaconIntensity
        ?? sprite.atmosphereState?.lighting?.beaconIntensity ?? 0);
    const coreAlpha = Math.min(0.85, warmthAlpha * 7 * (1 + night * 1.5));
    const glowAlpha = warmthAlpha * 1.6 * (1 + night);
    const coreRgb = color ? hexToRgb(color) : { r: 255, g: 205, b: 112 };
    const glowRgb = color ? coreRgb : { r: 255, g: 190, b: 96 };
    const hot = color ? {
        r: Math.round(lerp(coreRgb.r, 255, 0.58)),
        g: Math.round(lerp(coreRgb.g, 244, 0.58)),
        b: Math.round(lerp(coreRgb.b, 208, 0.58)),
    } : {
        r: 255,
        g: 236,
        b: 176,
    };
    const halo = `rgba(${glowRgb.r}, ${glowRgb.g}, ${glowRgb.b}, ${glowAlpha * 0.33})`;
    const coreFill = `rgba(${coreRgb.r}, ${coreRgb.g}, ${coreRgb.b}, ${coreAlpha})`;
    const hotFill = `rgba(${hot.r}, ${hot.g}, ${hot.b}, ${Math.min(0.8, coreAlpha * 1.35)})`;
    for (const rect of rects) {
        const [lx, ly] = rect.at || [];
        if (!Number.isFinite(lx) || !Number.isFinite(ly) || !shouldDrawLocalY(ly)) continue;
        const p = localPoint(lx, ly);
        const { left, top, w, h } = windowRectBounds(rect, p.x, p.y);
        // Stepped halo: the inner course overlaps the outer, so the window
        // falls off in two hard alpha steps instead of a gradient.
        fillPixelEllipse(ctx, p.x, p.y, w * 1.7, h * 1.5, halo);
        fillPixelEllipse(ctx, p.x, p.y, w * 1.15, h * 1.05, halo);

        if (rect.shape === 'ellipse') {
            fillPixelEllipse(ctx, p.x, p.y, w / 2, h / 2, coreFill);
        } else {
            ctx.fillStyle = coreFill;
            ctx.fillRect(left, top, w, h);
        }
        ctx.fillStyle = hotFill;
        ctx.fillRect(Math.round(p.x - 1), Math.round(p.y - h / 2 + 1), 2, Math.max(2, Math.round(h * 0.45)));
    }
}

function drawDoorSpill(ctx, descriptor, localPoint, shouldDrawLocalY) {
    const [lx, ly] = descriptor.at;
    const { r, g, b } = hexToRgb(descriptor.color);
    ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${descriptor.alpha})`;
    for (const step of descriptor.steps) {
        const offsetX = Number(step.offset?.[0]) || 0;
        const offsetY = Number(step.offset?.[1]) || 0;
        const localY = ly + offsetY;
        if (!shouldDrawLocalY(localY)) continue;
        const p = localPoint(lx + offsetX, localY);
        ctx.fillRect(p.x, p.y, Math.max(1, step.w || 1), Math.max(1, step.h || 1));
    }
}

export function ritualLightSources(lightBoost = 1) {
    const sources = [];
    for (const building of this.buildings) {
        const rituals = this._ritualsFor(building.type);
        if (!rituals.length) continue;
        const entry = this.assets.getEntry(`building.${building.type}`);
        const center = this._buildingScreenCenter(building);
        const baseAnchor = this.assets.getAnchor(entry?.id || `building.${building.type}`);
        const toOrigin = ([lx, ly]) => ({
            x: center.x - baseAnchor[0] + lx,
            y: center.y - baseAnchor[1] + ly,
        });
        for (const ritual of rituals) {
            const fade = this._ritualFade(ritual);
            if (fade <= 0.03) continue;
            if (building.type === 'forge') {
                sources.push(normalizeLightSource({
                    id: `ritual:${ritual.id}:spark`,
                    kind: 'spark',
                    origin: toOrigin(getBuildingEffectAnchor('forge', 'anvil', [195, 150])),
                    color: '#ffcf6a',
                    radius: 24 + this._ritualProgress(ritual) * 34,
                    intensity: fade * 0.5 * lightBoost,
                    overlay: 'atmosphere.light.fire-glow',
                    buildingType: building.type,
                    building,
                }));
            } else if (building.type === 'mine') {
                sources.push(normalizeLightSource({
                    id: `ritual:${ritual.id}:ore`,
                    kind: 'spark',
                    origin: toOrigin(getBuildingEffectAnchor('mine', 'mouth', [128, 158])),
                    color: ritual.cargo
                        ? mixHex(this._mineSeamColor(), '#9fd8f0', this._mineCargoMix(ritual.cargo).bucket)
                        : this._mineSeamColor(),
                    radius: 44 + fade * 24,
                    intensity: fade * 0.3 * lightBoost,
                    overlay: 'atmosphere.light.lantern-glow',
                    buildingType: building.type,
                    building,
                }));
            } else if (building.type === 'portal') {
                const color = ritual.action === 'dismiss'
                    ? '#f08a8a'
                    : ritual.action === 'familiar-wait'
                        ? '#f2d36b'
                        : ritual.action === 'familiar-return'
                            ? '#bda7ff'
                            : '#8feaff';
                sources.push(normalizeLightSource({
                    id: `ritual:${ritual.id}:portal`,
                    kind: 'orbit',
                    origin: toOrigin(getBuildingEffectAnchor('portal', 'vortex', [156, 128])),
                    color,
                    radius: 58,
                    intensity: fade * 0.26 * lightBoost,
                    overlay: 'atmosphere.light.lantern-glow',
                    buildingType: building.type,
                    building,
                }));
            }
        }
    }
    return sources;
}

export function updateNightLightGates(dt) {
    const types = new Set([
        ...this._visitorStatusByType.keys(),
        ...this._litGateByType.keys(),
        ...(this._patronIdsByType?.keys() || []),
    ]);
    for (const type of types) {
        const target = (this._visitorStatusByType.get(type)?.working || 0) > 0
            || (this._patronIdsByType?.get(type)?.size || 0) > 0 ? 1 : 0;
        const current = this._litGateByType.get(type)?.value || 0;
        const value = advanceNightOccupancyGate(current, target, dt, this.motionScale);
        this._litGateByType.set(type, { value, target });
    }
    // 6.3 / NE P3.1 — each room rises (400 ms) and falls (1600 ms) toward
    // its tier: 1.0 for an arrived worker/patron, ROUTING_ROOM_GATE (0.6)
    // for an en-route working session at night, KEEPER_ROOM_GATE (0.40) on
    // room 0 at lamplight/deep night (course >= 2, lamp-round gated) when
    // empty, else 0. By day only arrived workers hold lit room slots.
    const nightOpen = this._nightWindowGate() > 0;
    for (const [type, slots] of this._roomSlotsByType) {
        let lit = this._roomLitByType.get(type);
        if (!lit || lit.length !== slots.rooms) {
            const next = new Float32Array(slots.rooms);
            if (lit) next.set(lit.subarray(0, Math.min(lit.length, next.length)));
            this._roomLitByType.set(type, lit = next);
        }
        const workedRooms = new Set(slots.assignment.values());
        const routingRooms = nightOpen && slots.routingAssignment?.size
            ? new Set(slots.routingAssignment.values())
            : null;
        const keeper = nightOpen && this._keeperRoomActive(type);
        for (let room = 0; room < lit.length; room++) {
            let target = 0;
            if (workedRooms.has(room)) target = 1;
            else if (routingRooms?.has(room)) target = ROUTING_ROOM_GATE;
            else if (room === 0 && keeper) target = KEEPER_ROOM_GATE;
            lit[room] = advanceNightOccupancyGate(lit[room], target, dt, this.motionScale);
        }
    }
}
