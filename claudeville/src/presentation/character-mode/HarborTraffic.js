import { repoAccent, repoProfile } from '../shared/RepoColor.js';
import { WILDLIFE_SCENE_CATEGORY } from './WildlifeRenderer.js';
import { FAST_VESSEL_PX_PER_FRAME } from './FramePacing.js';
import { FAILURE, GOLD, holdSuccessGrammar, queueMomentEdgePlate, releaseSuccessGrammar } from './EffectStamps.js';
import { drawHullFallback, drawTideOverlayFallback, hullGeometry, hullRecords, hullStrip, tideOverlayRecord } from './HarborHulls.js';
import { tideOverlayLayers } from './CoastBake.js';
import {
    HARBOR_LAGOON_CHANNEL_BUOY_TILE,
    buildDockLayoutFresh,
    harborShipCollisionRadius,
    setHarborWaterMask,
    toWorld,
} from './HarborLayout.js';
import {
    CAST_OFF_MS,
    HARBOR_CLEAN_LABEL_CACHE_LIMIT,
    MAX_HARBOR_BATCHES,
    MAX_HARBOR_COMMIT_REPLAY_FLOORS,
    MAX_HARBOR_EVENT_TOMBSTONES,
    MAX_HARBOR_OVERFLOW_DOCK_COUNTS,
    MAX_HARBOR_PUSH_EVENTS,
    MAX_HARBOR_REPO_QUAYS,
    MAX_HARBOR_SEEN_EVENT_IDS,
    MAX_HARBOR_SHIPS,
    RELEASE_CONVOY_MIN_SHIPS,
    cleanCommitLabelCacheSize,
    cloneState,
    harborCanonicalRepoRoot,
    harborOverflowDockCount,
    harborStateHasTimedLifecycle,
    nextLifecycleTransitionAt,
    reduceHarborTrafficState,
} from './HarborState.js';
import { postcardFrame } from './Postcard.js';
import {
    trafficProfile,
    trafficShortName,
    trafficLabel,
    pendingRepoSummariesFromDockSummaries,
    HarborEventIngest,
} from './HarborEventIngest.js';
import { REPO_DOCK_SHIP_SORT_OFFSET, harborShipClass, HarborMotion } from './HarborMotion.js';
import { MAX_REPO_FIRST_SEEN, CAST_OFF_MOMENT_MAX, HarborMomentsAndCards } from './HarborMomentsAndCards.js';
import { forcePennantFlies, HarborMarkPainters } from './HarborMarkPainters.js';

export { harborCanonicalRepoRoot };
export { normalizeGitEvent } from '../shared/GitEventIdentity.js';
export { CAST_OFF_MS, reduceHarborTrafficState, snapshotHarborTrafficState } from './HarborState.js';
export { COMMIT_LAGOON_SQUAD_ANCHORAGES, clearOfWorldTreeIslet, composeWaterRouteTiles } from './HarborLayout.js';
export { CHECKS_PENNANT_HOLD_MS, pendingRepoSummariesFromDockSummaries, normalizeHarborPullRequestEvent } from './HarborEventIngest.js';
export {
    CONVOY_ECHELON_TILES,
    CONVOY_SWAY_BUDGET_TILES,
    convoyEchelonOffset,
    convoyLateralOffset,
    sailPath,
    sampleSailPath,
    sailTail,
    harborShipClass,
    TURN_BEAT_MS,
    TURN_BEATS,
    headingTurnBeats,
} from './HarborMotion.js';
export { HARBOR_MAIDEN_VOYAGES_META_KEY, convoyPlateLabel } from './HarborMomentsAndCards.js';
export { forcePennantFlies } from './HarborMarkPainters.js';

const HARBOR_MAINTENANCE_INTERVAL_MS = 10000;
// FP-1b — the hull margin (world px) around a hull's frame for the
// visibility test of hasFastVisibleHull.
const FAST_HULL_MARGIN_PX = 8;
// FP-1b — the statuses whose hulls sail a route (a release sloop is flagged
// on its own): a rejected or cancelled push's return sails one too.
const FAST_HULL_STATUSES = new Set(['departing', 'arriving', 'exiting', 'rejecting', 'cancelling']);
const UNTETHERED_MIN_COMMITS = 2;
const UNTETHERED_HOLD_MS = 5 * 60 * 1000;

// The quay apron under the Harbor crane, where its one cargo pile stands.
const HARBOR_CRATE_QUAY = Object.freeze({ tileX: 30.4, tileY: 20.4 });

// Phase 2.3 — the held Canvas records drawPostGradePlates replays even in a
// postcard frame or Theatre Pure Stage: they are not plates (the shield's
// body is heraldry, its monogram gates itself; the buoy lantern is light).
const POST_GRADE_STAGE_SAFE = new Set(['_drawRepoShield', '_drawLagoonBuoyLantern']);

// Harbor marks (flags, plates, buoys, labels) and wildlife stay overlay-safe:
// their routes stay in open water and they are marks, not matter. Wildlife
// and waterfalls share the same resolved category so the existing registry
// can replay every water/air detail above the direct GPU island.
const OVERLAY_SAFE_SCENE_ITEMS = [];

// W6.3 — the tide overlays (CoastBake `tideOverlayLayers`: the quay's wet
// course, the World Ash sandbar) ride this category as ground-band items,
// painted before every sorted sprite on the Canvas path.
export const TIDE_OVERLAY_SORT_Y = -1e6;
const NO_TIDE_ITEMS = Object.freeze([]);

// The renderer's frame snapshot carries the tide (AtmosphereState
// `lunarTide`); both harbor categories hand it on before they enumerate.
function syncLunarTide(renderer) {
    renderer?.harborTraffic?.setLunarTide?.(renderer?._lastAtmosphere?.lunarTide ?? null);
}

// 3.8 / M23 — the hulls themselves are matter: on the resident path they are
// V9 records (painter depth, grade, lamp light, footprint occlusion) with a
// `reflect` twin and a V-wake stamp in the ground band; elsewhere the Canvas
// fallback draws the same whole-texel frames (graded on the overlay).
export const HARBOR_HULL_SCENE_CATEGORY = Object.freeze({
    id: 'harbor-hulls',
    sortBand: 40,
    // A hull behind the Harbor (a split building on its piers) sorts before
    // the back half, so the whole building hides it.
    behindSplitBuildings: true,
    enumerate({ renderer } = {}) {
        const harbor = renderer?.harborTraffic;
        if (!harbor) return [];
        syncLunarTide(renderer);
        const hulls = harbor.enumerateHullDrawables?.() ?? [];
        // A level tide adds nothing: the hull list goes out as it always has.
        const tide = harbor.tideOverlayItems?.(renderer) ?? NO_TIDE_ITEMS;
        if (!tide.length) return hulls;
        const items = harbor._hullCategoryItems || (harbor._hullCategoryItems = []);
        items.length = 0;
        for (let index = 0; index < tide.length; index++) items.push(tide[index]);
        for (let index = 0; index < hulls.length; index++) items.push(hulls[index]);
        return items;
    },
    emitSceneCommands(item, context) {
        if (!item?.records?.length) return null;
        // Phase 2 — once this frame's occlusion is resolved (the record
        // build after the depth sort), the Harbor's verdict gates the hull
        // record's emissive channel: a hull whose marks hide shows no lamp
        // on any texel, as the Canvas cuts drop all of its lamps. Before it
        // (the registry's enumerate) the fresh records keep their strength.
        const harbor = context?.harborTraffic || context?.renderer?.harborTraffic || null;
        if (item.pose && harbor && harbor._hullOcclusionSerial === harbor._hullFrameSerial) harbor._marksHidden(item);
        return item.records;
    },
    canvasFallback(ctx, item, zoom, context = {}) {
        if (item?.tideLayer) {
            drawTideOverlayFallback(ctx, item.tideLayer, {
                ungradedOverlay: context.ungradedOverlay === true,
                lightGrade: context.renderer?._lastAtmosphere?.lightGrade || null,
            });
            return;
        }
        if (!item?.pose) return;
        const renderer = context.renderer;
        drawHullFallback(ctx, item.pose, {
            ungradedOverlay: context.ungradedOverlay === true,
            lightGrade: renderer?._lastAtmosphere?.lightGrade || null,
            waterFields: renderer?._coastBake?.waterFields || null,
        });
    },
    unsupported: 'overlay-safe',
    overlayBand: 39,
});

export const HARBOR_TRAFFIC_SCENE_CATEGORY = Object.freeze({
    id: 'harbor-traffic',
    sortBand: 40,
    enumerate({ renderer } = {}) {
        const items = OVERLAY_SAFE_SCENE_ITEMS;
        items.length = 0;
        syncLunarTide(renderer);
        const wildlifeItems = WILDLIFE_SCENE_CATEGORY.enumerate({ renderer });
        for (let index = 0; index < wildlifeItems.length; index++) items.push(wildlifeItems[index]);
        const harborItems = renderer?.harborTraffic?.enumerateDrawables?.() ?? [];
        for (let index = 0; index < harborItems.length; index++) items.push(harborItems[index]);
        renderer?.harborTraffic?.beginPlateFrame?.(
            renderer?.camera?.zoom,
            renderer?.camera || null,
            renderer?._screenViewport?.() || null,
        );
        return items;
    },
    emitSceneCommands() {
        return null;
    },
    canvasFallback(ctx, drawable, zoom, context = {}) {
        if (drawable?.sourceCategory === WILDLIFE_SCENE_CATEGORY.id) {
            WILDLIFE_SCENE_CATEGORY.canvasFallback(ctx, drawable, zoom, context);
            return;
        }
        const harborTraffic = context.renderer?.harborTraffic || context.harborTraffic;
        // Phase 2.3 — the context says which pass this is: the ungraded GPU
        // overlay (marks take the C2 grade themselves) or the graded Canvas
        // depth pass (semantic plates wait for drawPostGradePlates).
        harborTraffic?.draw?.(ctx, drawable, zoom, context);
    },
    unsupported: 'overlay-safe',
    overlayBand: 40,
});

// ─── Hull hit masks (Phase 3.3) ──────────────────────────────────────────────
//
// A hull strip image's alpha as `{ width, height, data: Uint8Array }` (1 =
// a drawn texel), read once per image and kept while the image lives. The
// strip may itself be a canvas (a livery or mirrored copy); an image is read
// through a scratch canvas. Null (kept) when its pixels cannot be read (a
// tainted image, no canvas in node); an image not loaded yet is not cached.
const HULL_HIT_ALPHA_MIN = 24;
const _hullAlphaMasks = new WeakMap();

export function hullAlphaMask(image) {
    if (!image || typeof image !== 'object') return null;
    if (_hullAlphaMasks.has(image)) return _hullAlphaMasks.get(image);
    const width = Math.floor(Number(image.width) || 0);
    const height = Math.floor(Number(image.height) || 0);
    if (width <= 0 || height <= 0) return null;
    let mask = null;
    try {
        let ctx = typeof image.getContext === 'function' ? image.getContext('2d', { willReadFrequently: true }) : null;
        if (!ctx) {
            let canvas = null;
            if (typeof OffscreenCanvas === 'function') canvas = new OffscreenCanvas(width, height);
            else if (typeof document !== 'undefined') {
                canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
            }
            ctx = canvas?.getContext?.('2d', { willReadFrequently: true }) || null;
            ctx?.drawImage?.(image, 0, 0);
        }
        const pixels = ctx?.getImageData?.(0, 0, width, height)?.data;
        if (pixels && pixels.length >= width * height * 4) {
            const data = new Uint8Array(width * height);
            for (let i = 0; i < data.length; i++) data[i] = pixels[i * 4 + 3] >= HULL_HIT_ALPHA_MIN ? 1 : 0;
            mask = { width, height, data };
        }
    } catch {
        mask = null;
    }
    _hullAlphaMasks.set(image, mask);
    return mask;
}

// Phase 4.3 — the reducer gate's cheap fingerprint of a state's collections:
// a test or tool that edits `harbor.state` in place (a ship or batch added
// or dropped) reduces on the next reconcile, as it did before the gate.
function harborStateShape(state) {
    return `${state?.ships?.size || 0}:${state?.batches?.size || 0}:${state?.pushEvents?.size || 0}`;
}

// Phase 2.3 — a paint-free view of a 2D context for a semantic plate that
// waits for drawPostGradePlates: state, transforms and measurement reach
// the real context (so widths, snaps and claims are exact), every paint
// call is dropped. One view per context, its bound methods cached.
const PLATE_SINK_DROPS = new Set(['fillRect', 'fillText', 'strokeText', 'strokeRect', 'drawImage', 'fill', 'stroke', 'clearRect', 'putImageData']);
const PLATE_SINK_NOOP = () => {};
const plateSinks = new WeakMap();

export function plateSink(ctx) {
    if (!ctx || typeof ctx !== 'object') return ctx;
    let sink = plateSinks.get(ctx);
    if (sink) return sink;
    const bound = new Map();
    sink = new Proxy(ctx, {
        get(target, key) {
            if (PLATE_SINK_DROPS.has(key)) return PLATE_SINK_NOOP;
            const value = target[key];
            if (typeof value !== 'function') return value;
            let fn = bound.get(key);
            if (!fn) {
                fn = value.bind(target);
                bound.set(key, fn);
            }
            return fn;
        },
        set(target, key, value) {
            target[key] = value;
            return true;
        },
    });
    plateSinks.set(ctx, sink);
    return sink;
}

function harborDebugEnabled() {
    try {
        return typeof window !== 'undefined' && window.localStorage?.getItem('claudeVilleDebug') === '1';
    } catch {
        return false;
    }
}

export class HarborTraffic {
    constructor({ sprites } = {}) {
        this.sprites = sprites || null;
        // Layer 0 (Theatre Pure Stage, §4.5): hulls, flags and shields sail
        // on, every plate, badge, caption and summary stands down — the
        // postcard guards' twin (`setTheatreMode`).
        this._theatreMode = false;
        // Phase 2.3 — the frame's mark grade (ungraded overlay only) and the
        // Canvas semantic plates held for drawPostGradePlates.
        this._markGrade = null;
        this._deferPlates = false;
        this._postGradePlates = [];
        this._plateRecord = null;
        this._plateReplay = null;
        this.state = cloneState();
        this._pendingRepoSummaries = [];
        this.storageTransfers = new Map();

        const getState = () => this.state;
        this._ingest = new HarborEventIngest(getState);
        this.harborCrates = this._ingest.harborCrates;
        this._motion = new HarborMotion({
            frame: this._frameView, getState,
            getLayout: () => this._dockLayout,
            noteFarewell: (...args) => this._cards._noteFarewell(...args),
            storageTransfers: this.storageTransfers,
        });

        // 3.6 — hover lore: per-frame ship positions for hit testing + hovered ship id.
        this.hoveredShipId = null;
        this._shipHitEntries = [];
        this.motionScale = 1;
        this.frame = 0;
        // #3 — active atmosphere grade; anchorage glows lerp toward worldTint.
        this._grade = null;
        this._activeProjectsKey = '';
        this._nextMaintenanceAt = 0;
        this._stateVersion = 0;
        this._stateReductions = 0;
        this._unchangedReconciliations = 0;
        this._advanceCalls = 0;
        this._reconcileCalls = 0;
        // Read by the renderer's idle gate (a frame is due while anything
        // sails); no longer a reduction trigger (Phase 4.3).
        this._hasTimedLifecycle = false;
        // Phase 4.3 — the reducer-only gate: the earliest instant the state
        // can change on its own (nextLifecycleTransitionAt), and the state
        // object and collection sizes it was computed for (a replaced or
        // externally edited state reduces at once).
        this._nextTransitionAt = -Infinity;
        this._transitionState = null;
        this._transitionShape = '';
        // A fleet can cross the untethered threshold between reductions.
        this._untetheredDueAt = Infinity;
        // The render window's state version (`_refreshRenderWindow`): -1
        // until it first materializes, so an all-underway fleet with no
        // docked entry still builds it once per state, never per frame.
        this._renderWindowVersion = -1;
        this._renderWindowState = null;
        this._renderWindowShips = -1;
        this._dockLayout = buildDockLayoutFresh(this.state);
        // The state `_dockLayout` (and every cache built beside it) was
        // built for: a replaced `harbor.state` rebuilds them all.
        this._dockLayoutState = this.state;
        this._repoDockSummaryCache = new Map();
        // The semantic state retains replay history, but frames only need the
        // pack representatives chosen by the titan packing policy plus
        // currently animated ships. Rebuild this window when state changes
        // instead of walking the complete retained history every frame.
        this._packedDockedEntries = [];
        this._activeRenderShips = [];
        // U-P6 — this frame's placed plate boxes (world rects) and the lane
        // lead plates' reserved slots (see _reservePlates).
        this._fleetLeadByRepo = new Map();
        this._repoLaneCount = new Map();
        this._plateBoxes = [];
        this._leadPlateLift = new Map();
        // Phase 3.4 — this frame's reserved convoy lead plates, by leader id.
        this._convoyPlates = new Map();
        this._repoAnchorageDrawableCache = [];
        this._drawableBuffer = [];
        this._hullItems = [];
        this._hullItemPool = new Map();
        // W6.3 — the moored hulls' lunar-tide lift (whole texels up, = L) and
        // the tide overlay items, rebuilt only when CoastBake's layers change.
        this._tideLift = 0;
        this._lunarTide = null;
        this._tideItems = { layers: null, items: NO_TIDE_ITEMS };
        this._departingBuffer = [];
        this._convoyGroups = new Map();
        this._fleet = {
            packed: this._packedDockedEntries,
            active: this._activeRenderShips,
            lanes: this._repoLaneCount,
            leads: this._fleetLeadByRepo,
            departing: this._departingBuffer,
            convoyGroups: this._convoyGroups,
        };
        this._enumeratedFrame = -1;
        this._previousDebugHarbor = null;
        this._disposed = false;
        if (harborDebugEnabled()) {
            this._previousDebugHarbor = window.__harbor || null;
            window.__harbor = this;
        }
    }

    // Both passes read the same live frame. In particular, a hull pass
    // can replace the items and change the occlusion serial after sampling.
    get _frameView() {
        const traffic = this;
        return this._frameInputs ??= {
            get number() { return traffic.frame; },
            get motionScale() { return traffic.motionScale; },
            get sprites() { return traffic.sprites; },
            get hullTime() { return traffic._hullFrameNow; },
            get hullSerial() { return traffic._hullFrameSerial; },
            get hullItems() { return traffic._hullItems; },
            get lampsLit() { return traffic._lampsLit; },
            get tideLift() { return traffic._tideLift; },
            get markGrade() { return traffic._markGrade; },
        };
    }

    // The resident and Canvas passes share a single painter. Plate claims
    // and deferred replays go through the same frame policy on both paths.
    get _marks() {
        if (this._painters) return this._painters;
        const traffic = this;
        this._painters = new HarborMarkPainters({
            frame: this._frameView,
            motion: this._motion,
            plates: {
                get plateBoxes() { return traffic._plateBoxes; },
                get plateRecord() { return traffic._plateRecord; },
                get deferPlates() { return traffic._deferPlates; },
                get plateViewport() { return traffic._plateViewport; },
                get plateCamera() { return traffic._plateCamera; },
                get convoyPlates() { return traffic._convoyPlates; },
                claimPlate: (...args) => this._claimPlate(...args),
                deferPlate: (...args) => this._deferPlate(...args),
                drawReleaseConvoyPlate: (...args) => this._drawReleaseConvoyPlate(...args),
                drawRepoAnchoragePlate: (...args) => this._drawRepoAnchoragePlate(...args),
                drawShipTierBadge: (...args) => this._drawShipTierBadge(...args),
                hasShipBadge: (...args) => this._hasShipBadge(...args),
                hoverCargoText: (...args) => this._hoverCargoText(...args),
                markerFade: (...args) => this._markerFade(...args),
                plateBase: (...args) => this._plateBase(...args),
                plateBoxesHit: (...args) => this._cards._plateBoxesHit(...args),
                plateCharWidth: (...args) => this._plateCharWidth(...args),
                plateDecide: (...args) => this._plateDecide(...args),
                plateOverScenery: (...args) => this._plateOverScenery(...args),
                plateSpec: (...args) => this._plateSpec(...args),
                reserveConvoyPlate: (...args) => this._reserveConvoyPlate(...args),
            },
        });
        return this._painters;
    }

    get _cards() {
        if (this._moments) return this._moments;
        const traffic = this;
        this._moments = new HarborMomentsAndCards({
            motion: this._motion,
            frame: this._frameView,
            fleet: this._fleet,
            ingest: this._ingest,
            marks: this._marks,
            invalidateFrame: () => { this._enumeratedFrame = -1; },
            view: {
                get convoyPlates() { return traffic._convoyPlates; },
                get disposed() { return traffic._disposed; },
                get dockLayout() { return traffic._dockLayout; },
                get hullItemPool() { return traffic._hullItemPool; },
                get leadPlateLift() { return traffic._leadPlateLift; },
                get packedDockedEntries() { return traffic._packedDockedEntries; },
                get pendingRepoSummaries() { return traffic._pendingRepoSummaries; },
                get plateBoxes() { return traffic._plateBoxes; },
                get shipHitEntries() { return traffic._shipHitEntries; },
                get hoveredShipId() { return traffic.hoveredShipId; },
                get state() { return traffic.state; },
                drawSummaryCard: (...args) => this._drawSummaryCard(...args),
                drawSummaryOverflow: (...args) => this._drawSummaryOverflow(...args),
                claimPlate: (...args) => this._claimPlate(...args),
            },
        });
        return this._moments;
    }

    // Phase 3.2 — the live water mask (scenery water minus bridge spans):
    // when it differs from the baked one, every fleet is re-laid on it.
    setWaterMask(waterTiles, bridgeTiles = null) {
        if (!setHarborWaterMask(waterTiles, bridgeTiles)) return false;
        this._dockLayout = buildDockLayoutFresh(this.state);
        this._dockLayoutState = this.state;
        this._repoDockSummaryCache = this._repoDockSummaries(this._dockLayout);
        this._motion._observeDockTargets();
        this._refreshRenderWindow();
        return true;
    }

    // §4.5 — Layer 0 (Theatre): the harbour keeps its ships and drops its
    // signage, as BuildingSprite.setTheatreMode does for the landmarks.
    setTheatreMode(active) {
        this._theatreMode = Boolean(active);
    }

    setMotionScale(scale) {
        const next = scale === 0 ? 0 : 1;
        const changed = next !== this.motionScale;
        this.motionScale = next;
        if (this.motionScale <= 0) {
            this.storageTransfers.clear();
            this._cards.settleReducedMotion();
        }
        // Phase 0.2 — a live toggle to reduced motion invalidates the cached
        // transition deadline: the next semantic pass settles in-flight and
        // future-staggered departures (tombstones and replay floors kept).
        if (changed && this.motionScale <= 0) {
            this._nextMaintenanceAt = 0;
            this._hasTimedLifecycle = true;
        }
        // Phase 4.3 — every live toggle re-derives the lifecycle deadline
        // (reduced motion settles at once; full motion runs the clocks).
        if (changed) this._nextTransitionAt = -Infinity;
        this._enumeratedFrame = -1;
    }

    setGradeState(grade) {
        this._grade = grade || null;
    }

    // 5.3 — the village lamp clock (dusk to dawn; IsometricRenderer
    // villageLampsLit): every hull's lamps are lit fixtures, never
    // occupancy (M05-5: a moored hull shows only its anchor light).
    setLampsLit(lit) {
        this._lampsLit = lit === true;
    }

    lampLightSources(core = 1) { return this._marks.lampLightSources(core); }
    drawLampGlow(ctx, zoom = 1, core = 1) { return this._marks.drawLampGlow(ctx, zoom, core); }
    drawLampCuts(ctx, core = 1, bloomCtx = null) { return this._marks.drawLampCuts(ctx, core, bloomCtx); }
    _drawLampHalo(ctx, cx, cy, alpha) { return this._marks._drawLampHalo(ctx, cx, cy, alpha); }
    _marksHidden(item) { return this._marks._marksHidden(item); }

    update(agents, dt = 16, now = Date.now()) {
        if (this._disposed) return;
        this.advance(dt);
        this.reconcile(agents, now);
    }

    advance(dt = 16) {
        if (this._disposed) return;
        this._advanceCalls++;
        this.frame += (dt / 16) * this.motionScale;
        if (this._cards.hasPendingChristenings()) {
            this._flushChristeningQueue(Date.now());
        }
    }

    reconcile(agents, now = Date.now(), { force = false, incremental = false, repositorySources } = {}) {
        if (this._disposed) return this;
        this._reconcileCalls++;
        const scan = this._ingest.collect(agents, repositorySources, force);
        const { events, eventsChanged, eventsVersion } = scan;
        // Home Waters: live-agent repos claim coastal anchorages through the
        // reducer, so a change in the live set is a reduction trigger too.
        this._ingest._observeRepoAnchorages(agents, now);
        const activeProjects = [...this._ingest._activeRepoAnchorages.values()].map(entry => entry.project);
        const activeProjectsKey = [...activeProjects].sort().join('\x1f');
        const activeChanged = activeProjectsKey !== this._activeProjectsKey;
        // Phase 4.3 — only the reducer is gated: it runs on a forced pass, a
        // change of events or of live repos, the maintenance pass, a
        // replaced or externally edited state, or once the next lifecycle
        // deadline is due. Between deadlines the state (and its clone) is
        // left alone; every observer below still runs. Phase 4 fix — a
        // recorded-replay feed (`incremental`) is no trigger of its own: a
        // slice delivering new events changes the source (and so the events
        // version) and reduces at once, an idle replay tick waits for its
        // deadline like a live one.
        // A replaced `harbor.state` drops every cache keyed on the old one.
        if (this._dockLayoutState !== this.state) this._dropStateCaches();
        const shouldReduce = force
            || eventsChanged
            || activeChanged
            || now >= this._nextMaintenanceAt
            || now >= this._nextTransitionAt
            || this._transitionState !== this.state
            || this._transitionShape !== harborStateShape(this.state);
        if (shouldReduce) {
            const complete = force || eventsChanged;
            this.state = reduceHarborTrafficState(this.state, complete ? events : [], {
                now,
                motionScale: this.motionScale,
                activeProjects,
                repoDisplayName: trafficShortName,
                complete: complete && !incremental,
                // #3 — a publication that turns a returning hull binds its
                // live start where the hull is drawn.
                liveShipTile: (ship, at) => this._motion._liveReturnTile(ship, at),
            });
            this._ingest.acceptVersion(eventsVersion);
            this._activeProjectsKey = activeProjectsKey;
            this._nextMaintenanceAt = now + HARBOR_MAINTENANCE_INTERVAL_MS;
            this._hasTimedLifecycle = harborStateHasTimedLifecycle(this.state);
            this._cacheTransitionGate();
            this._stateVersion++;
            this._stateReductions++;
            this._dockLayout = buildDockLayoutFresh(this.state);
            this._dockLayoutState = this.state;
            this._repoDockSummaryCache = this._repoDockSummaries(this._dockLayout);
            this._pendingRepoSummaries = pendingRepoSummariesFromDockSummaries(this._repoDockSummaryCache, this.state.pushEvents.values());
            this._motion._observeStorageTransfers(this._dockLayout, now);
            this._motion._observeDockTargets(now);
            this._refreshRenderWindow(now);
        } else {
            this._unchangedReconciliations++;
            // The state stands, but the clocks the observers read run on.
            if (now >= this._motion._nextDockTargetsAt) this._motion._observeDockTargets(now);
            if (this.storageTransfers.size) this._motion._pruneStorageTransfers(now);
            if (now >= this._untetheredDueAt) this._refreshRenderWindow(now);
        }
        this._ingest.observe(agents, scan, now, force);
        this._repoAnchorageDrawableCache = this._cards._repoAnchorageDrawables(this._repoDockSummaryCache, now);
        this._cards._observeMaidenVoyages();
        this._observePeakDensity(now);
        this._enumeratedFrame = -1;
        return this;
    }

    // Phase 4 fix — every cache keyed on the state (the dock layout and its
    // summaries, the render window, the reducer gate's deadline and the
    // dock targets) rebuilt for `this.state` now. A tool or test that
    // replaces `harbor.state` is picked up on its own (the next reconcile or
    // frame); one that edits it in place without changing its collection
    // sizes (a ship's status flipped under the same key) calls this, and the
    // next reconcile reduces it.
    invalidateStateCache(now = Date.now()) {
        if (this._disposed) return;
        this._dropStateCaches();
        this._dockLayout = buildDockLayoutFresh(this.state);
        this._dockLayoutState = this.state;
        this._repoDockSummaryCache = this._repoDockSummaries(this._dockLayout);
        this._pendingRepoSummaries = pendingRepoSummariesFromDockSummaries(this._repoDockSummaryCache, this.state.pushEvents.values());
        this._motion._observeDockTargets(now);
    }

    // The cheap half of invalidateStateCache: everything keyed on the old
    // state is marked stale (the reconcile that follows rebuilds it).
    _dropStateCaches() {
        this._nextTransitionAt = -Infinity;
        this._transitionState = null;
        this._renderWindowVersion = -1;
        this._renderWindowState = null;
        this._enumeratedFrame = -1;
    }

    // Phase 4.3 — after each reduction: the next instant the reducer could
    // change this state on its own, and the state it was computed for.
    _cacheTransitionGate() {
        this._nextTransitionAt = nextLifecycleTransitionAt(this.state, { motionScale: this.motionScale });
        this._transitionState = this.state;
        this._transitionShape = harborStateShape(this.state);
    }

    getDiagnostics() {
        return {
            stateVersion: this._stateVersion,
            stateReductions: this._stateReductions,
            unchangedReconciliations: this._unchangedReconciliations,
            nextTransitionAt: this._nextTransitionAt,
            sourceNormalizations: this._ingest._sourceNormalizations,
            sourceCacheHits: this._ingest._sourceCacheHits,
            animationAdvances: this._advanceCalls,
            semanticReconciliations: this._reconcileCalls,
            rawEventCount: this._ingest._lastRawEventCount,
            normalizedEventCount: this._ingest._lastNormalizedEventCount,
            seenEventIds: this.state.seenEventIds.size,
            maxSeenEventIds: MAX_HARBOR_SEEN_EVENT_IDS,
            pushEvents: this.state.pushEvents.size,
            maxPushEvents: MAX_HARBOR_PUSH_EVENTS,
            ships: this.state.ships.size,
            maxShips: MAX_HARBOR_SHIPS,
            batches: this.state.batches.size,
            maxBatches: MAX_HARBOR_BATCHES,
            repoQuays: this.state.repoQuays.size,
            maxRepoQuays: MAX_HARBOR_REPO_QUAYS,
            eventTombstones: this.state.eventTombstones.size,
            maxEventTombstones: MAX_HARBOR_EVENT_TOMBSTONES,
            commitReplayFloors: this.state.commitReplayFloors.size,
            maxCommitReplayFloors: MAX_HARBOR_COMMIT_REPLAY_FLOORS,
            overflowDockCounts: this.state.overflowDockCounts.size,
            maxOverflowDockCounts: MAX_HARBOR_OVERFLOW_DOCK_COUNTS,
            overflowDockedCommits: harborOverflowDockCount(this.state),
            harborCrates: this.harborCrates.size,
            storageTransfers: this.storageTransfers.size,
            activeRepoAnchorages: this._ingest._activeRepoAnchorages?.size || 0,
            repoFirstSeen: this._cards._repoFirstSeen.size,
            maxRepoFirstSeen: MAX_REPO_FIRST_SEEN,
            cleanLabelCache: cleanCommitLabelCacheSize(),
            cleanLabelCacheLimit: HARBOR_CLEAN_LABEL_CACHE_LIMIT,
        };
    }

    // A recorded day can seek backwards. Forget the old timeline, including
    // its source snapshot, so even an identical first slice is ingested again.
    reset() {
        if (this._disposed) return;
        this._clearTraffic();
        this._dockLayout = buildDockLayoutFresh(this.state);
        this._dockLayoutState = this.state;
        this._stateVersion++;
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._clearTraffic();
        if (typeof window !== 'undefined' && window.__harbor === this) {
            if (this._previousDebugHarbor && !this._previousDebugHarbor._disposed) window.__harbor = this._previousDebugHarbor;
            else delete window.__harbor;
        }
        this._previousDebugHarbor = null;
        this._cards.setActiveBannerProbe(null);
        this._grade = null;
        this.sprites = null;
        this._marks.dispose();
    }
    _clearTraffic() {
        this.state = cloneState();
        this._pendingRepoSummaries = [];
        this._nextMaintenanceAt = 0;
        this._peakWindow = null;
        this.frame = 0;
        this._ingest.reset();
        this._motion.reset();
        this._cards.reset();
        this._shipHitEntries = [];
        this.hoveredShipId = null;
        this._activeProjectsKey = '';
        this._hasTimedLifecycle = false;
        this._nextTransitionAt = -Infinity;
        this._transitionState = null;
        this._transitionShape = '';
        this._untetheredDueAt = Infinity;
        this._renderWindowVersion = -1;
        this._renderWindowState = null;
        this._renderWindowShips = -1;
        this._dockLayout = null;
        this._dockLayoutState = null;
        this._repoDockSummaryCache?.clear?.();
        this._packedDockedEntries.length = 0;
        this._activeRenderShips.length = 0;
        this._fleetLeadByRepo.clear();
        this._repoLaneCount.clear();
        this._plateBoxes.length = 0;
        this._leadPlateLift.clear();
        (this._convoyPlates || (this._convoyPlates = new Map())).clear();
        // A queue the frame never replayed (the resident path) is dropped.
        if (this._postGradePlates) this._postGradePlates.length = 0;
        this._repoAnchorageDrawableCache.length = 0;
        this._drawableBuffer.length = 0;
        this._hullItems.length = 0;
        this._hullItemPool.clear();
        this._hullFrameSerial = 0;
        this._hullFrameNow = null;
        this._hullOcclusionSerial = null;
        this._departingBuffer.length = 0;
        this._convoyGroups.clear();
        this._enumeratedFrame = -1;
        releaseSuccessGrammar(this);
    }

    getPendingRepoSummaries() {
        return this._pendingRepoSummaries || [];
    }

    // 3.6 — detect projects without upstream tracking. A project is "untethered" if either:
    //   (a) any ship has an explicit hasUpstreamHint === false, OR
    //   (b) it has >= UNTETHERED_MIN_COMMITS docked commits and no push event has ever landed
    //       (the lagoon has held the commits without progress).
    _computeUntetheredProjects(now = Date.now()) {
        const untethered = new Set();
        const dockedByProject = new Map();
        const pushedProjects = new Set();
        for (const push of this.state.pushEvents.values()) {
            if (push?.project) pushedProjects.add(String(push.project));
        }
        // S-M6 — a landed push outlives the pruned push records.
        for (const project of this.state.lastLandedPushAt?.keys?.() || []) pushedProjects.add(String(project));
        for (const ship of this.state.ships.values()) {
            if (ship.status !== 'docked' || ship.isInbound) continue;
            const projectKey = String(ship.project || 'unknown');
            const entry = dockedByProject.get(projectKey) || { count: 0, oldest: now, created: Infinity };
            entry.count += 1;
            entry.oldest = Math.min(entry.oldest, ship.createdAt || now);
            if (Number.isFinite(ship.createdAt) && ship.createdAt) entry.created = Math.min(entry.created, ship.createdAt);
            dockedByProject.set(projectKey, entry);
            if (ship.hasUpstreamHint === false) {
                untethered.add(projectKey);
            }
        }
        let nextDue = Infinity;
        for (const [project, entry] of dockedByProject) {
            if (pushedProjects.has(project)) continue;
            if (entry.count >= UNTETHERED_MIN_COMMITS && (now - entry.oldest) >= UNTETHERED_HOLD_MS) {
                untethered.add(project);
            } else if (entry.count >= UNTETHERED_MIN_COMMITS && Number.isFinite(entry.created)) {
                // Phase 4.3 — the fleet crosses the threshold later: the
                // render window refreshes then, reduction or not.
                nextDue = Math.min(nextDue, entry.created + UNTETHERED_HOLD_MS);
            }
        }
        this._untetheredDueAt = nextDue;
        return untethered;
    }

    _observePeakDensity(now) {
        if (!this._peakWindow) this._peakWindow = { peak: 0, since: now };
        if (this.state.ships.size > this._peakWindow.peak) {
            this._peakWindow.peak = this.state.ships.size;
        }
        if (now - this._peakWindow.since > 60000) {
            if (this._peakWindow.peak >= 8 && harborDebugEnabled()) {
                console.info(`[harbor] peak ships in last minute: ${this._peakWindow.peak}`);
            }
            this._peakWindow = { peak: this.state.ships.size, since: now };
        }
    }

    _refreshRenderWindow(now = Date.now()) {
        // Never a layout built for a state since replaced.
        if (this._dockLayoutState !== this.state) this.invalidateStateCache(now);
        const dockLayout = this._dockLayout || buildDockLayoutFresh(this.state);
        const untetheredProjects = this._computeUntetheredProjects(now);
        this._renderWindowVersion = this._stateVersion;
        this._renderWindowState = this.state;
        this._renderWindowShips = this.state.ships.size;
        this._motion.buildRenderWindow(dockLayout, untetheredProjects, this._pendingRepoSummaries, now, this._fleet);
        this._enumeratedFrame = -1;
    }

    enumerateDrawables(now = Date.now()) {
        // Phase 4 fix — a replaced `harbor.state` draws from the very next
        // frame (its layout and render window rebuilt), never the old fleet.
        if (this._dockLayoutState !== this.state) this.invalidateStateCache(now);
        if (this._enumeratedFrame === this.frame) return this._drawableBuffer;
        // Phase 4.3 — materialize once per state version (or replaced
        // state), never on a sentinel an empty dock can't clear: an
        // all-underway fleet has no docked entry at all.
        if (this._renderWindowVersion !== this._stateVersion
            || this._renderWindowState !== this.state
            || this._renderWindowShips !== this.state.ships.size) {
            this._refreshRenderWindow(now);
        }
        const visible = this._drawableBuffer;
        this._motion.sampleFleet(now, this._fleet, visible);
        for (const sail of this._cards._releaseSails.values()) {
            const drawable = this._cards._releaseSailDrawable(sail, now);
            if (drawable) visible.push(drawable);
        }
        for (const drawable of this._harborCrateDrawables()) {
            visible.push(drawable);
        }
        // 3.7 — single lagoon channel buoy at the Commit Lagoon → Harbor seam.
        const buoyDrawable = this._lagoonChannelBuoyDrawable(now);
        if (buoyDrawable) visible.push(buoyDrawable);

        // Home Waters — persistent per-repo anchorages.
        for (const drawable of this._repoAnchorageDrawableCache) {
            const { payload } = drawable;
            if (payload.project && payload.profile?.accent !== repoAccent(payload.project)) {
                payload.profile = repoProfile(payload.project);
            }
            visible.push(drawable);
        }
        // Phase 3.3 — an orphan `gh pr checks` pass (no PR cutter moored)
        // flies the gold checks pennant on the repo's jetty slip (a failure
        // stands the bracket there: _failureBracketMarks).
        for (const mark of this.jettyChecksMarks(now)) {
            if (mark.outcome !== 'pass') continue;
            const pos = toWorld(mark.tile.tileX, mark.tile.tileY);
            visible.push({
                kind: 'harbor-traffic',
                sortY: pos.y - 1,
                payload: { type: 'checks-jetty', project: mark.project, pr: mark.pr, outcome: 'pass', x: pos.x, y: pos.y },
            });
        }

        visible.sort((a, b) => a.sortY - b.sortY);
        // 3.6 — hover lore: snapshot ship positions in draw order for hit testing.
        this._shipHitEntries.length = 0;
        for (const drawable of visible) {
            if (drawable.payload?.type === 'ship' && !drawable.payload.ghost) this._shipHitEntries.push(drawable.payload);
        }
        this._enumeratedFrame = this.frame;
        return visible;
    }

    // 3.6 — hover lore: topmost-drawn ship under a world-space point, or null.
    // Phase 3.3 — hull-local mask hit-testing. Back to front over this
    // frame's ships: a hull drawn this frame (its pooled hull item stamped
    // with the latest hull pass, `item.frameSerial`) and at least half revealed
    // (`pose.revealStep >= 2`) hits where its own strip frame has a drawn
    // texel at the point, within `slop` texels (1 for a mouse, about 22
    // screen px for a finger: the caller passes `ceil(22 / zoom)`). The
    // mask is the undissolved base strip's alpha (`pose.baseStrip`), so a
    // dissolving hull hits on its whole silhouette. A hull sorted behind a
    // building (`item.behindBuilding`) never takes a click where that
    // building's drawn pixels cover the point (clicks test ships before
    // buildings). Without a pose or a readable strip (a procedural
    // stand-in, node tests) the ship keeps the old ellipse.
    hitTestShip(worldX, worldY, { slop = 1 } = {}) {
        const entries = this._shipHitEntries || [];
        const reach = Math.max(0, Math.ceil(Number(slop) || 0));
        const hullPassRan = (this._hullFrameSerial || 0) > 0;
        for (let i = entries.length - 1; i >= 0; i--) {
            const ship = entries[i];
            const item = hullPassRan ? this._hullItemPool.get(ship.id) : null;
            if (!item) {
                // No hull this frame: a hull pass that ran without one drew
                // no hull here (dissolved, hidden), unless this ship has no
                // strip at all (a procedural stand-in): the ellipse.
                if (hullPassRan && this._motion._hullStripFor(ship, this._shipClass(ship))) continue;
                if (this._ellipseHit(ship, worldX, worldY)) return ship;
                continue;
            }
            if (item.frameSerial !== this._hullFrameSerial || !item.pose) continue;
            const pose = item.pose;
            if ((Number(pose.revealStep) || 0) < 2) continue;
            const verdict = this._hullMaskHit(pose, worldX, worldY, reach);
            if (verdict === null) {
                if (!this._ellipseHit(ship, worldX, worldY)) continue;
            } else if (!verdict) {
                continue;
            }
            if (item.behindBuilding === true) {
                // `true`: no mask to read yet (still loading, or none) — the
                // building is taken to cover the whole hull, as its marks
                // hide (_marksHidden), so the click never lands through it.
                const cover = this._marks._buildingMaskTest(item.behindBuildingDrawable || null);
                if (cover === true || (typeof cover === 'function' && cover(worldX, worldY))) continue;
            }
            return ship;
        }
        return null;
    }

    // The pre-3.3 hit: an ellipse round the hull's anchor, biased up.
    _ellipseHit(ship, worldX, worldY) {
        const radius = harborShipCollisionRadius(ship) * 0.8;
        const dx = worldX - ship.x;
        // Hull sprites sit slightly above the anchor point; bias the hit center up.
        const dy = (worldY - (ship.y - 8)) * 1.5;
        return (dx * dx + dy * dy) <= radius * radius;
    }

    // Phase 3.3 — whether a hull pose has a drawn texel within `slop` of
    // (worldX, worldY): true / false, or null when its strip has no
    // readable alpha (the caller falls back to the ellipse).
    _hullMaskHit(pose, worldX, worldY, slop = 1) {
        const base = pose?.baseStrip || pose?.strip;
        if (!base?.image || !pose?.strip) return null;
        const g = hullGeometry(pose);
        const lx = Math.floor(worldX) - g.x;
        const ly = Math.floor(worldY) - g.y;
        if (lx < -slop || lx >= g.width + slop || ly < -slop || ly >= g.height + slop) return false;
        const mask = hullAlphaMask(base.image);
        if (!mask) return null;
        // The frame's own columns only: a neighbouring roll frame never hits.
        const x0 = Math.max(0, lx - slop);
        const x1 = Math.min(g.width - 1, lx + slop);
        const y0 = Math.max(0, ly - slop);
        const y1 = Math.min(g.height - 1, mask.height - 1, ly + slop);
        for (let y = y0; y <= y1; y++) {
            const row = y * mask.width;
            for (let x = x0; x <= x1; x++) {
                const sx = g.sx + x;
                if (sx >= 0 && sx < mask.width && mask.data[row + sx]) return true;
            }
        }
        return false;
    }

    // XP-4 — a ship's world rect, hull to mast head (its class's label lift),
    // for the hover plate to keep clear of. Phase 3.3 — the hull's drawn
    // frame (hullGeometry) when it has a pose this frame.
    shipWorldBounds(ship) {
        if (!ship) return null;
        const item = this._hullItemPool?.get(ship.id);
        if (item?.pose?.strip && item.frameSerial === this._hullFrameSerial) {
            const g = hullGeometry(item.pose);
            return { left: g.x, top: g.y, right: g.x + g.width, bottom: g.y + g.height };
        }
        const radius = harborShipCollisionRadius(ship);
        const lift = Number(this._shipClass(ship)?.labelLift) || 48;
        return { left: ship.x - radius, top: ship.y - lift, right: ship.x + radius, bottom: ship.y + 8 };
    }

    setHoveredShip(shipId) {
        this.hoveredShipId = shipId || null;
    }

    // 3.7 — lagoon channel buoy: pulses in the repo accent of whichever ship is mid-storage-transfer.
    _lagoonChannelBuoyDrawable(now = Date.now()) {
        const pos = toWorld(HARBOR_LAGOON_CHANNEL_BUOY_TILE.tileX, HARBOR_LAGOON_CHANNEL_BUOY_TILE.tileY);
        let activeProfile = null;
        let activeCount = 0;
        let activeProject = '';
        // Find an active storage transfer (Commit Lagoon ↔ Harbor) to colour the buoy.
        for (const [shipId] of this.storageTransfers) {
            const ship = this.state.ships.get(shipId);
            if (!ship) continue;
            const profile = trafficProfile(ship.project, ship.branch);
            activeProfile = profile;
            activeProject = trafficLabel(ship.project, ship.branch);
            // Dock summaries already include retained and overflow history.
            for (const summary of this._repoDockSummaryCache.values()) {
                if (summary.project === ship.project) activeCount += Number(summary.count) || 0;
            }
            break;
        }
        // v0.23 A5 — flock cast-off pulse: when a multi-ship push has just cast
        // off, the beacon flares in that push's repo accent and fades over ~3s.
        let castOff = 0;
        let castOffProfile = null;
        const castOffWindow = CAST_OFF_MS + 1400;
        for (const ship of this._activeRenderShips) {
            if (ship.status !== 'departing' || ship.lateJoin === true) continue;
            if (Math.max(1, Number(ship.departSquadCount || 1)) < 2) continue;
            const elapsed = now - (Number(ship.departStartedAt) || now);
            if (elapsed < 0 || elapsed > castOffWindow) continue;
            const intensity = 1 - elapsed / castOffWindow;
            if (intensity > castOff) {
                castOff = intensity;
                castOffProfile = trafficProfile(ship.project, ship.branch);
            }
        }
        return {
            kind: 'harbor-traffic',
            sortY: pos.y + 12,
            payload: {
                type: 'lagoon-channel-buoy',
                x: pos.x,
                y: pos.y,
                profile: activeProfile,
                activeProject,
                activeCount,
                castOff,
                castOffAccent: castOffProfile?.accent || null,
                ts: now,
            },
        };
    }

    // The Harbor's one cargo pile: while any agent reads git status at the
    // Harbor, the authored `prop.harborCrates` stands once on the quay apron
    // under the crane (never on a pier deck, never a crate per agent). The
    // number of repos it stands for rides along as `count` for the tooltip.
    _harborCrateDrawables() {
        if (!this.harborCrates.size) return [];
        const crates = [...this.harborCrates.values()]
            .sort((a, b) => ((b.createdAt || 0) - (a.createdAt || 0)) || String(a.project).localeCompare(String(b.project)));
        const pos = toWorld(HARBOR_CRATE_QUAY.tileX, HARBOR_CRATE_QUAY.tileY);
        return [{
            kind: 'harbor-traffic',
            sortY: pos.y + REPO_DOCK_SHIP_SORT_OFFSET,
            payload: {
                type: 'crate',
                project: crates[0].project,
                profile: crates[0].profile,
                harborCrate: crates[0],
                count: crates.length,
                x: pos.x,
                y: pos.y,
            },
        }];
    }

    // Phase 2.3 — C2 parity. `context.ungradedOverlay` (DrawablePass
    // drawSceneCategoryOverlays) marks the resident path's ungraded overlay:
    // there the physical marks (pennons, pennants, bunting, chevrons, bands,
    // crates, buoys) take the frame's grade through `_tone` / `_markGrade`,
    // and the semantic plates stay ungraded. On the Canvas depth pass (no
    // flag) the whole frame is graded afterwards, so marks paint authored
    // tones (never graded twice) and the semantic plates are held back for
    // drawPostGradePlates, after the multiply grade: crisp on both backends.
    draw(ctx, drawable, zoom = 1, context = null) {
        if (!drawable?.payload) return;
        const gradeMarks = context?.ungradedOverlay === true;
        this._markGrade = gradeMarks ? (context?.renderer?._lastAtmosphere?.lightGrade || null) : null;
        this._deferPlates = !gradeMarks && Boolean(context?.renderer);
        try {
            this._drawPayload(ctx, drawable.payload, zoom);
        } finally {
            this._markGrade = null;
            this._deferPlates = false;
        }
    }

    _drawPayload(ctx, payload, zoom) {
        if (payload.type === 'repo-anchorage') {
            this._drawRepoAnchorage(ctx, payload, zoom);
            return;
        }
        if (payload.type === 'crate') {
            const profile = payload.profile || repoProfile(payload.project);
            this._marks._drawHarborCrate(ctx, payload, zoom, 1, profile);
            return;
        }
        if (payload.type === 'lagoon-channel-buoy') {
            this._marks._drawLagoonChannelBuoy(ctx, payload, zoom);
            return;
        }
        if (payload.type === 'checks-jetty') {
            this._marks._drawChecksJettyPennant(ctx, payload);
            return;
        }
        this._drawShip(ctx, payload, zoom);
    }

    // Phase 2.3 — a semantic plate painter called inside the graded Canvas
    // depth pass runs now against a paint-free view of `ctx` (so its
    // measurements and placement claims land in depth order, recorded) and
    // queues itself for drawPostGradePlates. Returns true when deferred: the
    // caller returns at once. Replays and direct calls paint as before.
    _deferPlate(ctx, method, args) {
        if (!this._deferPlates || this._plateRecord || this._plateReplay) return false;
        const record = { method, args, decisions: [] };
        this._plateRecord = record;
        try {
            this[method](plateSink(ctx), ...args);
        } finally {
            this._plateRecord = null;
        }
        (this._postGradePlates || (this._postGradePlates = [])).push(record);
        return true;
    }

    // A plate's placement decision (claims, scenery and box tests): computed
    // (and recorded) in the depth pass, read back verbatim on replay, so a
    // replayed plate lands exactly where it claimed and claims nothing twice.
    _plateDecide(compute) {
        const replay = this._plateReplay;
        if (replay) return replay.decisions[replay.cursor++];
        const value = compute();
        if (this._plateRecord) this._plateRecord.decisions.push(value);
        return value;
    }

    // Phase 2.3 — the Canvas half of the ungraded-plate contract: after the
    // atmosphere's multiply grade, WorldFrameRenderer replays the semantic
    // plates the depth pass held back (fleet shields and plates, SHA
    // plates, hover cargo labels, the convoy plate, pack badges, z1 glyphs,
    // anchorage labels) onto the ungraded overlay, under the same postcard
    // and Pure Stage gates. The stage-safe records (POST_GRADE_STAGE_SAFE:
    // the fleet shield, whose body flies in Pure Stage and postcards and
    // whose monogram gates itself, and the channel buoy's lantern, a light)
    // replay under those gates too, as on the resident overlay. Returns the
    // count replayed.
    drawPostGradePlates(ctx, zoom = 1) {
        const queue = this._postGradePlates;
        if (!queue?.length) return 0;
        const records = queue.splice(0, queue.length);
        if (!ctx) return 0;
        const staged = postcardFrame() || this._theatreMode;
        let count = 0;
        for (const record of records) {
            if (staged && !POST_GRADE_STAGE_SAFE.has(record.method)) continue;
            this._plateReplay = { decisions: record.decisions, cursor: 0 };
            try {
                this[record.method](ctx, ...record.args);
                count++;
            } finally {
                this._plateReplay = null;
            }
        }
        return count;
    }

    // 6.5 — a verified failed (or remote-rejected) push is marked where it
    // happened: a static red broken bracket over the repo's slip, preceded by
    // one cream flash and a three-step shake of the stamp only — never the
    // camera. Drawn on the upper overlay for both backends. While any bracket
    // stands, success grammar (the release crown, the cast-off beat) is
    // deferred. Phase 1.5 — then the push cast-off beats (_drawCastOffs).
    drawMoments(ctx, zoom = 1, now = Date.now()) {
        if (!ctx) return;
        const marks = this._failureBracketMarks(now);
        if (!marks.length) {
            releaseSuccessGrammar(this);
        } else {
            holdSuccessGrammar(this, 400);
            ctx.save();
            ctx.globalCompositeOperation = 'source-over';
            // Off-screen failures fold into one edge plate (the newest mark's
            // anchor, the count in its word), never a stack of identical chips.
            const edges = [];
            for (const mark of marks) {
                const edge = this._cards._drawFailureBracket(ctx, mark, now);
                if (edge) edges.push(edge);
            }
            if (edges.length) {
                edges.sort((a, b) => (b.mark.eventTime || 0) - (a.mark.eventTime || 0));
                const lead = edges[0];
                const word = edges.length > 1
                    ? `${edges.length} PUSHES FAILED`
                    : (lead.mark.status === 'rejected' ? 'PUSH REJECTED' : 'PUSH FAILED');
                queueMomentEdgePlate(lead.anchor, { word, color: FAILURE, peak: edges.some(edge => edge.peak), ctx });
            }
            ctx.restore();
        }
        this._drawCastOffs(ctx, zoom, now);
    }

    // The beats are placed first, then split: every off-screen beat (a live
    // one; a residue whose fleet is long gone does not) counts in the one
    // `N PUSHES` edge plate, and only the on-screen beats are capped at
    // CAST_OFF_MOMENT_MAX, newest first, so an off-screen crowd never
    // starves the beats in view. Returns what it drew (tests).
    _drawCastOffs(ctx, zoom, now) {
        const moments = this._cards._castOffMomentsAll(now);
        const drawn = [];
        const edges = [];
        if (!moments.length) return { drawn, edges: 0, word: null };
        const onScreen = [];
        for (const moment of moments) {
            const placement = this._cards._castOffPlacement(moment, zoom);
            if (placement.anchor.mode === 'edge') {
                if (moment.phase.phase !== 'residue') edges.push({ anchor: placement.anchor, peak: moment.phase.phase === 'peak' });
                continue;
            }
            if (onScreen.length < CAST_OFF_MOMENT_MAX) onScreen.push({ moment, placement });
        }
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        for (const { moment, placement } of onScreen) {
            this._cards._paintCastOff(ctx, moment, placement);
            drawn.push(moment.batch.id);
        }
        ctx.restore();
        // Off-screen beats fold into one plate, its word the count; a
        // postcard or a Pure Stage carries no word.
        let word = null;
        if (edges.length && !postcardFrame() && !this._theatreMode) {
            word = edges.length > 1 ? `${edges.length} PUSHES` : 'PUSHED';
            queueMomentEdgePlate(edges[0].anchor, { word, color: GOLD, peak: edges.some(edge => edge.peak), ctx });
        }
        return { drawn, edges: edges.length, word };
    }

    // Phase 2 — called by the frame once DrawablePass resolved this frame's
    // hull occlusion (resolveSceneCategoryOcclusion) and before the lamp
    // light sources: one verdict per hull, against this frame's poses, for
    // every reader after it (lamp light, records, marks, glow, cuts, bloom).
    resolveHullOcclusion() {
        for (const item of this._hullItems || []) {
            if (item?.pose) this._marksHidden(item);
        }
        this._hullOcclusionSerial = this._hullFrameSerial;
    }

    // The ship's hull item this frame (marks follow their hull).
    _marksHiddenBehindBuilding(ship) {
        return this._marksHidden(this._hullItemPool?.get(ship?.id));
    }

    // The cast-off's shrinking mooring tick and puff: only while the hull is
    // in its cast-off phase (`now < timeline.castOffEndAt`, `castingOff`),
    // so a hull turned out of its return, already under way, puffs nothing.
    // Phase 3.1 — a late joiner (late cargo the push picked up after its
    // packs cast off) slips quietly: no mooring puff, no shrinking tick.
    _castOffPuff(ship = {}) {
        if (ship.status !== 'departing' || !(this.motionScale > 0) || ship.castingOff !== true) return null;
        if (ship.lateJoin === true) return null;
        return {
            shrink: 1 - Math.min(1, Math.max(0, Number(ship.castOffProgress) || 0)),
            puff: true,
        };
    }

    _drawShip(ctx, ship, zoom) {
        // A pack ghost (Phase 3.1) is hull only.
        if (ship.ghost) return;
        const alpha = this._motion._shipAlpha(ship);
        if (alpha <= 0.02) return;
        // A hull the Harbor hides takes its flags and plates with it, as a
        // body behind a building drops its name.
        if (this._marksHiddenBehindBuilding(ship)) return;
        if (ship.releaseSail) {
            this._cards._drawReleaseSailMarks(ctx, ship);
            return;
        }
        const profile = trafficProfile(ship.project, ship.branch);
        const shipClass = this._shipClass(ship);

        // 3.8 — the hull, its reflection and its V wake are the harbor-hulls
        // scene category (records on the resident path). This pass draws the
        // ship's marks: flags, badges, plates and moorings. Phase 0.3 — a
        // dissolving hull drops its badge, shield, bunting, plate, glyph,
        // crates, hover label and convoy line from the first dissolve step
        // (`whole`), and its flags, pennants, banners and flag marks from the
        // second (`flagged`): whole marks, never a translucent wash, never
        // hanging over vanished texels.
        const revealStep = this._motion._shipRevealLevel(ship) >> 2;
        const whole = revealStep > 3;
        const flagged = revealStep > 2;
        if (revealStep <= 0) return;
        ctx.save();
        // Four held pairs of foam marks move away from the amended hull.
        const amendFlashAt = Number(ship.amendFlashAt) || 0;
        const elapsed = amendFlashAt ? Math.max(0, Date.now() - amendFlashAt) : Infinity;
        const markAlpha = alpha;
        if (whole && elapsed < 400 && this.motionScale > 0) {
            this._marks._drawAmendFlash(ctx, ship, profile, Math.floor(elapsed / 100));
        }
        if (!hullStrip(this.sprites?.assets, shipClass.spriteId)) {
            this._marks._drawFallbackBoat(ctx, ship.x, ship.y, markAlpha, shipClass, profile);
        }
        if (revealStep > 3) this._marks._drawShipClassOverlay(ctx, ship, markAlpha, profile, shipClass, zoom);
        if (revealStep > 2) this._marks._drawRepoFlag(ctx, ship, zoom, markAlpha, profile, shipClass);
        if (whole && ship.status === 'departing') this._marks._drawDepartureLantern(ctx, ship, shipClass);
        // U-P6 — one small heraldry shield per repo fleet, on its lead.
        if (ship.repoFleetLead && ship.status === 'docked' && revealStep > 3) {
            this._drawRepoShield(ctx, ship, zoom, markAlpha, profile, shipClass);
        }
        // 4.17 / V-R4: bunting to the next docked sibling of the same branch
        // squad, only from z2 up (at z1 it read as scribbles across hulls).
        if (ship.buntingNext && ship.status === 'docked' && zoom >= 2 && revealStep > 3) {
            this._marks._drawSquadBunting(ctx, ship, ship.buntingNext, zoom, markAlpha, profile);
        }
        ctx.restore();

        if (ship.status === 'departing' && ship.convoy && whole) {
            if (ship.convoyNext) {
                this._marks._drawReleaseConvoyLine(ctx, ship, ship.convoyNext, zoom, markAlpha, profile);
            }
            this._drawReleaseConvoyCue(ctx, ship, zoom, markAlpha, profile, shipClass);
        }

        if (ship.status === 'docked' || ship.status === 'anchored') {
            this._drawMooringTick(ctx, ship, zoom, profile, shipClass);
        }
        const castOffPuff = this._castOffPuff(ship);
        if (castOffPuff) {
            this._drawMooringTick(ctx, ship, zoom, profile, shipClass, castOffPuff);
        }
        // Rejected ships docked back with caution flag overlay.
        if (ship.status === 'docked' && ship.pushStatus === 'rejected' && flagged) {
            this._marks._drawRejectedCautionFlag(ctx, ship, zoom, shipClass);
        }
        if (ship.prShip && flagged) {
            this._marks._drawPullRequestPennant(ctx, ship, zoom, shipClass);
            if (this.checksStateForShip(ship)?.outcome === 'pass') {
                this._marks._drawChecksPassPennant(ctx, ship, zoom, shipClass);
            }
        }
        // Boomerang collision flare at apex (~50% of phase 1).
        if (ship.status === 'rejecting' && ship.boomerangOutbound && Number(ship.boomerangPhaseProgress || 0) > 0.92) {
            this._marks._drawCollisionFlare(ctx, ship.x, ship.y, Math.min(1, (Number(ship.boomerangPhaseProgress) - 0.92) / 0.08));
        }
        // Phase 1.4 — a force push (`--force`, `--force-with-lease`,
        // `--force-if-includes`) flies its storm / warning pennant on every
        // hull class, skiff to stack50, until the hull dissolves past its
        // flags; `--force-if-includes` adds its underline on the repo flag.
        // Only a landed force push sails under it: a docked hull back from a
        // failed, rejected or cancelled force push keeps its plain flag (and
        // its caution flag never shares the masthead with the storm cloth).
        if (forcePennantFlies(ship, flagged)) {
            this._marks._drawForcePennant(ctx, ship, zoom, shipClass);
            if (ship.pushForce === 'includes') this._marks._drawForceIncludesUnderline(ctx, ship, zoom, shipClass);
        }
        // Flagship/dreadnought hoist a secondary pennon at cast-off end.
        if (flagged && (shipClass.key === 'flagship' || shipClass.key === 'dreadnought')
            && ship.status === 'departing'
            && Number(ship.elapsed || 0) >= CAST_OFF_MS
            && Number(ship.elapsed || 0) < CAST_OFF_MS + 1200) {
            this._marks._drawSecondaryPennon(ctx, ship, zoom, profile, shipClass);
        }
        // 3.6 — untethered (no remote) flagship gets a broken-rope chevron.
        if (ship.untetheredFlag && flagged) {
            this._marks._drawUntetheredFlag(ctx, ship, zoom, profile, shipClass);
        }
        // 3.6 — detached HEAD ships get a checkered band on the flag.
        if (ship.detachedHead && !ship.branch && flagged) {
            this._marks._drawDetachedHeadBand(ctx, ship, zoom, shipClass);
        }
        // 3.6 — amended commits show a superscript on the flag.
        if (Number(ship.amendCount || 0) > 0 && flagged) {
            this._drawAmendSuperscript(ctx, ship, zoom, shipClass);
        }
        // Plates, glyphs, crates and the hover label need the whole hull.
        if (!whole) return;
        // 3.2 — inbound pull/fetch ships carry crates per incoming-commit count.
        if (ship.isInbound && Number(ship.inboundCargoCount || 0) > 0) {
            this._marks._drawInboundCrates(ctx, ship, zoom, profile, shipClass);
        }
        this._drawCommitPennant(ctx, ship, zoom, alpha, profile, shipClass);
        if ((zoom || 1) < 2 && !ship.repoFleetLead) this._drawCompactGlyph(ctx, ship, zoom, alpha, shipClass);
        // 3.6 — hover lore: hovered ship surfaces its commit subject as a cargo label.
        if (ship.id && ship.id === this.hoveredShipId) {
            this._drawHoverCargoLabel(ctx, ship, zoom, alpha, profile, shipClass);
        }
    }

    // W6.3 — the frame's lunar tide (AtmosphereState `lunarTide`). A moored
    // hull rides it `L` whole texels up (drawn −L in screen y: 2 up at high
    // water, 2 down at low), its reflection, collar, lamps and marks with it;
    // a level tide (L = 0, every pinned capture) moves nothing.
    setLunarTide(tide) {
        const level = Math.round(Number(tide?.level) || 0);
        this._tideLift = Math.max(-2, Math.min(2, level));
        this._lunarTide = tide || null;
    }

    // W6.3 — the CoastBake tide overlay layers as harbor-hulls items (one
    // ground record each), pooled by the layers array CoastBake caches.
    tideOverlayItems(renderer) {
        const layers = tideOverlayLayers(renderer, this._lunarTide);
        if (!layers.length) return NO_TIDE_ITEMS;
        if (this._tideItems.layers === layers) return this._tideItems.items;
        // `wx`/`wy` (the layer's centre) cull the item; its `x`/`y` stay
        // unset so no split building re-sorts a ground mark between halves.
        const items = layers.map(layer => ({
            kind: 'harbor-hulls',
            id: layer.id,
            sortY: TIDE_OVERLAY_SORT_Y,
            x: NaN,
            y: NaN,
            wx: layer.x + layer.width / 2,
            wy: layer.y + layer.height / 2,
            pose: null,
            tideLayer: layer,
            records: [tideOverlayRecord(layer)],
        }));
        this._tideItems = { layers, items };
        return items;
    }

    // FP-1b — whether a moving harbor hull (departing, a force sail-away,
    // arriving, exiting, a release sloop) stands in `viewport` (world space
    // `{ left, top, right, bottom, zoom }`, its frame plus a hull margin)
    // sailing faster than `thresholdPxPerFrame` screen px per 60 Hz frame
    // (its world speed times the zoom). The speed is the hull's own eased
    // motion (`_motion`, world px/s), the release sloop's its cruise clock.
    // False when nothing moves, under reduced motion, or out of view.
    hasFastVisibleHull(viewport, { thresholdPxPerFrame = viewport?.thresholdPxPerFrame ?? FAST_VESSEL_PX_PER_FRAME } = {}) {
        if (!viewport || !(this.motionScale > 0)) return false;
        const zoom = Number(viewport.zoom) > 0 ? Number(viewport.zoom) : 1;
        const threshold = Math.max(0, Number(thresholdPxPerFrame) || 0);
        for (const item of this._hullItems || []) {
            const pose = item.pose;
            if (!pose || !FAST_HULL_STATUSES.has(item.status) && !item.releaseSail) continue;
            const g = hullGeometry(pose);
            const m = FAST_HULL_MARGIN_PX;
            if (g.x + g.width + m < viewport.left || g.x - m > viewport.right
                || g.y + g.height + m < viewport.top || g.y - m > viewport.bottom) continue;
            const pxPerFrame = item.releaseSail
                ? this._cards._releaseSailProjectedPxPerFrame(item) * zoom
                : this._cards._hullWorldSpeed(item) / 60 * zoom;
            if (pxPerFrame > threshold) return true;
        }
        return false;
    }

    // 3.8 — one harbor-hulls item per drawn ship, at the ship drawable's
    // painter sortY, carrying its pose and (for the resident path) its
    // records. Items are pooled per ship id.
    enumerateHullDrawables(now = Date.now()) {
        const drawables = this.enumerateDrawables(now);
        this._hullFrameSerial = (this._hullFrameSerial || 0) + 1;
        this._hullFrameNow = now;
        const items = this._hullItems;
        items.length = 0;
        const pool = this._hullItemPool;
        for (const drawable of drawables) {
            const ship = drawable.payload;
            if (ship?.type !== 'ship') continue;
            const pose = this._motion._hullPose(ship);
            if (!pose) continue;
            let item = pool.get(pose.id);
            if (!item) {
                item = { kind: 'harbor-hulls', id: pose.id, sortY: 0, x: 0, y: 0, pose: null, records: [] };
                pool.set(pose.id, item);
            }
            item.sortY = drawable.sortY;
            item.x = ship.x;
            item.y = ship.y;
            item.pose = pose;
            item.fleetLead = ship.repoFleetLead === true;
            item.status = ship.status;
            item.releaseSail = ship.releaseSail === true;
            // The hull pass that drew it (hitTestShip / shipWorldBounds skip
            // a pooled item this pass did not refresh).
            item.frameSerial = this._hullFrameSerial;
            hullRecords(pose, item.records);
            items.push(item);
        }
        if (pool.size > items.length * 2 + 32) {
            const live = new Set(items.map(item => item.id));
            for (const id of pool.keys()) if (!live.has(id)) pool.delete(id);
        }
        return items;
    }

    // Once per frame (the scene category's enumerate): clear the plate boxes
    // and reserve the lane-lead plates first, fleet leads and failures
    // ahead, so a SHA plate never covers a fleet's name.
    beginPlateFrame(zoom = 1, camera = null, viewport = null) {
        const z = Number(zoom) > 0 ? Number(zoom) : 1;
        this._plateCamera = camera;
        this._plateViewport = viewport;
        this._plateBoxes.length = 0;
        this._leadPlateLift.clear();
        // Convoy plate claims live one frame: re-reserved below, never
        // accumulated across a long session.
        (this._convoyPlates || (this._convoyPlates = new Map())).clear();
        // A queue the frame never replayed (the resident path) is dropped.
        if (this._postGradePlates) this._postGradePlates.length = 0;
        const leads = [];
        for (const entry of this._packedDockedEntries) {
            const ship = entry.drawable?.payload;
            if (!ship?.laneLead) continue;
            const spec = this._plateSpec(ship, z);
            if (spec?.lead) leads.push({ ship, spec });
        }
        leads.sort((a, b) => (Number(b.ship.repoFleetLead) - Number(a.ship.repoFleetLead))
            || (Number(b.spec.failed) - Number(a.spec.failed))
            || (b.ship.y - a.ship.y));
        const charWidth = this._plateCharWidth();
        const hasViewport = Boolean(camera?.worldToScreen && viewport?.width > 0 && viewport?.height > 0);
        const edgeMargin = 8;
        for (const { ship, spec } of leads) {
            const shipClass = this._shipClass(ship);
            const width = Math.min(168, spec.text.length * charWidth) + 12 + String(spec.count).length * charWidth + 8;
            const left = -Math.round(width / 2);
            const base = this._plateBase(ship, shipClass, z) - (this._hasShipBadge(ship, shipClass, z) ? 18 : 0) - 15;
            // A repo fleet's lead always flies its name; another lane lead
            // with no free slot stays hidden this frame (null).
            const place = this._claimPlate(ship, left, base, width, 15, z, { forced: ship.repoFleetLead });
            if (place && hasViewport) {
                const pt = camera.worldToScreen(ship.x, ship.y);
                if (pt.x >= -width && pt.x <= viewport.width + width
                    && pt.y >= -80 && pt.y <= viewport.height + 80) {
                    const screenLeft = pt.x + left + place.dx;
                    const maxLeft = Math.max(edgeMargin, viewport.width - edgeMargin - width);
                    const clampedLeft = Math.max(edgeMargin, Math.min(maxLeft, screenLeft));
                    const deltaX = Math.round(clampedLeft - screenLeft);
                    const screenTop = pt.y + base - place.lift;
                    const maxTop = Math.max(edgeMargin, viewport.height - edgeMargin - 15);
                    const clampedTop = Math.max(edgeMargin, Math.min(maxTop, screenTop));
                    const deltaY = Math.round(clampedTop - screenTop);
                    if (deltaX !== 0 || deltaY !== 0) {
                        place.dx += deltaX;
                        place.lift -= deltaY;
                        const box = this._plateBoxes[this._plateBoxes.length - 1];
                        if (box) {
                            box.x0 += deltaX / z;
                            box.x1 += deltaX / z;
                            box.y0 += deltaY / z;
                            box.y1 += deltaY / z;
                        }
                    }
                }
            }
            this._leadPlateLift.set(ship.id, place);
        }
        // Phase 3.4 — each sailing convoy's lead plate is reserved next (a
        // fleet's name keeps the first claim on its own water).
        if (postcardFrame() || this._theatreMode) return;
        for (const list of this._convoyGroups?.values?.() || []) {
            if (!Array.isArray(list) || list.length < RELEASE_CONVOY_MIN_SHIPS) continue;
            const leader = list[0]?.payload;
            if (leader?.convoyLeader) this._reserveConvoyPlate(leader, z);
        }
    }

    _shipClass(ship = {}) {
        return this._motion ? this._motion._shipClass(ship) : harborShipClass(ship);
    }

    // Signage has one policy for live drawing and post-grade replay. Only
    // the lettering disappears from a shield or an anchorage in Pure Stage.
    _drawShipTierBadge(ctx, ship, alpha, profile, shipClass, zoom) {
        return this._marks._drawShipTierBadge(postcardFrame() || this._theatreMode, ctx, ship, alpha, profile, shipClass, zoom);
    }

    _drawAmendSuperscript(ctx, ship, zoom, shipClass) {
        return this._marks._drawAmendSuperscript(postcardFrame() || this._theatreMode, ctx, ship, zoom, shipClass);
    }

    _drawRepoShield(ctx, ship, zoom, alpha, profile, shipClass) {
        return this._marks._drawRepoShield(postcardFrame() || this._theatreMode, ctx, ship, zoom, alpha, profile, shipClass);
    }

    _drawReleaseConvoyCue(ctx, ship, zoom, alpha, profile, shipClass) {
        return this._marks._drawReleaseConvoyCue(postcardFrame() || this._theatreMode, ctx, ship, zoom, alpha, profile, shipClass);
    }

    _drawReleaseConvoyPlate(ctx, ship, zoom, alpha, profile, shipClass) {
        return this._marks._drawReleaseConvoyPlate(postcardFrame() || this._theatreMode, ctx, ship, zoom, alpha, profile, shipClass);
    }

    _drawCommitPennant(ctx, ship, zoom, alpha, profile, shipClass) {
        return this._marks._drawCommitPennant(postcardFrame() || this._theatreMode, ctx, ship, zoom, alpha, profile, shipClass);
    }

    _drawHoverCargoLabel(ctx, ship, zoom, alpha, profile, shipClass) {
        return this._marks._drawHoverCargoLabel(postcardFrame() || this._theatreMode, ctx, ship, zoom, alpha, profile, shipClass);
    }

    _drawRepoAnchorage(ctx, payload, zoom) {
        return this._marks._drawRepoAnchorage(postcardFrame() || this._theatreMode, ctx, payload, zoom);
    }

    _drawRepoAnchoragePlate(ctx, payload, zoom, options) {
        return this._marks._drawRepoAnchoragePlate(postcardFrame() || this._theatreMode, ctx, payload, zoom, options);
    }

    drawScreenSummary(ctx, canvas, camera, now = Date.now(), options = {}) {
        if (postcardFrame() || this._theatreMode) return;
        const queue = this.queuedScreenSummaries(now);
        const latest = this.latestScreenSummary(now, queue);
        if (!latest || !canvas) return;
        if (!queue.length) queue.push(latest);
        return this._cards.drawScreenSummary(ctx, canvas, camera, now, options, queue);
    }

    _drawSummaryCard(ctx, canvas, camera, summary, now, options) {
        if (postcardFrame() || this._theatreMode) return null;
        return this._cards._drawSummaryCard(ctx, canvas, camera, summary, now, options);
    }

    _drawSummaryOverflow(ctx, canvas, overflow, last, options) {
        if (postcardFrame() || this._theatreMode) return null;
        return this._cards._drawSummaryOverflow(ctx, canvas, overflow, last, options);
    }

    _reserveConvoyPlate(ship, zoom, shipClass) {
        if (!ship?.id || postcardFrame() || this._theatreMode) return null;
        return this._cards._reserveConvoyPlate(ship, zoom, shipClass);
    }

    consumeChecksPassFlash() { return this._ingest.consumeChecksPassFlash(); }
    checksStateForShip(ship, now = Date.now()) { return this._ingest.checksStateForShip(ship, now); }
    checksForFleetCard(ship, now = Date.now()) { return this._ingest.checksForFleetCard(ship, now); }
    getChecksVersion() { return this._ingest.getChecksVersion(); }
    jettyChecksMarks(now = Date.now()) { return this._ingest.jettyChecksMarks(now); }
    observeChecksEvents(events = [], now = Date.now(), liveAfter = 0) { return this._ingest.observeChecksEvents(events, now, liveAfter); }

    getFailedPushState(now = Date.now()) { return this._cards.getFailedPushState(now); }
    shipTooltip(ship = {}) { return this._cards.shipTooltip(ship); }
    fleetCardModel(query = {}, options) { return this._cards.fleetCardModel(query, options); }
    fleetCardHandoff(query = {}, now) { return this._cards.fleetCardHandoff(query, now); }
    fleetAnchor(query = {}) { return this._cards.fleetAnchor(query); }
    setMetaStore(store) { return this._cards.setMetaStore(store); }
    isMaidenVoyage(batchOrId) { return this._cards.isMaidenVoyage(batchOrId); }
    setActiveBannerProbe(probe) { return this._cards.setActiveBannerProbe(probe); }
    activeFinaleEffects(now = Date.now()) { return this._cards.activeFinaleEffects(now); }
    latestScreenSummary(now = Date.now(), queue) { return this._cards.latestScreenSummary(now, queue); }
    queuedScreenSummaries(now = Date.now()) { return this._cards.queuedScreenSummaries(now); }
    drawFinaleEffects(ctx, now = Date.now()) { return this._cards.drawFinaleEffects(ctx, now); }
    castOffMoments(now = Date.now()) { return this._cards.castOffMoments(now); }
    launchReleaseSail(options = {}) { return this._cards.launchReleaseSail(options); }
    releaseSailArrived(key, now = Date.now(), options) { return this._cards.releaseSailArrived(key, now, options); }
    stageReleaseSail(key, options = {}) { return this._cards.stageReleaseSail(key, options); }
    endReleaseSail(key, now = Date.now()) { return this._cards.endReleaseSail(key, now); }

    _failureBracketMarks(now) { return this._cards._failureBracketMarks(now); }
    _flushChristeningQueue(now) { return this._cards._flushChristeningQueue(now); }
    _hoverCargoText(ship) { return this._cards._hoverCargoText(ship); }
    _claimPlate(ship, left, base, width, height, zoom, spec) { return this._cards._claimPlate(ship, left, base, width, height, zoom, spec); }
    _plateOverScenery(box) { return this._cards._plateOverScenery(box); }
    _plateSpec(ship, zoom) { return this._cards._plateSpec(ship, zoom); }

    _plateCharWidth() { return this._plateCharWidthPx || this._cards._plateCharWidth(); }

    _shipDrawable(ship, now) { return this._motion._shipDrawable(ship, now); }
    _shipRouteTiles(ship) { return this._motion._shipRouteTiles(ship); }
    _shipBob(ship) { return this._motion._shipBob(ship); }
    _shipTideLift(ship) { return this._motion._shipTideLift(ship); }
    _markerFade(project, present) { return this._motion._markerFade(project, present); }

    _drawCompactGlyph(ctx, ship, zoom, alpha, shipClass) { return this._marks._drawCompactGlyph(ctx, ship, zoom, alpha, shipClass); }
    _drawMooringTick(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship), options = {}) {
        const strip = this._hullStripFor(ship, shipClass);
        return this._marks._drawMooringTick(ctx, ship, zoom, profile, shipClass, options, strip, this._shipHeave(ship));
    }

    _plateBase(ship, shipClass, zoom) { return this._marks._plateBase(ship, shipClass, zoom); }
    _hasShipBadge(ship, shipClass, zoom) { return this._marks._hasShipBadge(ship, shipClass, zoom); }
    _drawLagoonBuoyLantern(ctx, payload, pulse) { return this._marks._drawLagoonBuoyLantern(ctx, payload, pulse); }

    _hullStripFor(ship, shipClass) { return this._motion._hullStripFor(ship, shipClass); }
    _shipHeave(ship) { return this._motion._shipHeave(ship); }
    _departureAlpha(ship) { return this._motion._departureAlpha(ship); }

    _repoDockSummaries(layout = null) {
        if (!layout && this._repoDockSummaryCache) return this._repoDockSummaryCache;
        return this._ingest._repoDockSummaries(layout);
    }
}
