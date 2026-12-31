import { CIVIC_LAMPS, hasCivicMasonry } from './CivicMasonry.js';
import { TILE_WIDTH, TILE_HEIGHT } from '../../config/constants.js';
import { INCIDENT_COLORS_RGB, THEME } from '../../config/theme.js';
import { AMBIENT_GROUND_PROPS, DISTRICT_PROPS, SCENIC_POINT_PROPS } from '../../config/scenery.js';
import { drawFamiliarMotes, familiarMoteLightSources } from './AgentSprite.js';
import { chiefOfStaffRepoKey } from '../shared/ModelVisualIdentity.js';
import { normalizeChiefOfStaffScope } from './ChiefOfStaffRegalia.js';
import { SOURCE_HALO_RADIUS_CAP, lampsLitAt } from './BuildingSprite.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { sourceEnergyFor } from './AtmosphereState.js';
import { WALL_BRAZIER, wallLanternLight } from './VillageWall.js';
import { VILLAGE_GATE } from '../../config/townPlan.js';
import { fireBreath, fireBreathDepth, fixturePoolReach, groundCourseHeight, HEARTH_FIXTURES, hearthLightSources, lightStampCacheKey, normalizeLightSource } from './LightSourceRegistry.js';
import { lampRoundFor } from './LamplighterRound.js';
import { buckets as signalBuckets } from '../../domain/services/SignalLedger.js';
import { supportHeight } from './SurfaceProjection.js';
import { worldToTile } from './Projection.js';
import { isoFromTile } from './WorldFrameRenderer.js';
import { lookStrength } from './LookStrengths.js';
import {
    ENVOY_LANTERN_COLOR, LANTERN_COLOR, LANTERN_HEIGHT, LANTERN_ID_PREFIX, lanternCandidate, lanternIntensity, lanternPoolRadius, selectLanternCarriers,
} from './CarriedLantern.js';
import { GPU_ATTENTION_LIGHT_PRIORITY, effectBudgetMode } from './gpu/GpuWorldPolicy.js';
import { NEUTRAL_GRADE } from './GradeEvaluator.js';
import { buildPoolDodgeStamp, gradedPoolReceiver } from './CanvasGrade.js';
import {
    CANVAS_BUDGET,
    canvasMapPixelCount,
    canvasPixelCount,
    releaseCanvasBackingStore,
} from './CanvasBudget.js';

export const LIGHT_FADE_COLOR_CACHE_LIMIT = 1024;

export const LIGHT_COLOR_RGB_CACHE_LIMIT = 256;

const LIGHT_COLOR_QUANTIZATION_STEPS = 32;

const EMPTY_FAMILIES = Object.freeze([]);

const MAX_LIGHT_GRADIENT_CACHE_PIXELS = CANVAS_BUDGET.maxLightCachePixels;

const MAX_LIGHT_GRADIENT_STAMP_PIXELS = Math.floor(MAX_LIGHT_GRADIENT_CACHE_PIXELS / 5);

// 3.2 — Canvas/hybrid wet source reflections. FULL resident reflects eight
// sources; the Canvas fallback keeps a hard cap of four cached stamps and
// reaches at most two tiles down-slope from the source.
const CANVAS_WET_REFLECTION_CAP = 4;

const WET_REFLECTION_TILE_REACH = 2;

const clampUnit = value => Math.max(0, Math.min(1, Number(value) || 0));

// S1 — an action-needed light is a warm ground course under the body, on the
// same stepped pool courses as every lamp and capped per pixel (max, not
// sum): a crowd of waiting agents never blooms white over the bodies. The T1
// beacon and plate carry the salience; radius is world px (2:1 on the ground).
const ATTENTION_LIGHT_STYLES = Object.freeze({
    needsYou: Object.freeze({ color: THEME.waitingOnUser, radius: 40, intensity: 0.6 }),
    errors: Object.freeze({ color: THEME.error, radius: 38, intensity: 0.6 }),
    quota: Object.freeze({ color: `rgb(${INCIDENT_COLORS_RGB.quota})`, radius: 34, intensity: 0.45 }),
});

// V5 / 2.5 — the attention light stands on its owner's foot, this many world
// px up: its courses fill the owner's ground and hem, never a neighbour.
const ATTENTION_LIGHT_HEIGHT = 4;

const COS_LIGHT_STYLES = Object.freeze({
    project: Object.freeze({ color: '#54deff', radius: 24, intensity: 0.22 }),
    'pharos-watch': Object.freeze({ color: '#ffb347', radius: 24, intensity: 0.22 }),
    hobotnica: Object.freeze({ color: '#a078ff', radius: 24, intensity: 0.22 }),
    'claude-ville': Object.freeze({ color: '#f2c66d', radius: 24, intensity: 0.22 }),
    global: Object.freeze({ color: '#ffcf7a', radius: 32, intensity: 0.32 }),
});

// Street fixture pools (world px). The village keeps fewer lamp posts with a
// wider throw, so the night chain stays continuous without a plinth every
// tile; both stay under SOURCE_HALO_RADIUS_CAP, and deep night alone lets
// them reach `fixturePoolReach` (L1-5) past it.
const STREET_LAMP_POOL_RADIUS = 66;

const BRAZIER_POOL_RADIUS = 70;

// BR-6 / C2 — a bridge sprite's painted flames (manifest `lights`) light as
// candle-scale fixtures: a pool well inside the street lamps' and under
// SOURCE_HALO_RADIUS_CAP, the emissive ramp's gold, held steady (no breath).
const BRIDGE_LIGHT_POOL_RADIUS = 28;

const BRIDGE_LIGHT_INTENSITY = 0.62;

const BRIDGE_LIGHT_COLOR = '#ffcf7a';

const WINDMILL = DISTRICT_PROPS.find(prop => prop.id === 'prop.windmill');

// The gatehouse composite has no fixture argument.
function wallFixtureLit(round, { tileX = VILLAGE_GATE.tileX, tileY = VILLAGE_GATE.tileY } = {}) {
    return round(tileX, tileY);
}

export const worldLightSources = {
    // The sprite, its emissive channel and its pool share one round result.
    // Only fixtures whose result changed need a new cached sheet.
    _villageWallLanternLightSources(lighting = null) {
        const round = this.lampRoundLit();
        this._wallLanternsLit = wallFixtureLit(round);
        const core = sourceEnergyFor(lighting).core;
        const lights = [];
        const update = (sprite, fire) => {
            const lit = wallFixtureLit(round, sprite);
            const changed = sprite.lanternLit !== lit;
            sprite.lanternLit = lit;
            const flameReady = lit && fire && sprite.flamePending
                && this.assets?.getCompanion?.(WALL_BRAZIER.litId, 'emissive');
            if (flameReady) sprite.flamePending = false;
            if (changed || flameReady) sprite.invalidateCache();
            // The gatehouse and tower glass have their own emitters.
            if (!lit || fire === undefined) return;
            const { x, y, height } = sprite.lanternFoot;
            lights.push(wallLanternLight({ id: sprite.id, fx: x, fy: y, height, lit, core, fire }));
        };
        for (const sprite of this._wallLanternSprites || []) update(sprite, false);
        for (const sprite of this._wallBrazierSprites || []) update(sprite, true);
        for (const sprite of this._lampGlassSprites || []) update(sprite);
        return lights;
    },

    _familiarMoteLightSources(lighting = null) {
        const pool = this._familiarMotePool ||= {
            byParent: new Map(), families: [], departures: [], sources: [], count: 0,
        };
        const { byParent, families, departures, sources } = pool;
        const drawables = this._familiarMoteDrawables ||= [];
        drawables.length = 0;
        sources.length = 0;
        let count = 0;
        let departedCount = 0;
        const snapshot = this.relationshipState?.getSnapshot?.();
        const now = performance.now();
        for (const [parentId, childIds] of snapshot?.parentToChildren || EMPTY_FAMILIES) {
            const parentSprite = this.agentSprites.get(parentId);
            if (!parentSprite || parentSprite.isArrivalPending?.()) continue;
            const family = families[count++] ||= {
                kind: 'familiar-motes', childSprites: [], childAgents: [], motes: { entries: [] },
                draw(ctx, zoom) {
                    this.zoom = zoom;
                    drawFamiliarMotes(ctx, this);
                },
            };
            family.parentSprite = parentSprite;
            family.childSprites.length = 0;
            family.childAgents.length = 0;
            for (const id of childIds || EMPTY_FAMILIES) {
                const child = this.agentSprites.get(id);
                if (child && !child.isArrivalPending?.()) family.childSprites.push(child);
            }
            byParent.set(parentId, family);
        }
        for (const item of snapshot?.recentDepartures || EMPTY_FAMILIES) {
            const family = byParent.get(item.parentSessionId);
            if (!family) continue;
            const child = departures[departedCount++] ||= {};
            child.id = item.agentId;
            child.provider = item.provider;
            child.name = item.name;
            family.childAgents.push(child);
        }
        byParent.clear();
        for (let i = 0; i < count; i++) {
            const family = families[i];
            family.now = now;
            family.motionScale = this.motionScale;
            family.lighting = lighting;
            familiarMoteLightSources(family, sources);
            if (family.childSprites.length || family.childAgents.length) drawables.push(family);
        }
        for (let i = count; i < pool.count; i++) {
            const family = families[i];
            family.parentSprite = null;
            family.childSprites.length = 0;
            family.childAgents.length = 0;
            family.motes.entries.length = 0;
        }
        pool.count = count;
        return sources;
    },

    // Shared fixture gate for cached emission and light records, without
    // importing BuildingSprite into the terrain/emitter helper graph.
    villageLampsLit() {
        return lampsLitAt(this._lastAtmosphere);
    },

    // D4 — the Lamplighter's Round: `(tileX, tileY) => lit` for this
    // atmosphere snapshot. Clock and fixed geography only (never agent
    // state); reduced motion keeps the shared lamp clock.
    lampRoundLit() {
        const atmosphere = this._lastAtmosphere;
        const motionScale = this.motionScale ?? 1;
        const cached = this._lampRoundCache;
        if (cached && cached.atmosphere === atmosphere && cached.motionScale === motionScale) return cached.lit;
        const lit = lampRoundFor(atmosphere, { motionScale });
        this._lampRoundCache = { atmosphere, motionScale, lit };
        return lit;
    },

    // The street lamps and braziers already caught on the round.
    _litLanternGlowSources() {
        const lit = this.lampRoundLit();
        return this._lanternGlowSources().filter(source => lit(source.tileX, source.tileY));
    },

    _lanternGroundLightSources(lighting = null) {
        if (!this.villageLampsLit()) return [];
        const energy = sourceEnergyFor(lighting);
        const core = energy.core;
        const reach = fixturePoolReach(energy);
        // V5 — a village lantern or brazier stands on its tile (the flame
        // source sits 10 px above it), its flame 16 (brazier) / 24 (lantern)
        // world px up: the pool lands around the foot, and the post, the
        // walls and the bodies around it light by their height and facing.
        return this._litLanternGlowSources().map((source) => {
            const isBrazier = source.fixture === 'brazier';
            const foot = { x: source.x, y: source.y + (source.height ?? 10) };
            const height = source.height ?? (isBrazier ? 16 : 24);
            return normalizeLightSource({
                id: `village.${source.fixture}.${source.tileX}.${source.tileY}`,
                kind: 'point',
                role: 'fixture',
                x: foot.x,
                y: foot.y - height,
                ground: foot,
                height,
                fire: isBrazier,
                color: isBrazier ? '#ffa94a' : '#ffc95e',
                radius: Math.round(Math.min(isBrazier ? BRAZIER_POOL_RADIUS : STREET_LAMP_POOL_RADIUS, SOURCE_HALO_RADIUS_CAP) * reach),
                intensity: (isBrazier ? 0.94 : 0.82) * core,
            });
        }).concat(this._hearthLightSources(lighting));
    },

    // W6.9 / W6.10 — the hearths (gatehouse guard rooms, lake shrine), the
    // calendar's lit bonfire and the bridges' painted flames (BR-6): fixtures
    // on the village lamp clock (LightSourceRegistry.hearthLightSources) that
    // never read occupancy, so no work building lights without a working visitor.
    _hearthLightSources(lighting = null) {
        const lampsLit = lampsLitAt(this._lastAtmosphere);
        if (!lampsLit) return [];
        const lit = this.lampRoundLit();
        const extra = [
            ...(this.villageCalendar?.lightFixtures?.(lit) || []),
            ...(this.isleLandmarks?.lightFixtures?.() || []),
        ];
        // D4 — each hearth catches on the round with the lamps.
        const caught = row => lit(row.tileX, row.tileY);
        const lights = hearthLightSources({
            lampsLit,
            core: sourceEnergyFor(lighting).core,
            // BR-6 — a bridge's lights catch together (bridgeLightsLit).
            extra: [...extra.filter(caught), ...this._bridgeLightFixtures()],
            fixtures: HEARTH_FIXTURES.filter(caught),
        });
        for (const light of lights) {
            // The mill's doorway can overhang the slope. Its lamp rides
            // the same support as the tower, even at a change of level.
            const tile = light.id === 'landmark.prop.windmill' && WINDMILL ? WINDMILL : worldToTile(light.ground);
            const h = supportHeight(tile.tileX, tile.tileY, this.surfaceRegistry);
            light.y -= h;
            light.origin.y -= h;
            light.ground.y -= h;
        }
        return lights;
    },

    // BR-6 / C2 — the light points a bridge sprite declares in its manifest
    // entry, `lights: [{ at: [x, y], height, radius? }]` in sprite px from
    // the PNG's top-left (like `anchor`): `at` is a painted flame, `height`
    // the px down to where its post stands (the light's foot, where its pool
    // lands, as a street lamp's). The points belong to the art, so they live
    // with the sprite, not its BRIDGE_HINTS entry, and sit wherever
    // `_bridgeSpritePlacement` draws it: a new bridge sprite (the trestle's
    // end-post lanterns) lights by manifest data alone. Rows for
    // `_hearthLightSources`' extras: steady all night, and only once the
    // bridge has caught on the round.
    _bridgeLightFixtures() {
        const out = [];
        for (const span of this.bridgeSpans || []) {
            const spriteId = this._bridgeSpriteId(span);
            const lights = this.assets?.getEntry?.(spriteId)?.lights;
            if (!Array.isArray(lights) || !lights.length || !this.bridgeLightsLit(span)) continue;
            const placement = this._bridgeSpritePlacement(span);
            if (!placement) continue;
            lights.forEach((light, index) => {
                const [sx, sy] = Array.isArray(light?.at) ? light.at : [];
                if (!Number.isFinite(sx) || !Number.isFinite(sy)) return;
                const height = Math.max(0, Number(light.height) || 0);
                const foot = worldToTile(placement.x + sx, placement.y + sy + height);
                out.push({
                    id: `bridge-light:${span.id || spriteId}:${index}`,
                    tileX: foot.tileX,
                    tileY: foot.tileY,
                    height,
                    radius: Math.min(Number(light.radius) || BRIDGE_LIGHT_POOL_RADIUS, SOURCE_HALO_RADIUS_CAP),
                    intensity: BRIDGE_LIGHT_INTENSITY,
                    color: BRIDGE_LIGHT_COLOR,
                });
            });
        }
        const farm = this._litFarmBridgePlacement();
        const farmLights = farm && this.assets.getEntry?.(farm.id)?.lights;
        if (Array.isArray(farmLights)) {
            farmLights.forEach((light, index) => {
                const [sx, sy] = Array.isArray(light?.at) ? light.at : [];
                if (!Number.isFinite(sx) || !Number.isFinite(sy)) return;
                const height = Math.max(0, Number(light.height) || 0);
                const wx = farm.x + farm.dims.w - 1 - sx;
                const wy = farm.y + sy + height;
                const foot = worldToTile(wx, wy);
                out.push({
                    id: `bridge-light:north-farm-bridge:${index}`,
                    tileX: foot.tileX,
                    tileY: foot.tileY,
                    height,
                    radius: Math.min(Number(light.radius) || BRIDGE_LIGHT_POOL_RADIUS, SOURCE_HALO_RADIUS_CAP),
                    intensity: BRIDGE_LIGHT_INTENSITY,
                    color: BRIDGE_LIGHT_COLOR,
                });
            });
        }
        return out;
    },

    // BR-6 — a bridge's lights (its declared light points and its flame
    // sidecar, EmitterCuts) burn while the village lamps are lit and the
    // Lamplighter's Round has reached the bridge's middle: one held step for
    // the whole bridge, so its flames and pools never disagree.
    bridgeLightsLit(span) {
        if (!span || !this.villageLampsLit()) return false;
        const middle = worldToTile((span.start.x + span.end.x) / 2, (span.start.y + span.end.y) / 2);
        return this.lampRoundLit()(middle.tileX, middle.tileY) === true;
    },

    _attentionLightSources() {
        const ledger = signalBuckets(this.world);
        const sources = [];
        for (const [bucket, style] of Object.entries(ATTENTION_LIGHT_STYLES)) {
            for (const agent of ledger[bucket]) {
                const sprite = this.agentSprites.get(agent.id);
                if (!sprite || sprite.isArrivalPending?.()) continue;
                // V5 / 2.5 — the attention light stands on its owner's foot
                // (V7's one placement value), 4 world px up, and lights only
                // that owner's ground and body (`ownerId` -> V9 owner slot).
                const foot = {
                    x: Number.isFinite(sprite._placeX) ? sprite._placeX : sprite.x,
                    y: Number.isFinite(sprite._placeY) ? sprite._placeY : sprite.y,
                };
                sources.push({
                    ...normalizeLightSource({
                        id: `attention:${bucket}:${agent.id}`,
                        kind: 'point',
                        role: 'attention',
                        x: foot.x,
                        y: foot.y - ATTENTION_LIGHT_HEIGHT,
                        ground: foot,
                        height: ATTENTION_LIGHT_HEIGHT,
                        ownerId: agent.id,
                        radius: style.radius,
                        color: style.color,
                        intensity: style.intensity,
                        priority: GPU_ATTENTION_LIGHT_PRIORITY,
                    }),
                    attention: bucket,
                });
            }
        }
        return sources;
    },

    _cosDaisLightSources(lighting) {
        const ambient = lighting?.ambientLight;
        if (!Number.isFinite(ambient) || ambient > 0.55 || !this.agentSprites?.size) return [];
        const sources = [];
        for (const sprite of this.agentSprites.values()) {
            const agent = sprite.agent;
            const scope = normalizeChiefOfStaffScope(agent?.chiefOfStaffScope);
            if (!scope || agent.isDeparted || sprite.isArrivalPending?.() || sprite._archiveAnim) continue;
            const x = Number.isFinite(sprite._placeX) ? sprite._placeX : sprite.x;
            const y = Number.isFinite(sprite._placeY) ? sprite._placeY : sprite.y;
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            sources.push(normalizeLightSource({
                id: `cos-dais:${agent.id}`, ownerId: agent.id,
                kind: 'point', role: 'point', x, y, ground: { x, y }, height: 0,
                ...COS_LIGHT_STYLES[scope === 'project' ? chiefOfStaffRepoKey(agent) || scope : scope],
            }));
        }
        return sources;
    },

    // NL-4 (look `nl4`, CarriedLantern.js) — marks this frame's lantern
    // carriers (`sprite.lanternCarried`, read by the body's draw: every
    // eligible body, whatever the camera) and returns one small fixture light
    // per carrier that keeps a pool: EFFECT_BUDGET `carried-lanterns` (FULL
    // 24, REDUCED 12, MINIMAL 0; NE v0.67.1 L) nearest the view centre, with
    // moving carriers prioritised ahead of standing ones (priority 0 vs -1)
    // within lightRoleRank 4. The light's foot is the carrier's foot (no 2.8
    // cast on its own carrier), it never breathes (`fire` false), and status
    // never enters: only presence, place, the lamp clock and the round at its
    // tile.
    _carriedLanternLightSources(lighting) {
        const sprites = this.agentSprites;
        if (!sprites?.size) return [];
        for (const sprite of sprites.values()) sprite.lanternCarried = false;
        const strength = lookStrength('nl4');
        if (!(strength > 0) || !this.villageLampsLit()) return [];
        const candidates = [];
        for (const [id, sprite] of sprites) candidates.push(lanternCandidate(id, sprite, worldToTile));
        const camera = this.camera;
        const canvas = camera?.canvas;
        const zoom = camera?.zoom || 1;
        const centre = camera ? {
            x: -camera.x + (canvas?._claudeVilleCssWidth || canvas?.clientWidth || 0) / (2 * zoom),
            y: -camera.y + (canvas?._claudeVilleCssHeight || canvas?.clientHeight || 0) / (2 * zoom),
        } : null;
        const carriers = selectLanternCarriers(candidates, {
            strength,
            lampsLit: true,
            roundLit: this.lampRoundLit(),
            centre,
        });
        const level = this.gpuWorld?._compositeQualityLevel
            ?? (this.postFx?.isActive?.() === true ? this.postFx.ladder?.getLevel?.() ?? 0 : 0);
        const pools = effectBudgetMode('carried-lanterns', level);
        const core = sourceEnergyFor(lighting).core;
        const out = [];
        carriers.forEach((carrier, index) => {
            carrier.sprite.lanternCarried = true;
            if (index >= pools) return;
            const foot = { x: carrier.x, y: carrier.y };
            out.push(normalizeLightSource({
                id: `${LANTERN_ID_PREFIX}${carrier.id}`,
                kind: 'point',
                role: 'fixture',
                x: foot.x,
                y: foot.y - LANTERN_HEIGHT,
                ground: foot,
                height: LANTERN_HEIGHT,
                color: carrier.sprite?.agent?.isRemote ? ENVOY_LANTERN_COLOR : LANTERN_COLOR,
                radius: lanternPoolRadius(strength, carrier.crowded),
                intensity: lanternIntensity(strength, core),
                priority: carrier.sprite?.moving === true ? 0 : -1, // NE v0.67.1 L
            }));
        });
        return out;
    },

    _computeFrameLightSources(atmosphere = null, now = performance.now(), { planWetReflections = true } = {}) {
        const lighting = atmosphere?.lighting || null;
        const energy = sourceEnergyFor(lighting);
        const reach = Number.isFinite(Number(energy.reach)) ? Number(energy.reach) : 1;
        const gain = Number.isFinite(Number(energy.gain)) ? Number(energy.gain) : 1;
        const building = this.buildingRenderer?.getLightSources?.(lighting) || [];
        // V3 — council rings and talk arcs are the relationship status
        // grammar (drawn as ground cues); they throw no light, so no pool,
        // column or cast ever restates agent state on the ground.
        const attention = this._attentionLightSources();
        const ambient = [
            ...attention,
            ...building,
            ...this._familiarMoteLightSources(lighting),
            ...(this.arrivalDeparture?.getLightSources?.({ now }) || []),
            ...this._lanternGroundLightSources(lighting),
            ...this._villageWallLanternLightSources(lighting),
            ...(this.bridgeLanterns?.getLightSources?.(lighting) || []),
            // 5.3 — moored and sailing ships' lamps (fixtures, budget-capped).
            ...(this.harborTraffic?.lampLightSources?.(energy.core) || []),
            // NL-4 — last, so no feed or admission cap ever trades a street
            // lamp or an attention light for a lantern.
            ...this._carriedLanternLightSources(lighting),
        ];
        // 2.6 — fire sources (forge door and spill, torches, village and gate
        // braziers) breathe in stepped 140 ms quanta on the one motion clock;
        // windows, lamps and attention lights never do. NE P2.2 — non-attention
        // sources also take the source-energy bucket's reach and gain after
        // authored caps. Each record is fresh this frame (and `building` shares
        // these objects), so each multiply lands exactly once.
        const motionTimeMs = this.motionTimeMs;
        for (const light of ambient) {
            if (light.attention) continue;
            if (light.fire) {
                const breath = fireBreath(motionTimeMs, light.fireGroup || light.id, this.motionScale, fireBreathDepth(light.radius));
                light.fireBreath = breath;
                light.intensity *= breath;
            }
            if (reach !== 1 && Number.isFinite(light.radius)) light.radius *= reach;
            if (gain !== 1 && Number.isFinite(light.intensity)) light.intensity *= gain;
        }
        // Dais pools have fixed world radii and energy, even in deep night.
        // Add them after fixture scaling so they always yield to attention.
        ambient.push(...this._cosDaisLightSources(lighting));
        // 3.2 — plan the Canvas-only wet source reflections eagerly on Canvas
        // and hybrid PostFx frames so damp marks step aside on the same frame;
        // defer on resident GPU frames and compute lazily only if a fallback
        // Canvas atmosphere pass runs.
        this._wetReflectionSources = ambient;
        if (planWetReflections) {
            this._wetReflectionPlan = this._planWetSourceReflections(ambient);
            this._wetReflectionPlanReady = true;
        } else {
            this._wetReflectionPlan = null;
            this._wetReflectionPlanReady = false;
        }
        return { building, ambient };
    },

    // 3.2 (Canvas/hybrid half) — at most CANVAS_WET_REFLECTION_CAP admitted
    // sources lay a stepped patch of their own hue on genuinely wet ground.
    // The receiver test is the authored road/quay tile set, not a guess from
    // brightness: a lantern over grass or timber gets nothing. Cached stamps
    // and a world-quantized origin keep the pattern still while the camera
    // pans, matching the resident shader's world-grid dither.
    _planWetSourceReflections(sources) {
        const wetness = clampUnit(this._atmosphereReactions?.surfaceWetness ?? 0);
        if (wetness <= 0.05 || !sources?.length) return null;
        if (!this.pathTiles?.size && !this.bridgeTiles?.size) return null;
        const ranked = [];
        for (const light of sources) {
            if (light.attention || light.role === 'attention' || light.waterOnly || String(light.id || '').startsWith(LANTERN_ID_PREFIX)) continue;
            if (light.kind && light.kind !== 'point' && light.kind !== 'spark') continue;
            const foot = light.ground || light;
            if (!Number.isFinite(foot.x) || !Number.isFinite(foot.y)) continue;
            const tiles = wetGroundTilesNear(this, foot.x, foot.y).filter(tile =>
                Math.abs(tile.x - foot.x) <= TILE_WIDTH / 2 + light.radius * 0.26
                && tile.y - foot.y <= TILE_HEIGHT / 2 + light.radius * 0.40);
            if (!tiles.length) continue;
            ranked.push({ light, tiles });
            if (ranked.length >= CANVAS_WET_REFLECTION_CAP * 3) break;
        }
        if (!ranked.length) return null;
        ranked.sort((a, b) => (
            (Number(b.light.priority) || 0) - (Number(a.light.priority) || 0)
            || (Number(b.light.intensity) || 0) - (Number(a.light.intensity) || 0)
            || String(a.light.id || '').localeCompare(String(b.light.id || ''))
        ));
        ranked.length = Math.min(ranked.length, CANVAS_WET_REFLECTION_CAP);
        return { wetness, entries: ranked };
    },

    // World-space test used by the damp-mark pass: does a planned reflection
    // already carry this patch of wet ground? Half a tile of slack keeps a
    // fleck from sitting on the reflection's own stepped edge.
    _wetReflectionCovers(worldX, worldY) {
        const plan = ensureWetReflectionPlan(this);
        if (!plan) return false;
        for (const entry of plan.entries) {
            const light = entry.light;
            const halfWidth = light.radius * 0.30 + TILE_WIDTH / 2;
            const reach = light.radius * 0.40 + TILE_HEIGHT / 2;
            const foot = light.ground || light;
            const drop = worldY - foot.y;
            if (drop < -TILE_HEIGHT / 2 || drop > reach) continue;
            if (Math.abs(worldX - foot.x) <= halfWidth) return true;
        }
        return false;
    },

    // Screen-space additive pass, drawn with the light glow stamps so both
    // consume the same exposure envelope. The reflection is always dimmer than
    // the core it comes from and is clipped to the wet tiles it belongs to.
    _drawWetSourceReflections(ctx, canvas, atmosphere = null) {
        const plan = ensureWetReflectionPlan(this);
        if (!plan) return;
        const core = sourceEnergyFor(atmosphere?.lighting).core;
        if (core <= 0.2) return;
        const zoom = this.camera?.zoom || 1;
        ctx.save();
        ctx.globalCompositeOperation = 'screen';
        for (const entry of plan.entries) {
            const light = entry.light;
            const foot = light.ground || light;
            const p = this.camera.worldToScreen(foot.x, foot.y);
            if (p.x < -120 || p.y < -120 || p.x > canvas.width + 120 || p.y > canvas.height + 120) continue;
            const width = Math.max(6, Math.round(light.radius * 0.52 * zoom));
            const height = Math.max(4, Math.round(light.radius * 0.40 * zoom));
            const stamp = getWetReflectionStamp(this, light.color, width, height, plan.wetness);
            ctx.beginPath();
            for (const tile of entry.tiles) {
                const c = this.camera.worldToScreen(tile.x, tile.y);
                ctx.moveTo(c.x, c.y - (TILE_HEIGHT / 2) * zoom);
                ctx.lineTo(c.x + (TILE_WIDTH / 2) * zoom, c.y);
                ctx.lineTo(c.x, c.y + (TILE_HEIGHT / 2) * zoom);
                ctx.lineTo(c.x - (TILE_WIDTH / 2) * zoom, c.y);
                ctx.closePath();
            }
            ctx.save();
            ctx.clip();
            ctx.globalAlpha = quantizedAlpha(
                Math.min(0.34, 0.30 * plan.wetness * core * (Number(light.intensity) || 1)),
            );
            // Quantize the origin to two screen pixels so the stepped courses
            // stay locked to the world grid instead of crawling under a pan.
            const x = Math.round((p.x - width / 2) / 2) * 2;
            const y = Math.round(p.y / 2) * 2;
            ctx.drawImage(stamp, x, y, width, height);
            ctx.restore();
        }
        ctx.restore();
    },

    _ambientLightSources(atmosphere = null) {
        if (this._frameLightSources?.ambient) return this._frameLightSources.ambient;
        const { ambient } = this._computeFrameLightSources(atmosphere);
        return ambient;
    },

    // Night factor from the atmosphere's beacon intensity (0 in daylight, rising
    // through dusk to full at night); falls back to inverse ambient light.
    _lanternNightFactor(atmosphere = null) {
        const lighting = atmosphere?.lighting || this._lastAtmosphere?.lighting || null;
        if (!lighting) return 0;
        const beacon = Number(lighting.beaconIntensity);
        if (Number.isFinite(beacon)) return Math.max(0, Math.min(1, beacon));
        const ambient = Number(lighting.ambientLight);
        return Number.isFinite(ambient) ? Math.max(0, Math.min(1, 1 - ambient)) : 0;
    },

    // World-space lantern/brazier positions gathered once from the scenery
    // config (prop.lantern / prop.runeBrazier across the ambient, district, and
    // scenic-point prop sets), lifted to the flame. Memoized — the prop layout
    // never changes at runtime.
    _lanternGlowSources() {
        if (this._lanternGlowSourcesCache) return this._lanternGlowSourcesCache;
        const out = [];
        const push = (tileX, tileY, fixture = 'lantern') => {
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) return;
            const x = (tileX - tileY) * TILE_WIDTH / 2;
            const y = (tileX + tileY) * TILE_HEIGHT / 2 - 10; // lift onto the flame
            out.push({ x, y, fixture, tileX, tileY });
        };
        for (const prop of AMBIENT_GROUND_PROPS) {
            if (prop.type === 'lantern') push(prop.tileX, prop.tileY);
        }
        for (const prop of DISTRICT_PROPS) {
            if (prop.id === 'prop.lantern') push(prop.tileX, prop.tileY);
            if (prop.id === 'prop.runeBrazier' || prop.id === 'prop.plazaBrazier') push(prop.tileX, prop.tileY, 'brazier');
        }
        for (const prop of SCENIC_POINT_PROPS) {
            if (prop.id === 'prop.lantern') push(prop.tileX, prop.tileY);
            if (prop.id === 'prop.runeBrazier' || prop.id === 'prop.plazaBrazier') push(prop.tileX, prop.tileY, 'brazier');
        }
        // The spring's vaults and quay fixtures are already projected.
        // Recover the foot tile for the existing dusk round, and use the
        // actual mounting height for the pool and water reflection.
        if (hasCivicMasonry(this.surfaceRegistry)) {
            for (const lamp of CIVIC_LAMPS) {
                const { x, height = 17 } = lamp;
                const y = lamp.y + 3;
                const tileX = (y + height) / TILE_HEIGHT + x / TILE_WIDTH;
                const tileY = (y + height) / TILE_HEIGHT - x / TILE_WIDTH;
                out.push({ x, y, height, tileX, tileY, fixture: 'sconce' });
            }
        }
        this._lanternGlowSourcesCache = out;
        return out;
    },

    // 1.2 — one cached stepped `color-dodge` pool stamp per distinct raster
    // signature (colour, radius, art-pixel cell, energy, grade, receiver,
    // ground-course height, aperture normal and attention mode), shared across
    // lamps regardless of source id or world position. The stamp is one texel
    // per art pixel and is drawn nearest-neighbour at `cell` CSS px per texel.
    _getLightGlowStamp(light, radius, energy = 1, atmosphere = null) {
        const grade = atmosphere?.lightGrade || NEUTRAL_GRADE;
        const zoom = this.camera?.zoom || 1;
        const cell = Math.max(1, Math.round(zoom));
        const rgb = parseLightColor(this, light.color);
        const quantizedEnergy = quantizedAlpha(energy);
        const ambientTint = grade.ambientTint || [1, 1, 1];
        const poolGain = grade.poolGain ?? 1;
        let frame = this._lightStampFrame || 0;
        if (frame > 0 && (this._poolReceiverFrame !== frame || this._poolFrameGrade !== grade || this._poolPrevZoom !== zoom)) {
            // If the grade or zoom changed since the prior frame, advance the
            // frame stamp once more so prior-frame entries become immediately
            // evictable rather than waiting one frame.
            if ((this._poolPrevGrade && this._poolPrevGrade !== grade)
                || (this._poolPrevZoom && this._poolPrevZoom !== zoom)) {
                this._lightStampFrame = ++frame;
            }
            this._poolPrevGrade = grade;
            this._poolPrevZoom = zoom;
            this._poolReceiverFrame = frame;
            this._poolFrameGrade = grade;
            this._poolFrameReceiver = gradedPoolReceiver(grade);
        }
        // V5 — each course clamps the graded plaza under the receiver ceiling.
        const receiver = frame > 0 ? this._poolFrameReceiver : gradedPoolReceiver(grade);
        // V5 — the ground course of a raised light (its height beyond the
        // resident 24 px band, a facade aperture's at its spill) and of a
        // facade aperture (its face's half-space lobe), as on the GPU.
        const height = groundCourseHeight(light) * zoom;
        const normal = Array.isArray(light.normal) && light.normal.length >= 2 ? light.normal : null;
        const attention = light.attention === true || light.role === 'attention';
        const key = lightStampCacheKey({
            rgb,
            radius,
            cell,
            energy: quantizedEnergy,
            ambientTint,
            poolGain,
            receiver,
            height,
            normal,
            attention,
        });
        const cached = this.lightGradientCache.get(key);
        if (cached) {
            this.lightGradientCache.delete(key);
            this.lightGradientCache.set(key, cached);
            if (frame > 0) {
                if (cached._poolLastFrame === frame) {
                    cached._poolLastFrameUses = (cached._poolLastFrameUses || 0) + 1;
                } else {
                    cached._poolPrevFrameUses = cached._poolLastFrame === frame - 1
                        ? (cached._poolLastFrameUses || 0)
                        : 0;
                    cached._poolLastFrameUses = 1;
                    cached._poolLastFrame = frame;
                }
            }
            return cached;
        }

        const stamp = buildPoolDodgeStamp({
            rgb,
            radius,
            cell,
            energy: quantizedEnergy,
            ambientTint,
            poolGain,
            receiver,
            height,
            normal,
            attention,
        });
        cacheLightGlowStamp(this, key, stamp, frame);
        return stamp;
    },


};

function ensureWetReflectionPlan(renderer) {
    if (renderer._wetReflectionPlanReady === false) {
        renderer._wetReflectionPlanReady = true;
        renderer._wetReflectionPlan = renderer._planWetSourceReflections(renderer._wetReflectionSources);
    }
    return renderer._wetReflectionPlan;
}

function wetGroundTilesNear(renderer, worldX, worldY) {
    const out = [];
    // Rows of tile centres alternate by half a diamond. Search the
    // projected height range too, so the row on top of a terrace can
    // catch a reflection without drawing another one at sea level.
    const registry = renderer.surfaceRegistry;
    const [low, high] = registry?.heightRange ?? [0, 0];
    const halfH = TILE_HEIGHT / 2;
    const first = Math.ceil((worldY + low) / halfH) - 1;
    const last = Math.floor((worldY + high) / halfH) + 1 + 2 * WET_REFLECTION_TILE_REACH;
    for (let row = first; row <= last; row++) {
        const centre = Math.round(row / 2 + worldX / TILE_WIDTH);
        for (let tileX = centre - 1; tileX <= centre + 1; tileX++) {
            const tileY = row - tileX;
            const key = `${tileX},${tileY}`;
            if (!renderer.pathTiles?.has(key) && renderer.bridgeTiles?.get(key)?.kind !== 'dock') continue;
            const iso = isoFromTile(tileX, tileY);
            iso.y -= supportHeight(tileX, tileY, registry ?? null);
            if (iso.y >= worldY - halfH) out.push(iso);
        }
    }
    return out;
}

function getWetReflectionStamp(renderer, color, width, height, wetness) {
    const wetBucket = Math.round(clampUnit(wetness) * 4);
    const key = `${color}|${width}x${height}|w${wetBucket}`;
    const cached = renderer.lightGradientCache.get(key);
    if (cached) {
        renderer.lightGradientCache.delete(key);
        renderer.lightGradientCache.set(key, cached);
        return cached;
    }
    const stamp = document.createElement('canvas');
    stamp.width = Math.max(1, width);
    stamp.height = Math.max(1, height);
    const stampCtx = stamp.getContext('2d');
    SpriteRenderer.disableSmoothing(stampCtx);
    // Interrupted horizontal glints along wet joints. The centre
    // carries through the three courses, with fewer and shorter glints
    // at the tip. No changing phase when rain or the camera moves.
    const edges = [0.72, 0.44, 0.24].map(a => withAlpha(renderer, color, a));
    const cores = [0.94, 0.68, 0.38].map(a => withAlpha(renderer, color, a));
    for (let y = 0; y < height; y++) {
        const row = (y * 37 + (y >> 2) * 13) & 15;
        if (row < 5 - wetBucket) continue;
        const course = Math.floor(3 * y / height);
        const span = Math.max(2, Math.floor(width * (0.2 - 0.04 * course + row / 90)));
        const centre = Math.round(width / 2) + (row % 5) - 2;
        stampCtx.fillStyle = edges[course];
        for (let x = centre - span; x < centre + span; x += 4) {
            if (((x + row) & 7) < 2) continue;
            stampCtx.fillRect(x, y, 2 + ((row + x) & 1), 1);
        }
        if (row >= 11) {
            stampCtx.fillStyle = cores[course];
            stampCtx.fillRect(centre - 2, y, 4, 1);
        }
    }
    const stampPixels = canvasPixelCount(stamp);
    if (stampPixels <= MAX_LIGHT_GRADIENT_STAMP_PIXELS) {
        let retainedPixels = canvasMapPixelCount(renderer.lightGradientCache);
        while (
            renderer.lightGradientCache.size > 0 &&
            (renderer.lightGradientCache.size >= 240 ||
                retainedPixels + stampPixels > MAX_LIGHT_GRADIENT_CACHE_PIXELS)
        ) {
            const oldestKey = renderer.lightGradientCache.keys().next().value;
            const oldest = renderer.lightGradientCache.get(oldestKey);
            retainedPixels -= canvasPixelCount(oldest);
            releaseCanvasBackingStore(oldest);
            renderer.lightGradientCache.delete(oldestKey);
        }
        renderer.lightGradientCache.set(key, stamp);
    }
    return stamp;
}

function cacheLightGlowStamp(renderer, key, stamp, frame = 0) {
    const stampPixels = canvasPixelCount(stamp);
    if (stampPixels > MAX_LIGHT_GRADIENT_STAMP_PIXELS) return;
    const cache = renderer.lightGradientCache;
    let retainedPixels = canvasMapPixelCount(cache);
    const fits = () => cache.size < 240 && retainedPixels + stampPixels <= MAX_LIGHT_GRADIENT_CACHE_PIXELS;

    if (!fits()) {
        // Evict entries untouched in both the current and prior frame in
        // strict LRU order first, preventing cyclic scan-thrashing when a
        // single frame's unique stamps slightly exceed the pixel budget.
        for (const [candidateKey, candidate] of cache) {
            if (fits()) break;
            if (frame > 0 && candidate._poolLastFrame >= frame - 1) continue;
            retainedPixels -= canvasPixelCount(candidate);
            releaseCanvasBackingStore(candidate);
            cache.delete(candidateKey);
        }
    }

    if (!fits() && frame > 0) {
        // Every remaining entry is live in the current frame: avoid
        // scan-thrashing the working set for a single-use stamp, but admit
        // a stamp that has already repeated this frame by reclaiming
        // single-use current-frame entries when enough pixels are available.
        const uncached = renderer._frameUncachedPoolKeys || (renderer._frameUncachedPoolKeys = new Set());
        if (!uncached.has(key)) {
            uncached.add(key);
            return;
        }
        const reclaim = [];
        let reclaimPixels = 0;
        for (const [candidateKey, candidate] of cache) {
            if ((candidate._poolLastFrameUses || 0) > 1 || (candidate._poolPrevFrameUses || 0) > 1) continue;
            reclaim.push([candidateKey, candidate]);
            reclaimPixels += canvasPixelCount(candidate);
            if (cache.size - reclaim.length < 240
                && retainedPixels - reclaimPixels + stampPixels <= MAX_LIGHT_GRADIENT_CACHE_PIXELS) {
                break;
            }
        }
        if (cache.size - reclaim.length >= 240
            || retainedPixels - reclaimPixels + stampPixels > MAX_LIGHT_GRADIENT_CACHE_PIXELS) {
            return;
        }
        for (const [candidateKey, candidate] of reclaim) {
            retainedPixels -= canvasPixelCount(candidate);
            releaseCanvasBackingStore(candidate);
            cache.delete(candidateKey);
        }
        uncached.delete(key);
        stamp._poolLastFrame = frame;
        stamp._poolLastFrameUses = 2;
        cache.set(key, stamp);
        return;
    }

    if (!fits()) return;
    if (frame > 0) {
        stamp._poolLastFrame = frame;
        stamp._poolLastFrameUses = 1;
    }
    cache.set(key, stamp);
}

function quantizedAlpha(value) {
    return Math.max(
        0,
        Math.min(1, Math.round((Number(value) || 0) * LIGHT_COLOR_QUANTIZATION_STEPS) / LIGHT_COLOR_QUANTIZATION_STEPS),
    );
}

function cacheLightFadeColor(renderer, key, value) {
    if (!renderer.lightFadeColorCache.has(key) && renderer.lightFadeColorCache.size >= LIGHT_FADE_COLOR_CACHE_LIMIT) {
        renderer.lightFadeColorCache.delete(renderer.lightFadeColorCache.keys().next().value);
        renderer._lightFadeColorCacheEvictions++;
    }
    renderer.lightFadeColorCache.set(key, value);
    return value;
}

// Cache `color` → rgba(r,g,b,a) strings keyed by `${color}|${alpha}` so the
// light pass doesn't re-parse colors per frame.
function withAlpha(renderer, color, alpha) {
    const normalizedColor = String(color || '#ffffff');
    const normalizedAlpha = quantizedAlpha(alpha);
    const key = `${normalizedColor}|${normalizedAlpha}`;
    if (renderer.lightFadeColorCache.has(key)) return renderer.lightFadeColorCache.get(key);
    const [r, g, b] = parseLightColor(renderer, normalizedColor);
    const out = `rgba(${r}, ${g}, ${b}, ${normalizedAlpha})`;
    return cacheLightFadeColor(renderer, key, out);
}

function parseLightColor(renderer, color) {
    const key = String(color || '#ffffff');
    const cached = renderer.lightColorRgbCache.get(key);
    if (cached) return cached;
    let rgb = [255, 255, 255];
    if (key.startsWith('#') && key.length === 7) {
        rgb = [
            parseInt(key.slice(1, 3), 16),
            parseInt(key.slice(3, 5), 16),
            parseInt(key.slice(5, 7), 16),
        ];
    } else {
        const match = key.match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (match) rgb = [+match[1], +match[2], +match[3]];
    }
    if (renderer.lightColorRgbCache.size >= LIGHT_COLOR_RGB_CACHE_LIMIT) {
        renderer.lightColorRgbCache.delete(renderer.lightColorRgbCache.keys().next().value);
        renderer._lightColorRgbCacheEvictions++;
    }
    renderer.lightColorRgbCache.set(key, rgb);
    return rgb;
}
