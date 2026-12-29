import { isMobileProfile } from '../shared/ProfileMode.js';
import { WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { pulseValue, pulseAlpha } from './PulsePolicy.js';
import { BUOY_TORCH_COLORS } from './ParticleSystem.js';
import { fitLabelText, labelFontRevision, measureLabelText, snapScreenOrigin } from './WorldLabelKit.js';
import { branchPennonKind, normalizeRepoBranch, repoAccent, repoBranchProfile, repoDisplayName, repoProfile, setHarborRepos } from '../shared/RepoColor.js';
import { assignMonograms, ledgerBuoyLabel, middleTruncate } from '../shared/HarborLedger.js';
import { buildFleetCardModel } from '../shared/HarborFleetCard.js';
import { BUILDING_DEFS } from '../../config/buildings.js';
import { buildingCenterToWorld } from './Projection.js';
import {
    gitEventKind,
    gitEventSources,
    normalizeGitEvent,
    normalizePushStatus,
    parseEventTime,
    shortGitLabel,
} from '../shared/GitEventIdentity.js';
import { WILDLIFE_SCENE_CATEGORY } from './WildlifeRenderer.js';
import { FAST_VESSEL_PX_PER_FRAME } from './FramePacing.js';
import { getReservedRects } from '../shared/ReservedRects.js';
import {
    ALPHA_QUANTA,
    FAILURE,
    FAILURE_OUTLINE,
    GOLD,
    GOLD_RAMP,
    PEAK,
    PixelStampCache,
    bracket,
    defineMoment,
    diamond,
    ellipseArcDots,
    fillConvex,
    gradeTone,
    createCueGate,
    cueGatedAge,
    drawMomentThread,
    holdSuccessGrammar,
    majorMomentActive,
    momentPhase,
    quantStep,
    queueMomentEdgePlate,
    peakMarkSink,
    releaseSuccessGrammar,
    successGrammarDeferred,
    pixelLine,
    resolveMomentAnchor,
    snap,
    wakeV,
} from './EffectStamps.js';
import { drawPixelFlame, fillPixelEllipse } from './PixelShapes.js';
import { PENNANT_REST_FRAME, currentPennantTime, currentPennantWind, drawBranchPennon, drawPennant, pennantFrame } from './PixelPennant.js';

import { BAYER4, FULL_SAIL, riggedHullStrip, WAKE_CREST, WAKE_FOAM, anchorLampStrip, bayerDissolveStrip, prebuildBayerDissolveLevel, drawHullFallback, drawHullLamps, drawTideOverlayFallback, hullGeometry, hullHeadingDirection, hullLampPoints, hullLampStrip, hullMasthead, hullRecords, hullStrip, hullWaterlineY, liveryStrip, rollFrameIndex, tideOverlayRecord } from './HarborHulls.js';
import { tideOverlayLayers } from './CoastBake.js';
import { normalizeLightSource } from './LightSourceRegistry.js';
import { applyGradeToRgb } from './GradeEvaluator.js';

import {
    BERTHS,
    HARBOR_PIER_DECKS,
    HARBOR_PIER_DECK_LIFT_PX,
    HARBOR_ROADSTEAD_FALLBACK_TILE,
    HARBOR_SHIP_TIERS,
    HARBOR_STACK_TIERS,
    boxHitsHarborPierPolygons,
    composeInboundRouteTiles,
    COAST_ANCHORAGE_SLOTS,
    HARBOR_GROUND_PX_PER_TILE,
    HARBOR_LAGOON_CHANNEL_BUOY_TILE,
    QUAY_GROUPS,
    MAX_HARBOR_SHIP_PACK_SIZE,
    buildDockLayoutFresh,
    clamp,
    composeStorageTransferTiles,
    composeWaterPath,
    composeWaterRouteTiles,
    harborHullClearance,
    harborSailDistance,
    harborShipCollisionRadius,
    harborShipTier,
    isCommitLagoonZone,
    harborWaterField,
    repoAnchorageSlot,
    routeGraphMetadata,
    routeSeaLength,
    setHarborWaterMask,
    stableHash,
    toTile,
    toWorld,
} from './HarborLayout.js';
import {
    ARRIVAL_REVEAL_TILES,
    BOOMERANG_IN_MS,
    BOOMERANG_OUT_MS,
    CANCEL_RETURN_MS,
    CAST_OFF_MS,
    HARBOR_CLEAN_LABEL_CACHE_LIMIT,
    INBOUND_DURATION_MS,
    MAX_HARBOR_BATCHES,
    MAX_HARBOR_COMMIT_REPLAY_FLOORS,
    MAX_HARBOR_EVENT_TOMBSTONES,
    MAX_HARBOR_OVERFLOW_DOCK_COUNTS,
    MAX_HARBOR_PUSH_EVENTS,
    MAX_HARBOR_REPO_QUAYS,
    MAX_HARBOR_SEEN_EVENT_IDS,
    MAX_HARBOR_SHIPS,
    RELEASE_CONVOY_MIN_SHIPS,
    PUSH_SUMMARY_WINDOW_MS,
    SCREEN_SUMMARY_MS,
    SCUTTLE_MS,
    assignedQuayIndex,
    buildProjectedDockTargets,
    cachedCleanCommitSubject,
    cleanCommitLabelCacheSize,
    cloneState,
    departureRouteTiles,
    departureStartTile,
    departureTimeline,
    dissolveKeepLevel,
    easedSailProgress,
    gitEventStatusLabel,
    harborBerthReleaseAt,
    harborCanonicalRepoRoot,
    harborOverflowDockCount,
    harborStateHasTimedLifecycle,
    inboundExitRouteTiles,
    nextLifecycleTransitionAt,
    inboundExitTimeline,
    isForcePush,
    pullRequestIdentity,
    pullRequestShipLabel,
    reduceHarborTrafficState,
    sampleDepartureFraction,
    shipReturnReachTiles,
} from './HarborState.js';
export { harborCanonicalRepoRoot };
import { postcardFrame } from './Postcard.js';
import { CHRISTENED_REPOS_META_KEY, christeningText } from './ChronicleMonuments.js';

export { normalizeGitEvent } from '../shared/GitEventIdentity.js';
export { CAST_OFF_MS, reduceHarborTrafficState, snapshotHarborTrafficState } from './HarborState.js';
export { COMMIT_LAGOON_SQUAD_ANCHORAGES, clearOfWorldTreeIslet, composeWaterRouteTiles } from './HarborLayout.js';

const STORAGE_TRANSFER_MS = 9000;
const STORAGE_TRANSFER_MAX_MS = 40000;
const STORAGE_TRANSFER_STAGGER_MS = 220;

// 3.6 / 6.5 — the untethered broken-rope chevron: two polylines in texels
// from the flag pole's top (x toward the cloth side), a gap between them.
const UNTETHERED_CHEVRON = Object.freeze([
    Object.freeze([[-4, 4], [1, 0], [3, 2]]),
    Object.freeze([[6, 5], [9, 1], [13, 4]]),
]);

// 4.17 / 6.5 — the heraldry shield silhouette as whole-texel row runs
// `[y, x0, x1)` about a centre column: straight sides to the shoulder at
// 72 % of the height, then a stepped taper to a 2-texel point.
const shieldRunCache = new Map();
const shieldStamps = new PixelStampCache(64);
const monogramStamps = new PixelStampCache(64);
const badgeStamps = new PixelStampCache(64);
const pennantStamps = new PixelStampCache(192);
const lampStamps = new PixelStampCache(64);
const mooringStamps = new PixelStampCache(96);

function shieldRuns(w, h) {
    const key = `${w}x${h}`;
    let runs = shieldRunCache.get(key);
    if (runs) return runs;
    const left = -Math.round(w / 2);
    const right = left + w;
    const shoulder = Math.round(h * 0.72);
    runs = [];
    for (let y = 0; y < h; y++) {
        if (y < shoulder) {
            runs.push([y, left, right]);
            continue;
        }
        const k = (y - shoulder + 1) / (h - shoulder + 1);
        const x0 = Math.min(-1, Math.round(left * (1 - k)));
        const x1 = Math.max(1, Math.round(right * (1 - k)));
        runs.push([y, x0, x1]);
    }
    if (shieldRunCache.size > 32) shieldRunCache.clear();
    shieldRunCache.set(key, runs = Object.freeze(runs.map((run) => Object.freeze(run))));
    return runs;
}

const MAX_REPO_FIRST_SEEN = 512;
const MAX_SIMULTANEOUS_CHRISTENINGS = 2;
const CHRISTENING_BANNER_TTL_MS = 6000;
const CHRISTENING_STAGGER_MS = 1800;
const MAX_PENDING_CHRISTENINGS = 12;
const HARBOR_MAINTENANCE_INTERVAL_MS = 10000;
const HARBOR_CRATE_TTL_MS = 30000;
const MAX_LABEL_CHARS = 30;

// 6.5 — failed-push bracket: a 120 ms convergence, one cream flash frame, a
// three-step shake of the stamp only, then a static red broken bracket for as
// long as the failure stands. Replays older than the window arrive static.
// V8 — the residue is the thread's window (actor → slip, while both are in
// view); the bracket itself draws the same static frame through it and after.
const FAILURE_BRACKET = defineMoment('medium', { anticipation: 120, peak: 80, follow: 180, residue: 6000 });
const FAILURE_BRACKET_FRESH_MS = 15000;
const FAILURE_BRACKET_MAX = 4;
const FAILURE_SHAKE = Object.freeze([2, -2, 1]);
// Phase 1.5 — the cast-off beat: the moment a landed push's fleet casts off
// (the batch's start, the lead pack's cast-off), on the first casting-off
// visible lead's live masthead, its slip once no lead is drawn. A cast-off
// pennant hoists in three held steps through the anticipation, the masthead
// takes one cream peak frame, three stepped rings open on the water through
// the follow, and a quiet ring stays at the slip as residue. Its peak waits
// on the `push` cue's first note (createCueGate('push', null)).
const CAST_OFF_MOMENT = defineMoment('medium', { anticipation: 240, peak: 80, follow: 600, residue: 2400 });
// One beat per batch, at most this many drawn at once (newest first);
// off-screen beats fold into one `N PUSHES` edge plate.
const CAST_OFF_MOMENT_MAX = 4;
// A batch first seen this long after its cast-off arrives static (residue).
const CAST_OFF_FRESH_MS = 4000;
// Cast-off pennant cloth texels below its flown position per hoist step.
const CAST_OFF_HOIST_DROP = Object.freeze([12, 8, 4, 0]);
// The flown cast-off pennant's pole foot above the masthead (world texels):
// it flies over the repo flag, as the force pennants do.
const CAST_OFF_PENNANT_LIFT = 13;
// On a force push the cast-off pennant flies one pennant height higher, so
// it never covers the storm / warning pennant through its hoist, peak,
// follow or cue hold.
const CAST_OFF_FORCE_LIFT = 16;
// The cream peak frame's diamond at the masthead: [dx, dy, width] rows.
const CAST_OFF_PEAK_ROWS = Object.freeze([[0, -4, 1], [-1, -3, 3], [-2, -2, 5], [-1, -1, 3], [0, 0, 1]].map(row => Object.freeze(row)));
// Follow-through ring radii (world texels) on its three steps.
const CAST_OFF_RINGS = Object.freeze([9, 14, 19]);
// Phase 1.5 — the queued summary cards: one per batch from its cast-off
// (SCREEN_SUMMARY_MS), at its frozen slip; desktop stacks at most 3 and
// folds the rest into `+N more`, the `/m/` profile shows 1 and the count.
const SUMMARY_CARD_MAX = 3;
const SUMMARY_CARD_MAX_MOBILE = 1;
const SUMMARY_CARD_GAP = 6;
const SUMMARY_MORE_H = 16;
// The `/m/` fleet card is a bottom sheet up to 56 % of the World's height:
// a summary card always stays above it.
const MOBILE_SHEET_SHARE = 0.56;
// Phase 1.5 — the quiet farewell: where a pushed hull's last texel dissolved
// offshore, two small wake chevrons trail astern of the vanished bow for
// FAREWELL_MS in three held steps (never the slip; never under reduced motion).
const FAREWELL_MS = 900;
const FAREWELL_MAX = 4;
const FAREWELL_CHEVRON_LENGTH = 5;
const FAREWELL_CHEVRON_GAP = 6;
// Phase 1.3 — a leaving hull pre-builds its three dissolve masks over its
// last tiles (one mask per frame across the whole harbor).
const DISSOLVE_PREBUILD_TILES = 8;
// FP-1b — the hull margin (world px) around a hull's frame for the
// visibility test of hasFastVisibleHull.
const FAST_HULL_MARGIN_PX = 8;
// FP-1b — the statuses whose hulls sail a route (a release sloop is flagged
// on its own): a rejected or cancelled push's return sails one too.
const FAST_HULL_STATUSES = new Set(['departing', 'arriving', 'exiting', 'rejecting', 'cancelling']);
// FP-1b — one 60 Hz frame (ms): a release sloop's screen speed is the
// projected distance between route samples this far apart.
const FAST_HULL_FRAME_MS = 1000 / 60;
// Phase 1.4 — the storm / warning pennant family a force push flies on every
// hull class: `--force` a storm pennant, `--force-with-lease` and
// `--force-if-includes` the warning yellow (`includes` adds its underline).
const FORCE_PENNANT_STYLE = Object.freeze({
    true: Object.freeze({ accent: '#e8843a', rim: '#2a1406' }),
    lease: Object.freeze({ accent: '#ffd34a', rim: '#281c08' }),
    includes: Object.freeze({ accent: '#ffd34a', rim: '#281c08' }),
});
// Phase 1.4 (P1-Fix-B) — the storm / warning pennant flies only on a landed
// force push's departing hull: never on a docked hull back from a failed,
// rejected or cancelled force push (its caution flag owns that masthead),
// nor on any hull whose push carries a status other than `success` (a
// departing payload with no recorded status, as the reducer never leaves
// one, reads as landed).
export function forcePennantFlies(ship = {}, flagged = true) {
    return Boolean(flagged)
        && ship.status === 'departing'
        && (ship.pushStatus == null || ship.pushStatus === 'success')
        && isForcePush(ship.pushForce);
}
const PR_PENNANT_CLOTH = '#e8dcb8';
const PR_PENNANT_RIM = '#3a2c1a';
// Spec 04 §3.3 — `gh pr checks` / `gh run watch --exit-status`: verified pass
// hoists a second pennant on the matching PR cutter for up to 60 min (or until
// next checks event / merge); fail stands the failure bracket on that cutter.
export const CHECKS_PENNANT_HOLD_MS = 60 * 60 * 1000;
// Phase 3.4 — "Maiden Voyage": the repos whose first push already landed,
// persisted under this Chronicle meta key (bounded, oldest out). A repo's
// first live (non-replayed) landed push folds the words into its summary
// card's title; a replayed push only records the repo, never the title.
export const HARBOR_MAIDEN_VOYAGES_META_KEY = 'harborMaidenVoyages';
const MAX_MAIDEN_VOYAGE_REPOS = 512;
const MAX_MAIDEN_VOYAGE_BATCHES = 64;
// The getMeta fallback that tells a never-written history (first deploy)
// from a written, empty one.
const MAIDEN_VOYAGES_UNWRITTEN = Symbol('harborMaidenVoyages.unwritten');
// ChronicleMonuments' persisted christening roster (CHRISTENED_REPOS_META_KEY)
// is imported directly so both modules share one key.
// `_claimPlate({ above: true })`: only the lifts above the masthead.
// Orphan checks slots kept on the jetties at once (each expires on
// CHECKS_PENNANT_HOLD_MS anyway).
const MAX_JETTY_CHECKS = 256;
const PLATE_LIFTS_ABOVE = Object.freeze([0, 18, 36]);
const CHECKS_PASS_PENNANT_CLOTH = GOLD;
const CHECKS_PASS_PENNANT_RIM = PR_PENNANT_RIM;
const MAX_SEEN_CHECKS_IDS = 512;

// The repo flag's staff foot laps this many texels down the mast top.
const FLAG_MAST_OVERLAP = 3;

// Tying points on the planking, in art pixels from the waterline pivot.
// [sternward, up] for south and north views, inside all five roll frames.
// A stack ties only its nearest boat to the float.
const MOORING_CLEATS = Object.freeze({
    skiff: [7, 6, 9, 4],
    cutter: [11, 7, 12, 5],
    sloop: [12, 9, 14, 5],
    brigantine: [18, 12, 21, 5],
    galleon: [18, 18, 19, 15],
    dreadnought: [12, 16, 22, 8],
    flagship: [26, 17, 29, 12],
    stack5: [20, 10, 23, 7],
    stack10: [34, 12, 27, 18],
    stack20: [39, 22, 38, 12],
    stack30: [46, 19, 48, 16],
    stack40: [47, 23, 38, 29],
    stack50: [58, 17, 56, 18],
});

// 8.2 — a verified release sails from the pier (SM-3). The release's own
// sloop (the existing sloop hull: one more ship record) appears at the
// Harbor's release slip on a 4×4 Bayer order in four steps (whole texels of
// the hull and its reflection, never translucent; bare-masted; the crown
// waits for it), then follows the release crown's moment clock
// (ChronicleMonuments): a gold pennant of the 6.5 family climbs the mast in
// three held steps through the anticipation, the sail outline takes the one
// cream peak frame, the sloop casts off bow-first (screen-right, the way
// every hull frame faces) along the channel route through the follow with
// two wake chevrons astern (its V wake starts once they are spent), and sails
// on past the buoys to open water, dissolving on the same order over its last
// stretch. Reduced motion ties it up at the slip at once for the static crown
// and clears it when the moment ends.
// Pennant cloth texels below its flown position per hoist step (3 = flown).
const RELEASE_SAIL_HOIST_DROP = Object.freeze([24, 16, 8, 0]);

// World px per ms at cruise, reached over the crown's 1200 ms follow; the
// route is measured in ground tiles (sailPath), so the cruise and the fade
// stretch read as ground tiles too (0.4: true ground speed on every leg).
const RELEASE_SAIL_CRUISE = 0.036;
const RELEASE_SAIL_ACCEL_MS = 1200;
const RELEASE_SAIL_FADE_PX = 160;
const RELEASE_SAIL_CRUISE_TILES = RELEASE_SAIL_CRUISE / HARBOR_GROUND_PX_PER_TILE;
const RELEASE_SAIL_FADE_TILES = RELEASE_SAIL_FADE_PX / HARBOR_GROUND_PX_PER_TILE;

// The arrival: 1/4, 2/4, 3/4 and all of the hull's texels, each held this
// long.
const RELEASE_SAIL_ARRIVE_STEP_MS = 150;
const RELEASE_SAIL_LIMIT = 2;
// Phase 4 fix — where the crown's own clock puts the sloop's cast-off: its
// anticipation and peak (ChronicleMonuments' RELEASE_CROWN, 200 + 80 ms)
// after the crown began; the follow is when it sails. Read only when a
// frame gap longer than RELEASE_SAIL_WAKE_GAP_MS (a suspended tab) hid the
// moment, so a sloop never launches at 0% from a slip it left long ago.
const RELEASE_SAIL_CROWN_CAST_OFF_MS = 280;
const RELEASE_SAIL_WAKE_GAP_MS = 1000;

// The release slip: open water clear of the Harbor's South pier and both
// channel buoys (33.3, 23.4 and 37.6, 22.0), and the one leg out of it
// (bow-first, SE) where the sloop joins the channel route every departure takes.
const RELEASE_SAIL_SLIP = Object.freeze({ tileX: 36.2, tileY: 24.8 });
const RELEASE_SAIL_OUT = Object.freeze({ tileX: 38.6, tileY: 24.8 });

// The chevrons: 7-step V arms two texels thick (they must read over the sea
// glitter), the first 3 texels astern of the stern, the
// second a further 8 back; foam and crest match the bright hull wake tones.
const RELEASE_SAIL_CHEVRON_LENGTH = 7;
const RELEASE_SAIL_CHEVRON_GAP = 8;

// The rejected caution beat: one 2 Hz step of four is the lit tone (V4).
const CAUTION_BEAT_STEP_MS = 500;
const UNTETHERED_MIN_COMMITS = 2;
const UNTETHERED_HOLD_MS = 5 * 60 * 1000;
const REPO_DOCK_SHIP_SORT_OFFSET = 8;

// 3.8 — hulls draw at scale 1 from their roll strips (HarborHulls.js). The
// label lift is the hull's height above its waterline (world px; the strip
// anchor overrides it once loaded) and the flag offsets sit the repo flag at
// the mast head of the scale-1 hull.
// Phase 4.2 — the art half of each hull class only: which tier a ship
// sails as (and its `minCommits` / footprint-as-`wakeScale`) is HarborLayout's
// one tier lookup (`harborShipTier`), so formations, speeds and hulls always
// agree. Every tier key resolves to exactly one class record below.
const HARBOR_SHIP_ART = Object.freeze({
    flagship: { spriteId: 'prop.harborShip.flagship', cargoRows: 7, mastCount: 5, labelLift: 84, flagOffsetX: 8, flagOffsetY: 50, badge: '10+' },
    dreadnought: { spriteId: 'prop.harborShip.dreadnought', cargoRows: 7, mastCount: 5, labelLift: 74, flagOffsetX: 8, flagOffsetY: 42, badge: '8+' },
    galleon: { spriteId: 'prop.harborShip.galleon', cargoRows: 6, mastCount: 4, labelLift: 62, flagOffsetX: 6, flagOffsetY: 30, badge: '6+' },
    brigantine: { spriteId: 'prop.harborShip.brigantine', cargoRows: 5, mastCount: 3, labelLift: 63, flagOffsetX: 6, flagOffsetY: 30, badge: '4+' },
    sloop: { spriteId: 'prop.harborShip.sloop', cargoRows: 3, mastCount: 2, labelLift: 59, flagOffsetX: 4, flagOffsetY: 26, badge: '3+' },
    cutter: { spriteId: 'prop.harborShip.cutter', cargoRows: 1, mastCount: 1, labelLift: 45, flagOffsetX: 2, flagOffsetY: 12, badge: '2+' },
    skiff: { spriteId: 'prop.harborShip.skiff', cargoRows: 0, mastCount: 1, labelLift: 38, flagOffsetX: 0, flagOffsetY: 6, badge: '' },
    // Stack hulls (titan packs): the badge carries the exact count instead.
    stack50: { spriteId: 'prop.harborShip.stack50', cargoRows: 10, mastCount: 7, labelLift: 154, flagOffsetX: 40, flagOffsetY: 118 },
    stack40: { spriteId: 'prop.harborShip.stack40', cargoRows: 9, mastCount: 6, labelLift: 145, flagOffsetX: 30, flagOffsetY: 110 },
    stack30: { spriteId: 'prop.harborShip.stack30', cargoRows: 8, mastCount: 6, labelLift: 119, flagOffsetX: 28, flagOffsetY: 86 },
    stack20: { spriteId: 'prop.harborShip.stack20', cargoRows: 7, mastCount: 5, labelLift: 106, flagOffsetX: 24, flagOffsetY: 74 },
    stack10: { spriteId: 'prop.harborShip.stack10', cargoRows: 5, mastCount: 4, labelLift: 80, flagOffsetX: 18, flagOffsetY: 48 },
    stack5: { spriteId: 'prop.harborShip.stack5', cargoRows: 3, mastCount: 3, labelLift: 65, flagOffsetX: 14, flagOffsetY: 34 },
});
const HARBOR_SHIP_CLASS_BY_KEY = new Map([...HARBOR_SHIP_TIERS, ...HARBOR_STACK_TIERS].map((tier) => {
    const art = HARBOR_SHIP_ART[tier.key];
    if (!art) throw new Error(`HarborTraffic: hull tier ${tier.key} has no class art`);
    return [tier.key, Object.freeze({
        key: tier.key,
        minCommits: tier.minCommits,
        wakeScale: tier.footprint,
        ...art,
    })];
}));
const FALLBACK_SHIP_CLASS = HARBOR_SHIP_CLASS_BY_KEY.get(HARBOR_SHIP_TIERS[HARBOR_SHIP_TIERS.length - 1].key);

const RELEASE_SAIL_CLASS = Object.freeze({
    ...HARBOR_SHIP_CLASS_BY_KEY.get('sloop'),
    packSize: 1,
    trim: 0,
});

// S9 — the Harbor jetty's tie-up posts (the timber deck south of the master's
// office), one per quay group, where a failed push with no docked ship is
// bracketed.
const HARBOR_JETTY_SLIPS = Object.freeze([
    Object.freeze({ tileX: 32.4, tileY: 20.0 }),
    Object.freeze({ tileX: 31.7, tileY: 20.3 }),
    Object.freeze({ tileX: 32.9, tileY: 19.6 }),
    Object.freeze({ tileX: 31.1, tileY: 20.6 }),
]);

const REPO_ANCHORAGE_OVERFLOW_TILE = Object.freeze({ tileX: 17.2, tileY: 11.4 });

// The quay apron under the Harbor crane, where its one cargo pile stands.
const HARBOR_CRATE_QUAY = Object.freeze({ tileX: 30.4, tileY: 20.4 });

// An agent's repo stays "home" (a lit anchorage) this long after its last update.
const REPO_ANCHORAGE_ACTIVE_MS = 5 * 60 * 1000;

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

const PUSH_STATUS_STYLE = {
    success: {
        label: 'Push landed',
        shortLabel: 'landed',
        accent: '#6cdb94',
        panel: 'rgba(22, 54, 43, 0.92)',
        glow: 'rgba(108, 219, 148, 0.58)',
    },
    failed: {
        label: 'Push failed',
        shortLabel: 'failed',
        accent: '#f07668',
        panel: 'rgba(62, 31, 34, 0.93)',
        glow: 'rgba(240, 87, 76, 0.55)',
    },
    rejected: {
        label: 'Push rejected',
        shortLabel: 'rejected',
        accent: '#ffd34a',
        panel: 'rgba(60, 50, 22, 0.93)',
        glow: 'rgba(255, 211, 74, 0.55)',
        panelBorder: '#ff755d',
    },
    // 5.11 — cancelled is distinct from failed: muted grey, no red effects.
    cancelled: {
        label: 'Push cancelled',
        shortLabel: 'cancelled',
        accent: '#6c757d',
        panel: 'rgba(40, 44, 48, 0.92)',
        glow: 'rgba(108, 117, 125, 0.45)',
    },
    unknown: {
        label: 'Push sent',
        shortLabel: 'sent',
        accent: '#f6cf60',
        panel: 'rgba(58, 48, 27, 0.92)',
        glow: 'rgba(246, 207, 96, 0.52)',
    },
};

function isHarborCrateTool(agent) {
    const text = `${agent?.currentTool || ''} ${agent?.currentToolInput || ''} ${agent?.lastToolInput || ''}`.toLowerCase();
    return /\bgit\s+(status|diff|show)\b/.test(text);
}

function parseColorRgba(value) {
    const text = String(value || '').trim();
    const hex = text.match(/^#([0-9a-f]{6})$/i);
    if (hex) {
        const n = parseInt(hex[1], 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
    }
    const match = text.match(/rgba?\(([^)]+)\)/i);
    if (!match) return null;
    const parts = match[1].split(',').map(part => Number(part.trim()));
    if (parts.length < 3) return null;
    return {
        r: clamp(parts[0] || 0, 0, 255),
        g: clamp(parts[1] || 0, 0, 255),
        b: clamp(parts[2] || 0, 0, 255),
        a: Number.isFinite(parts[3]) ? clamp(parts[3], 0, 1) : 1,
    };
}

// Phase 2.3 — a physical mark's CSS colour (hex or rgba) under the frame's
// C2 grade (gradeTone on its rgb, its alpha kept), for the marks painted on
// the ungraded resident overlay. Returns the input unchanged when it can't
// parse or no grade is supplied.
function gradeRgbaTone(value, lightGrade) {
    if (!lightGrade) return value;
    const base = parseColorRgba(value);
    if (!base) return value;
    const hex = `#${[base.r, base.g, base.b].map(c => Math.round(c).toString(16).padStart(2, '0')).join('')}`;
    const graded = parseColorRgba(gradeTone(hex, lightGrade));
    if (!graded) return value;
    return `rgba(${graded.r}, ${graded.g}, ${graded.b}, ${base.a})`;
}

// Repo profiles resolve live: RepoColor's visible-repo registry can move a
// repo's pennant when the on-screen set changes, so a private cache would
// keep a stale slot after a repo leaves and returns.
function trafficProfile(project, branch = '') {
    return repoBranchProfile(project, normalizeRepoBranch(branch));
}

function trafficShortName(project, branch = '') {
    return trafficProfile(project, branch).shortName;
}

function trafficLabel(project, branch = '', maxChars = 26) {
    const normalizedBranch = normalizeRepoBranch(branch);
    const repo = shortGitLabel(repoDisplayName(project), maxChars, '…');
    if (!normalizedBranch) return repo;
    return `${repo}/${shortGitLabel(normalizedBranch, 14, '…')}`;
}

// 8.2 — the release sloop's one cream peak frame: a 1-texel rim around its
// sails (every texel above the deck that is not cloth but touches the pale,
// unsaturated cloth), per roll frame of the hull strip, in the peak cream.
// The cloth is cream already, so the rim sits outside it. Cached per strip
// image and frame as `{ canvas, runs }`: the rim stamp, and the same texels
// as row runs `[x, y, width, ...]` (10.2 hands them to the GPU mark pass).
const _sailOutlines = new WeakMap();

function releaseSailOutline(strip, frame) {
    let frames = _sailOutlines.get(strip.image);
    if (!frames) {
        frames = new Map();
        _sailOutlines.set(strip.image, frames);
    }
    if (frames.has(frame)) return frames.get(frame);
    let outline = null;
    if (typeof document !== 'undefined') {
        const w = strip.frameWidth;
        const h = strip.frameHeight;
        const source = document.createElement('canvas');
        source.width = w;
        source.height = h;
        const sctx = source.getContext('2d', { willReadFrequently: true });
        sctx.drawImage(strip.image, ((strip.frameOffset || 0) + frame) * w, 0, w, h, 0, 0, w, h);
        const data = sctx.getImageData(0, 0, w, h).data;
        const cloth = new Uint8Array(w * h);
        // The deck and waterline rows (the lip is pale too) stay out.
        const lastRow = Math.max(0, strip.anchorY - 3);
        for (let y = 0; y < lastRow; y++) {
            for (let x = 0; x < w; x++) {
                const i = (y * w + x) * 4;
                if (data[i + 3] < 128) continue;
                const lo = Math.min(data[i], data[i + 1], data[i + 2]);
                const hi = Math.max(data[i], data[i + 1], data[i + 2]);
                if (lo >= 0x80 && hi - lo <= 70) cloth[y * w + x] = 1;
            }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = PEAK;
        const runs = [];
        const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && cloth[y * w + x] === 1;
        for (let y = 0; y < lastRow; y++) {
            for (let x = 0; x < w; x++) {
                if (cloth[y * w + x]) continue;
                if (!at(x - 1, y) && !at(x + 1, y) && !at(x, y - 1) && !at(x, y + 1)) continue;
                ctx.fillRect(x, y, 1, 1);
                const last = runs.length - 3;
                if (last >= 0 && runs[last + 1] === y && runs[last] + runs[last + 2] === x) runs[last + 2]++;
                else runs.push(x, y, 1);
            }
        }
        outline = { canvas, runs };
    }
    frames.set(frame, outline);
    return outline;
}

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

// ─── Sailing paths (Phase 3) ─────────────────────────────────────────────────
//
// A lane-graph tile path (HarborLayout.composeWaterPath: cached and frozen,
// so its identity keys these caches) as a world polyline with cumulative
// ground length in tiles, so speeds read true on the ground whatever the
// leg's screen slope.
const SAIL_TAIL_TILES = 0.4;
// The first stretch of an arrival (tiles) over which an inbound hull
// reveals on the 4-step Bayer order (a departure dissolves over its own,
// longer stretch: HarborState.departureDissolveTiles).
const HORIZON_DISSOLVE_TILES = ARRIVAL_REVEAL_TILES;
export const CONVOY_ECHELON_TILES = 0.32;
// Phase 3.2 — the convoy weave's worst-case ground reach: its ±3 world px
// of sway, at most 3 px straight down the screen, is 3 / (16 √2) ≈ 0.133 t
// on the ground. The echelon keeps that much clearance in hand on top of
// the hull's own, so the weave never carries an echeloned hull ashore.
export const CONVOY_SWAY_BUDGET_TILES = 3 / (16 * Math.SQRT2);

// Phase 3.2 — a convoy member's isotropic echelon offset: `side` (±1)
// times up to `maxTiles` (scaled by `ramp`) of ground, perpendicular to its
// heading `(-dy, dx)` in normalized tile space (the heading from `tail` to
// `pos`, world px), each step down (full, two thirds, one third) checked
// with `field.clearance()` at the displaced hull and half-way to it against
// the hull's clearance plus CONVOY_SWAY_BUDGET_TILES; then projected to
// world px (`dx`, `dy`), applied to hull and tail alike. Null when no
// offset fits (the member keeps the lead's track).
export function convoyEchelonOffset(pos, tail, side, {
    ramp = 1,
    hullClearance = 0,
    field = harborWaterField(),
    maxTiles = CONVOY_ECHELON_TILES,
} = {}) {
    const sign = Math.sign(Number(side) || 0);
    if (!sign || !pos || !tail) return null;
    const at = toTile(pos.x, pos.y);
    const astern = toTile(tail.x, tail.y);
    let hx = at.tileX - astern.tileX;
    let hy = at.tileY - astern.tileY;
    const len = Math.hypot(hx, hy);
    if (!(len > 1e-6)) return null;
    hx /= len;
    hy /= len;
    const px = -hy * sign;
    const py = hx * sign;
    const need = Math.max(0, Number(hullClearance) || 0) + CONVOY_SWAY_BUDGET_TILES;
    const want = Math.max(0, Number(maxTiles) || 0) * clamp(Number(ramp) || 0, 0, 1);
    for (const share of [1, 2 / 3, 1 / 3]) {
        const tiles = want * share;
        if (tiles <= 1e-4) break;
        const tileX = at.tileX + px * tiles;
        const tileY = at.tileY + py * tiles;
        if (field.clearance(tileX, tileY) < need) continue;
        if (field.clearance(at.tileX + px * tiles / 2, at.tileY + py * tiles / 2) < need) continue;
        const from = toWorld(at.tileX, at.tileY);
        const to = toWorld(tileX, tileY);
        return { tiles, tileDX: px * tiles, tileDY: py * tiles, dx: to.x - from.x, dy: to.y - from.y };
    }
    return null;
}
// Phase 3.2 — a convoy member's whole lateral displacement: its echelon
// (`convoyEchelonOffset`, when `side` is ±1) plus its serpentine weave
// (`sway` world px across the heading), validated as one: the final hull
// position keeps `field.clearance() >= hullClearance`. When the weave alone
// would carry the hull below that (a narrow channel, or an echelon that
// stepped down to nothing), the weave scales down — to zero if it must.
// Returns `{ dx, dy, echelon, swayScale }` in world px.
const CONVOY_SWAY_SCALES = Object.freeze([1, 0.5, 0.25, 0]);
export function convoyLateralOffset(pos, tail, {
    sway = 0,
    side = 0,
    ramp = 1,
    hullClearance = 0,
    field = harborWaterField(),
} = {}) {
    if (!pos || !tail) return { dx: 0, dy: 0, echelon: null, swayScale: 0 };
    const hdx = pos.x - tail.x;
    const hdy = pos.y - tail.y;
    const len = Math.hypot(hdx, hdy) || 1;
    const nx = -hdy / len;
    const ny = hdx / len;
    const need = Math.max(0, Number(hullClearance) || 0);
    let echelon = side ? convoyEchelonOffset(pos, tail, side, { ramp, hullClearance: need, field }) : null;
    const clearAt = (dx, dy) => {
        const at = toTile(pos.x + dx, pos.y + dy);
        return field.clearance(at.tileX, at.tileY) >= need;
    };
    const weave = Number(sway) || 0;
    for (let pass = 0; pass < 2; pass++) {
        const ex = echelon?.dx || 0;
        const ey = echelon?.dy || 0;
        for (const scale of CONVOY_SWAY_SCALES) {
            const dx = ex + nx * weave * scale;
            const dy = ey + ny * weave * scale;
            if (scale === 0 || !weave) {
                // With no weave left: the echelon alone must still clear,
                // else the member keeps the lead's track.
                if (!echelon || clearAt(dx, dy)) return { dx, dy, echelon, swayScale: scale && weave ? scale : 0 };
                break;
            }
            if (clearAt(dx, dy)) return { dx, dy, echelon, swayScale: scale };
        }
        echelon = null;
    }
    return { dx: 0, dy: 0, echelon: null, swayScale: 0 };
}

const _sailPaths = new WeakMap();

export function sailPath(tiles) {
    let path = _sailPaths.get(tiles);
    if (path) return path;
    const points = tiles.map(point => toWorld(point.tileX, point.tileY));
    const cum = [0];
    for (let i = 1; i < tiles.length; i++) {
        cum.push(cum[i - 1] + Math.hypot(tiles[i].tileX - tiles[i - 1].tileX, tiles[i].tileY - tiles[i - 1].tileY));
    }
    path = { tiles, points, cum, length: cum[cum.length - 1] || 0, seaLength: routeSeaLength(tiles) };
    if (Object.isFrozen(tiles)) _sailPaths.set(tiles, path);
    return path;
}

function sailPathSegment(path, distance) {
    const { cum } = path;
    const d = clamp(distance, 0, path.length);
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] <= d) lo = mid;
        else hi = mid;
    }
    const span = cum[hi] - cum[lo];
    return { lo, hi, t: span > 0 ? (d - cum[lo]) / span : 0 };
}

// World point `distance` ground tiles along a sail path (clamped to it).
export function sampleSailPath(path, distance) {
    if (path.points.length < 2) return path.points[0] || { x: 0, y: 0 };
    const { lo, hi, t } = sailPathSegment(path, distance);
    const a = path.points[lo];
    const b = path.points[hi];
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

// Phase 0.5 — the point a hull's heading is read from, astern of `distance`:
// SAIL_TAIL_TILES back along the path, or, within the first leg's opening
// SAIL_TAIL_TILES, the hull minus that opening's constant vector, so the
// heading (and the wake) never collapses to zero as the tail leaves the start.
export function sailTail(path, distance, pos = sampleSailPath(path, distance)) {
    if (distance >= SAIL_TAIL_TILES) return sampleSailPath(path, distance - SAIL_TAIL_TILES);
    const start = sampleSailPath(path, 0);
    const ahead = sampleSailPath(path, SAIL_TAIL_TILES);
    return { x: pos.x - (ahead.x - start.x), y: pos.y - (ahead.y - start.y) };
}

function sailPathTile(path, distance) {
    if (path.tiles.length < 2) return path.tiles[0];
    const { lo, hi, t } = sailPathSegment(path, distance);
    const a = path.tiles[lo];
    const b = path.tiles[hi];
    return { tileX: a.tileX + (b.tileX - a.tileX) * t, tileY: a.tileY + (b.tileY - a.tileY) * t };
}

// Render motion (Phase 3.1). A target jump faster than MOTION_JUMP_SPEED
// (no hull sails that fast) becomes an offset that springs home, critically
// damped at MOTION_OMEGA and capped at MOTION_MAX_SPEED (about 5 px a frame
// at 30 fps); a jump past MOTION_SNAP_PX, or a gap past MOTION_RESYNC_S (a
// hidden tab), lands at once.
const MOTION_OMEGA = 2.4;
const MOTION_MAX_SPEED = 150;
const MOTION_JUMP_PX = 3;
const MOTION_JUMP_SPEED = 160;
const MOTION_SNAP_PX = 520;
const MOTION_RESYNC_S = 1.5;
const MOTION_FORGET_MS = 4000;
const HEADING_SMOOTH_S = 0.25;
// A moored hull whose slot moves farther than this (tiles) sails there by
// water (a relocation) instead of gliding straight over whatever lies
// between, at RELOCATE_TILES_PER_S; a sortie that starts this far from where
// the hull is drawn starts from where it is drawn.
const RELOCATE_TILES = 1.25;
const RELOCATE_TILES_PER_S = 1.1;
// A moored hull gliding faster than this faces its glide; one still for
// WEATHERVANE_MS (plus up to WEATHERVANE_STAGGER_MS by hash, so a fleet
// swings one hull at a time) lies bow into the wind.
const MOORED_HEADING_SPEED = 14;
const WEATHERVANE_MS = 2500;
const WEATHERVANE_STAGGER_MS = 4000;
// Phase 3.7 — a new commit slides off the nearest slipway: the last
// LAUNCH_RUN_TILES of the water path from it, fading in over LAUNCH_FADE_MS.
const LAUNCH_WINDOW_MS = 6000;
const LAUNCH_RUN_TILES = 2.4;
const LAUNCH_SPEED = 120;
const LAUNCH_FADE_MS = 700;
const PACK_GHOST_MS = 1500;
// 5.3 — ship lamp light: warm C1 lantern core, a small pool, dimmer than
// a building window, for at most this many hulls (leads, then the largest).
const HARBOR_LAMP_LIGHT_CAP = 12;
const HARBOR_LAMP_COLOR = '#ffcf7a';
const HARBOR_LAMP_RADIUS = 18;
const HARBOR_LAMP_INTENSITY = 0.9;
const HARBOR_LAMP_HALO = Object.freeze([3, 5]);
const LAMP_SHIMMER_STEP_MS = 250;
const MARKER_FADE_MS = 600;
const PACK_GHOST_REACH_PX = 110;
const HARBOR_SLIPWAY = Object.freeze({ tileX: 33.8, tileY: 22.0 });
const LAGOON_SLIPWAY = Object.freeze({ tileX: 17.2, tileY: 10.7 });
const LAGOON_EAST_TILE_X = 23;
// Swing at anchor: ±2 px across, ±1 px along, periods by hash.
const SWING_X_PX = 2;
const SWING_Y_PX = 1;

// Lexicographic order of two equal-length numeric ranks (Infinity last).
function compareRanks(a, b) {
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
}

function tileDistance(a, b) {
    return Math.hypot(a.tileX - b.tileX, a.tileY - b.tileY);
}

function springOffset(m, dt) {
    let left = dt;
    const k = MOTION_OMEGA * MOTION_OMEGA;
    const c = 2 * MOTION_OMEGA;
    while (left > 1e-6) {
        const h = Math.min(left, 1 / 60);
        left -= h;
        m.ovx += (-k * m.ox - c * m.ovx) * h;
        m.ovy += (-k * m.oy - c * m.ovy) * h;
        const speed = Math.hypot(m.ovx, m.ovy);
        if (speed > MOTION_MAX_SPEED) {
            m.ovx *= MOTION_MAX_SPEED / speed;
            m.ovy *= MOTION_MAX_SPEED / speed;
        }
        m.ox += m.ovx * h;
        m.oy += m.ovy * h;
    }
    if (Math.hypot(m.ox, m.oy) < 0.05 && Math.hypot(m.ovx, m.ovy) < 0.5) {
        m.ox = 0;
        m.oy = 0;
        m.ovx = 0;
        m.ovy = 0;
    }
}

function commitIdFragment(value = '') {
    const text = String(value || '').trim();
    if (!text) return '';
    const hash = text.match(/\b[0-9a-f]{7,40}\b/i);
    if (hash) return hash[0].slice(0, 7).toLowerCase();
    const compact = text.replace(/^commit[:\s-]*/i, '').replace(/\s+/g, '');
    return compact && compact.length <= 16 ? compact : '';
}

function commitPennantLabel(ship = {}) {
    // PR cutters carry pull identity, never a commit hash or source event ID.
    if (ship.prShip) return pullRequestShipLabel(ship);
    const visualPackSize = Number(ship.visualPackSize);
    if (Number.isFinite(visualPackSize) && visualPackSize > 1) {
        return `${Math.round(visualPackSize)}x`;
    }
    const eventIds = Array.isArray(ship.eventIds) ? ship.eventIds : [];
    const candidates = [
        ship.sha,
        ship.commit,
        ship.hash,
        ship.commitSha,
        ship.revision,
        ship.commandHash,
        ...eventIds,
        ship.sourceId,
        ship.id,
    ];

    for (const candidate of candidates) {
        const label = commitIdFragment(candidate);
        if (label) return label;
    }

    return 'commit';
}

// One row per repo with docked commits or a failed push. A failed push with
// nothing docked (no batch) still makes a row, so `harbor:updated` reports it;
// `agentId` is the agent whose failure the Harbor's bracket marks (its docked
// failed ship first, else its latest failed push), the key its cue is scored by.
// The row's standing failure is its newest one: when, which word
// (failed / rejected) and the first stderr line the server kept.
function noteFailure(row, at, status, reason) {
    if (!(at > 0) || at < row.latestFailureAt) return;
    row.latestFailureAt = at;
    row.failureStatus = status === 'rejected' ? 'rejected' : 'failed';
    row.failureReason = reason ? String(reason) : row.failureReason || '';
}

export function pendingRepoSummariesFromDockSummaries(summaries, pushEvents = []) {
    const byRepo = new Map();
    const rowFor = (project, branch, profile) => byRepo.get(profile.key) || {
        project,
        branch: branch || '',
        repoName: trafficLabel(project, branch),
        shortName: profile.shortName || trafficLabel(project, branch, 18),
        profile,
        pendingCommits: 0,
        failedPushes: 0,
        agentId: null,
        latestFailureAt: 0,
        failureStatus: '',
        failureReason: '',
        worktree: null,
        latestEventTime: 0,
        oldestCommitTime: 0,
        waitingZone: 'harbor',
        storageCommits: 0,
    };
    for (const summary of summaries?.values?.() || []) {
        const count = Number(summary.count) || 0;
        if (count <= 0) continue;
        const profile = summary.profile || trafficProfile(summary.project, summary.branch);
        const existing = rowFor(summary.project, summary.branch, profile);
        existing.pendingCommits += count;
        existing.failedPushes += Number(summary.failedCount) || 0;
        existing.agentId ??= summary.failedAgentId ?? null;
        noteFailure(existing, Number(summary.failedAt) || 0, summary.failureStatus, summary.failureReason);
        existing.worktree ||= summary.worktree || null;
        existing.latestEventTime = Math.max(existing.latestEventTime, Number(summary.latestEventTime) || 0);
        const earliestEventTime = Number(summary.earliestEventTime) || 0;
        if (earliestEventTime > 0) {
            existing.oldestCommitTime = existing.oldestCommitTime > 0
                ? Math.min(existing.oldestCommitTime, earliestEventTime)
                : earliestEventTime;
        }
        if (isCommitLagoonZone(summary.waitingZone)) {
            existing.waitingZone = 'commit-lagoon';
            existing.storageCommits += count;
        }
        byRepo.set(profile.key, existing);
    }
    // U-P5 — a failure stands until the lane's next successful push.
    const landedAt = new Map();
    const pushList = [...(pushEvents || [])];
    for (const push of pushList) {
        if ((push?.status || 'unknown') !== 'success' || !push.project) continue;
        const lane = `${push.project}\x1f${normalizeRepoBranch(push.branch)}`;
        landedAt.set(lane, Math.max(landedAt.get(lane) || 0, Number(push.eventTime) || 0));
    }
    const pushAgent = new Map();
    for (const push of pushList) {
        const status = push?.status || 'unknown';
        if ((status !== 'failed' && status !== 'rejected') || push.batchId || !push.project) continue;
        const branch = push.branch || '';
        const eventTime = Number(push.eventTime) || 0;
        if ((landedAt.get(`${push.project}\x1f${normalizeRepoBranch(branch)}`) || 0) > eventTime) continue;
        const profile = trafficProfile(push.project, branch);
        const existing = rowFor(push.project, branch, profile);
        existing.failedPushes += 1;
        noteFailure(existing, eventTime, status, push.reason);
        existing.latestEventTime = Math.max(existing.latestEventTime, eventTime);
        const latest = pushAgent.get(profile.key);
        if (push.agentId && (!latest || eventTime >= latest.eventTime)) {
            pushAgent.set(profile.key, { agentId: push.agentId, eventTime });
        }
        byRepo.set(profile.key, existing);
    }
    for (const [key, { agentId }] of pushAgent) {
        const row = byRepo.get(key);
        row.agentId ??= agentId;
    }
    return [...byRepo.values()]
        .sort((a, b) => (b.failedPushes - a.failedPushes)
            || (b.pendingCommits - a.pendingCommits)
            || (b.latestEventTime - a.latestEventTime)
            || a.repoName.localeCompare(b.repoName));
}

// The hull class a ship sails as: HarborLayout picks the tier
// (`harborShipTier` — the release sloop, the inbound cutter, a frozen
// `departTierKey` under way, a true visual pack's stack tier for its exact
// count, else the commit tier for its fleet or pack size), and this adds the
// tier's art. Stack sprites are reserved for true visual packs — one drawable
// standing in for hidden overflow ships — so the harbor never double-counts
// (e.g. 12 skiffs plus a "12x" stack); a frozen stack tier (a `stack10` lead
// leaving with 1 commit) keeps its hull while the badge carries the count.
export function harborShipClass(ship = {}) {
    // 8.2 — the release sloop is always the one sloop hull.
    if (ship.releaseSail) return RELEASE_SAIL_CLASS;
    const tier = harborShipTier(ship);
    const variant = HARBOR_SHIP_CLASS_BY_KEY.get(tier.key) || FALLBACK_SHIP_CLASS;
    // 3.2 — inbound ships use a small fixed class so the inbound ramp is visually consistent.
    if (ship.isInbound) {
        return {
            ...variant,
            packSize: 1,
            trim: 0,
            scale: variant.scale,
            // W7.9 — a PR cutter carries no commit count: no `2+` badge.
            ...(ship.prShip ? { badge: '' } : null),
        };
    }
    if (tier.stack) {
        // A branch convoy may stand for more ships than the largest stack.
        const count = Math.round(Number(ship.visualPackSize) || 0);
        return {
            ...variant,
            packSize: tier.packSize,
            trim: 0,
            badge: `${count > MAX_HARBOR_SHIP_PACK_SIZE ? count : tier.packSize}x`,
        };
    }
    const trim = stableHash(`${ship.project || ''}:${ship.branch || ''}:${ship.id || ''}:harbor-ship-trim`) % 4;
    const skiffScale = [0.88, 0.94, 0.90, 0.86][trim] || variant.scale;
    return {
        ...variant,
        packSize: tier.packSize,
        trim,
        scale: variant.key === 'skiff' ? skiffScale : variant.scale,
    };
}

// Phase 4 fix — every payload field the hull class selects on
// (harborShipClass, harborShipTier, harborShipPackSize, harborFleetCount):
// a change to any of them on the same payload re-resolves its cached class.
const SHIP_CLASS_KEYS = Object.freeze([
    'id', 'status', 'project', 'branch', 'releaseSail', 'isInbound', 'prShip',
    'departTierKey', 'departCargoCount', 'visualPackSize',
    'repoDockIndex', 'repoDockCount', 'repoTotalDockCount', 'repoDockVisibleCount', 'squadShipCount',
    'departLaneIndex', 'departLaneCount', 'departSquadIndex', 'departSquadCount',
]);

// Phase 4.3 — a hull's deterministic per-id phases (the swing at anchor,
// the convoy weave, the weathervane settle and the turn side), hashed once
// per motion record instead of on every frame.
function shipHashPhases(id = '') {
    const swingHash = stableHash(`${id}:swing`);
    const idHash = stableHash(id);
    return {
        idHash,
        // The heave and roll phase (both off the bare id).
        bobPhase: (idHash % 1000) / 1000 * Math.PI * 2,
        swingHash,
        swingPhase: (swingHash % 1000) / 1000 * Math.PI * 2,
        swayPhase: (stableHash(`${id}:sway`) % 1000) / 1000 * Math.PI * 2,
        weathervaneMs: WEATHERVANE_MS + (stableHash(`${id}:weathervane`) % WEATHERVANE_STAGGER_MS),
        turnSide: stableHash(`${id}:turn`) % 2 ? -1 : 1,
    };
}

// Phase 4.3 — the reducer gate's cheap fingerprint of a state's collections:
// a test or tool that edits `harbor.state` in place (a ship or batch added
// or dropped) reduces on the next reconcile, as it did before the gate.
function harborStateShape(state) {
    return `${state?.ships?.size || 0}:${state?.batches?.size || 0}:${state?.pushEvents?.size || 0}`;
}

// A persisted `{ tileX, tileY }` (a reducer-bound tile), or null.
function finiteShipTile(tile) {
    const tileX = Number(tile?.tileX);
    const tileY = Number(tile?.tileY);
    return Number.isFinite(tileX) && Number.isFinite(tileY) ? { tileX, tileY } : null;
}

// The return legs' ease, shared with the reducer's deterministic sample
// (HarborState.returnVoyageTile).
const easedDeparture = easedSailProgress;

function rawGitEventProject(event, agent) {
    return String(event?.project
        || event?.projectPath
        || event?.repository
        || event?.repo
        || event?.workspace
        || agent?.projectPath
        || agent?.teamName
        || agent?.project
        || 'unknown');
}

function canonicalRawGitEventKey(event, agent) {
    const type = gitEventKind(event);
    if (!type) return '';
    const project = rawGitEventProject(event, agent);
    // A push keeps its operation id as a pending call gains its result,
    // branch and verified SHAs. A tool call can contain several pushes,
    // so sourceId alone is never an operation id.
    const operation = event.id || event.eventId || event.uuid || event.key;
    if (type === 'push') {
        return operation ? `${type}\x1f${harborCanonicalRepoRoot(event, agent) || project}\x1f${operation}` : '';
    }
    const sha = String(event.sha || event.commit || event.hash || event.commitSha || event.revision || '').trim().toLowerCase();
    const explicitId = operation || event.sourceId || '';
    if (explicitId) {
        const discriminator = sha
            || event.commandHash
            || `${event.timestamp || event.time || event.ts || event.completedAt || ''}\x1f${event.branch || event.targetRef || event.ref || ''}`;
        return `${type}\x1f${project}\x1f${String(explicitId)}\x1f${String(discriminator || '')}`;
    }
    if (type === 'commit' && sha) return `${type}\x1f${project}\x1f${sha}`;
    return '';
}

function rawGitEventTime(event) {
    const value = event?.completedAt || event?.completed_at || event?.timestamp || event?.time || event?.ts || 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
}

function rawGitEventCompletionScore(event) {
    if (typeof event?.success === 'boolean') return 2;
    if (Number.isFinite(Number(event?.exitCode ?? event?.exit_code))) return 2;
    if (event?.status != null || event?.outcome != null || event?.conclusion != null) return 1;
    return 0;
}

// VB-11 — >0 when `a` is the newer scan of one event: a higher `scanSeq`,
// else (an older server) a later `scannedAt`. 0 when neither orders them.
function rawGitEventScanOrder(a, b) {
    const scanSeq = (event) => (event?.scanSeq == null || event.scanSeq === '' ? NaN : Number(event.scanSeq));
    const scannedAt = (event) => Number(event?.scannedAt) || 0;
    const left = scanSeq(a);
    const right = scanSeq(b);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
    return scannedAt(a) && scannedAt(b) ? scannedAt(a) - scannedAt(b) : 0;
}

function preferCanonicalRawGitEvent(previous, candidate) {
    // A departed agent keeps its frozen copy for 90 s: the newer scan of the
    // same event wins, whichever agent the harbor meets first.
    const scanOrder = rawGitEventScanOrder(candidate.event, previous.event);
    if (scanOrder !== 0) return scanOrder > 0;
    const type = gitEventKind(candidate.event);
    const previousTime = rawGitEventTime(previous.event);
    const candidateTime = rawGitEventTime(candidate.event);
    if (type === 'push') {
        const before = normalizePushStatus(previous.event);
        const after = normalizePushStatus(candidate.event);
        if ((before === 'unknown') !== (after === 'unknown')) return before === 'unknown';
        // Frozen copies can predate the repository worker's containment
        // pass. Never let a branch-only copy trump those verified SHAs.
        if (before === after) {
            const verified = Number(Array.isArray(candidate.event.landedShas)) - Number(Array.isArray(previous.event.landedShas));
            if (verified) return verified > 0;
            // A verified rewind can shrink the landed set to zero. An
            // unstamped, frozen copy must not restore the old publication.
            const stamped = Number(candidate.event.scannedAt > 0) - Number(previous.event.scannedAt > 0);
            if (stamped) return stamped > 0;
            const coverage = (candidate.event.landedShas?.length || 0) - (previous.event.landedShas?.length || 0);
            if (coverage) return coverage > 0;
            const refs = (candidate.event.refs?.length || 0) - (previous.event.refs?.length || 0);
            if (refs) return refs > 0;
        } else if (previousTime === candidateTime) return before === 'success';
    }
    if (type === 'commit') {
        const completion = rawGitEventCompletionScore(candidate.event) - rawGitEventCompletionScore(previous.event);
        if (completion !== 0) return completion > 0;
        const candidateSha = Boolean(String(candidate.event.sha || candidate.event.commit || candidate.event.hash || candidate.event.commitSha || candidate.event.revision || '').trim());
        const previousSha = Boolean(String(previous.event.sha || previous.event.commit || previous.event.hash || previous.event.commitSha || previous.event.revision || '').trim());
        if (candidateSha !== previousSha) return candidateSha;
        if (!previousTime) return candidateTime > 0;
        return candidateTime > 0 && candidateTime < previousTime;
    }
    const completion = rawGitEventCompletionScore(candidate.event) - rawGitEventCompletionScore(previous.event);
    if (completion !== 0) return completion > 0;
    if (candidateTime !== previousTime) return candidateTime > previousTime;
    return false;
}

// Whether two checks entries carry the same verdict (no card refresh).
// Phase 3.3 — a checks verdict's slot: (repo, source, PR).
function checksSlotKey(item = {}) {
    return `${item.project || ''}\x1f${item.source || 'pr'}\x1f${item.pr ?? ''}`;
}

function sameChecksEntry(a, b) {
    return Boolean(a && b) && a.id === b.id && a.outcome === b.outcome && a.at === b.at && a.source === b.source;
}

// W7.9 — `gh pr create|merge` events (the adapter's forge `pr` type) in the
// harbor's normalized shape. The shared git normalizer has no PR kind.
// Phase 3.3 — it keeps the canonical `repoRoot` (a PR opened from a linked
// worktree moors under its repo, where `gh pr checks` finds it).
export function normalizeHarborPullRequestEvent(event, agent = {}, index = 0) {
    if (String(event?.type || '').toLowerCase() !== 'pr' || event.dryRun === true) return null;
    const action = String(event.action || '').toLowerCase();
    if (action !== 'create' && action !== 'merge') return null;
    const project = String(event.project || event.repository || event.repo || agent.projectPath || agent.project || 'unknown');
    const timestamp = parseEventTime(
        event.timestamp || event.time || event.ts || event.completedAt,
        parseEventTime(agent.lastSessionActivity, 0),
    );
    // Astra 7 — the PR's number survives normalization, so a numeric merge
    // (`{ type: 'pr', action: 'merge', number: 7 }`) matches its cutter.
    const rawNumber = event.number ?? event.prNumber ?? event.pr;
    const number = rawNumber != null && rawNumber !== '' && Number.isFinite(Number(rawNumber)) ? Number(rawNumber) : null;
    return {
        id: String(event.id || `pr:${project}:${action}:${timestamp}:${index}`),
        type: 'pr',
        action,
        number,
        project,
        repoRoot: harborCanonicalRepoRoot(event, agent),
        timestamp,
        ts: timestamp,
        url: String(event.url || ''),
        title: String(event.title || ''),
        status: gitEventStatusLabel(event),
        // VB-3 — the command's own result: no outcome yet is no PR yet.
        success: typeof event.success === 'boolean' ? event.success : null,
        exitCode: Number.isFinite(Number(event.exitCode ?? event.exit_code)) ? Number(event.exitCode ?? event.exit_code) : null,
        completedAt: parseEventTime(event.completedAt || event.completed_at, 0),
        label: action === 'merge' ? 'PR merged' : 'PR opened',
        command: event.command ? String(event.command) : '',
        sha: '',
        branch: String(event.branch || ''),
        targetRef: '',
        inferred: true,
        observed: false,
        provider: event.provider || agent.provider || '',
        sessionId: event.sessionId || agent.sessionId || null,
    };
}

// One commit reported by two sessions (a detached-worktree scan and the
// named-branch scan) collapses to its newest scan, else the earliest report,
// which still adopts the other's branch unless that copy is an older scan: a
// shared commit never stays branch-less, and a reset branch stays gone.
function withAdoptedBranch(kept, dropped) {
    if (gitEventKind(kept) !== 'commit' || kept.branch || !dropped?.branch) return kept;
    return { ...kept, branch: dropped.branch, targetRef: kept.targetRef || dropped.targetRef || dropped.branch, detached: false };
}

function collectHarborGitEvents(agents, options = {}, stats = null) {
    const candidates = [];
    const canonicalCandidates = new Map();
    const normalizedByKey = new Map();
    const seenSourceArrays = new Set();
    let rawCount = 0;
    for (const agent of agents || []) {
        const source = agent?.gitEvents;
        if (!Array.isArray(source)) continue;
        if (seenSourceArrays.has(source)) continue;
        seenSourceArrays.add(source);
        source.forEach((event, index) => {
            rawCount++;
            if (event?.dryRun === true || event?.unresolved === true) return;
            const canonicalKey = canonicalRawGitEventKey(event, agent);
            const candidate = { event, agent, index, order: candidates.length };
            if (!canonicalKey) {
                candidates.push(candidate);
                return;
            }
            const previous = canonicalCandidates.get(canonicalKey);
            if (!previous) {
                canonicalCandidates.set(canonicalKey, candidate);
                candidates.push(candidate);
                return;
            }
            const [kept, dropped] = preferCanonicalRawGitEvent(previous, candidate)
                ? [candidate, previous]
                : [previous, candidate];
            kept.order = previous.order;
            // An older scan's branch never overrides a newer scan's membership.
            if (rawGitEventScanOrder(dropped.event, kept.event) >= 0) kept.event = withAdoptedBranch(kept.event, dropped.event);
            canonicalCandidates.set(canonicalKey, kept);
            candidates[previous.order] = kept;
        });
    }
    const events = [];
    for (const candidate of candidates) {
        const normalized = normalizeGitEvent(candidate.event, candidate.agent, candidate.index, options)
            || normalizeHarborPullRequestEvent(candidate.event, candidate.agent, candidate.index);
        if (!normalized || (options.type && normalized.type !== options.type)) continue;
        const normalizedKey = `${normalized.type}\x1f${normalized.project}\x1f${normalized.id}`;
        const existing = normalizedByKey.get(normalizedKey);
        if (existing) {
            if (preferCanonicalRawGitEvent(existing.candidate, candidate)) {
                const keptEvent = rawGitEventScanOrder(existing.candidate.event, candidate.event) >= 0
                    ? withAdoptedBranch(candidate.event, existing.candidate.event)
                    : candidate.event;
                const keptNormalized = keptEvent === candidate.event
                    ? normalized
                    : (normalizeGitEvent(keptEvent, candidate.agent, candidate.index, options)
                        || normalizeHarborPullRequestEvent(keptEvent, candidate.agent, candidate.index)
                        || normalized);
                events[existing.index] = keptNormalized;
                existing.candidate = { ...candidate, event: keptEvent };
            } else if (rawGitEventScanOrder(candidate.event, existing.candidate.event) >= 0) {
                const adopted = withAdoptedBranch(existing.candidate.event, candidate.event);
                if (adopted !== existing.candidate.event) {
                    const updated = normalizeGitEvent(adopted, existing.candidate.agent, existing.candidate.index, options)
                        || normalizeHarborPullRequestEvent(adopted, existing.candidate.agent, existing.candidate.index);
                    if (updated) {
                        events[existing.index] = updated;
                        existing.candidate = { ...existing.candidate, event: adopted };
                    }
                }
            }
            continue;
        }
        normalizedByKey.set(normalizedKey, { index: events.length, candidate });
        events.push(normalized);
    }
    events.sort((a, b) => (a.timestamp - b.timestamp) || a.id.localeCompare(b.id));
    if (stats) {
        stats.rawCount = rawCount;
        stats.normalizedCount = events.length;
    }
    return events;
}

function refVersion(ref) {
    return `${ref?.src}\x1e${ref?.dst}\x1e${ref?.status}\x1e${ref?.tag}\x1e${ref?.deleted}\x1e${ref?.sha}`;
}

function rawGitEventEdgeVersion(event) {
    if (!event) return '';
    return [
        event.id || event.eventId || event.uuid || event.key || '',
        event.type || event.kind || event.action || '',
        event.status || event.outcome || event.conclusion || '',
        event.success,
        event.exitCode ?? event.exit_code ?? '',
        event.timestamp || event.time || event.ts || '',
        event.completedAt || event.completed_at || '',
        event.url || '',
        event.number ?? event.prNumber ?? event.pr ?? '',
        event.title || '',
        event.sha || event.commit || event.hash || '',
        event.branch || event.targetRef || event.ref || '',
        event.repoRoot || '',
        Array.isArray(event.landedShas) ? event.landedShas.join(',') : '-',
        event.reason || '',
        event.dryRun, event.inferredFailure, event.upToDate, event.tagsOnly, event.deleted,
        event.hasUpstream, event.attribution,
        event.type === 'push' || event.type === 'pull' || event.type === 'fetch' ? event.stderr : '',
        Array.isArray(event.refs) ? event.refs.map(refVersion).join('\x1d') : '',
        event.author?.name || '',
        Array.isArray(event.coAuthors) ? event.coAuthors.join(',') : '',
        event.worktree?.path || '',
        Array.isArray(event.branches) ? event.branches.join(',') : '',
        Array.isArray(event.oldIds) ? event.oldIds.join(',') : '',
        event.unresolved === true ? 'unresolved' : '',
        event.scanSeq ?? '',
        event.branchesComplete ?? '',
    ].join('\x1f');
}

function harborEventSourceSnapshot(agents) {
    const snapshot = [];
    for (const agent of agents || []) {
        const source = agent?.gitEvents;
        if (!Array.isArray(source)) continue;
        snapshot.push({
            agent,
            source,
            length: source.length,
            first: source[0] || null,
            last: source[source.length - 1] || null,
            firstVersion: rawGitEventEdgeVersion(source[0]),
            lastVersion: rawGitEventEdgeVersion(source[source.length - 1]),
            project: agent?.projectPath || agent?.project || '',
            sessionId: agent?.sessionId || agent?.agentId || agent?.id || '',
            provider: agent?.provider || '',
        });
    }
    return snapshot;
}

function harborEventSourcesEqual(previous, next) {
    if (!Array.isArray(previous) || previous.length !== next.length) return false;
    for (let index = 0; index < next.length; index++) {
        const left = previous[index];
        const right = next[index];
        if (left.agent !== right.agent
            || left.source !== right.source
            || left.length !== right.length
            || left.first !== right.first
            || left.last !== right.last
            || left.firstVersion !== right.firstVersion
            || left.lastVersion !== right.lastVersion
            || left.project !== right.project
            || left.sessionId !== right.sessionId
            || left.provider !== right.provider) return false;
    }
    return true;
}

function harborEventsVersion(events) {
    let first = 2166136261;
    let second = 0x9e3779b9;
    const mix = (value) => {
        const text = String(value ?? '');
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            first = Math.imul(first ^ code, 16777619) >>> 0;
            second = (Math.imul(second ^ code, 2246822519) + 3266489917) >>> 0;
        }
        first = Math.imul(first ^ 31, 16777619) >>> 0;
        second = Math.imul(second ^ 131, 2246822519) >>> 0;
    };
    for (const event of events || []) {
        mix(event.id);
        mix(event.type);
        mix(event.project);
        mix(event.branch);
        mix(event.targetRef);
        mix(event.timestamp);
        mix(event.completedAt);
        mix(event.status);
        mix(event.sha);
        mix(event.label);
        mix(event.force);
        mix(event.success);
        mix(event.exitCode);
        mix(event.remote);
        mix(event.ref);
        mix(event.repoRoot);
        mix(event.checkout);
        mix(event.deleted);
        mix(event.tagsOnly);
        mix(event.upToDate);
        // #6 — every field the reducer consumes, array contents included, so
        // a re-report that only enriches an event still reaches it.
        mix(event.tag);
        mix(event.url);
        mix(event.number);
        mix(event.title);
        mix(event.reason);
        mix(event.stderr);
        mix(event.detached);
        mix(event.synthetic);
        mix(event.attribution);
        mix(event.hasUpstream);
        mix(event.author?.name);
        mix(event.author?.email);
        mix(event.worktree ? `${event.worktree.name}\x1e${event.worktree.path}\x1e${event.worktree.isMain}` : '');
        mix(event.coAuthors?.join('\x1e'));
        mix(Array.isArray(event.landedShas) ? event.landedShas.join('\x1e') : '-');
        mix(event.oldShas?.join('\x1e'));
        mix(event.oldIds?.join('\x1e'));
        mix(event.branches?.join('\x1e'));
        mix(event.unresolved);
        mix(event.scanSeq);
        mix(event.scannedAt);
        mix(event.branchesComplete);
        if (Array.isArray(event.refs)) for (const ref of event.refs) mix(refVersion(ref));
        if (Array.isArray(event.replacements)) for (const entry of event.replacements) mix(`${entry?.oldSha}\x1e${entry?.newSha}`);
    }
    return `${events?.length || 0}:${first.toString(36)}:${second.toString(36)}`;
}

// Bunting runs only between neighbours of one branch squad moored in the
// same channel, never more than about two tiles apart and never over a pier
// deck (at the pier berths a line between channels read as a scribble).
function buntingSpan(meta, next) {
    if (!meta || !next) return false;
    if (meta.squadKey !== next.squadKey || meta.anchorageName !== next.anchorageName) return false;
    const ax = Number(meta.tileX);
    const ay = Number(meta.tileY);
    const bx = Number(next.tileX);
    const by = Number(next.tileY);
    if (![ax, ay, bx, by].every(Number.isFinite)) return false;
    if (Math.hypot(bx - ax, by - ay) > 2.2) return false;
    for (let step = 0; step <= 8; step++) {
        const x = ax + (bx - ax) * step / 8;
        const y = ay + (by - ay) * step / 8;
        if (HARBOR_PIER_DECKS.some(deck => x >= deck.x0 - 0.1 && x <= deck.x1 + 0.1 && y >= deck.y0 - 0.1 && y <= deck.y1 + 0.1)) return false;
    }
    return true;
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

// Phase 2.4 (Medium Contract Rule 1) — whole-texel prop primitives for the
// harbor marks: a box with a one-texel rim (the old fill + 0.5-inset stroke,
// texel for texel), and a lantern halo of Bayer-dithered texels (half within
// `inner`, a quarter within `outer`): light in the pixel grid, never an
// additive wash.
function rimmedBox(ctx, x, y, w, h, body, rim) {
    const left = Math.round(x);
    const top = Math.round(y);
    const width = Math.max(1, Math.round(w));
    const height = Math.max(1, Math.round(h));
    ctx.fillStyle = body;
    ctx.fillRect(left, top, width, height);
    ctx.fillStyle = rim;
    ctx.fillRect(left, top, width, 1);
    ctx.fillRect(left, top + height - 1, width, 1);
    ctx.fillRect(left, top, 1, height);
    ctx.fillRect(left + width - 1, top, 1, height);
}

function bayerHalo(ctx, cx, cy, inner, outer, color, alpha = 1) {
    if (!(alpha > 0.01) || !(outer >= 1)) return;
    const previous = ctx.globalAlpha;
    ctx.globalAlpha = previous * Math.min(1, alpha);
    ctx.fillStyle = color;
    drawHaloTexels(ctx, cx, cy, inner, outer, color);
    ctx.globalAlpha = previous;
}

function drawHaloTexels(ctx, cx, cy, inner, outer, color) {
    const size = 2 * outer + 1;
    const key = `${inner}|${cx & 3}|${cy & 3}|${color}`;
    lampStamps.draw(ctx, key, cx - outer, cy - outer, size, size, (out, left, top) => {
        out.fillStyle = color;
        for (let dy = -outer; dy <= outer; dy++) {
            for (let dx = -outer; dx <= outer; dx++) {
                const d2 = dx * dx + dy * dy;
                if (d2 < 1 || d2 > outer * outer) continue;
                const phase = (((cy + dy) & 3) << 2) | ((cx + dx) & 3);
                if (BAYER4[phase] < (d2 <= inner * inner ? 8 : 4)) {
                    out.fillRect(left + outer + dx, top + outer + dy, 1, 1);
                }
            }
        }
    });
}

// A convoy tow line's dash: texels on, texels off.
const CONVOY_DASH = Object.freeze([6, 5]);
// The convoy cue's two chevrons start this many world texels left of the
// anchor (their pair spans -15..+1); the leader's `CVY N` plate keeps its
// bottom rim this many screen px above the chevrons' top row.
const CONVOY_CHEVRON_LEFT = -15;
const CONVOY_PLATE_GAP = 3;

// Phase 3.4 — the reserved z1 convoy lead plate's text: `repo → remote/ref
// · N` (`claude-ville → origin/main · 4`), the repo shrinking from the
// middle first, then the target; the count never shrinks.
export function convoyPlateLabel(ship = {}, batch = null, count = 0) {
    const remote = String(ship.pushRemote || batch?.remote || ship.remote || '').trim() || 'origin';
    const rawRef = String(ship.pushRef || batch?.targetRef || ship.targetRef || batch?.branch || ship.branch || '');
    let destination = rawRef.includes(':') ? rawRef.slice(rawRef.lastIndexOf(':') + 1) : rawRef;
    destination = destination.replace(/^\+/, '');
    if (destination.startsWith(`${remote}/`)) destination = destination.slice(remote.length + 1);
    const ref = normalizeRepoBranch(destination) || normalizeRepoBranch(ship.branch) || 'HEAD';
    const target = middleTruncate(`${remote}/${ref}`, 24);
    const repo = middleTruncate(repoDisplayName(ship.project) || 'repo', 16);
    return `${repo} → ${target} · ${Math.max(1, Math.round(Number(count) || 0))}`;
}
const CONVOY_PLATE_HEIGHT = 15;
const CONVOY_PLATE_MAX_W = 260;

// The one world anchor the convoy chevrons and the leader's plate share:
// the hull's x and the chevrons' top row, in whole world texels.
function convoyCueAnchor(ship, shipClass) {
    const lift = Math.max(0, Number(shipClass?.labelLift || 0));
    return { x: Math.round(ship.x), y: Math.round(ship.y - (49 + lift * 0.55)) };
}

// Phase 2.4 — the 2-step held heading turn. The hull strips author four
// views on the tile diagonals (a quarter turn apart in tile space), so a
// hull that must swing more than TURN_BEAT_MIN_DEG on screen (a cast-off
// from rest onto a first leg off its moored heading, a boomerang or cancel
// turnaround at its apex; never a bend of the route under way) steps through
// TURN_BEATS held beats of TURN_BEAT_MS before it takes its new heading:
// helm over (the old heading, heeled TURN_HEEL_DEG into the turn: the
// outermost baked roll frame, two HULL_ROLL_STEP_DEG steps), then the swing (the quarter view between, for a
// reversal; the new view still heeled, for a quarter turn). Whole views and
// baked roll frames only: nothing rotates. Reduced motion takes the new
// heading at once.
export const TURN_BEAT_MS = 220;
export const TURN_BEATS = 2;
const TURN_BEAT_MIN_DEG = 60;
// Clockwise on screen (y down): screen angle of travel along each view.
const TURN_ORDER = Object.freeze(['se', 'sw', 'nw', 'ne']);
const TURN_SCREEN_ANGLE = Object.freeze({
    se: Math.atan2(16, 32),
    sw: Math.atan2(16, -32),
    nw: Math.atan2(-16, -32),
    ne: Math.atan2(-16, 32),
});
// Heel of a turn beat (degrees): two baked roll steps (HULL_ROLL_STEP_DEG
// 1.5), i.e. the outermost of the five baked roll frames (rollFrameIndex).
const TURN_HEEL_DEG = 3;

function screenTurnDegrees(from, to) {
    const a = TURN_SCREEN_ANGLE[from];
    const b = TURN_SCREEN_ANGLE[to];
    if (a === undefined || b === undefined) return 0;
    const d = Math.abs(a - b) % (Math.PI * 2);
    return (d > Math.PI ? Math.PI * 2 - d : d) * 180 / Math.PI;
}

/**
 * The held beats of a heading turn `from` → `to` ([{ heading, heel }] of
 * TURN_BEATS), or null when the swing needs none (the same view, an unknown
 * view, or a turn of at most TURN_BEAT_MIN_DEG on screen). `side` (+1 / -1)
 * picks which way a reversal swings.
 */
export function headingTurnBeats(from, to, side = 1) {
    const i = TURN_ORDER.indexOf(from);
    const j = TURN_ORDER.indexOf(to);
    if (i < 0 || j < 0 || i === j) return null;
    if (screenTurnDegrees(from, to) <= TURN_BEAT_MIN_DEG) return null;
    const steps = (j - i + 4) % 4;
    // Clockwise (+1) or anticlockwise (-1); a reversal swings to `side`.
    const dir = steps === 1 ? 1 : steps === 3 ? -1 : (side < 0 ? -1 : 1);
    const heel = dir * TURN_HEEL_DEG;
    const swing = steps === 2 ? TURN_ORDER[(i + dir + 4) % 4] : to;
    return [
        Object.freeze({ heading: from, heel }),
        Object.freeze({ heading: swing, heel }),
    ];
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
        this.harborCrates = new Map();
        this.storageTransfers = new Map();
        this._lastDockLayoutByShipId = new Map();
        // Phase 3 — per-ship render motion (eased offsets, heading, launch)
        // and the slot each inbound or returning ship will moor in.
        this._motion = new Map();
        this._dockTargets = new Map();
        this._motionPrimed = false;
        this._previousDockPositions = new Map();
        this._shipRenderPose = new Map();
        this._markerFades = new Map();
        // 3.6 — hover lore: per-frame ship positions for hit testing + hovered ship id.
        this.hoveredShipId = null;
        this._shipHitEntries = [];
        this.motionScale = 1;
        this.frame = 0;
        // #3 — active atmosphere grade; anchorage glows lerp toward worldTint.
        this._grade = null;
        // 6.5 — first sighting of each repo's failure bracket: { firstSeen, fresh }.
        this._failureBrackets = new Map();
        // Spec 04 §3.3 — latest verified `checks` outcome per PR cutter +
        // one-shot Lighthouse keeper lamp flash hook for `pass`.
        this._checksByShipId = new Map();
        this._seenChecksIds = new Set();
        this._checksSnapshotAt = null;
        this._pendingChecksPassFlash = false;
        // Phase 3.4 — Maiden Voyage: the repos whose first push landed
        // (persisted once loaded, like ChronicleMonuments' christenings), the
        // batches whose card carries the title, and the batches decided.
        this._metaStore = null;
        this._maidenVoyageRepos = new Set();
        this._maidenVoyageBatches = new Set();
        this._maidenVoyageDecided = new Set();
        this._maidenVoyagesLoaded = false;
        this._maidenVoyagesLoad = null;
        this._maidenVoyageGeneration = 0;
        // First deploy only: the profile keys of the repos already known
        // when the never-written history loaded (_seedMaidenVoyagesFromKnownRepos).
        this._maidenVoyageSeedKeys = null;
        // Phase 3.3 — orphan checks per repo on its jetty slip, and the
        // checks version a pinned fleet card refreshes on.
        this._jettyChecks = new Map();
        this._checksVersion = 0;
        // #18 — repos seen at least once, so a brand-new repo's first anchorage
        // can fire a one-time christening (`homeWaters` banner) and skip it
        // thereafter. Compact staggered queue caps simultaneous "Home Waters"
        // banners at MAX_SIMULTANEOUS_CHRISTENINGS so multi-repo loads never
        // stack 5-6 deep. ("Maiden Voyage" is a repo's first landed push,
        // folded into its summary card's title: _maidenVoyages.)
        this._repoFirstSeen = new Map();
        this._christeningQueue = [];
        this._activeChristenings = [];
        this._lastChristeningEmitAt = -Infinity;
        this._activeBannerProbe = null;
        this._colorOwner = Symbol('harbor');
        this._activeRepoAnchorages = new Map();
        this._activeProjectsKey = '';
        this._lastEventsVersion = '';
        this._nextMaintenanceAt = 0;
        this._stateVersion = 0;
        this._stateReductions = 0;
        this._unchangedReconciliations = 0;
        this._eventSourceSnapshot = null;
        this._sourceNormalizations = 0;
        this._sourceCacheHits = 0;
        this._advanceCalls = 0;
        this._reconcileCalls = 0;
        this._lastRawEventCount = 0;
        this._lastNormalizedEventCount = 0;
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
        // Non-reducer clocks a skipped reduction still honours: a clearing
        // departure releasing its held berth (dock targets) and a fleet
        // crossing the untethered threshold (render window).
        this._nextDockTargetsAt = Infinity;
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
        this._plateFrame = -1;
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
        // 8.2 — release sloops by crown key (see launchReleaseSail).
        this._releaseSails = new Map();
        // Phase 1.5 — per push batch: its frozen slip origin, first sighting
        // and cast-off cue gate (one beat and one card per batch).
        this._batchMarks = new Map();
        // Phase 1.5 — the quiet offshore farewells: per pushed hull, where
        // its last texel dissolved (`_noteFarewell`).
        this._farewells = new Map();
        // Phase 1.3 — the frame that last pre-built a dissolve mask.
        this._dissolvePrebuildFrame = -1;
        this._enumeratedFrame = -1;
        this._previousDebugHarbor = null;
        this._disposed = false;
        if (harborDebugEnabled()) {
            this._previousDebugHarbor = window.__harbor || null;
            window.__harbor = this;
        }
    }

    _applyReadableTextShadow(ctx) {
        ctx.shadowColor = 'rgba(8, 5, 4, 0.88)';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 1;
        ctx.shadowOffsetY = 1;
    }

    _fillReadableText(ctx, text, x, y, maxWidth) {
        ctx.save();
        this._applyReadableTextShadow(ctx);
        if (maxWidth != null) ctx.fillText(text, x, y, maxWidth);
        else ctx.fillText(text, x, y);
        ctx.restore();
    }

    // Phase 2.4 (Rule 1) — the cargo label's repo mark: a rimmed pixel
    // diamond on the plate's whole-pixel grid (no path, no AA stroke).
    _drawRepoLabelIcon(ctx, x, y, size, profile = null) {
        const r = Math.max(2, Math.round(size / 2));
        ctx.save();
        diamond(ctx, Math.round(x), Math.round(y), r, {
            color: '#fff0b8',
            fill: profile?.accent || '#f6d384',
        });
        ctx.restore();
    }


    // Phase 3.2 — the live water mask (scenery water minus bridge spans):
    // when it differs from the baked one, every fleet is re-laid on it.
    setWaterMask(waterTiles, bridgeTiles = null) {
        if (!setHarborWaterMask(waterTiles, bridgeTiles)) return false;
        this._dockLayout = buildDockLayoutFresh(this.state);
        this._dockLayoutState = this.state;
        this._repoDockSummaryCache = this._repoDockSummaries(this._dockLayout);
        this._observeDockTargets();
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
            // Phase 1.5 — reduced motion plays no farewell.
            this._farewells.clear();
            // Phase 4 fix — a release sloop already under way (or handed to
            // open water) settles at once; one still at its slip stays with
            // its static crown (endReleaseSail clears it).
            for (const [key, sail] of this._releaseSails) {
                if (sail.castOffAt != null || sail.ended) this._releaseSails.delete(key);
            }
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

    // 5.3 — the lamps' own light: a small warm fixture per lit hull (a soft
    // halo on the hull and the water round it, and, as every fixture does,
    // a broken lamp column on the water below it on both backends; 2.9).
    // Budgeted: the fleet leads first, then the largest hulls, at most
    // HARBOR_LAMP_LIGHT_CAP, each far dimmer than a window, so a moored
    // fleet glimmers without outshining the Harbor or the Lighthouse.
    // `core` is the frame's source-energy core.
    lampLightSources(core = 1) {
        if (!this._lampsLit || !(core > 0.02)) return [];
        const lit = this._litLampItems();
        const out = [];
        for (const item of lit) {
            const pose = item.pose;
            const lamp = hullLampPoints(pose)[0] || { x: pose.x, y: pose.y - 10 };
            // The lamp column stands on the water the tide lifted with it.
            const foot = { x: Math.round(pose.x), y: hullWaterlineY(pose) };
            out.push(normalizeLightSource({
                id: `harbor-lamp:${item.id}`,
                kind: 'point',
                role: 'fixture',
                x: lamp.x,
                y: lamp.y,
                ground: foot,
                height: Math.max(2, foot.y - lamp.y),
                color: HARBOR_LAMP_COLOR,
                radius: HARBOR_LAMP_RADIUS,
                intensity: HARBOR_LAMP_INTENSITY * core * pose.alpha * pose.lamps.strength,
            }));
        }
        return out;
    }

    // The lit hulls whose lamps get light and halo, budget-capped: fleet
    // leads first, then the largest hulls (a calm harbor lights them all).
    _litLampItems() {
        const lit = [];
        for (const item of this._hullItems || []) {
            const pose = item.pose;
            if (!pose?.lamps || !(pose.alpha >= 0.5) || this._marksHidden(item)) continue;
            lit.push(item);
        }
        lit.sort((a, b) => (Number(b.fleetLead) - Number(a.fleetLead))
            || (b.pose.strip.frameWidth - a.pose.strip.frameWidth)
            || String(a.id).localeCompare(String(b.id)));
        if (lit.length > HARBOR_LAMP_LIGHT_CAP) lit.length = HARBOR_LAMP_LIGHT_CAP;
        return lit;
    }

    // 5.3 — the lamp glow both backends draw on the ungraded overlay:
    // - every lit lamp's core as a 2x2-texel lamp at z >= 2 (a single texel
    //   reads as a speck there);
    // - for the budgeted hulls (HARBOR_LAMP_LIGHT_CAP, leads first), a small
    //   halo of Bayer-dithered lamp texels round each lamp (half the texels
    //   within 3, a quarter within 5: glow in the pixel grid, never a wash);
    // - under each of those hulls, the lamp's reflection: 2-4 broken warm
    //   runs on the water below its waterline, shimmering on the 4 Hz water
    //   step (the lamp columns' tick; held under reduced motion).
    // A hull the Harbor hides shows none; a dissolving hull carries no lamps.
    drawLampGlow(ctx, zoom = 1, core = 1) {
        if (!this._lampsLit || !(core > 0.02)) return;
        const haloed = this._litLampItems();
        const showCores = (zoom || 1) >= 2;
        const tick = this.motionScale > 0 ? Math.floor(this.frame * 16 / LAMP_SHIMMER_STEP_MS) : 0;
        ctx.save();
        for (const item of this._hullItems || []) {
            const pose = item.pose;
            if (!pose?.lamps || !(pose.alpha > 0.02)) continue;
            const halo = haloed.includes(item);
            if (!halo && (!showCores || this._marksHidden(item))) continue;
            const points = hullLampPoints(pose);
            if (!points.length) continue;
            const alpha = Math.min(1, pose.alpha * core);
            if (halo) {
                for (const point of points) this._drawLampHalo(ctx, Math.floor(point.x), Math.floor(point.y), alpha);
                this._drawLampReflection(ctx, pose, points[0], alpha, tick, item.id);
            }
            if (showCores) {
                ctx.globalAlpha = alpha;
                ctx.fillStyle = HARBOR_LAMP_COLOR;
                for (const point of points) ctx.fillRect(Math.floor(point.x), Math.floor(point.y) - 1, 2, 2);
            }
        }
        ctx.restore();
    }

    _drawLampHalo(ctx, cx, cy, alpha) {
        ctx.globalAlpha = 0.7 * alpha;
        ctx.fillStyle = HARBOR_LAMP_COLOR;
        drawHaloTexels(ctx, cx, cy, HARBOR_LAMP_HALO[0], HARBOR_LAMP_HALO[1], HARBOR_LAMP_COLOR);
    }

    _drawLampReflection(ctx, pose, lamp, alpha, tick, id) {
        // W6.3 — the shimmer lies on the water the tide lifted with the hull
        // (hullWaterlineY), so it never parts from the hull at L ≠ 0.
        const water = hullWaterlineY(pose);
        const waterline = water + 2;
        const reach = Math.max(3, Math.min(14, Math.round(water - lamp.y) >> 1));
        const seed = stableHash(`${id}:lamp-shimmer`);
        const x = Math.floor(lamp.x);
        ctx.fillStyle = HARBOR_LAMP_COLOR;
        const runs = 2 + ((seed + tick) % 3);
        for (let i = 0; i < runs; i++) {
            const t = (i + 0.5) / runs;
            const y = waterline + Math.round(t * reach);
            const wobble = ((seed >> (i * 3)) + tick * (i + 1)) % 3 - 1;
            const width = Math.max(1, 3 - i);
            ctx.globalAlpha = alpha * (0.62 - 0.4 * t);
            ctx.fillRect(x + wobble - (width >> 1), y, width, 1);
        }
    }

    // Canvas (and hybrid PostFx) path: lit lamps as emitter cuts on the
    // ungraded overlay, and on the bloom source when there is one. `core` is
    // the frame's source-energy core (EmitterCuts). A hull the Harbor hides
    // takes its lamps with it.
    drawLampCuts(ctx, core = 1, bloomCtx = null) {
        if (!this._lampsLit) return;
        for (const item of this._hullItems || []) {
            const pose = item.pose;
            if (!pose?.lamps || this._marksHidden(item)) continue;
            const alpha = pose.alpha * core;
            drawHullLamps(ctx, pose, alpha);
            if (bloomCtx) drawHullLamps(bloomCtx, pose, alpha);
        }
    }

    update(agents, dt = 16, now = Date.now()) {
        if (this._disposed) return;
        this.advance(dt);
        this.reconcile(agents, now);
    }

    advance(dt = 16) {
        if (this._disposed) return;
        this._advanceCalls++;
        this.frame += (dt / 16) * this.motionScale;
        if (this._christeningQueue.length > 0) {
            this._flushChristeningQueue(Date.now());
        }
    }

    reconcile(agents, now = Date.now(), { force = false, incremental = false, repositorySources } = {}) {
        if (this._disposed) return this;
        this._reconcileCalls++;
        // Standalone scans supply cargo and checks. Only live agents claim
        // a home anchorage or handle a crate on the quay.
        const sources = gitEventSources(agents, repositorySources);
        const sourceSnapshot = harborEventSourceSnapshot(sources);
        const sourceChanged = !harborEventSourcesEqual(this._eventSourceSnapshot, sourceSnapshot);
        let events = [];
        let eventsVersion = this._lastEventsVersion;
        if (sourceChanged || force) {
            const stats = {};
            events = collectHarborGitEvents(sources, {
                maxLabelChars: MAX_LABEL_CHARS,
                ellipsis: '…',
            }, stats);
            eventsVersion = harborEventsVersion(events);
            if (sourceChanged) this._eventSourceSnapshot = sourceSnapshot;
            this._sourceNormalizations++;
            this._lastRawEventCount = stats.rawCount || 0;
            this._lastNormalizedEventCount = stats.normalizedCount || 0;
        } else {
            this._sourceCacheHits++;
        }
        const eventsChanged = sourceChanged && eventsVersion !== this._lastEventsVersion;
        // Home Waters: live-agent repos claim coastal anchorages through the
        // reducer, so a change in the live set is a reduction trigger too.
        this._observeRepoAnchorages(agents, now);
        const activeProjects = [...this._activeRepoAnchorages.values()].map(entry => entry.project);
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
                liveShipTile: (ship, at) => this._liveReturnTile(ship, at),
            });
            this._lastEventsVersion = eventsVersion;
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
            this._observeStorageTransfers(this._dockLayout, now);
            this._observeDockTargets(now);
            this._refreshRenderWindow(now);
        } else {
            this._unchangedReconciliations++;
            // The state stands, but the clocks the observers read run on.
            if (now >= this._nextDockTargetsAt) this._observeDockTargets(now);
            if (this.storageTransfers.size) this._pruneStorageTransfers(now);
            if (now >= this._untetheredDueAt) this._refreshRenderWindow(now);
        }
        this._observeHarborCrates(agents, sourceChanged || force ? events : [], now);
        if (sourceChanged || force) {
            this._observeChecksEvents(sources, now);
        } else if (this._checksByShipId.size > 0 || this._jettyChecks.size > 0) {
            this._pruneChecksState(now);
        }
        this._repoAnchorageDrawableCache = this._repoAnchorageDrawables(this._repoDockSummaryCache, now);
        this._observeMaidenVoyages();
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
        this._observeDockTargets(now);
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
            sourceNormalizations: this._sourceNormalizations,
            sourceCacheHits: this._sourceCacheHits,
            animationAdvances: this._advanceCalls,
            semanticReconciliations: this._reconcileCalls,
            rawEventCount: this._lastRawEventCount,
            normalizedEventCount: this._lastNormalizedEventCount,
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
            activeRepoAnchorages: this._activeRepoAnchorages?.size || 0,
            repoFirstSeen: this._repoFirstSeen.size,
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
        this._activeBannerProbe = null;
        this._grade = null;
        this.sprites = null;
        shieldStamps.clear();
        monogramStamps.clear();
        badgeStamps.clear();
        pennantStamps.clear();
        lampStamps.clear();
        mooringStamps.clear();
    }

    _clearTraffic() {
        setHarborRepos(this._colorOwner, []);
        this.state = cloneState();
        this._pendingRepoSummaries = [];
        this._lastEventsVersion = '';
        this._nextMaintenanceAt = 0;
        this._peakWindow = null;
        this.frame = 0;
        this._motion.clear();
        this._motionPrimed = false;
        this._dockTargets.clear();
        this._previousDockPositions.clear();
        this._markerFades.clear();
        this._fleetAnchorLast = null;
        this._batchMarks.clear();
        this._farewells.clear();
        // Keep the Chronicle's persistent repo history, clear the replay's batches.
        this._maidenVoyageBatches.clear();
        this._maidenVoyageDecided.clear();
        this.harborCrates.clear();
        this.storageTransfers.clear();
        this._releaseSails.clear();
        this._lastDockLayoutByShipId.clear();
        this._shipHitEntries = [];
        this.hoveredShipId = null;
        this._activeRepoAnchorages.clear();
        this._activeProjectsKey = '';
        this._repoFirstSeen.clear();
        this._christeningQueue.length = 0;
        this._activeChristenings.length = 0;
        this._lastChristeningEmitAt = -Infinity;
        this._eventSourceSnapshot = null;
        this._lastRawEventCount = 0;
        this._lastNormalizedEventCount = 0;
        this._hasTimedLifecycle = false;
        this._nextTransitionAt = -Infinity;
        this._transitionState = null;
        this._transitionShape = '';
        this._nextDockTargetsAt = Infinity;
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
        this._dissolvePrebuildFrame = -1;
        this._plateFrame = -1;
        this._departingBuffer.length = 0;
        this._convoyGroups.clear();
        this._enumeratedFrame = -1;
        this._failureBrackets.clear();
        this._checksByShipId.clear();
        this._jettyChecks.clear();
        this._bumpChecksVersion();
        this._seenChecksIds.clear();
        this._checksSnapshotAt = null;
        this._pendingChecksPassFlash = false;
        releaseSuccessGrammar(this);
    }

    /**
     * Track which repos are currently "home" — those with a live agent. The
     * set is merged with docked-ship repos at draw time so a repo that just
     * shipped a commit keeps its anchorage even after its agent departs.
     */
    _observeRepoAnchorages(agents, now = Date.now()) {
        const active = this._activeRepoAnchorages;
        const seen = new Set();
        for (const agent of agents || []) {
            const project = agent?.repoRoot || agent?.projectPath || agent?.project;
            if (!project || seen.has(project)) continue;
            seen.add(project);
            const profile = repoProfile(project);
            if (!profile?.key) continue;
            active.set(profile.key, { project, lastActive: now });
        }
        for (const [key, entry] of active) {
            if (now - (entry.lastActive || 0) > REPO_ANCHORAGE_ACTIVE_MS) active.delete(key);
        }
    }

    getPendingRepoSummaries() {
        return this._pendingRepoSummaries || [];
    }

    // The standing failed pushes: ONE freshness window (PUSH_SUMMARY_WINDOW_MS,
    // VillageDirector's 25 s) from when each push failed, applied alike to
    // its batch, a docked hull it left behind and a cargo-less push record;
    // each push counts once whichever of them names it, and a historical
    // replay (no failure clock) never stands.
    getFailedPushState(now = Date.now()) {
        const repos = new Map();
        const counted = new Set();
        let latest = null;
        const fresh = (at) => Number.isFinite(at) && at > 0 && now - at <= PUSH_SUMMARY_WINDOW_MS;
        const record = ({ pushId, project, branch, eventTime, failedAt, id, targetRef = '', label = '' }) => {
            if (!pushId || counted.has(pushId) || !fresh(failedAt)) return;
            counted.add(pushId);
            const profile = trafficProfile(project, branch);
            const current = repos.get(profile.key) || {
                project,
                branch: branch || '',
                repoName: trafficLabel(project, branch),
                shortName: profile.shortName,
                profile,
                failedPushes: 0,
                latestEventTime: 0,
            };
            current.failedPushes += 1;
            current.latestEventTime = Math.max(current.latestEventTime, eventTime || 0);
            repos.set(profile.key, current);
            if (!latest || (eventTime || 0) > (latest.eventTime || 0)) {
                latest = {
                    id,
                    project,
                    branch: branch || '',
                    repoName: current.repoName,
                    shortName: current.shortName,
                    targetRef,
                    label,
                    eventTime: eventTime || 0,
                };
            }
        };
        for (const batch of this.state.batches.values()) {
            // A historical replay is never a standing failure (Phase 0.2).
            if ((batch.status || 'unknown') !== 'failed' || batch.replayed) continue;
            record({
                pushId: String(batch.id || '').replace(/^push-batch:/, ''),
                project: batch.project,
                branch: batch.branch,
                eventTime: batch.eventTime || batch.startedAt || 0,
                failedAt: Number(batch.failedAt) || this._batchClockStart(batch, now),
                id: batch.id,
                targetRef: batch.targetRef || '',
                label: batch.label || '',
            });
        }
        for (const ship of this.state.ships.values()) {
            if (ship.status !== 'docked' || ship.pushStatus !== 'failed') continue;
            record({
                pushId: ship.pushEventId || `ship:${ship.id}`,
                project: ship.project,
                branch: ship.branch,
                eventTime: Math.max(ship.eventTime || 0, ship.failedAt || 0),
                failedAt: Number(ship.failedAt),
                id: ship.pushEventId || ship.id,
                label: ship.label || '',
            });
        }
        for (const push of this.state.pushEvents.values()) {
            if ((push.status || 'unknown') !== 'failed' || !push.project) continue;
            record({
                pushId: push.id,
                project: push.project,
                branch: push.branch,
                eventTime: push.eventTime || 0,
                failedAt: Number(push.failedAt),
                id: push.id,
            });
        }
        const list = [...repos.values()]
            .sort((a, b) => (b.latestEventTime - a.latestEventTime) || a.repoName.localeCompare(b.repoName));
        return {
            hasFailedPush: list.length > 0,
            status: list.length > 0 ? 'failed' : 'ok',
            accent: PUSH_STATUS_STYLE.failed.accent,
            glow: PUSH_STATUS_STYLE.failed.glow,
            intensity: Math.min(1, list.reduce((sum, repo) => sum + repo.failedPushes, 0) / 4),
            latest,
            repos: list,
        };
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

    _observeStorageTransfers(dockLayout, now = Date.now()) {
        const next = new Map();
        for (const [id, meta] of dockLayout?.byShipId?.entries?.() || []) {
            next.set(id, {
                x: meta.x,
                y: meta.y,
                tileX: meta.tileX,
                tileY: meta.tileY,
                waitingZone: meta.waitingZone || 'harbor',
            });
        }

        if (this.motionScale <= 0) {
            this.storageTransfers.clear();
            this._lastDockLayoutByShipId = next;
            return;
        }

        // Where each docked ship lay in the layout before this one (a pack
        // member: its lead's mooring), for unpack glides.
        this._previousDockPositions = this._lastDockLayoutByShipId;
        if (!this._lastDockLayoutByShipId.size) {
            this._lastDockLayoutByShipId = next;
            return;
        }

        let transferIndex = 0;
        for (const [id, current] of next) {
            const previous = this._lastDockLayoutByShipId.get(id);
            if (!previous) continue;
            const ship = this.state.ships.get(id);
            if (!ship || ship.status !== 'docked') continue;
            const enteringStorage = !isCommitLagoonZone(previous.waitingZone)
                && isCommitLagoonZone(current.waitingZone);
            if (!enteringStorage || this.storageTransfers.has(id)) continue;

            const fromTile = {
                tileX: Number(previous.tileX),
                tileY: Number(previous.tileY),
            };
            const toTile = {
                tileX: Number(current.tileX),
                tileY: Number(current.tileY),
            };
            // Lane-graph passage at about a tile a second (P-D7).
            const route = sailPath(composeStorageTransferTiles(fromTile, toTile));
            this.storageTransfers.set(id, {
                id,
                startedAt: now + transferIndex * STORAGE_TRANSFER_STAGGER_MS,
                duration: clamp(route.length * 1000, STORAGE_TRANSFER_MS, STORAGE_TRANSFER_MAX_MS),
                routeMetadata: routeGraphMetadata('storage.lagoon-transfer'),
                route,
                fromZone: previous.waitingZone || 'harbor',
                toZone: current.waitingZone || 'commit-lagoon',
            });
            transferIndex += 1;
        }

        for (const id of this.storageTransfers.keys()) {
            const current = next.get(id);
            if (!current || !isCommitLagoonZone(current.waitingZone)) this.storageTransfers.delete(id);
        }
        this._pruneStorageTransfers(now);

        this._lastDockLayoutByShipId = next;
    }

    // A transfer whose passage (plus a short settle) is over ends; run on
    // every reconcile, a skipped reduction included.
    _pruneStorageTransfers(now = Date.now()) {
        for (const [id, transfer] of this.storageTransfers) {
            if (now - (transfer.startedAt || now) > (transfer.duration || STORAGE_TRANSFER_MS) + 250) {
                this.storageTransfers.delete(id);
            }
        }
    }

    // P-D1 — the moorings as they will be: the dock layout with every
    // inbound pull and every returning rejected or cancelled ship already
    // docked (with the push status it redocks with), and a ship that has
    // just cast off still holding its place until it has cleared the fleet.
    // Returning ships sail to their slot in it, and docked ships hold their
    // slot in it, so a sortie never shuffles the fleet twice. Rebuilt per
    // state; empty when nothing is out.
    _observeDockTargets(now = Date.now()) {
        this._dockTargets.clear();
        // A clearing departure holds its slot until its own cast-off ends
        // plus HARBOR_FLEET_HOLD_MS (harborBerthReleaseAt: no cast-off for a
        // hull turned out of a return), as buildProjectedDockTargets reads
        // it: the next such release re-runs this even between reductions.
        let nextRelease = Infinity;
        for (const ship of this.state.ships.values()) {
            if (ship.status !== 'departing') continue;
            const releaseAt = harborBerthReleaseAt(ship);
            if (releaseAt > now && releaseAt < nextRelease) nextRelease = releaseAt;
        }
        this._nextDockTargetsAt = nextRelease;
        const targets = buildProjectedDockTargets(this.state, now);
        if (targets) {
            const entries = targets instanceof Map
                ? targets
                : targets.byShipId instanceof Map ? targets.byShipId : Object.entries(targets);
            for (const [id, meta] of entries) {
                const tileX = Number(meta?.tileX);
                const tileY = Number(meta?.tileY);
                if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
                const world = Number.isFinite(meta.x) && Number.isFinite(meta.y) ? meta : toWorld(tileX, tileY);
                this._dockTargets.set(id, { tileX, tileY, x: world.x, y: world.y });
            }
        }
        // An arrival whose mooring the reducer already resolved sails to
        // exactly that tile (its duration was planned on that route).
        for (const [id, ship] of this.state.ships) {
            if (ship.status !== 'arriving') continue;
            const tileX = Number(ship.arrivingToTile?.tileX);
            const tileY = Number(ship.arrivingToTile?.tileY);
            if (!Number.isFinite(tileX) || !Number.isFinite(tileY)) continue;
            const world = toWorld(tileX, tileY);
            this._dockTargets.set(id, { tileX, tileY, x: world.x, y: world.y });
        }
    }

    // Phase 3.1 — the render position: the drawable's target (its layout
    // slot or route sample) plus an offset that springs to zero, so any jump
    // in the target (a relayout, a redock, a sortie from a slot the layout
    // has since moved) is a glide, never a teleport. Also the hull's heading
    // (3.5: the route tangent under way, the glide while moored, bow into
    // the wind at rest), 3.7's slipway launch and swing at anchor.
    _settleShipMotion(payload, now) {
        const id = payload.id;
        if (!id || payload.releaseSail) return;
        const tx = payload.x;
        const ty = payload.y;
        const moored = (payload.status === 'docked' || payload.status === 'anchored' || payload.status === 'scuttling') && !payload.storageTransfer;
        let m = this._motion.get(id);
        if (!m) {
            m = { x: tx, y: ty, tx, ty, ox: 0, oy: 0, ovx: 0, ovy: 0, vx: 0, vy: 0, at: now, heading: null, stillSince: now, launchAt: 0, phases: shipHashPhases(id), shipClassCache: null };
            this._motion.set(id, m);
            const recent = (time) => Number.isFinite(Number(time)) && now - Number(time) < LAUNCH_WINDOW_MS;
            if (this._motionPrimed && moored && payload.status === 'docked' && this.motionScale > 0
                && recent(payload.createdAt) && recent(payload.eventTime)) this._launchShip(m, payload, now);
            else if (this._motionPrimed && moored && this.motionScale > 0) this._unpackShip(m, payload, now);
        } else {
            const dt = (now - m.at) / 1000;
            if (dt > MOTION_RESYNC_S || this.motionScale <= 0) {
                m.ox = 0;
                m.oy = 0;
                m.ovx = 0;
                m.ovy = 0;
                m.relocation = null;
            } else if (dt > 0) {
                const goal = toTile(tx, ty);
                if (moored && (m.relocation
                    ? Math.hypot(goal.tileX - m.relocation.goal.tileX, goal.tileY - m.relocation.goal.tileY) > 0.05
                    : Math.hypot(tx - m.tx, ty - m.ty) > RELOCATE_TILES * HARBOR_GROUND_PX_PER_TILE * 0.8
                        && tileDistance(toTile(m.x, m.y), goal) > RELOCATE_TILES)) {
                    // P-D2 — the slot moved across the water: sail there.
                    const path = sailPath(composeWaterPath(toTile(m.x, m.y), goal));
                    m.relocation = { path, goal, startedAt: now, duration: clamp(path.length / RELOCATE_TILES_PER_S * 1000, 1500, 30000) };
                    m.ox = 0;
                    m.oy = 0;
                    m.ovx = 0;
                    m.ovy = 0;
                } else if (!moored) {
                    m.relocation = null;
                }
                if (!m.relocation && Math.hypot(tx - m.tx, ty - m.ty) > Math.max(MOTION_JUMP_PX, MOTION_JUMP_SPEED * dt)) {
                    m.ox = m.x - tx;
                    m.oy = m.y - ty;
                    if (Math.hypot(m.ox, m.oy) > MOTION_SNAP_PX) {
                        m.ox = 0;
                        m.oy = 0;
                        m.ovx = 0;
                        m.ovy = 0;
                    }
                }
                springOffset(m, dt);
            }
        }
        // Leaving the mooring, the swing at anchor eases out with the offset.
        if (!moored && m.swingX !== undefined) {
            m.ox += m.swingX;
            m.oy += m.swingY;
            m.swingX = undefined;
            m.swingY = undefined;
        }
        let x = tx + m.ox;
        let y = ty + m.oy;
        let relocating = false;
        if (m.relocation) {
            const r = m.relocation;
            const progress = clamp((now - r.startedAt) / r.duration, 0, 1);
            if (progress >= 1) {
                m.relocation = null;
            } else {
                const distance = easedDeparture(progress) * r.path.length;
                const pos = sampleSailPath(r.path, distance);
                const tail = sailTail(r.path, distance, pos);
                x = pos.x;
                y = pos.y;
                payload.tailX = tail.x;
                payload.tailY = tail.y;
                relocating = true;
            }
        }
        const dt = (now - m.at) / 1000;
        if (dt > 0 && dt <= MOTION_RESYNC_S) {
            const k = 1 - Math.exp(-dt / HEADING_SMOOTH_S);
            m.vx += ((x - m.x) / dt - m.vx) * k;
            m.vy += ((y - m.y) / dt - m.vy) * k;
        } else if (dt > MOTION_RESYNC_S) {
            m.vx = 0;
            m.vy = 0;
        }
        m.x = x;
        m.y = y;
        m.tx = tx;
        m.ty = ty;
        m.at = now;

        const speed = Math.hypot(m.vx, m.vy);
        m.status = payload.status;
        if (moored) {
            m.sortieFrom = undefined;
            m.turn = null;
            m.turnLeg = 'rest';
        }
        payload.turnHeel = 0;
        if (!moored || relocating) {
            const hx = (relocating ? x : tx) - (Number.isFinite(payload.tailX) ? payload.tailX : tx);
            const hy = (relocating ? y : ty) - (Number.isFinite(payload.tailY) ? payload.tailY : ty);
            if (Math.hypot(hx, hy) > 0.5) {
                const desired = hullHeadingDirection(hx, hy, m.turn?.to || m.heading);
                m.heading = this._stepTurnBeat(m, desired, payload, now);
            }
            m.stillSince = now;
        } else if (speed > MOORED_HEADING_SPEED) {
            m.heading = hullHeadingDirection(m.vx, m.vy, m.heading);
            m.stillSince = now;
        } else {
            // Bow into the wind, or bow in to the quay at a pier berth.
            const windHeading = payload.moorHeading || (currentPennantWind() >= 0 ? 'sw' : 'se');
            const settle = (m.phases || shipHashPhases(id)).weathervaneMs;
            if (!m.heading || (m.heading !== windHeading && now - m.stillSince > settle)) m.heading = windHeading;
        }

        payload.x = x;
        payload.y = y;
        if (!relocating && Number.isFinite(payload.tailX)) payload.tailX += m.ox;
        if (!relocating && Number.isFinite(payload.tailY)) payload.tailY += m.oy;
        payload.relocating = relocating;
        payload.heading = m.heading;
        m.payload = payload;
        payload.launchAlpha = m.launchAt ? clamp((now - m.launchAt) / LAUNCH_FADE_MS, 0, 1) : 1;
        if (moored && !relocating && this.motionScale > 0) {
            const t = this.frame * 16 / 1000;
            const { swingHash: hash, swingPhase: phase } = m.phases || shipHashPhases(id);
            m.swingX = Math.sin(t * Math.PI * 2 / (9 + (hash % 5)) + phase) * SWING_X_PX;
            m.swingY = Math.sin(t * Math.PI * 2 / (12 + (hash % 7)) + phase * 1.7) * SWING_Y_PX;
            payload.x += m.swingX;
            payload.y += m.swingY;
        }
    }

    // Phase 2.4 — the heading a hull shows while it swings onto `desired`:
    // a turn starts only where a sortie changes leg (_turnLeg) — a hull
    // casting off from rest, a boomerang or cancel run leaving rest or
    // coming about at its apex — and must swing more than
    // TURN_BEAT_MIN_DEG; its TURN_BEATS held beats (headingTurnBeats) show
    // in turn for TURN_BEAT_MS each, then the new heading. A bend of the
    // route within a leg (out or home) takes its new view at once. A new
    // target mid turn starts over from the view shown. Reduced motion skips
    // the beats.
    _stepTurnBeat(m, desired, payload, now) {
        const leg = this._turnLeg(payload);
        const legChanged = leg !== null && m.turnLeg !== leg;
        m.turnLeg = leg;
        if (!(this.motionScale > 0)) {
            m.turn = null;
            return desired;
        }
        const turn = m.turn;
        let retarget = false;
        if (turn) {
            if (turn.to === desired) {
                const beat = Math.floor((now - turn.startedAt) / TURN_BEAT_MS);
                if (beat >= 0 && beat < turn.beats.length) {
                    payload.turnHeel = turn.beats[beat].heel;
                    return turn.beats[beat].heading;
                }
                m.turn = null;
                return desired;
            }
            m.turn = null;
            retarget = true;
        }
        const from = m.heading;
        if (!from || from === desired || !(legChanged || retarget) || !this._turnBeatEligible(payload)) return desired;
        const side = (m.phases || shipHashPhases(payload.id || '')).turnSide;
        const beats = headingTurnBeats(from, desired, side);
        if (!beats) return desired;
        m.turn = { from, to: desired, beats, startedAt: now };
        payload.turnHeel = beats[0].heel;
        return beats[0].heading;
    }

    // The sortie leg a turn may start on: 'out' (a departure, a boomerang
    // or cancel run outbound) and 'in' (the run home after its apex: the
    // boomerang's `boomerangOutbound` flips, a cancel passes half its
    // clock); null for every other status. A change of leg (from 'rest' at
    // the mooring, or 'out' to 'in' at the apex) is the only moment a turn
    // may start.
    _turnLeg(payload = {}) {
        if (payload.status === 'departing') return 'out';
        if (payload.status === 'rejecting') return payload.boomerangOutbound === false ? 'in' : 'out';
        if (payload.status === 'cancelling') return Number(payload.cancelPhaseProgress) >= 0.5 ? 'in' : 'out';
        return null;
    }

    // Which sorties swing on held beats: a departure casting off from rest
    // (a hull turned out of its return is already under way), and the
    // boomerang and cancel runs, out from rest and about at the apex.
    _turnBeatEligible(payload = {}) {
        if (payload.status === 'departing') return payload.castingOff === true;
        return payload.status === 'rejecting' || payload.status === 'cancelling';
    }

    // P-D9 — a sortie (departure, boomerang, cancel) starts from where the
    // hull is drawn, not from the tile the reducer laid it at (its fleet may
    // since have moved, or be holding formation for a returning ship).
    _observeSortieStart(ship) {
        const m = this._motion.get(ship.id);
        if (!m) return;
        // #3 — a publication that supersedes a return turns the hull back
        // out to sea from where it is drawn, on a fresh course.
        if (ship.status === 'departing' && (m.status === 'rejecting' || m.status === 'cancelling')) {
            // The reducer bound the live start once (planned from it, sealed
            // from it): draw from the very same tile.
            if (ship.turnedFromReturn && Number.isFinite(Number(ship.sortieFrom?.tileX)) && Number.isFinite(Number(ship.sortieFrom?.tileY))) {
                m.sortieFrom = { tileX: Number(ship.sortieFrom.tileX), tileY: Number(ship.sortieFrom.tileY) };
                return;
            }
            const drawn = toTile(m.x, m.y);
            m.sortieFrom = harborWaterField().nearestClear({ tileX: Math.round(drawn.tileX * 100) / 100, tileY: Math.round(drawn.tileY * 100) / 100 }, 0.3);
            return;
        }
        if (m.sortieFrom !== undefined) return;
        const sortie = ship.status === 'departing' || ship.status === 'rejecting' || ship.status === 'cancelling';
        if (!sortie) return;
        if (m.status !== 'docked' && m.status !== 'anchored') {
            m.sortieFrom = null;
            return;
        }
        const drawn = toTile(m.x, m.y);
        m.sortieFrom = harborWaterField().nearestClear({ tileX: Math.round(drawn.tileX * 100) / 100, tileY: Math.round(drawn.tileY * 100) / 100 }, 0.3);
    }

    // Where a hull sailing home from a rejected or cancelled push is drawn
    // (its last settled frame), for the reducer to bind a live turn's start;
    // null when it has not been drawn lately (the reducer then samples its
    // return voyage).
    _liveReturnTile(ship, now = Date.now()) {
        const m = this._motion?.get(ship?.id);
        if (!m || (m.status !== 'rejecting' && m.status !== 'cancelling')) return null;
        if (!(Math.abs(now - (m.at || 0)) <= MOTION_RESYNC_S * 1000)) return null;
        return toTile(m.x, m.y);
    }

    // Phase 3.1 — pack consolidation: a moored hull folded into a titan
    // pack (still docked, no longer drawn) glides into its pack lead and
    // fades over PACK_GHOST_MS instead of vanishing.
    _observePackGhosts(visible, now) {
        const layout = this._dockLayout;
        for (const [id, m] of this._motion) {
            if (m.at >= now) {
                m.ghost = null;
                continue;
            }
            if (!m.ghost) {
                if (!m.payload || m.status !== 'docked') continue;
                const ship = this.state.ships.get(id);
                const leadId = layout?.byShipId?.get(id)?.visualLeadId;
                if (!ship || ship.status !== 'docked' || !leadId || leadId === id || this.motionScale <= 0) continue;
                // Into a lead close by (bow toward it); one across the water
                // fades where it lay.
                const lead = this._motion.get(leadId) || layout.byShipId.get(leadId);
                const near = lead && Math.hypot(lead.x - m.x, lead.y - m.y) < PACK_GHOST_REACH_PX
                    && harborWaterField().segmentClearance(toTile(m.x, m.y), toTile(lead.x, lead.y)) > 0.25;
                const payload = { ...m.payload };
                if (near && Math.hypot(lead.x - m.x, lead.y - m.y) > 4) payload.heading = hullHeadingDirection(lead.x - m.x, lead.y - m.y, payload.heading);
                m.ghost = { startedAt: now, fromX: m.x, fromY: m.y, toX: near ? lead.x : m.x, toY: near ? lead.y : m.y, payload };
            }
            const t = clamp((now - m.ghost.startedAt) / PACK_GHOST_MS, 0, 1);
            if (t >= 1) continue;
            const { toX, toY } = m.ghost;
            const eased = easedDeparture(t);
            const x = m.ghost.fromX + (toX - m.ghost.fromX) * eased;
            const y = m.ghost.fromY + (toY - m.ghost.fromY) * eased;
            m.at = now - MOTION_FORGET_MS / 2;
            visible.push({
                kind: 'harbor-traffic',
                sortY: y + REPO_DOCK_SHIP_SORT_OFFSET,
                payload: { ...m.ghost.payload, x, y, ghost: true, launchAlpha: 1 - t },
            });
        }
    }

    // Phase 3.1 — a ship stepping out of a titan pack (the hull budget eased)
    // glides out of its old lead's mooring and fades in, never pops.
    _unpackShip(m, payload, now) {
        const from = this._previousDockPositions?.get?.(payload.id);
        if (!from || Math.hypot(from.x - payload.x, from.y - payload.y) < 3) return;
        if (Math.hypot(from.x - payload.x, from.y - payload.y) > PACK_GHOST_REACH_PX * 2) return;
        m.ox = from.x - payload.x;
        m.oy = from.y - payload.y;
        m.x = from.x;
        m.y = from.y;
        m.launchAt = now;
    }

    // The marker fade per repo: toward 1 while it has ships, 0 without, over
    // MARKER_FADE_MS on the render clock (immediate under reduced motion).
    _markerFade(project, present) {
        const key = repoProfile(project).key;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const entry = this._markerFades.get(key) || { value: present ? 1 : 0, at: now };
        const step = this.motionScale > 0 ? (now - entry.at) / MARKER_FADE_MS : 1;
        entry.value = present ? Math.min(1, entry.value + step) : Math.max(0, entry.value - step);
        entry.at = now;
        if (!present && entry.value <= 0) {
            this._markerFades.delete(key);
            return 0;
        }
        this._markerFades.set(key, entry);
        return Math.round(entry.value * 4) / 4;
    }

    _launchShip(m, payload, now) {
        const target = toTile(payload.x, payload.y);
        const slipway = target.tileX < LAGOON_EAST_TILE_X ? LAGOON_SLIPWAY : HARBOR_SLIPWAY;
        const path = sailPath(composeWaterPath(slipway, target));
        const run = Math.min(LAUNCH_RUN_TILES, path.length);
        if (run < 0.3) return;
        const from = sampleSailPath(path, path.length - run);
        m.ox = from.x - payload.x;
        m.oy = from.y - payload.y;
        m.x = from.x;
        m.y = from.y;
        const len = Math.hypot(m.ox, m.oy) || 1;
        m.ovx = -m.ox / len * LAUNCH_SPEED;
        m.ovy = -m.oy / len * LAUNCH_SPEED;
        m.vx = m.ovx;
        m.vy = m.ovy;
        m.launchAt = now;
    }

    _storageTransferPosition(shipId, fallback, now = Date.now()) {
        const transfer = this.storageTransfers.get(shipId);
        if (!transfer || this.motionScale <= 0) return null;
        const duration = Math.max(1, Number(transfer.duration) || STORAGE_TRANSFER_MS);
        const rawProgress = Math.max(0, Math.min(1, (now - (transfer.startedAt || now)) / duration));
        const distance = easedDeparture(rawProgress) * transfer.route.length;
        const pos = sampleSailPath(transfer.route, distance);
        const tail = sailTail(transfer.route, distance, pos);
        if (rawProgress >= 1) {
            this.storageTransfers.delete(shipId);
            return {
                x: fallback.x,
                y: fallback.y,
                tailX: tail.x,
                tailY: tail.y,
                progress: 1,
            };
        }
        return {
            x: pos.x,
            y: pos.y,
            tailX: tail.x,
            tailY: tail.y,
            progress: rawProgress,
        };
    }

    _refreshRenderWindow(now = Date.now()) {
        // Never a layout built for a state since replaced.
        if (this._dockLayoutState !== this.state) this.invalidateStateCache(now);
        const dockLayout = this._dockLayout || buildDockLayoutFresh(this.state);
        const visualPackByShipId = dockLayout.visualPackByShipId || new Map();
        const untetheredProjects = this._computeUntetheredProjects(now);
        this._renderWindowVersion = this._stateVersion;
        this._renderWindowState = this.state;
        this._renderWindowShips = this.state.ships.size;
        const packed = this._packedDockedEntries;
        const active = this._activeRenderShips;
        packed.length = 0;
        active.length = 0;

        // Squads contain every retained docked ship, while the pack map only
        // contains representatives that can produce a drawable. Materialize
        // that sparse join once per semantic state version.
        // U-P6 — one shield per repo fleet: the first visible lane lead of
        // each repo (the default branch's when it has one), wearing a
        // collision-checked monogram. The fleet lead's position also anchors
        // the repo's buoy label (its leading edge, U-P7).
        const fleetLeads = new Map();
        const monogramRepos = new Map();
        for (const squad of dockLayout.squads || []) {
            const visibleSquad = [];
            for (const ship of squad.ships || []) {
                const pack = visualPackByShipId.get(ship.id);
                const meta = pack ? dockLayout.byShipId.get(ship.id) : null;
                if (!pack || !meta) continue;
                visibleSquad.push({ ship, pack, meta, crateKey: repoProfile(ship.project).key, nextMeta: null, drawable: null });
            }
            for (let index = 0; index < visibleSquad.length; index++) {
                const entry = visibleSquad[index];
                entry.nextMeta = visibleSquad[index + 1]?.meta || null;
                const drawable = this._shipDrawable(entry.ship, now);
                if (!drawable) continue;
                const { meta, pack } = entry;
                const payload = drawable.payload;
                payload.x = meta.x;
                payload.y = meta.y;
                payload.repoDockIndex = meta.repoDockIndex;
                payload.repoDockCount = meta.repoDockCount;
                payload.repoTotalDockCount = meta.repoTotalDockCount;
                payload.repoDockVisibleCount = pack.visibleCount || meta.repoDockVisibleCount;
                payload.squadKey = meta.squadKey;
                payload.branchConvoy = meta.branchConvoy || 0;
                payload.squadIndex = meta.squadIndex;
                payload.squadCount = meta.squadCount;
                payload.squadShipIndex = Number.isFinite(Number(pack.visualIndex))
                    ? Number(pack.visualIndex)
                    : meta.squadShipIndex;
                payload.squadShipCount = pack.visibleCount || meta.squadShipCount;
                payload.squadDensity = meta.squadDensity;
                payload.compactCommitLabel = meta.compactCommitLabel || pack.visualPackSize > 1;
                payload.showCommitLabel = pack.visualPackSize > 1 ? false : meta.showCommitLabel;
                payload.waitingZone = meta.waitingZone;
                payload.zoneSquadIndex = meta.zoneSquadIndex;
                payload.anchorageName = meta.anchorageName;
                payload.moorHeading = meta.moorHeading || '';
                payload.anchorageIndex = meta.anchorageIndex;
                payload.formationColumn = meta.column;
                payload.formationRow = meta.row;
                payload.visualPackSize = pack.visualPackSize;
                payload.visualPackStartIndex = pack.visualPackStartIndex;
                payload.visualPackEndIndex = pack.visualPackEndIndex;
                payload.visualPackHiddenCount = pack.visualPackHiddenCount;
                payload.buntingNext = buntingSpan(meta, entry.nextMeta)
                    ? { x: entry.nextMeta.x, y: entry.nextMeta.y }
                    : null;
                payload.untetheredFlag = meta.squadShipIndex === 0
                    && untetheredProjects.has(String(payload.project || 'unknown'));
                // A branch convoy flies no single branch's pennon.
                payload.pennonKind = payload.branchConvoy ? 'feature' : branchPennonKind(payload.branch, payload.worktree);
                payload.laneLead = meta.squadShipIndex === 0 && !payload.prShip && !payload.isInbound;
                payload.repoFleetLead = false;
                if (payload.laneLead) {
                    const lead = fleetLeads.get(entry.crateKey);
                    if (!lead || (lead.payload.pennonKind !== 'default' && payload.pennonKind === 'default')) {
                        fleetLeads.set(entry.crateKey, { payload, meta });
                    }
                    monogramRepos.set(entry.crateKey, { key: entry.crateKey, name: repoDisplayName(payload.project) });
                }
                drawable.sortY = payload.y + REPO_DOCK_SHIP_SORT_OFFSET;
                entry.drawable = drawable;
                packed.push(entry);
            }
        }
        const monograms = assignMonograms([...monogramRepos.values()]);
        this._repoLaneCount.clear();
        for (const entry of packed) {
            const { laneLead, branchConvoy } = entry.drawable.payload;
            if (laneLead) this._repoLaneCount.set(entry.crateKey, (this._repoLaneCount.get(entry.crateKey) || 0) + (branchConvoy || 1));
        }
        for (const [key, { payload }] of fleetLeads) payload.repoLaneCount = this._repoLaneCount.get(key) || 1;
        this._fleetLeadByRepo.clear();
        // z1 — the fleet lead's plate is the repo's whole cargo.
        const repoTotals = new Map();
        for (const row of this._pendingRepoSummaries || []) {
            const key = repoProfile(row.project).key;
            repoTotals.set(key, (repoTotals.get(key) || 0) + (Number(row.pendingCommits) || 0));
        }
        for (const [key, { payload, meta }] of fleetLeads) {
            payload.repoFleetLead = true;
            payload.monogram = monograms.get(key) || '';
            payload.repoTotal = repoTotals.get(key) || 0;
            this._fleetLeadByRepo.set(key, { x: meta.x, y: meta.y, id: payload.id });
        }

        for (const ship of this.state.ships.values()) {
            if (ship.status === 'docked') continue;
            // Pack members sailing behind their titan lead never draw themselves.
            if (ship.visualPackLeadId && ship.visualPackLeadId !== ship.id) continue;
            active.push(ship);
        }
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
        const departing = this._departingBuffer;
        departing.length = 0;
        for (const ship of this._activeRenderShips) {
            this._observeSortieStart(ship);
            const drawable = this._shipDrawable(ship, now);
            if (!drawable) continue;
            this._settleShipMotion(drawable.payload, now);
            drawable.sortY = drawable.payload.y;
            departing.push(drawable);
        }

        const visible = this._drawableBuffer;
        visible.length = 0;
        for (const entry of this._packedDockedEntries) {
            const { drawable, meta, ship } = entry;
            const payload = drawable.payload;
            const held = this._dockTargets.get(ship.id) || meta;
            const pose = this._shipRenderPose.get(ship.id);
            payload.x = held.x;
            payload.y = held.y;
            payload.tailX = pose?.tailX ?? ship.tailX;
            payload.tailY = pose?.tailY ?? ship.tailY;
            payload.storageTransferProgress = null;
            payload.storageTransfer = false;
            const transfer = this._storageTransferPosition(ship.id, meta, now);
            if (transfer) {
                payload.x = transfer.x;
                payload.y = transfer.y;
                payload.tailX = transfer.tailX;
                payload.tailY = transfer.tailY;
                payload.storageTransferProgress = transfer.progress;
                payload.storageTransfer = transfer.progress < 1;
            }
            // A repo's git-status crate stands on the deck or quay beside its
            // fleet (_harborCrateDrawables), never stamped on a hull: on the
            // flotilla art it covered the sails and read out of scale.
            payload.harborCrate = null;
            this._settleShipMotion(payload, now);
            drawable.sortY = payload.y + REPO_DOCK_SHIP_SORT_OFFSET;
            visible.push(drawable);
        }
        this._observePackGhosts(visible, now);
        for (const [id, motion] of this._motion) {
            if (now - motion.at > MOTION_FORGET_MS) this._motion.delete(id);
        }
        for (const id of this._shipRenderPose.keys()) {
            if (!this.state.ships.has(id)) this._shipRenderPose.delete(id);
        }
        if (this._markerFades.size > 64) {
            const fadeNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
            for (const [key, entry] of this._markerFades) {
                if (fadeNow - entry.at > MARKER_FADE_MS * 4 && entry.value <= 0) this._markerFades.delete(key);
            }
        }
        this._motionPrimed = true;

        departing.sort((a, b) => ((a.payload.departStartedAt || 0) - (b.payload.departStartedAt || 0))
            || ((a.payload.departSquadIndex || 0) - (b.payload.departSquadIndex || 0))
            || ((a.payload.eventTime || 0) - (b.payload.eventTime || 0))
            || a.payload.id.localeCompare(b.payload.id));
        const convoyGroups = this._convoyGroups;
        convoyGroups.clear();
        for (const drawable of departing) {
            const convoy = drawable.payload?.convoy;
            if (!convoy?.id || (drawable.payload?.pushStatus || '') !== 'success') continue;
            const list = convoyGroups.get(convoy.id) || [];
            list.push(drawable);
            convoyGroups.set(convoy.id, list);
        }
        for (const list of convoyGroups.values()) {
            if (list.length < RELEASE_CONVOY_MIN_SHIPS) continue;
            list.sort((a, b) => ((Number.isFinite(Number(a.payload.convoy?.index)) ? Number(a.payload.convoy.index) : 0)
                - (Number.isFinite(Number(b.payload.convoy?.index)) ? Number(b.payload.convoy.index) : 0))
                || ((a.payload.departStartedAt || 0) - (b.payload.departStartedAt || 0))
                || a.payload.id.localeCompare(b.payload.id));
            list.forEach((drawable, index) => {
                drawable.payload.convoy = {
                    ...drawable.payload.convoy,
                    visibleCount: list.length,
                    visibleIndex: index,
                };
                if (index === 0) drawable.payload.convoyLeader = true;
                const next = list[index + 1]?.payload;
                if (next) drawable.payload.convoyNext = { x: next.x, y: next.y };
            });
        }
        for (const drawable of departing) {
            visible.push(drawable);
        }
        for (const sail of this._releaseSails.values()) {
            const drawable = this._releaseSailDrawable(sail, now);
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
                if (hullPassRan && this._hullStripFor(ship, this._shipClass(ship))) continue;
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
                const cover = this._buildingMaskTest(item.behindBuildingDrawable || null);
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

    // 3.6 — hover lore: native-tooltip text for a hovered ship (repo + commit subject).
    shipTooltip(ship = {}) {
        const branch = normalizeRepoBranch(ship.branch);
        const repo = `${repoDisplayName(ship.project)}${branch ? ` · ${branch}` : ''}`;
        if (ship.prShip) return `${repo} - ${pullRequestShipLabel(ship)}`;
        const visualPackSize = Number(ship.visualPackSize);
        if (ship.branchConvoy) return `${repoDisplayName(ship.project)} - ${ship.branchConvoy} branches with one pending commit each`;
        if (Number.isFinite(visualPackSize) && visualPackSize > 1) {
            const start = Number.isFinite(Number(ship.visualPackStartIndex))
                ? Number(ship.visualPackStartIndex) + 1
                : 1;
            const end = Number.isFinite(Number(ship.visualPackEndIndex))
                ? Number(ship.visualPackEndIndex) + 1
                : start + visualPackSize - 1;
            return `${repo} - ${Math.round(visualPackSize)} pending commits (${start}-${end})`;
        }
        const subject = cachedCleanCommitSubject(ship.label || '');
        const cargo = subject || `commit ${commitPennantLabel(ship)}`;
        return `${repo} - ${cargo}`;
    }

    // U-P3 — the fleet card's data for `{ project, branch, shipId }`
    // (`branch` null = the whole repo); see HarborFleetCard.
    // Phase 3.3 — with the push batches (the `under-way` card's target and
    // voyage) and the checks a `pr-cutter` card shows (its own, else the
    // repo's orphan jetty result for that PR; see getChecksVersion).
    fleetCardModel(query = {}, { agentName = () => '', now = Date.now() } = {}) {
        // A branch convoy is the repo's hull, not its lead's lane: its card
        // lists every lane.
        if (query?.shipId && this._dockLayout?.byShipId?.get(query.shipId)?.branchConvoy) query = { ...query, branch: null };
        return buildFleetCardModel({
            ships: this.state.ships.values(),
            pushEvents: [...this.state.pushEvents.values()],
            overflow: [...this.state.overflowDockCounts.values()],
            batches: this.state.batches,
        }, query, { agentName, now, checks: ship => this.checksForFleetCard(ship, now) });
    }

    // Phase 3.3 — the query a pinned fleet card should show now. A card
    // pinned to a departing (or exiting) hull follows it until its Bayer
    // dissolve begins (`dissolveStartAt`); from then on, or once the hull
    // retired, it hands off to its repo/branch lane card while that lane
    // still has docked hulls, else it closes (null). Any other query is
    // returned unchanged (the same object).
    fleetCardHandoff(query = {}, now = Date.now()) {
        if (!query?.shipId) return query;
        const ship = this.state.ships.get(query.shipId);
        let leaving = !ship;
        if (ship?.status === 'departing') {
            const timeline = Number.isFinite(Number(ship.departStartedAt)) ? departureTimeline(ship) : null;
            leaving = Boolean(timeline) && now >= Number(timeline.dissolveStartAt);
        } else if (ship?.status === 'exiting') {
            const timeline = inboundExitTimeline(ship);
            leaving = !timeline || now >= Number(timeline.dissolveStartAt);
        }
        if (!leaving) return query;
        const project = String(query.project || ship?.project || '');
        const branch = normalizeRepoBranch(query.branch ?? ship?.branch ?? '');
        for (const other of this.state.ships.values()) {
            if (other.status !== 'docked' || other.isInbound || other.prShip) continue;
            if (other.project !== project || normalizeRepoBranch(other.branch) !== branch) continue;
            return { project, branch, shipId: null };
        }
        return null;
    }

    // Where a fleet card anchors (world px): the clicked hull while it is
    // drawn, else the lane's lead, else the repo fleet's lead; null when the
    // fleet has nothing docked. Phase 3.3 — a hull pinned but not drawn this
    // frame holds the card at its last drawn point (never a jump to a fleet
    // it no longer belongs to) until fleetCardHandoff re-targets the card.
    fleetAnchor(query = {}) {
        const project = String(query.project || '');
        if (!project) return null;
        if (query.shipId) {
            const hit = this._shipHitEntries.find(entry => entry.id === query.shipId);
            if (hit) {
                this._fleetAnchorLast = { shipId: query.shipId, x: hit.x, y: hit.y };
                return { x: hit.x, y: hit.y };
            }
            const last = this._fleetAnchorLast;
            if (last?.shipId === query.shipId && this.state.ships.has(query.shipId)) return { x: last.x, y: last.y };
        }
        const branch = query.branch == null ? null : normalizeRepoBranch(query.branch);
        let fallback = null;
        for (const entry of this._packedDockedEntries) {
            const payload = entry.drawable?.payload;
            if (!payload || payload.project !== project) continue;
            if (branch != null && normalizeRepoBranch(payload.branch) !== branch) {
                // A lane folded into the repo's branch convoy anchors there.
                if (payload.branchConvoy && this._packMembers(payload).some(ship => normalizeRepoBranch(ship.branch) === branch)) {
                    fallback ||= { x: payload.x, y: payload.y };
                }
                continue;
            }
            if (payload.repoFleetLead || (branch != null && payload.laneLead)) return { x: payload.x, y: payload.y };
            fallback ||= { x: payload.x, y: payload.y };
        }
        if (fallback) return fallback;
        // A cargo-less failure stands on the same jetty post as its bracket.
        const failed = this._pendingRepoSummaries.some(row => row.project === project && row.failedPushes > 0
            && (branch == null || normalizeRepoBranch(row.branch) === branch));
        if (!failed) return null;
        const tile = this._repoSlipTile(project);
        return toWorld(tile.tileX, tile.tileY);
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

    _observeHarborCrates(agents, events, now) {
        for (const event of events || []) {
            if (event?.type !== 'push') continue;
            const key = repoProfile(event.repoRoot || event.project).key;
            this.harborCrates.delete(key);
        }

        for (const agent of agents || []) {
            if (!agent?.projectPath && !agent?.project) continue;
            if (!isHarborCrateTool(agent)) continue;
            if (agent.targetBuildingType !== 'harbor' && agent.lastKnownBuildingType !== 'harbor') continue;
            const project = agent.repoRoot || agent.projectPath || agent.project || agent.teamName || 'unknown';
            const profile = repoProfile(project);
            this.harborCrates.set(profile.key, {
                project,
                profile,
                agentId: agent.id,
                label: /git\s+diff\b/i.test(`${agent.currentToolInput || ''} ${agent.lastToolInput || ''}`) ? 'DIFF' : 'STAT',
                createdAt: now,
                expiresAt: now + HARBOR_CRATE_TTL_MS,
            });
        }

        for (const [key, crate] of this.harborCrates) {
            if ((crate.expiresAt || 0) <= now) this.harborCrates.delete(key);
        }
    }

    _repoDockSummaries(dockLayout = null) {
        if (!dockLayout && this._repoDockSummaryCache) return this._repoDockSummaryCache;
        const layout = dockLayout || buildDockLayoutFresh(this.state);
        const projects = new Set();
        for (const ship of this.state.ships.values()) projects.add(ship.project);
        for (const overflow of this.state.overflowDockCounts.values()) projects.add(overflow.project);
        setHarborRepos(this._colorOwner, projects);
        const summaries = new Map();
        for (const ship of this.state.ships.values()) {
            if (ship.status !== 'docked' || ship.isInbound || (ship.gitKind && ship.gitKind !== 'commit')) continue;
            const profile = trafficProfile(ship.project, ship.branch);
            const dockMeta = layout.byShipId.get(ship.id);
            const berth = BERTHS[ship.berthIndex % BERTHS.length] || BERTHS[0];
            const pos = dockMeta
                ? { x: dockMeta.x, y: dockMeta.y }
                : toWorld(berth.tileX, berth.tileY);
            const waitingZone = dockMeta?.waitingZone
                || ship.waitingZone
                || 'harbor';
            const summaryKey = `${profile.key}\x1f${waitingZone}`;
            const summary = summaries.get(summaryKey) || {
                project: ship.project,
                branch: ship.branch || '',
                profile,
                summaryKey,
                quayIndex: Number.isFinite(Number(ship.quayIndex)) ? Number(ship.quayIndex) : assignedQuayIndex(this.state, ship.project),
                waitingZone,
                count: 0,
                failedCount: 0,
                x: 0,
                y: 0,
                latestEventTime: 0,
                earliestEventTime: 0,
            };
            summary.count += 1;
            if (!summary.worktree && ship.worktree?.isMain === false) summary.worktree = ship.worktree;
            if (ship.pushStatus === 'failed' || ship.pushStatus === 'rejected') {
                summary.failedCount += 1;
                summary.failedAgentId ??= ship.agentId || null;
                const push = this.state.pushEvents.get(ship.pushEventId);
                const failedAt = Number(push?.eventTime || ship.failedAt || ship.rejectedAt || ship.eventTime) || 0;
                if (failedAt >= (Number(summary.failedAt) || 0)) {
                    summary.failedAt = failedAt;
                    summary.failureStatus = ship.pushStatus;
                    summary.failureReason = push?.reason || summary.failureReason || '';
                }
            }
            summary.x += pos.x;
            summary.y += pos.y;
            summary.latestEventTime = Math.max(summary.latestEventTime, ship.eventTime || 0);
            const eventTime = Number(ship.eventTime) || 0;
            if (eventTime > 0) {
                summary.earliestEventTime = summary.earliestEventTime > 0
                    ? Math.min(summary.earliestEventTime, eventTime)
                    : eventTime;
            }
            summary.waitingZone = waitingZone;
            summaries.set(summaryKey, summary);
        }
        for (const overflow of this.state.overflowDockCounts.values()) {
            const count = Math.max(0, Number(overflow.count || 0));
            if (count <= 0) continue;
            const profile = trafficProfile(overflow.project, overflow.branch);
            const waitingZone = overflow.waitingZone || 'harbor';
            const summaryKey = `${profile.key}\x1f${waitingZone}`;
            const summary = summaries.get(summaryKey) || {
                project: overflow.project,
                branch: overflow.branch || '',
                profile,
                summaryKey,
                quayIndex: Number.isFinite(Number(overflow.quayIndex)) ? Number(overflow.quayIndex) : 0,
                waitingZone,
                count: 0,
                failedCount: 0,
                x: 0,
                y: 0,
                latestEventTime: 0,
                earliestEventTime: 0,
            };
            summary.count += count;
            summary.failedCount += Math.max(0, Number(overflow.failedCount || 0));
            summary.latestEventTime = Math.max(summary.latestEventTime, Number(overflow.latestEventTime || 0));
            const overflowEarliestEventTime = Number(overflow.earliestEventTime) || 0;
            if (overflowEarliestEventTime > 0) {
                summary.earliestEventTime = summary.earliestEventTime > 0
                    ? Math.min(summary.earliestEventTime, overflowEarliestEventTime)
                    : overflowEarliestEventTime;
            }
            summary.overflowCount = Math.max(0, Number(summary.overflowCount || 0)) + count;
            summaries.set(summaryKey, summary);
        }
        return summaries;
    }

    /**
     * Home Waters anchorages: one persistent buoy per active repo on the
     * coastal slot the reducer allocated (`state.repoAnchorages`), so the buoy
     * and that repo's docked fleet always share a position. Repos without a
     * slot (pool exhausted) fold into an overflow chip beside the Commit Lagoon.
     */
    _repoAnchorageDrawables(repoSummaries = new Map(), now = Date.now()) {
        const active = this._activeRepoAnchorages;
        const repos = new Map();
        for (const [key, entry] of active) {
            repos.set(key, {
                key,
                project: entry.project,
                profile: repoProfile(entry.project),
                docked: 0,
                failed: 0,
                lastActive: entry.lastActive || 0,
                live: true,
            });
        }
        for (const summary of repoSummaries.values()) {
            const profile = repoProfile(summary.project);
            const key = profile.key;
            const existing = repos.get(key) || {
                key,
                project: summary.project,
                profile,
                docked: 0,
                failed: 0,
                lastActive: 0,
                live: false,
            };
            existing.docked += Number(summary.count) || 0;
            existing.failed += Number(summary.failedCount) || 0;
            existing.lastActive = Math.max(existing.lastActive, summary.latestEventTime || 0);
            repos.set(key, existing);
        }
        if (!repos.size) return [];

        const shown = [];
        let overflow = 0;
        const seenSlots = new Set();
        for (const repo of repos.values()) {
            const slot = repoAnchorageSlot(this.state, repo.project);
            if (slot == null || seenSlots.has(slot)) {
                overflow += 1;
                continue;
            }
            seenSlots.add(slot);
            repo.slot = slot;
            shown.push(repo);
        }
        shown.sort((a, b) => a.slot - b.slot);

        // A repo with no ship moored or under way keeps its berth (state) but
        // shows no marker or label: they fade out with its last ship and back
        // in with its next (`_markerFade`).
        const projects = new Set();
        for (const ship of this.state.ships.values()) projects.add(ship.project);
        const afloat = new Set();
        for (const project of projects) afloat.add(repoProfile(project).key);
        const drawables = [];
        for (const repo of shown) {
            const slotTile = COAST_ANCHORAGE_SLOTS[repo.slot];
            if (!slotTile) continue;
            // D2 — a pier berth's marker is a post on the pier deck beside
            // its channel, with its fleet, not a buoy on open water.
            const onPier = Number.isFinite(slotTile.markerTileX);
            const tile = onPier ? { tileX: slotTile.markerTileX, tileY: slotTile.markerTileY } : slotTile;
            const pos = toWorld(tile.tileX, tile.tileY);
            const lively = repo.docked > 0 || (now - repo.lastActive) < REPO_ANCHORAGE_ACTIVE_MS;
            // #18 — christening: the first time a repo ever earns an anchorage,
            // enqueue a one-shot christening so ChronicleMonuments raises at most
            // MAX_SIMULTANEOUS_CHRISTENINGS staggered "Home Waters" banners at once.
            if (!this._repoFirstSeen.has(repo.key)) {
                this._repoFirstSeen.set(repo.key, now);
                if (this._repoFirstSeen.size > MAX_REPO_FIRST_SEEN) {
                    this._repoFirstSeen.delete(this._repoFirstSeen.keys().next().value);
                }
                this._enqueueChristening({
                    project: repo.project,
                    repoName: repo.profile.shortName,
                    tileX: tile.tileX,
                    tileY: tile.tileY,
                    ts: now,
                }, now);
            }
            drawables.push({
                kind: 'harbor-traffic',
                sortY: pos.y - 2,
                payload: {
                    type: 'repo-anchorage',
                    project: repo.project,
                    profile: repo.profile,
                    repoName: repoDisplayName(repo.project),
                    labelAt: this._fleetLeadByRepo.get(repo.key) || null,
                    laneCount: this._repoLaneCount.get(repo.key) || 0,
                    docked: repo.docked,
                    failed: repo.failed,
                    live: repo.live,
                    lively,
                    slot: repo.slot,
                    present: repo.docked > 0 || afloat.has(repo.key),
                    deckLift: onPier ? HARBOR_PIER_DECK_LIFT_PX : 0,
                    x: pos.x,
                    y: pos.y,
                },
            });
        }
        if (overflow > 0) {
            const pos = toWorld(REPO_ANCHORAGE_OVERFLOW_TILE.tileX, REPO_ANCHORAGE_OVERFLOW_TILE.tileY);
            drawables.push({
                kind: 'harbor-traffic',
                sortY: pos.y - 2,
                payload: {
                    type: 'repo-anchorage',
                    overflowMore: overflow,
                    repoName: `+${overflow}`,
                    x: pos.x,
                    y: pos.y,
                },
            });
        }
        this._flushChristeningQueue(now);
        return drawables;
    }

    // Phase 3.4 — the Chronicle store (`getMeta` / `setMeta`) the Maiden
    // Voyage history persists in. Without one no card is ever titled (a
    // repo's first push cannot be told from a reload's first sighting).
    setMetaStore(store) {
        this._metaStore = store && typeof store.getMeta === 'function' ? store : null;
        this._maidenVoyageGeneration++;
        this._maidenVoyagesLoaded = false;
        this._maidenVoyagesLoad = null;
        this._maidenVoyageSeedKeys = null;
        if (!this._metaStore) return;
        const generation = this._maidenVoyageGeneration;
        const metaStore = this._metaStore;
        this._maidenVoyagesLoad = Promise.resolve()
            .then(() => metaStore.getMeta(HARBOR_MAIDEN_VOYAGES_META_KEY, MAIDEN_VOYAGES_UNWRITTEN))
            .catch(() => [])
            .then((saved) => {
                if (saved !== MAIDEN_VOYAGES_UNWRITTEN) return { saved, christened: null };
                // First deploy: the history was never written. Every repo
                // the harbor already knows is presumed to have sailed.
                return Promise.resolve()
                    .then(() => metaStore.getMeta(CHRISTENED_REPOS_META_KEY, []))
                    .catch(() => [])
                    .then(christened => ({ saved: [], christened: Array.isArray(christened) ? christened : [] }));
            })
            .then(({ saved, christened }) => {
                if (this._disposed || generation !== this._maidenVoyageGeneration) return;
                for (const repo of Array.isArray(saved) ? saved : []) this._maidenVoyageRepos.add(String(repo));
                this._maidenVoyagesLoaded = true;
                if (christened) this._seedMaidenVoyagesFromKnownRepos(christened);
                this._observeMaidenVoyages();
            });
    }

    // Phase 3.4 — first deploy (no history written yet): the repos the
    // harbor already knows (first sighted this session, christened in an
    // earlier one, or with a landed push on record) are treated as having
    // sailed, so none of them is titled "Maiden Voyage" for its next push.
    // The seeded history is written at once, so this runs only once.
    _seedMaidenVoyagesFromKnownRepos(christened = []) {
        const keys = new Set(this._repoFirstSeen.keys());
        const known = [
            ...christened,
            ...(this.state.christenedRepos || []),
            ...(this.state.lastLandedPushAt?.keys?.() || []),
        ];
        for (const project of known) {
            const repo = String(project || '');
            if (!repo) continue;
            this._maidenVoyageRepos.add(repo);
            keys.add(repoProfile(repo).key);
        }
        this._maidenVoyageSeedKeys = keys;
        this._metaStore?.setMeta?.(HARBOR_MAIDEN_VOYAGES_META_KEY, [...this._maidenVoyageRepos])?.catch?.(() => {});
    }

    // Whether a push batch's summary card carries "Maiden Voyage".
    isMaidenVoyage(batchOrId) {
        const id = typeof batchOrId === 'string' ? batchOrId : batchOrId?.id;
        return Boolean(id) && this._maidenVoyageBatches.has(id);
    }

    // Phase 3.4 — decides each landed push batch once, oldest first, after
    // the history loaded: a replayed one records its repo; a live one whose
    // repo has never landed a push before is that repo's Maiden Voyage.
    // A replayed batch is pruned in the very reduce that sees it (its clock
    // lies wholly in the past), so the reducer's landing record is read too
    // (`_seedMaidenVoyagesFromHistory`) before any live batch is decided.
    _observeMaidenVoyages() {
        if (!this._maidenVoyagesLoaded || !this._metaStore) return;
        const batches = [...this.state.batches.values()]
            .filter(batch => batch?.id && !this._maidenVoyageDecided.has(batch.id) && (batch.status || 'unknown') === 'success')
            .sort((a, b) => ((a.startedAt || 0) - (b.startedAt || 0)) || ((a.sequence || 0) - (b.sequence || 0)));
        let changed = this._seedMaidenVoyagesFromHistory(batches);
        const seedKeys = this._maidenVoyageSeedKeys;
        for (const batch of batches) {
            const push = this._batchPush(batch);
            if (push?.tagsOnly || push?.deleted) continue;
            this._maidenVoyageDecided.add(batch.id);
            const repo = String(batch.project || '');
            if (!repo || this._maidenVoyageRepos.has(repo)) continue;
            this._maidenVoyageRepos.add(repo);
            changed = true;
            if (seedKeys?.has(repoProfile(repo).key)) continue;
            if (!batch.replayed) this._maidenVoyageBatches.add(batch.id);
        }
        while (this._maidenVoyageDecided.size > MAX_HARBOR_BATCHES * 4) {
            this._maidenVoyageDecided.delete(this._maidenVoyageDecided.values().next().value);
        }
        while (this._maidenVoyageBatches.size > MAX_MAIDEN_VOYAGE_BATCHES) {
            this._maidenVoyageBatches.delete(this._maidenVoyageBatches.values().next().value);
        }
        while (this._maidenVoyageRepos.size > MAX_MAIDEN_VOYAGE_REPOS) {
            this._maidenVoyageRepos.delete(this._maidenVoyageRepos.values().next().value);
        }
        if (changed) this._metaStore.setMeta?.(HARBOR_MAIDEN_VOYAGES_META_KEY, [...this._maidenVoyageRepos])?.catch?.(() => {});
    }

    // Records every repo with a landing on file strictly before its first
    // undecided live push batch (or with no such batch at all): the
    // reducer's `lastLandedPushAt` (historical replays and hull-less
    // landings included) and, for a repo about to be decided, any earlier
    // successful push the reducer still holds. True when the set grew.
    _seedMaidenVoyagesFromHistory(batches) {
        const firstLive = new Map();
        for (const batch of batches) {
            if (batch.replayed) continue;
            const repo = String(batch.project || '');
            if (!repo || this._maidenVoyageRepos.has(repo)) continue;
            const push = this._batchPush(batch);
            if (push?.tagsOnly || push?.deleted) continue;
            const times = [push?.eventTime, push?.seenAt, batch.startedAt].map(Number).filter(t => Number.isFinite(t) && t > 0);
            const at = times.length ? Math.min(...times) : Infinity;
            const entry = firstLive.get(repo);
            if (!entry || at < entry.at) firstLive.set(repo, { at, pushId: push?.id || null });
        }
        let changed = false;
        const record = (repo) => {
            if (this._maidenVoyageRepos.has(repo)) return;
            this._maidenVoyageRepos.add(repo);
            changed = true;
        };
        for (const [project, landedAt] of this.state.lastLandedPushAt || []) {
            const repo = String(project || '');
            if (!repo || this._maidenVoyageRepos.has(repo)) continue;
            const live = firstLive.get(repo);
            if (!live || Number(landedAt) < live.at) record(repo);
        }
        if (firstLive.size) {
            for (const push of this.state.pushEvents?.values?.() || []) {
                const repo = String(push?.project || '');
                const live = firstLive.get(repo);
                if (!live || this._maidenVoyageRepos.has(repo)) continue;
                if (push.id === live.pushId || (push.status || 'unknown') !== 'success' || push.tagsOnly || push.deleted || push.noCargo) continue;
                if (Number(push.eventTime) < live.at) record(repo);
            }
        }
        return changed;
    }

    setActiveBannerProbe(probe) {
        this._activeBannerProbe = typeof probe === 'function' ? probe : null;
    }

    _enqueueChristening(payload, now = Date.now()) {
        if (!payload || this._christeningQueue.length >= MAX_PENDING_CHRISTENINGS) return;
        this._christeningQueue.push(payload);
        this._flushChristeningQueue(now);
    }

    _flushChristeningQueue(now = Date.now()) {
        const active = this._activeChristenings;
        for (let i = active.length - 1; i >= 0; i--) {
            if (active[i] <= now) active.splice(i, 1);
        }
        if (this._christeningQueue.length === 0) return;

        const externalBanners = this._activeBannerProbe ? this._activeBannerProbe(now) : null;
        let externalLiveCount = 0;
        if (Array.isArray(externalBanners)) {
            for (let i = 0; i < externalBanners.length; i++) {
                const b = externalBanners[i];
                if (b && Number(b.expiresAt || 0) > now) externalLiveCount++;
            }
        }

        while (this._christeningQueue.length > 0) {
            const head = this._christeningQueue[0];
            // Skip duplicate christening if ChronicleMonuments already raised a
            // live Home Waters (`homeWaters`) banner for the same repo/project.
            // Phase 3.4 — a live `maiden` banner ("Keel Laid", commit #1) is
            // a different beat and never swallows the christening.
            if (Array.isArray(externalBanners) && head) {
                const headText = christeningText(head.repoName || '');
                let duplicate = false;
                for (let i = 0; i < externalBanners.length; i++) {
                    const b = externalBanners[i];
                    if (!b || Number(b.expiresAt || 0) <= now) continue;
                    if (b.tier === 'homeWaters' && (b.project === head.project || b.text === headText)) {
                        duplicate = true;
                        break;
                    }
                }
                if (duplicate) {
                    this._christeningQueue.shift();
                    continue;
                }
            }
            const totalLive = Math.max(active.length, externalLiveCount);
            if (totalLive >= MAX_SIMULTANEOUS_CHRISTENINGS) break;
            if (totalLive > 0 && (now - this._lastChristeningEmitAt) < CHRISTENING_STAGGER_MS) {
                break;
            }
            const next = this._christeningQueue.shift();
            next.ts = now;
            active.push(now + CHRISTENING_BANNER_TTL_MS);
            externalLiveCount++;
            this._lastChristeningEmitAt = now;
            eventBus?.emit?.('harbor:repo-christened', next);
        }
    }

    // Phase 1.5 — the quiet farewells live now: where a pushed hull's last
    // texel dissolved offshore, for FAREWELL_MS after its `visualEndAt`
    // (newest first, at most FAREWELL_MAX). A historical replay, a hull
    // that never sailed and reduced motion leave none.
    activeFinaleEffects(now = Date.now()) {
        const effects = [];
        if (!(this.motionScale > 0)) return effects;
        for (const [id, farewell] of this._farewells) {
            const age = now - farewell.endAt;
            if (age > FAREWELL_MS || age < -60000) {
                this._farewells.delete(id);
                continue;
            }
            if (age < 0) continue;
            const batch = farewell.batchId ? this.state.batches.get(farewell.batchId) : null;
            if (batch?.replayed) continue;
            effects.push({ ...farewell, id, effectAge: age, step: quantStep(age / FAREWELL_MS, 3) });
        }
        effects.sort((a, b) => (b.endAt - a.endAt) || String(a.id).localeCompare(String(b.id)));
        if (effects.length > FAREWELL_MAX) effects.length = FAREWELL_MAX;
        return effects;
    }

    // Records a departing hull's dissolve: its live position and heading
    // while it dissolves, and when its last texel goes (`endAt`).
    _noteFarewell(ship, x, y, endAt, tailX = ship?.tailX, tailY = ship?.tailY) {
        if (!ship?.id || !(this.motionScale > 0) || !Number.isFinite(endAt)) return;
        const farewell = this._farewells.get(ship.id) || {};
        farewell.x = x;
        farewell.y = y;
        farewell.hx = x - (Number.isFinite(tailX) ? tailX : x);
        farewell.hy = y - (Number.isFinite(tailY) ? tailY : y);
        farewell.endAt = endAt;
        farewell.batchId = ship.batchId || null;
        farewell.project = ship.project || '';
        this._farewells.set(ship.id, farewell);
    }

    // The newest summary still on screen (null when none).
    latestScreenSummary(now = Date.now(), queue = this.queuedScreenSummaries(now)) {
        return queue[0] || null;
    }

    // Phase 1.5 — every summary card on screen now, newest first: each push
    // batch's card from its cast-off for SCREEN_SUMMARY_MS (a historical
    // replay never shows one).
    queuedScreenSummaries(now = Date.now()) {
        const queue = [];
        for (const batch of this.state.batches.values()) {
            if (batch.replayed) continue;
            const age = this._batchSummaryAge(batch, now);
            if (age < 0 || age > SCREEN_SUMMARY_MS) continue;
            queue.push(batch);
        }
        return queue.sort((a, b) => ((b.startedAt || 0) - (a.startedAt || 0))
            || ((b.sequence || 0) - (a.sequence || 0))
            || String(a.id).localeCompare(String(b.id)));
    }

    _batchClockStart(batch, now = Date.now()) {
        if ((batch?.status || 'unknown') === 'failed') {
            return batch.statusUpdatedAt || batch.startedAt || now;
        }
        return batch?.startedAt || now;
    }

    // Phase 1.5 — the summary card runs from the cast-off (the batch's
    // start; a failure from when it failed), never from the horizon.
    _batchSummaryAge(batch, now = Date.now()) {
        // A batch settled under reduced motion (a live toggle included) runs
        // its static card from that settlement, whatever the motion
        // preference does afterwards.
        const settledAt = Number(batch?.summaryStartAt);
        if (Number.isFinite(settledAt) && settledAt > 0) return now - settledAt;
        return now - this._batchClockStart(batch, now);
    }

    // Phase 1.5 — one record per batch, made on first sight: its slip origin
    // frozen there (a hull retiring or a late report never moves its beat or
    // card), the sighting, and the cast-off cue gate.
    _batchMark(batch, now = Date.now()) {
        if (!batch?.id) return null;
        let mark = this._batchMarks.get(batch.id);
        if (!mark) {
            const age = now - (Number(batch.startedAt) || now);
            mark = {
                slip: this._batchSlipOrigin(batch),
                // The card's original cargo, frozen on first sight: a late
                // report never recounts a card already shown (the reducer's
                // `cargoCount` itself stays live).
                cardCargoCount: Number(batch.cargoCount ?? batch.shipCount ?? 0) || 0,
                firstSeen: now,
                fresh: age < CAST_OFF_FRESH_MS,
                cue: createCueGate('push', null),
            };
            this._batchMarks.set(batch.id, mark);
        }
        return mark;
    }

    _pruneBatchMarks() {
        for (const id of this._batchMarks.keys()) {
            if (!this.state.batches.has(id)) this._batchMarks.delete(id);
        }
    }

    // A batch's slip: the start tile of its first casting-off lead hull
    // (where it cast off from, a live turn's bound start included; a
    // rejected or cancelled hull its start, never its apex), never the mean
    // of every member's slip; else the first point the reducer sealed (a
    // fleet settled at once seals its slips), else the Harbor slipway.
    _batchSlipOrigin(batch) {
        const lead = this._batchLeadShip(batch);
        if (lead) {
            const tile = this._shipStartTile(lead);
            return toWorld(tile.tileX, tile.tileY);
        }
        const sealed = (batch.sealedOriginPoints || []).find(point => Number.isFinite(point?.x) && Number.isFinite(point?.y));
        if (sealed) return { x: sealed.x, y: sealed.y };
        return toWorld(HARBOR_SLIPWAY.tileX, HARBOR_SLIPWAY.tileY);
    }

    // The batch's first casting-off lead: the hull that got under way first
    // (its cast-off, boomerang or cancel start), a pack lead before its
    // ghosts, then the lowest convoy slot, then the batch order.
    _batchLeadShip(batch) {
        let best = null;
        let order = 0;
        for (const shipId of batch?.shipIds || []) {
            const ship = this.state.ships.get(shipId);
            order++;
            if (!ship) continue;
            const started = [ship.departStartedAt, ship.boomerangStartedAt, ship.cancelReturnStartedAt]
                .map(Number).find(value => Number.isFinite(value) && value > 0);
            const rank = [
                Number.isFinite(started) ? started : Infinity,
                ship.visualPackLeadId && ship.visualPackLeadId !== ship.id ? 1 : 0,
                Number(ship.departSquadIndex) || 0,
                order,
            ];
            if (!best || compareRanks(rank, best.rank) < 0) best = { ship, rank };
        }
        return best?.ship || null;
    }

    // Where a batch's beat and card stand: its frozen slip (Phase 1.5; a
    // rejected or cancelled push its start, never the map's far edge).
    _batchOrigin(batch, now = Date.now()) {
        const mark = this._batchMark(batch, now);
        return mark ? mark.slip : this._batchSlipOrigin(batch);
    }

    _shipStartTile(ship) {
        // Phase 1.6 — an exiting cutter sails from the mooring it lay at.
        if (ship?.status === 'exiting' && Number.isFinite(Number(ship.exitFromTile?.tileX)) && Number.isFinite(Number(ship.exitFromTile?.tileY))) {
            return { tileX: Number(ship.exitFromTile.tileX), tileY: Number(ship.exitFromTile.tileY) };
        }
        // #3 — a hull turned out of its return sails from the live start the
        // reducer bound and planned its voyage on.
        if (ship?.status === 'departing' && ship.turnedFromReturn) return departureStartTile(ship);
        const sortieFrom = this._motion?.get(ship?.id)?.sortieFrom;
        if (sortieFrom && ship.status !== 'docked') return sortieFrom;
        if (Number.isFinite(Number(ship?.departFromTile?.tileX)) && Number.isFinite(Number(ship?.departFromTile?.tileY))) {
            return {
                tileX: Number(ship.departFromTile.tileX),
                tileY: Number(ship.departFromTile.tileY),
            };
        }
        const berth = BERTHS[ship.berthIndex % BERTHS.length] || BERTHS[0];
        return { tileX: berth.tileX, tileY: berth.tileY };
    }

    _shipRouteTiles(ship) {
        // A live turn sails to the exit the reducer bound once.
        if (ship?.status === 'departing' && ship.turnedFromReturn) {
            return departureRouteTiles(ship, this._shipStartTile(ship));
        }
        return composeWaterRouteTiles(this._shipStartTile(ship), ship);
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
            this._drawHarborCrate(ctx, payload, zoom, 1, profile);
            return;
        }
        if (payload.type === 'lagoon-channel-buoy') {
            this._drawLagoonChannelBuoy(ctx, payload, zoom);
            return;
        }
        if (payload.type === 'checks-jetty') {
            this._drawChecksJettyPennant(ctx, payload);
            return;
        }
        this._drawShip(ctx, payload, zoom);
    }

    // A physical mark's `#rrggbb` tone in this pass: graded on the ungraded
    // overlay, authored on the Canvas depth pass (graded whole afterwards).
    _tone(hex) {
        return this._markGrade ? gradeTone(hex, this._markGrade) : hex;
    }

    // The pennant strip's `grade(css)` hook for this pass (null: authored).
    _pennantGrade() {
        const grade = this._markGrade;
        if (!grade) return null;
        if (this._pennantGradeFor !== grade) {
            this._pennantGradeFor = grade;
            this._pennantGradeFn = (css) => gradeTone(css, grade);
        }
        return this._pennantGradeFn;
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

    // Phase 1.5 — the quiet offshore farewells (world space): two small wake
    // chevrons astern of where each pushed hull's last texel dissolved, held
    // in three steps. Replaces the delayed searchlight finale.
    drawFinaleEffects(ctx, now = Date.now()) {
        if (!ctx) return;
        const effects = this.activeFinaleEffects(now);
        if (!effects.length) return;
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        for (const effect of effects) this._drawFarewell(ctx, effect);
        ctx.restore();
    }

    _drawFarewell(ctx, effect) {
        let hx = Number(effect.hx) || 0;
        let hy = Number(effect.hy) || 0;
        const heading = Math.hypot(hx, hy);
        if (heading > 1e-3) {
            hx /= heading;
            hy /= heading;
        } else {
            hx = 1;
            hy = 0;
        }
        const step = Math.max(0, Math.min(2, effect.step | 0));
        // The pair drifts a texel astern per step and thins in stepped tone,
        // length and count, never a stacked alpha: two crested chevrons, then
        // two shorter foam ones, then the rear one alone. Drawn at
        // globalAlpha 1, so every texel is one of wakeV's own ALPHA_QUANTA
        // courses (never 0.66 × 0.66).
        const count = step < 2 ? 2 : 1;
        const length = step === 0 ? FAREWELL_CHEVRON_LENGTH : FAREWELL_CHEVRON_LENGTH - 1;
        ctx.globalAlpha = 1;
        for (let i = 0; i < count; i++) {
            const back = 2 + step + (i + (step < 2 ? 0 : 1)) * FAREWELL_CHEVRON_GAP;
            wakeV(ctx, Math.round(effect.x - hx * back), Math.round(effect.y - hy * back), hx, hy, {
                length,
                halfAngle: 0.7,
                thick: 1,
                color: WAKE_FOAM,
                crest: step === 0 ? WAKE_CREST : null,
            });
        }
        ctx.globalAlpha = 1;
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
                const edge = this._drawFailureBracket(ctx, mark, now);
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

    // Phase 1.5 — the push beats live now, newest first, at most
    // CAST_OFF_MOMENT_MAX (the drawn pass caps only its on-screen beats:
    // _castOffMomentsAll).
    castOffMoments(now = Date.now()) {
        const list = this._castOffMomentsAll(now);
        if (list.length > CAST_OFF_MOMENT_MAX) list.length = CAST_OFF_MOMENT_MAX;
        return list;
    }

    // Every live push beat, newest first: one per landed push batch (not a
    // historical replay, not a release push), each with its moment age on
    // the cue-gated clock and its phase. A live Major moment owns the stage:
    // a beat that had not begun is dropped for good (its card stays), one
    // still before its peak goes straight to its quiet residue, and one
    // already past its peak plays on undisturbed.
    _castOffMomentsAll(now = Date.now()) {
        const list = [];
        this._pruneBatchMarks();
        const major = majorMomentActive();
        const reduced = !(this.motionScale > 0);
        const deferred = successGrammarDeferred();
        for (const batch of this.state.batches.values()) {
            if (batch.replayed || (batch.status || 'unknown') !== 'success') continue;
            if (this._batchIsRelease(batch)) continue;
            const startedAt = Number(batch.startedAt);
            if (!Number.isFinite(startedAt) || now < startedAt) continue;
            const mark = this._batchMark(batch, now);
            if (mark.majorDropped) continue;
            if (major) {
                if (!mark.lastPhase) {
                    mark.majorDropped = true;
                    continue;
                }
                if (mark.lastPhase === 'anticipation' || mark.lastPhase === 'peak') mark.deferred = true;
            }
            const raw = now - startedAt;
            // A standing failure (or a batch first seen long after it cast
            // off, or reduced motion) skips the anticipation and the peak:
            // the residue at once, held for its window.
            // A failure standing at any point before the beat ends keeps it
            // static (it never springs back into a peak).
            if (deferred) mark.deferred = true;
            const still = reduced || mark.deferred === true || !mark.fresh || batch.reducedMotion === true;
            let phase;
            if (still) {
                const residueAge = now - Math.max(startedAt, mark.firstSeen);
                phase = momentPhase(residueAge, CAST_OFF_MOMENT, { reduced: true });
            } else {
                const age = cueGatedAge(mark.cue, raw, CAST_OFF_MOMENT.anticipation, CAST_OFF_MOMENT.active);
                phase = momentPhase(age, CAST_OFF_MOMENT);
            }
            mark.lastPhase = phase.phase;
            if (phase.phase === 'done') continue;
            list.push({ batch, mark, phase, still });
        }
        list.sort((a, b) => ((b.batch.startedAt || 0) - (a.batch.startedAt || 0)) || String(a.batch.id).localeCompare(String(b.batch.id)));
        return list;
    }

    // A release push (a tag, or a ref under refs/tags/): the 8.2 crown and
    // its sloop own that moment, the cast-off beat stands down.
    _batchIsRelease(batch) {
        const push = this._batchPush(batch);
        if (push?.tag || push?.tagsOnly) return true;
        const refs = [batch?.targetRef, push?.targetRef, push?.ref, batch?.pushRef];
        return refs.some(ref => String(ref || '').startsWith('refs/tags/'));
    }

    // The first casting-off visible lead of a batch: its departing hull
    // drawn this frame that cast off first (its pack lead), or null.
    _castOffLead(batch) {
        let best = null;
        for (const shipId of batch.shipIds || []) {
            const ship = this.state.ships.get(shipId);
            // Phase 3.1 — late cargo never takes the cast-off beat's mast.
            if (!ship || ship.status !== 'departing' || ship.lateJoin === true) continue;
            const item = this._hullItemPool.get(ship.id);
            if (!item?.pose || item.frameSerial !== this._hullFrameSerial) continue;
            const at = Number(ship.departStartedAt);
            const key = Number.isFinite(at) ? at : Infinity;
            if (!best || key < best.key || (key === best.key && (ship.departSquadIndex || 0) < (best.ship.departSquadIndex || 0))) {
                best = { ship, item, key };
            }
        }
        return best;
    }

    // The beats are placed first, then split: every off-screen beat (a live
    // one; a residue whose fleet is long gone does not) counts in the one
    // `N PUSHES` edge plate, and only the on-screen beats are capped at
    // CAST_OFF_MOMENT_MAX, newest first, so an off-screen crowd never
    // starves the beats in view. Returns what it drew (tests).
    _drawCastOffs(ctx, zoom, now) {
        const moments = this._castOffMomentsAll(now);
        const drawn = [];
        const edges = [];
        if (!moments.length) return { drawn, edges: 0, word: null };
        const onScreen = [];
        for (const moment of moments) {
            const placement = this._castOffPlacement(moment, zoom);
            if (placement.anchor.mode === 'edge') {
                if (moment.phase.phase !== 'residue') edges.push({ anchor: placement.anchor, peak: moment.phase.phase === 'peak' });
                continue;
            }
            if (onScreen.length < CAST_OFF_MOMENT_MAX) onScreen.push({ moment, placement });
        }
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        for (const { moment, placement } of onScreen) {
            this._paintCastOff(ctx, moment, placement);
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

    // Whether a batch flies a force pennant at cast-off: a force push, or
    // its lead hull flying the storm / warning cloth.
    _castOffForced(batch, ship = null) {
        if (isForcePush(batch?.force)) return true;
        return Boolean(ship && forcePennantFlies(ship));
    }

    // Where one beat stands: anchored on the lead's live masthead while it
    // is drawn (it holds at its mooring through the beat), else at the
    // batch's frozen lead slip.
    _castOffPlacement({ batch, mark, phase, still }, zoom = 1) {
        const lead = still ? null : this._castOffLead(batch);
        const pose = lead?.item?.pose || null;
        const mast = pose ? hullMasthead(pose) : null;
        const slip = mark.slip;
        const point = mast ? { x: mast.x, y: mast.y } : { x: Math.round(slip.x), y: Math.round(slip.y) - 24 };
        const water = pose ? { x: Math.round(pose.x), y: Math.round(pose.y) } : { x: Math.round(slip.x), y: Math.round(slip.y) };
        const lift = water.y - point.y;
        const pennantLift = CAST_OFF_PENNANT_LIFT + (this._castOffForced(batch, lead?.ship) ? CAST_OFF_FORCE_LIFT : 0);
        const reach = CAST_OFF_RINGS[CAST_OFF_RINGS.length - 1] + 2;
        const anchor = resolveMomentAnchor(point, {
            actorId: this._batchPush(batch)?.agentId || null,
            depthY: water.y,
            extent: { left: -reach, top: -(pennantLift + 18), right: reach, bottom: lift + 6 },
            id: `cast-off:${batch.id}`,
            kind: 'push',
            tier: 'medium',
            phase: phase.phase,
        });
        return { anchor, lift, pennantLift, slip };
    }

    _paintCastOff(ctx, { phase }, { anchor, lift, pennantLift, slip }) {
        const x = Math.round(anchor.x);
        const y = Math.round(anchor.y);
        const waterY = y + lift;
        const style = PUSH_STATUS_STYLE.success;
        const windX = currentPennantWind();
        switch (phase.phase) {
        case 'anticipation': {
            // The cast-off pennant climbs the mast in three held steps.
            this._castOffPennant(ctx, x, y - pennantLift + CAST_OFF_HOIST_DROP[Math.min(3, phase.step)], {
                accent: GOLD,
                shade: GOLD_RAMP[0],
                frame: PENNANT_REST_FRAME,
                windX,
                withPole: false,
            });
            break;
        }
        case 'peak': {
            // One cream frame: the flown pennant and a cream diamond at the
            // masthead (a verified success: the GPU mark gain on the
            // resident path).
            this._castOffPennant(ctx, x, y - pennantLift, { accent: PEAK, rim: GOLD_RAMP[0], frame: PENNANT_REST_FRAME, windX, withPole: false });
            ctx.fillStyle = PEAK;
            const sink = peakMarkSink(ctx);
            for (const [dx, dy, w] of CAST_OFF_PEAK_ROWS) {
                if (sink) sink(x + dx, y + dy, w, 1);
                else ctx.fillRect(x + dx, y + dy, w, 1);
            }
            break;
        }
        case 'follow': {
            // Stepped rings open on the water round the hull: one per step,
            // on the alpha quanta, the pennant flown above them.
            this._castOffPennant(ctx, x, y - pennantLift, {
                accent: GOLD,
                shade: GOLD_RAMP[0],
                frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 1 }),
                windX,
                withPole: false,
            });
            const radius = CAST_OFF_RINGS[Math.min(CAST_OFF_RINGS.length - 1, phase.step)];
            ctx.globalAlpha = phase.alpha;
            ellipseArcDots(ctx, x, waterY, radius, Math.max(2, Math.round(radius * 0.4)), { step: 3, dot: 1, color: style.accent });
            ctx.globalAlpha = 1;
            break;
        }
        default: {
            // Residue: one quiet ring at the slip the fleet left, and the
            // actor's thread while both stand in view.
            drawMomentThread(ctx, anchor, { color: GOLD, targetLift: 0 });
            const sx = Math.round(slip.x);
            const sy = Math.round(slip.y);
            ctx.globalAlpha = ALPHA_QUANTA[1];
            ellipseArcDots(ctx, sx, sy, CAST_OFF_RINGS[0], Math.round(CAST_OFF_RINGS[0] * 0.4), { step: 4, dot: 1, color: style.accent });
            ctx.globalAlpha = 1;
            break;
        }
        }
    }

    // The cast-off pennant's cloth (its pole foot at x, y), one seam for
    // the draws above.
    _castOffPennant(ctx, x, y, options) {
        return drawPennant(ctx, x, y, options);
    }

    // One mark per repo: the docked failed/rejected ship's slip when commits
    // are waiting, else the repo's quay for a failed push with nothing docked.
    // Only verified outcomes (success:false or a non-zero exit) reach here.
    _failureBracketMarks(now = Date.now()) {
        const marks = new Map();
        for (const ship of this.state.ships.values()) {
            if (ship.status !== 'docked') continue;
            if (ship.pushStatus !== 'failed' && ship.pushStatus !== 'rejected') continue;
            const key = String(ship.project || 'unknown');
            if (marks.has(key)) continue;
            marks.set(key, {
                key,
                tile: this._shipStartTile(ship),
                onShip: true,
                status: ship.pushStatus,
                agentId: ship.agentId || null,
                eventTime: Number(ship.failedAt || ship.rejectedAt || 0),
            });
        }
        for (const push of this.state.pushEvents.values()) {
            const status = push.status || 'unknown';
            if ((status !== 'failed' && status !== 'rejected') || push.batchId || !push.project) continue;
            const key = String(push.project);
            if (marks.has(key)) continue;
            marks.set(key, {
                key,
                tile: this._repoSlipTile(push.project),
                onShip: false,
                status,
                agentId: push.agentId || null,
                eventTime: Number(push.eventTime || 0),
            });
        }
        // Spec 04 §3.3 — verified `checks` fail stands the existing failure
        // bracket on the matching PR cutter.
        for (const ship of this.state.ships.values()) {
            const checks = this.checksStateForShip(ship, now);
            if (!checks || checks.outcome !== 'fail') continue;
            const key = `checks:${ship.id}`;
            if (marks.has(key)) continue;
            marks.set(key, {
                key,
                tile: this._shipStartTile(ship),
                onShip: true,
                status: 'failed',
                agentId: checks.agentId || ship.agentId || null,
                eventTime: Number(checks.at || 0),
            });
        }
        // Phase 3.3 — an orphan `gh pr checks` failure (no PR cutter moored)
        // stands its bracket on the repo's jetty slip — unless a bracket
        // already stands on that slip (an orphan push failure): one frame
        // per post, never two painted over each other.
        const slipTaken = (tile) => {
            for (const other of marks.values()) {
                if (other.onShip || !other.tile) continue;
                if (other.tile.tileX === tile.tileX && other.tile.tileY === tile.tileY) return true;
            }
            return false;
        };
        for (const mark of this.jettyChecksMarks(now)) {
            if (mark.outcome !== 'fail') continue;
            const key = `checks-jetty:${mark.project}`;
            if (marks.has(key)) continue;
            if (mark.tile && slipTaken(mark.tile)) continue;
            marks.set(key, {
                key,
                tile: mark.tile,
                onShip: false,
                status: 'failed',
                agentId: mark.agentId || null,
                eventTime: Number(mark.at || 0),
            });
        }
        for (const key of this._failureBrackets.keys()) {
            if (!marks.has(key)) this._failureBrackets.delete(key);
        }
        const list = [];
        for (const mark of marks.values()) {
            if (list.length >= FAILURE_BRACKET_MAX) break;
            let seen = this._failureBrackets.get(mark.key);
            if (!seen) {
                seen = {
                    firstSeen: now,
                    fresh: mark.eventTime > 0 && now - mark.eventTime < FAILURE_BRACKET_FRESH_MS,
                    // 8.3 — the cream frame lands on the failed push's note.
                    cue: createCueGate('pushFailed', mark.agentId),
                };
                this._failureBrackets.set(mark.key, seen);
            }
            mark.firstSeen = seen.firstSeen;
            mark.fresh = seen.fresh;
            mark.cue = seen.cue;
            list.push(mark);
        }
        return list;
    }

    // A failure with nothing docked is marked on the Harbor's own jetty, where
    // a repo's ships tie up — never out on open water. Each quay group has its
    // own post along the jetty so up to four failing repos do not stack.
    _repoSlipTile(project) {
        const key = String(project || 'unknown');
        const assigned = this.state.repoQuays?.get?.(key);
        const index = Number.isFinite(assigned) ? assigned : stableHash(key) % QUAY_GROUPS.length;
        return HARBOR_JETTY_SLIPS[index % HARBOR_JETTY_SLIPS.length];
    }

    // ─── 8.2 — a verified release sails from the pier ────────────────────────
    // ChronicleMonuments drives the sloop from the release crown's moment
    // clock: `launchReleaseSail` reveals it at the release slip (bare mast)
    // with `clock(now)` → { phase, step, reduced } | null, read before the
    // drawables of each frame so the hoist, the peak rim and the chevrons land
    // on the crown's own frames; `releaseSailArrived` holds the crown until the
    // sloop is fully in; `stageReleaseSail` re-reads the phase at overlay time
    // and returns the masthead the crown blooms over; `endReleaseSail` hands
    // the sloop to open water (under reduced motion: clears it). Only a
    // planted, verified release record ever launches one. Returns the ms
    // until it has arrived (what the crown waits), or null when none launched.
    launchReleaseSail({ key, project = null, label = null, clock = null, now = Date.now() } = {}) {
        if (!key || this._releaseSails.has(key)) return null;
        while (this._releaseSails.size >= RELEASE_SAIL_LIMIT) {
            this._releaseSails.delete(this._releaseSails.keys().next().value);
        }
        const id = `release-sail:${key}`;
        // 0.4 — the route in ground tiles (sailPath), its world polyline
        // for drawing.
        const path = sailPath([RELEASE_SAIL_SLIP, ...this._shipRouteTiles({ id, departFromTile: RELEASE_SAIL_OUT, laneIndex: 0 })]);
        const route = path.points;
        const length = path.length;
        // The first leg's unit heading, for the bow while still at the slip.
        const next = route[1] || route[0];
        const leadLength = Math.hypot(next.x - route[0].x, next.y - route[0].y) || 1;
        const lead = { x: (next.x - route[0].x) / leadLength, y: (next.y - route[0].y) / leadLength };
        this._releaseSails.set(key, {
            key,
            id,
            project,
            label,
            path,
            route,
            length,
            lead,
            launchedAt: now,
            castOffAt: null,
            // The crown clock's first phase this sloop saw (the crown starts
            // on that very read) and its last read: a cast-off hidden by a
            // suspended tab settles from the crown's clock (_releaseSailCastOffAt).
            crownStartedAt: null,
            lastStagedAt: null,
            ended: false,
            still: false,
            hoist: -1,
            peak: false,
            chevrons: -1,
            drawn: null,
            clock: typeof clock === 'function' ? clock : null,
        });
        this._enumeratedFrame = -1;
        return this.motionScale > 0 ? RELEASE_SAIL_ARRIVE_STEP_MS * 4 : 0;
    }

    // Whether the release sloop has revealed at its slip and sat whole for
    // one step (so no frame hoists on a part-revealed hull); at once under
    // reduced motion, and a sloop that is gone never holds the crown.
    releaseSailArrived(key, now = Date.now(), { reduced = false } = {}) {
        const sail = this._releaseSails.get(key);
        if (!sail || reduced || sail.still || this.motionScale <= 0) return true;
        return now - sail.launchedAt >= RELEASE_SAIL_ARRIVE_STEP_MS * 4;
    }

    // The arrival's reveal level (the share of hull texels up): 1/4 → 4/4,
    // one step per RELEASE_SAIL_ARRIVE_STEP_MS; 1 when motion is off.
    _releaseSailArrivalAlpha(sail, now, reduced = false) {
        if (reduced || sail.still || this.motionScale <= 0) return 1;
        const step = Math.floor(Math.max(0, now - sail.launchedAt) / RELEASE_SAIL_ARRIVE_STEP_MS);
        return Math.min(4, step + 1) / 4;
    }

    // `phase`/`step`: the crown's momentPhase this frame. Returns the world
    // masthead { x, y, flagTop, depthY, tiedUp } of the pose drawn this frame
    // (the slip while the hull strip loads), or null for an unknown key.
    stageReleaseSail(key, { phase = null, step = 0, reduced = false, now = Date.now() } = {}) {
        const sail = this._releaseSails.get(key);
        if (!sail) return null;
        this._stageReleaseSail(sail, phase, step, reduced, now);
        return this._releaseSailMast(sail);
    }

    // `phase`/`step`: the crown's momentPhase this frame.
    _stageReleaseSail(sail, phase, step, reduced, now) {
        const still = reduced || this.motionScale <= 0;
        const hoist = phase === 'anticipation' ? Math.min(2, step) : 3;
        const peak = phase === 'peak';
        const chevrons = !still && phase === 'follow' ? step : -1;
        if (sail.crownStartedAt == null) sail.crownStartedAt = now;
        if (!still && sail.castOffAt == null && (phase === 'follow' || phase === 'residue')) sail.castOffAt = this._releaseSailCastOffAt(sail, now);
        sail.lastStagedAt = now;
        if (still !== sail.still || hoist !== sail.hoist || peak !== sail.peak || chevrons !== sail.chevrons) {
            sail.still = still;
            sail.hoist = hoist;
            sail.peak = peak;
            sail.chevrons = chevrons;
            this._enumeratedFrame = -1;
        }
    }

    // The crown's moment is over (or was never staged): a sloop still at its
    // slip casts off now, bare-masted if it never hoisted; under reduced
    // motion it is cleared with the static crown.
    endReleaseSail(key, now = Date.now()) {
        const sail = this._releaseSails.get(key);
        if (!sail) return;
        sail.ended = true;
        sail.peak = false;
        sail.chevrons = -1;
        if (sail.still || this.motionScale <= 0) this._releaseSails.delete(key);
        else if (sail.castOffAt == null) sail.castOffAt = this._releaseSailCastOffAt(sail, now);
        this._enumeratedFrame = -1;
    }

    // When the sloop casts off, read at `now`: now on a live frame; after a
    // frame gap (a suspended tab woken past its crown's anticipation) when
    // the crown's own clock cast it off (never before the last frame drawn
    // at the slip), so it is found where — or gone, as — a tab that never
    // slept would have it.
    _releaseSailCastOffAt(sail, now) {
        const last = Number(sail.lastStagedAt);
        const crownStartedAt = Number(sail.crownStartedAt);
        if (sail.lastStagedAt == null || sail.crownStartedAt == null || !(now - last > RELEASE_SAIL_WAKE_GAP_MS)) return now;
        return Math.min(now, Math.max(last, crownStartedAt + RELEASE_SAIL_CROWN_CAST_OFF_MS));
    }

    _releaseSailMast(sail) {
        const ship = sail.drawn;
        const start = sail.route[0];
        if (!ship) return { x: Math.round(start.x), y: Math.round(start.y) - 40, flagTop: Math.round(start.y) - 40, depthY: start.y, tiedUp: true };
        const pose = this._hullPose(ship);
        const mast = pose ? hullMasthead(pose) : { x: Math.round(ship.x), y: Math.round(ship.y) - 40 };
        const flag = this._flagAnchor(ship, RELEASE_SAIL_CLASS);
        return {
            x: mast.x,
            y: mast.y,
            flagTop: Math.min(mast.y, flag.y),
            depthY: ship.y,
            tiedUp: ship.status === 'docked',
        };
    }

    // Ground tiles sailed `ms` after cast-off: an even acceleration over the
    // follow to cruise, then cruise.
    _releaseSailDistance(ms) {
        const t = Math.max(0, ms);
        if (t < RELEASE_SAIL_ACCEL_MS) return RELEASE_SAIL_CRUISE_TILES * t * t / (2 * RELEASE_SAIL_ACCEL_MS);
        return RELEASE_SAIL_CRUISE_TILES * (t - RELEASE_SAIL_ACCEL_MS / 2);
    }

    _releaseSailDrawable(sail, now) {
        if (!sail.ended && sail.clock) {
            const clock = sail.clock(now);
            // The clock may end the crown (and with it, under reduced motion,
            // this sloop).
            if (!this._releaseSails.has(sail.key)) return null;
            if (clock) this._stageReleaseSail(sail, clock.phase, clock.step, clock.reduced, now);
        }
        const route = sail.route;
        const start = route[0];
        let x = start.x;
        let y = start.y;
        let tailX = x;
        let tailY = y;
        // Fading in at the slip until it has arrived (the crown waits).
        let alpha = this._releaseSailArrivalAlpha(sail, now);
        let progress = 0;
        // Phase 4 fix — reduced motion turned on after the cast-off: the
        // sloop has sailed (it is settled off the map, not left drifting on).
        if (sail.castOffAt != null && this.motionScale <= 0) {
            this._releaseSails.delete(sail.key);
            this._enumeratedFrame = -1;
            return null;
        }
        const sailing = sail.castOffAt != null && !sail.still;
        if (sailing) {
            const d = this._releaseSailDistance(now - sail.castOffAt);
            if (!(sail.length > 0) || d >= sail.length) {
                this._releaseSails.delete(sail.key);
                return null;
            }
            progress = d / sail.length;
            const pos = sampleSailPath(sail.path, d);
            // The heading: SAIL_TAIL_TILES back along the route (the first
            // leg's constant vector while nearer the slip: sailTail).
            const back = sailTail(sail.path, d, pos);
            x = pos.x;
            y = pos.y;
            tailX = back.x;
            tailY = back.y;
            const left = sail.length - d;
            if (left < RELEASE_SAIL_FADE_TILES) alpha = Math.ceil(left / RELEASE_SAIL_FADE_TILES * 4) / 4;
        }
        const payload = sail.drawn || (sail.drawn = { type: 'ship', releaseSail: true });
        payload.id = sail.id;
        payload.project = sail.project;
        payload.branch = null;
        payload.label = sail.label;
        payload.status = sailing ? 'departing' : 'docked';
        payload.x = x;
        payload.y = y;
        payload.tailX = tailX;
        payload.tailY = tailY;
        // Phase 3.5 / 0.4 — bow along its first leg at the slip, then along
        // the live route tangent as it sails (never the first leg's view
        // past the channel's turns).
        payload.heading = sailing && Math.hypot(x - tailX, y - tailY) > 1e-3
            ? hullHeadingDirection(x - tailX, y - tailY, payload.heading)
            : hullHeadingDirection(sail.lead.x, sail.lead.y, payload.heading);
        payload.progress = progress;
        payload.releaseAlpha = alpha;
        // The V wake waits until the cast-off chevrons are spent.
        payload.releaseWake = sailing && sail.chevrons < 0 && progress > 0;
        payload.hoist = sail.hoist;
        payload.peak = sail.peak;
        payload.chevrons = sail.chevrons;
        return { kind: 'harbor-traffic', sortY: y, payload };
    }

    // The sloop's marks (its hull, reflection and wake are the harbor-hulls
    // records): the sail outline on the one cream frame, the gold pennant on
    // its hoist, the two cast-off chevrons astern. No repo flag, plate or
    // badge: the release pennant is this ship's one flag. Marks are drawn at
    // full strength (never translucent) while at least 3/4 of the hull's
    // texels are up.
    _drawReleaseSailMarks(ctx, ship) {
        const alpha = ship.releaseAlpha ?? 1;
        if (alpha < 0.75) return;
        ctx.save();
        const strip = hullStrip(this.sprites?.assets, RELEASE_SAIL_CLASS.spriteId, ship.heading || 'sw');
        const pose = strip ? this._hullPose(ship) : null;
        if (ship.peak && pose) {
            const outline = releaseSailOutline(strip, pose.frame);
            if (outline) {
                const g = hullGeometry(pose);
                // 10.2 — a verified release's peak frame: on the resident
                // path its cream rim is a role-2 GPU mark (peakMarkSink).
                const sink = peakMarkSink(ctx);
                if (sink) {
                    ctx.fillStyle = PEAK;
                    const { runs } = outline;
                    for (let index = 0; index < runs.length; index += 3) sink(g.x + runs[index], g.y + runs[index + 1], runs[index + 2], 1);
                } else {
                    ctx.drawImage(outline.canvas, g.x, g.y);
                }
            }
        }
        if (ship.hoist >= 0) {
            const { x, y } = this._flagAnchor(ship, RELEASE_SAIL_CLASS);
            const flown = ship.hoist >= 3;
            const windX = currentPennantWind();
            drawPennant(ctx, x, y + 16 + RELEASE_SAIL_HOIST_DROP[Math.min(3, ship.hoist)], {
                accent: GOLD,
                shade: GOLD_RAMP[0],
                grade: this._pennantGrade(),
                frame: flown ? pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 1 }) : PENNANT_REST_FRAME,
                windX,
                withPole: flown,
            });
        }
        if (ship.chevrons >= 0) {
            // The waterline stern sits opposite the view's bow (`bowX`, a
            // mirrored view's too): the chevrons open astern of it on the
            // water (never over the hull), trailing back along the route's
            // heading, the pair stepping back 2 texels on the follow's last
            // step.
            const sternX = Math.round(ship.x) - (strip ? (strip.bowX || 1) * Math.round(strip.frameWidth * 0.3) : 16);
            const waterY = Math.round(ship.y);
            let hx = ship.x - ship.tailX;
            let hy = ship.y - ship.tailY;
            const heading = Math.hypot(hx, hy);
            if (heading > 1e-3) {
                hx /= heading;
                hy /= heading;
            } else {
                hx = 1;
                hy = 0;
            }
            const count = ship.chevrons === 0 ? 1 : 2;
            for (let i = 0; i < count; i++) {
                const back = 3 + i * RELEASE_SAIL_CHEVRON_GAP + (ship.chevrons === 2 ? 2 : 0);
                wakeV(ctx, Math.round(sternX - hx * back), Math.round(waterY - hy * back), hx, hy, {
                    length: RELEASE_SAIL_CHEVRON_LENGTH,
                    halfAngle: 0.7,
                    thick: 2,
                    color: WAKE_FOAM,
                    crest: WAKE_CREST,
                });
            }
        }
        ctx.restore();
    }

    _drawFailureBracket(ctx, mark, now) {
        if (!mark.tile) return;
        const point = toWorld(mark.tile.tileX, mark.tile.tileY);
        const size = mark.onShip ? { width: 30, height: 20, lift: 12 } : { width: 22, height: 14, lift: 6 };
        const animated = mark.fresh && this.motionScale > 0;
        // 8.3 — the cream frame waits for the failed push's first note.
        const age = animated
            ? cueGatedAge(mark.cue, now - mark.firstSeen, FAILURE_BRACKET.anticipation, FAILURE_BRACKET.active)
            : 0;
        const phase = animated ? momentPhase(age, FAILURE_BRACKET) : null;
        // 8.1 — V8: at the slip when that spot is clear and in the safe area;
        // else along the Harbor's own column; else an edge plate.
        const halfW = size.width / 2 + 7;
        const anchor = resolveMomentAnchor(point, {
            building: 'harbor',
            actorId: mark.agentId,
            depthY: point.y,
            extent: { left: -halfW, top: -(size.lift + size.height / 2 + 6), right: halfW, bottom: size.height / 2 + 2 - size.lift },
            id: `failed-push:${mark.key}`,
            kind: 'pushFailed',
            tier: 'medium',
            phase: phase?.phase ?? 'residue',
        });
        if (anchor.mode === 'edge') return { anchor, mark, peak: phase?.phase === 'peak' };
        const x = anchor.x;
        const y = anchor.y - size.lift;
        // The actor → the slip, for the residue window only.
        if (phase?.phase === 'residue') drawMomentThread(ctx, anchor, { color: FAILURE, targetLift: size.lift });
        const options = { width: size.width, height: size.height, broken: true, color: FAILURE, outline: FAILURE_OUTLINE };
        switch (phase?.phase) {
        case 'anticipation':
            // The two halves close in from either side in two held steps.
            ctx.globalAlpha = 0.66;
            bracket(ctx, x, y, { ...options, splitX: [4, 2][quantStep(phase.t, 2)] });
            ctx.globalAlpha = 1;
            break;
        case 'peak':
            bracket(ctx, x, y, { ...options, color: PEAK });
            break;
        case 'follow':
            bracket(ctx, x + FAILURE_SHAKE[phase.step], y, options);
            break;
        default:
            bracket(ctx, x, y, options);
            break;
        }
    }

    // Phase 1.5 — the queued summary cards (screen tier, CSS px): every
    // batch's card from its cast-off, newest first, each at its frozen slip
    // and stepped clear of the cards above it and of every reserved rect.
    // Desktop shows at most SUMMARY_CARD_MAX and a `+N more` line; the `/m/`
    // profile one card and the count, always above the fleet bottom sheet.
    // `options.reserved` / `options.mobile` override the live rects and
    // profile (tests).
    drawScreenSummary(ctx, canvas, camera, now = Date.now(), options = {}) {
        if (postcardFrame() || this._theatreMode) return;
        const queue = this.queuedScreenSummaries(now);
        const latest = this.latestScreenSummary(now, queue);
        if (!latest || !canvas) return;
        if (!queue.length) queue.push(latest);
        const mobile = options.mobile ?? isMobileProfile();
        const cap = mobile ? SUMMARY_CARD_MAX_MOBILE : SUMMARY_CARD_MAX;
        const rects = options.reserved ?? getReservedRects() ?? [];
        const reserved = mobile ? [...rects] : rects;
        // The fleet card's bottom sheet may rise over the lower 56 % on /m/.
        if (mobile) {
            const top = Math.floor(canvas.height * (1 - MOBILE_SHEET_SHARE)) - 8;
            reserved.push({ left: 0, top, right: canvas.width, bottom: canvas.height });
        }
        const placed = [];
        let last = null;
        const layout = { reserved, placed, mobile };
        for (let i = 0; i < cap && i < queue.length; i++) {
            const box = this._drawSummaryCard(ctx, canvas, camera, queue[i], now, layout);
            if (box) {
                placed.push(box);
                last = box;
            }
        }
        // `+N more` counts every card actually left off: past the cap, and
        // any within it that found no clear spot.
        const overflow = queue.length - placed.length;
        if (overflow > 0 && last) this._drawSummaryOverflow(ctx, canvas, overflow, last, layout);
        return { placed: placed.length, overflow };
    }

    // The first clear spot `{ x, y }` for a `width` × `height` box at
    // (x, y): stepped down past each rect it meets (cards, reserved chrome),
    // else up above them, held inside the viewport's 14 px margin. When the
    // preferred column is blocked top to bottom (a full-height side panel),
    // the free columns beside each blocker are tried, nearest first. Null
    // when none fits.
    _summaryCardSpot(canvas, x, y, width, height, blockers) {
        const margin = 14;
        const maxX = canvas.width - width - margin;
        if (maxX < margin) return null;
        const clampX = (value) => Math.round(Math.max(margin, Math.min(maxX, value)));
        const preferred = clampX(x);
        const columns = [preferred];
        for (const rect of blockers) {
            columns.push(clampX(rect.left - SUMMARY_CARD_GAP - width), clampX(rect.right + SUMMARY_CARD_GAP));
        }
        columns.push(margin, maxX);
        const seen = new Set();
        const ordered = columns
            .filter((column) => (seen.has(column) ? false : (seen.add(column), true)))
            .sort((a, b) => (Math.abs(a - preferred) - Math.abs(b - preferred)) || (a - b));
        for (const column of ordered) {
            const top = this._summaryCardColumnSpot(canvas, column, y, width, height, blockers);
            if (top != null) return { x: column, y: top };
        }
        return null;
    }

    // The first clear top for the box in column `x` (see _summaryCardSpot).
    _summaryCardColumnSpot(canvas, x, y, width, height, blockers) {
        const minY = 14;
        const maxY = canvas.height - height - 14;
        if (maxY < minY) return null;
        const hits = (top) => blockers.find(rect => x < rect.right && x + width > rect.left && top < rect.bottom && top + height > rect.top);
        const clampY = (value) => Math.max(minY, Math.min(maxY, value));
        let top = clampY(y);
        for (let guard = 0; guard < 12; guard++) {
            const hit = hits(top);
            if (!hit) return top;
            top = hit.bottom + SUMMARY_CARD_GAP;
            if (top > maxY) break;
        }
        top = clampY(y);
        for (let guard = 0; guard < 12; guard++) {
            const hit = hits(top);
            if (!hit) return top;
            top = hit.top - SUMMARY_CARD_GAP - height;
            if (top < minY) return null;
        }
        return null;
    }

    _drawSummaryCard(ctx, canvas, camera, summary, now, { reserved = [], placed = [], mobile = false } = {}) {
        if (postcardFrame() || this._theatreMode) return null;
        const style = PUSH_STATUS_STYLE[summary.status] || PUSH_STATUS_STYLE.unknown;
        const profile = trafficProfile(summary.project, summary.branch);
        const age = this._batchSummaryAge(summary, now);
        const fade = this.motionScale === 0
            ? 1
            : Math.min(1, Math.max(0, (SCREEN_SUMMARY_MS - age) / 1600));
        if (fade <= 0) return null;

        const branch = normalizeRepoBranch(summary.branch);
        const project = `${middleTruncate(repoDisplayName(summary.project), 22)}${branch ? ` · ${middleTruncate(branch, 24)}` : ''}`;
        // The cargo the push carried, frozen on the card's first sight (a
        // late report never recounts a card already shown).
        const mark = this._batchMark(summary, now);
        const count = Number(mark?.cardCargoCount ?? summary.cargoCount ?? summary.shipCount ?? 0);
        const commitLabel = count === 1 ? '1 commit' : `${count} commits`;
        const push = this._batchPush(summary);
        // Phase 3.4 — a repo's first live landed push: "Maiden Voyage" in
        // its card's title (never a third banner over the harbor).
        const title = summary.status === 'success' && this.isMaidenVoyage(summary)
            ? `Maiden Voyage · ${middleTruncate(repoDisplayName(summary.project), 18)} · ${commitLabel}`
            : this._screenSummaryTitle(summary.status, commitLabel);
        const target = summary.targetRef && normalizeRepoBranch(summary.targetRef) !== branch
            ? ` → ${summary.targetRef}`
            : '';
        const detail = `${project}${target}`;
        const titleLine = shortGitLabel(title, 56, '…');
        const detailLine = shortGitLabel(detail, 60, '…');
        const who = push?.agentName ? `by ${push.agentName}` : '';
        const statusLine = [
            style.shortLabel.toUpperCase(),
            who,
            push?.reason ? middleTruncate(push.reason, 44) : '',
        ].filter(Boolean).join(' · ');
        ctx.save();
        ctx.font = WORLD_DISPLAY_FONT_8;
        const titleWidth = measureLabelText(ctx, titleLine);
        ctx.font = WORLD_BODY_FONT_11;
        const detailWidth = measureLabelText(ctx, detailLine);
        ctx.restore();
        const fit = Math.max(160, canvas.width - 28);
        const width = Math.min(fit, Math.min(500, Math.max(mobile ? 0 : 344, Math.max(titleWidth, detailWidth) + 76)));
        const height = 82;
        const origin = this._batchOrigin(summary, now);
        const screen = camera?.worldToScreen
            ? camera.worldToScreen(origin.x, origin.y)
            : { x: canvas.width - width / 2 - 18, y: 72 + height + 26 };
        const maxX = canvas.width - width - 14;
        const preferredX = Math.round(Math.max(14, Math.min(maxX, screen.x - width / 2)));
        const spot = this._summaryCardSpot(canvas, preferredX, Math.round(screen.y - height - 26), width, height, [...placed, ...reserved]);
        if (spot == null) return null;
        const x = spot.x;
        const y = Math.round(spot.y);

        ctx.save();
        ctx.globalAlpha = fade;
        // C5 — hard 2 px offset block replaces the blurred drop shadow.
        ctx.fillStyle = 'rgba(14, 8, 5, 0.46)';
        ctx.fillRect(x + 2, y + 2, width, height);
        ctx.fillStyle = style.panel;
        ctx.fillRect(x, y, width, height);
        // C5 — integer fillRect rims replace the 0.5-offset lineWidth-2 strokes.
        ctx.fillStyle = 'rgba(255, 224, 150, 0.34)';
        ctx.fillRect(x - 1, y - 1, width + 2, height + 2);
        ctx.fillStyle = style.panelBorder || style.accent;
        ctx.fillRect(x, y, width, 1);
        ctx.fillRect(x, y + height - 1, width, 1);
        ctx.fillRect(x, y + 1, 1, height - 2);
        ctx.fillRect(x + width - 1, y + 1, 1, height - 2);
        ctx.fillStyle = style.accent;
        ctx.fillRect(x, y, 7, height);
        ctx.fillStyle = profile.accent;
        ctx.fillRect(x + 9, y + 5, 4, height - 10);
        ctx.fillStyle = 'rgba(255, 239, 185, 0.13)';
        ctx.fillRect(x + 15, y + 6, width - 22, 1);
        ctx.fillRect(x + 15, y + height - 7, width - 22, 1);

        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.fillStyle = '#fff0b8';
        this._fillReadableText(ctx, fitLabelText(ctx, titleLine, width - 40), x + 26, y + 20);
        this._drawRepoLabelIcon(ctx, x + 27, y + 44, 8, profile);
        ctx.fillStyle = profile.labelText || profile.accent;
        ctx.font = WORLD_BODY_FONT_11;
        this._fillReadableText(ctx, fitLabelText(ctx, detailLine, width - 52), x + 38, y + 48);
        ctx.fillStyle = 'rgba(244, 232, 190, 0.62)';
        this._fillReadableText(ctx, fitLabelText(ctx, statusLine, width - 40), x + 26, y + 68);
        ctx.fillStyle = 'rgba(244, 232, 190, 0.22)';
        ctx.fillRect(x + 26, y + 56, Math.max(34, width - 46), 1);
        ctx.restore();
        return { left: x - 1, top: y - 1, right: x + width + 3, bottom: y + height + 3, batchId: summary.id };
    }

    // The overflow line under the last card (or above it when no room):
    // one compact plate, `+N more`.
    _drawSummaryOverflow(ctx, canvas, overflow, last, { reserved = [], placed = [] } = {}) {
        if (postcardFrame() || this._theatreMode) return null;
        const text = `+${overflow} more`;
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        const width = Math.ceil(measureLabelText(ctx, text)) + 16;
        ctx.restore();
        const preferredX = Math.round(Math.max(14, Math.min(canvas.width - width - 14, last.left + 1)));
        const spot = this._summaryCardSpot(canvas, preferredX, last.bottom + 2, width, SUMMARY_MORE_H, [...placed, ...reserved]);
        if (spot == null) return null;
        const x = spot.x;
        const y = Math.round(spot.y);
        ctx.save();
        ctx.fillStyle = 'rgba(14, 8, 5, 0.46)';
        ctx.fillRect(x + 2, y + 2, width, SUMMARY_MORE_H);
        ctx.fillStyle = PUSH_STATUS_STYLE.unknown.panel;
        ctx.fillRect(x, y, width, SUMMARY_MORE_H);
        ctx.fillStyle = 'rgba(255, 224, 150, 0.34)';
        ctx.fillRect(x, y, width, 1);
        ctx.fillRect(x, y + SUMMARY_MORE_H - 1, width, 1);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.font = WORLD_BODY_FONT_11;
        ctx.fillStyle = 'rgba(244, 232, 190, 0.82)';
        this._fillReadableText(ctx, text, x + 8, y + 12);
        ctx.restore();
        return { left: x, top: y, right: x + width, bottom: y + SUMMARY_MORE_H };
    }

    // U-P5 — the card says what happened: rejected and cancelled pushes
    // bring their commits back, they never "sent them to sea".
    _screenSummaryTitle(status, commitLabel) {
        if (status === 'success') return `${commitLabel} pushed`;
        if (status === 'failed') return `Push failed · ${commitLabel} still docked`;
        if (status === 'rejected') return `Push rejected · ${commitLabel} returned`;
        if (status === 'cancelled') return `Push cancelled · ${commitLabel} stay docked`;
        return `${commitLabel} sent to sea`;
    }

    // The push record behind a batch (its reason and agent).
    _batchPush(batch) {
        if (!batch?.id) return null;
        const direct = this.state.pushEvents.get(batch.id);
        if (direct?.batchId === batch.id || direct) return direct;
        for (const push of this.state.pushEvents.values()) {
            if (push.batchId === batch.id) return push;
        }
        return null;
    }

    // Phase 3 — every sailing position is a pure function of `now`: the
    // distance along a lane-graph path (HarborLayout.composeWaterPath) at
    // the hull's speed profile. Departures accelerate from rest and hold
    // cruise out along their open-sea corridor, level-keel, leaving on the
    // 4-step Bayer dissolve over their last tiles (never a sink); sea
    // entries reveal on the same order (never a rise) and slow into the
    // slot they will moor in; a rejected or cancelled push sails out,
    // stops, turns and comes back to its slot.
    // `_settleShipMotion` then eases any jump between these (P-D1/P-D2/P-D9).
    _shipDrawable(ship, now) {
        const startTile = this._shipStartTile(ship);
        const start = toWorld(startTile.tileX, startTile.tileY);
        let x = start.x;
        let y = start.y;
        let progress = 0;
        let castOff = 0;
        let castingOff = false;
        let inboundProgress = 0;
        let horizonProgress = 0;
        let extra = null;
        const priorPose = this._shipRenderPose.get(ship.id);
        let tailX = priorPose?.tailX ?? ship.tailX;
        let tailY = priorPose?.tailY ?? ship.tailY;
        let phase = priorPose?.phase ?? ship.phase;
        // The hull at `distance` along `path`, its tail a little astern (on
        // the first leg, the first leg's constant vector astern: sailTail).
        const place = (path, distance) => {
            const pos = sampleSailPath(path, distance);
            const tail = sailTail(path, distance, pos);
            x = pos.x;
            y = pos.y;
            tailX = tail.x;
            tailY = tail.y;
            return pos;
        };

        if (ship.status === 'departing') {
            const path = sailPath(this._shipRouteTiles(ship));
            const startedAt = ship.departStartedAt || now;
            const elapsed = Math.max(0, now - startedAt);
            // Phase 0.1 — the reducer's clock (HarborState.departureTimeline):
            // the cast-off, the piecewise voyage and the dissolve window, so
            // the last visible texel lands on the reducer's `retireAt`.
            // Phase 1.4 — a force push (`isForcePush`) sails the same full
            // open-sea corridor on that clock, its voyage planned at
            // FORCE_SPEED_SCALE: no short fixed run, no sink.
            const timeline = Number.isFinite(Number(ship.departStartedAt))
                ? departureTimeline(ship)
                : departureTimeline({ ...ship, departStartedAt: startedAt });
            const runLength = path.length;
            // Past its last visible texel the hull is gone (the reducer
            // retires it on its next pass: no invisible tail).
            if (this.motionScale > 0 && now > timeline.visualEndAt) return null;
            if (this.motionScale > 0 && now < timeline.castOffEndAt) {
                // Cast-off: the mooring lines come in; the hull holds on its
                // mooring, bow already on its first leg.
                castingOff = true;
                phase = 'casting-off';
                castOff = elapsed / CAST_OFF_MS;
                place(path, 0);
            } else {
                if (phase === 'casting-off') phase = 'departing';
                // A hull turned from its return is already under way: no cast-off.
                const sailElapsed = Math.max(0, now - timeline.castOffEndAt);
                progress = this.motionScale === 0 ? 1 : Math.max(0, Math.min(1, sailElapsed / Math.max(1, timeline.sailMs)));
                // The reducer's share of its route, laid onto the path drawn
                // here (its start may be where the hull was drawn).
                const distance = this.motionScale === 0 ? runLength : sampleDepartureFraction(timeline.voyage, sailElapsed) * runLength;
                const pos = place(path, distance);
                const dissolveMs = timeline.visualEndAt - timeline.dissolveStartAt;
                horizonProgress = dissolveMs > 0
                    ? clamp((now - timeline.dissolveStartAt) / dissolveMs, 0, 1)
                    : (now >= timeline.visualEndAt ? 1 : 0);
                extra = { remainingTiles: Math.max(0, runLength - distance), sailedTiles: distance };
                // v0.23 A5 — a slow serpentine weave across the heading, by
                // distance sailed, so a convoy never moves dead-straight; and
                // P-D6 — an echelon: odd and even convoy members stand a third
                // of a tile to either side of the lead's track where the water
                // is wide enough.
                if (this.motionScale > 0) {
                    const { swayPhase } = this._shipPhases(ship);
                    const sway = Math.sin(distance * 1.4 + swayPhase) * 3 * Math.min(1, distance / 2);
                    const index = Math.max(0, Number(ship.convoy?.index ?? ship.departSquadIndex) || 0);
                    const side = index === 0 ? 0 : (index % 2 ? 1 : -1);
                    // Phase 3.2 — the echelon is laid in tile space (one
                    // isotropic ground offset, verified clear of land, buoys
                    // and props with the weave's own reach budgeted), then
                    // projected to world px: never a screen-space offset
                    // stretched twice down the iso slope. The combined
                    // displacement (echelon + weave) is validated once more
                    // at the final hull position; the weave scales down
                    // where it alone would carry the hull ashore.
                    const lateral = convoyLateralOffset(pos, { x: tailX, y: tailY }, {
                        sway,
                        side,
                        ramp: Math.min(1, distance / 3),
                        hullClearance: harborHullClearance(ship),
                    });
                    // The tail shifts with the hull: the weave never turns it.
                    const lateralX = lateral.dx;
                    const lateralY = lateral.dy;
                    x += lateralX;
                    y += lateralY;
                    tailX += lateralX;
                    tailY += lateralY;
                }
                if (progress >= 1 && this.motionScale === 0) return null;
                // Phase 1.5 — where its last texel goes, the quiet farewell.
                if (horizonProgress > 0) this._noteFarewell(ship, x, y, timeline.visualEndAt, tailX, tailY);
            }
        } else if (ship.status === 'exiting') {
            // Phase 1.6 — an inbound cutter whose dwell ran out weighs anchor
            // (INBOUND_EXIT_WEIGH_MS at its mooring), then sails out along
            // the open-sea corridor the reducer bound (`exitToId`) on the
            // departure planner's piecewise clock, and dissolves on the
            // 4-step Bayer order (with the wake taper) over its last tiles.
            const timeline = inboundExitTimeline(ship);
            const route = inboundExitRouteTiles(ship);
            if (!timeline || route.length < 2) {
                if (this.motionScale === 0) return null;
            } else {
                if (this.motionScale === 0 || now > timeline.visualEndAt) return null;
                const path = sailPath(route);
                if (now <= timeline.weighEndAt) {
                    phase = 'weighing';
                    place(path, 0);
                } else {
                    phase = 'exiting';
                    const sailElapsed = now - timeline.weighEndAt;
                    progress = clamp(sailElapsed / Math.max(1, timeline.voyage.sailMs), 0, 1);
                    const distance = sampleDepartureFraction(timeline.voyage, sailElapsed) * path.length;
                    place(path, distance);
                    const dissolveMs = timeline.visualEndAt - timeline.dissolveStartAt;
                    horizonProgress = dissolveMs > 0
                        ? clamp((now - timeline.dissolveStartAt) / dissolveMs, 0, 1)
                        : (now >= timeline.visualEndAt ? 1 : 0);
                    extra = { remainingTiles: Math.max(0, path.length - distance) };
                }
            }
        } else if (ship.status === 'rejecting' || ship.status === 'cancelling') {
            // Boomerang (rejected): out about half the way to open water over
            // BOOMERANG_OUT_MS, then back to its slot over BOOMERANG_IN_MS.
            // 5.11 — a cancelled push only stands off a short way and turns,
            // half each of CANCEL_RETURN_MS. Both legs start and end at rest.
            const rejecting = ship.status === 'rejecting';
            // Phase 3.1 — return-path parity: the origin, home and corridor
            // the reducer bound for this return (`boomerangFromTile` /
            // `boomerangHomeTile` / `boomerangExitId`), when persisted, so
            // the drawn hull samples the very clearance-verified path
            // HarborState.returnVoyageTile does.
            const boundFrom = finiteShipTile(ship.boomerangFromTile);
            const boundHome = finiteShipTile(ship.boomerangHomeTile);
            const boundExit = ship.boomerangExitId ? String(ship.boomerangExitId) : '';
            const returnFrom = boundFrom || startTile;
            const routeShip = boundExit ? { ...ship, departExitId: boundExit } : ship;
            const path = sailPath(boundFrom || boundExit
                ? composeWaterRouteTiles(returnFrom, routeShip)
                : this._shipRouteTiles(ship));
            const startedAt = (rejecting ? ship.boomerangStartedAt : ship.cancelReturnStartedAt) || now;
            const elapsed = Math.max(0, now - startedAt);
            const outMs = rejecting ? BOOMERANG_OUT_MS : CANCEL_RETURN_MS / 2;
            const inMs = rejecting ? BOOMERANG_IN_MS : CANCEL_RETURN_MS / 2;
            // Phase 3.1 — the clearance-verified reach the reducer bound
            // (`boomerangReachTiles` / `cancelReachTiles`, else the same
            // verified computation over this route): the drawn apex and
            // HarborState.returnVoyageTile share one value.
            const apex = shipReturnReachTiles(routeShip, {
                rejecting,
                startTile: returnFrom,
                route: path.tiles,
                ...(boundHome ? { homeTile: boundHome } : null),
            });
            let phaseProgress;
            let outbound = true;
            if (elapsed < outMs) {
                phaseProgress = elapsed / outMs;
                place(path, apex * easedDeparture(phaseProgress));
                progress = (apex * easedDeparture(phaseProgress)) / Math.max(0.001, path.length);
            } else {
                outbound = false;
                phaseProgress = Math.min(1, (elapsed - outMs) / inMs);
                // Home to its slot in the fleet as it will be, unless that
                // lies across the water: then to where it left (a relocation
                // sails the rest once it has redocked).
                const target = this._dockTargets.get(ship.id);
                const home = boundHome
                    || (target && tileDistance(target, returnFrom) < RELOCATE_TILES * 1.6 ? target : returnFrom);
                const back = sailPath(composeWaterPath(sailPathTile(path, apex), home));
                place(back, back.length * easedDeparture(phaseProgress));
                progress = (apex * (1 - easedDeparture(phaseProgress))) / Math.max(0.001, path.length);
            }
            extra = rejecting
                ? { boomerangOutbound: outbound, boomerangPhaseProgress: phaseProgress }
                : { cancelPhaseProgress: Math.min(1, elapsed / CANCEL_RETURN_MS) };
        } else if (ship.status === 'arriving' || ship.status === 'anchored') {
            // 3.2 — inbound: a pull sails to the slot it will moor in (the
            // tentative layout, `_dockTargets`), a fetch or an opened PR to
            // its roadstead mooring, from the horizon; W7.9 — a merged PR
            // from its mooring to a quay berth.
            const moorsOut = ship.arrivingKind === 'fetch' || ship.arrivingKind === 'pr';
            const field = harborWaterField();
            const dockTile = moorsOut
                ? field.nearestClear(ship.inboundRoadsteadTile || HARBOR_ROADSTEAD_FALLBACK_TILE, harborHullClearance(ship))
                : (this._dockTargets.get(ship.id) || field.nearestClear(startTile, harborHullClearance(ship)));
            let path;
            if (ship.arrivingKind === 'pr-merge' && ship.prFromTile) {
                path = sailPath(composeWaterPath(ship.prFromTile, dockTile));
            } else {
                path = sailPath(composeInboundRouteTiles(dockTile, { ...ship, departFromTile: dockTile }));
            }
            const startedAt = ship.arrivingStartedAt || now;
            const duration = Math.max(1, Number(ship.arrivingDuration) || INBOUND_DURATION_MS);
            const elapsed = Math.max(0, now - startedAt);
            inboundProgress = this.motionScale === 0 ? 1 : Math.max(0, Math.min(1, elapsed / duration));
            // Slows into its mooring: the departure profile run backwards.
            const distance = this.motionScale === 0 || inboundProgress >= 1
                ? path.length
                : path.length - harborSailDistance(duration - elapsed, path.length, duration);
            place(path, distance);
            // Phase 1.6 — only a genuine sea entry rises out of the open sea
            // on the reveal; a moored PR's merge crossing the harbor to its
            // quay stays whole.
            if (this._shipSeaEntry(ship)) horizonProgress = clamp(1 - distance / HORIZON_DISSOLVE_TILES, 0, 1);
        }

        if (ship.id) this._shipRenderPose.set(ship.id, { tailX, tailY, phase });

        return {
            kind: 'harbor-traffic',
            sortY: y,
            payload: {
                ...ship,
                type: 'ship',
                x,
                y,
                tailX,
                tailY,
                ...(phase !== undefined ? { phase } : null),
                progress,
                castingOff,
                castOffProgress: castOff,
                inboundProgress,
                horizonProgress,
                revealClockNow: now,
                elapsed: Math.max(0, now - (ship.departStartedAt || ship.exitStartedAt || ship.arrivingStartedAt || ship.boomerangStartedAt || ship.cancelReturnStartedAt || now)),
                scuttleElapsed: ship.status === 'scuttling' ? Math.max(0, now - (ship.scuttleStartedAt || now)) : 0,
                ...extra,
            },
        };
    }

    // Phase 2.5 — one answer per hull per frame to "does scenery in front
    // of it hide its marks and lamps?", stored on `item.marksHidden` and read
    // by the marks pass (_drawShip), the lamp budget (_litLampItems, so
    // lampLightSources), drawLampGlow and drawLampCuts alike. Two occluder
    // families:
    // - DrawablePass sorts a hull behind a split building by depth
    //   (`behindBuilding`, with the building drawable that sorts over it);
    // - `behindOccludingProps`: the standing props sorted in front of it
    //   (the Terrace apron and pillars, the World Ash in its live lean
    //   frame), each a descriptor with a `hitTest(x, y)` (its own alpha
    //   mask, lean included), or a sprite id (`id` / `entry.id`) at
    //   `wx`/`wy` (+ `dx`/`dy`, the lean offset) tested against that
    //   sprite's mask, or failing both its `bounds` box.
    // Either hides the marks only where its drawn pixels cover the hull on
    // screen: the masthead (where flag and anchor light fly) or most of a
    // 3 x 3 grid over the frame. A hull beside the slim Lighthouse tower
    // keeps its flag, plate and night lamps.
    //
    // The verdict is cached per frame on everything it reads; the occluder
    // list is a pooled array DrawablePass refills in place, so its
    // `behindOccludingPropsVersion` (bumped on every write) is part of the
    // stamp. Each fresh verdict also gates the hull's native record
    // emission (_gateHullEmissive), so GPU and Canvas drop the same lamps.
    _marksHidden(item) {
        if (!item) return false;
        const props = Array.isArray(item.behindOccludingProps) && item.behindOccludingProps.length ? item.behindOccludingProps : null;
        const propsVersion = item.behindOccludingPropsVersion || 0;
        const behind = item.behindBuilding === true;
        const building = behind ? item.behindBuildingDrawable || null : null;
        const stamp = item._marksHiddenStamp;
        if (stamp && stamp.serial === this._hullFrameSerial && stamp.pose === item.pose
            && stamp.behind === behind && stamp.building === building && stamp.props === props
            && stamp.propsVersion === propsVersion) {
            return item.marksHidden === true;
        }
        let hidden = false;
        if (behind || props) {
            const hit = [];
            if (behind) hit.push(this._buildingMaskTest(building));
            if (props) for (const prop of props) hit.push(this._propMaskTest(prop));
            hidden = hit.some(test => this._poseCovered(item.pose, test));
        }
        item.marksHidden = hidden;
        item._marksHiddenStamp = { serial: this._hullFrameSerial, pose: item.pose, behind, building, props, propsVersion };
        this._gateHullEmissive(item, hidden);
        return hidden;
    }

    // Phase 2 — the native `harbor:hull:*` record's emissive gate follows
    // the verdict: 0 while the hull's marks hide (no uncovered stern lamp
    // on GPU while Canvas drops every lamp of the hull), the lamp strength
    // again once they show.
    _gateHullEmissive(item, hidden) {
        const lamps = item?.pose?.lamps;
        const records = item?.records;
        if (!lamps || !records?.length) return;
        const gate = hidden ? 0 : lamps.strength;
        for (const record of records) {
            if (record && record.emissiveSource !== undefined) record.emissiveGate = gate;
        }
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

    // (x, y) → covered by the building's drawn pixels; `true` (covers all)
    // when no mask can be read, as a body behind a building drops its name.
    // That includes a mask still loading: SpriteRenderer.hitTest answers
    // false without one, which would fly the marks through the building.
    _buildingMaskTest(building) {
        const sprites = this.sprites;
        if (!building?.entry?.id || typeof sprites?.hitTest !== 'function') return true;
        const id = building.entry.id;
        if (sprites.assets?.getMask?.(id) == null) return true;
        const [ax, ay] = sprites.assets?.getAnchor?.(id) || [0, 0];
        const dx = Math.round(building.wx - ax);
        const dy = Math.round(building.wy - ay);
        return (x, y) => sprites.hitTest(id, x, y, dx, dy);
    }

    // (x, y) → covered by an occluding prop's drawn pixels, or null when the
    // descriptor names no mask, sprite or box (it hides nothing).
    _propMaskTest(prop) {
        if (!prop || typeof prop !== 'object') return null;
        if (typeof prop.hitTest === 'function') return (x, y) => prop.hitTest(x, y) === true;
        if (typeof prop.getMask === 'function') {
            const alpha = prop.getMask();
            const w = Number(alpha?.w ?? alpha?.width);
            const h = Number(alpha?.h ?? alpha?.height);
            const ox = Number(alpha?.x ?? prop.x);
            const oy = Number(alpha?.y ?? prop.y);
            if (alpha?.mask && w > 0 && h > 0 && Number.isFinite(ox) && Number.isFinite(oy)) {
                const rx = Math.round(ox);
                const ry = Math.round(oy);
                const mask = alpha.mask;
                return (x, y) => {
                    const lx = Math.floor(x) - rx;
                    const ly = Math.floor(y) - ry;
                    if (lx < 0 || lx >= w || ly < 0 || ly >= h) return false;
                    return mask[ly * w + lx] > 0;
                };
            }
        }
        const id = prop.id || prop.entry?.id || prop.spriteId || null;
        const sprites = this.sprites;
        if (id && typeof sprites?.hitTest === 'function' && Number.isFinite(Number(prop.wx)) && Number.isFinite(Number(prop.wy))
            && sprites.assets?.getMask?.(id) != null) {
            const [ax, ay] = sprites.assets?.getAnchor?.(id) || [0, 0];
            const dx = Math.round(Number(prop.wx) - ax + (Number(prop.dx) || 0));
            const dy = Math.round(Number(prop.wy) - ay + (Number(prop.dy) || 0));
            return (x, y) => sprites.hitTest(id, x, y, dx, dy);
        }
        const b = prop.bounds;
        if (b && [b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)) {
            return (x, y) => x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1;
        }
        if (Number.isFinite(prop.x) && Number.isFinite(prop.y) && prop.width > 0 && prop.height > 0) {
            const x0 = prop.x;
            const y0 = prop.y;
            const x1 = x0 + prop.width;
            const y1 = y0 + prop.height;
            return (x, y) => x >= x0 && x < x1 && y >= y0 && y < y1;
        }
        return null;
    }

    // Whether a mask test covers a hull pose's masthead or 5 of 9 grid
    // points over its frame.
    _poseCovered(pose, test) {
        if (test === true) return true;
        if (typeof test !== 'function') return false;
        if (!pose?.strip) return true;
        const mast = hullMasthead(pose);
        if (test(mast.x, mast.y)) return true;
        const g = hullGeometry(pose);
        let covered = 0;
        for (let j = 1; j <= 3; j++) {
            for (let i = 1; i <= 3; i++) {
                if (test(g.x + g.width * i / 4, g.y + g.height * j / 4)) covered++;
            }
        }
        return covered >= 5;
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
        const alpha = this._shipAlpha(ship);
        if (alpha <= 0.02) return;
        // A hull the Harbor hides takes its flags and plates with it, as a
        // body behind a building drops its name.
        if (this._marksHiddenBehindBuilding(ship)) return;
        if (ship.releaseSail) {
            this._drawReleaseSailMarks(ctx, ship);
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
        const revealStep = this._shipRevealLevel(ship) >> 2;
        const whole = revealStep > 3;
        const flagged = revealStep > 2;
        if (revealStep <= 0) return;
        ctx.save();
        // Four held pairs of foam marks move away from the amended hull.
        const amendFlashAt = Number(ship.amendFlashAt) || 0;
        const elapsed = amendFlashAt ? Math.max(0, Date.now() - amendFlashAt) : Infinity;
        const markAlpha = alpha;
        if (whole && elapsed < 400 && this.motionScale > 0) {
            this._drawAmendFlash(ctx, ship, profile, Math.floor(elapsed / 100));
        }
        if (!hullStrip(this.sprites?.assets, shipClass.spriteId)) {
            this._drawFallbackBoat(ctx, ship.x, ship.y, markAlpha, shipClass, profile);
        }
        if (revealStep > 3) this._drawShipClassOverlay(ctx, ship, markAlpha, profile, shipClass, zoom);
        if (revealStep > 2) this._drawRepoFlag(ctx, ship, zoom, markAlpha, profile, shipClass);
        if (whole && ship.status === 'departing') this._drawDepartureLantern(ctx, ship, shipClass);
        // U-P6 — one small heraldry shield per repo fleet, on its lead.
        if (ship.repoFleetLead && ship.status === 'docked' && revealStep > 3) {
            this._drawRepoShield(ctx, ship, zoom, markAlpha, profile, shipClass);
        }
        // 4.17 / V-R4: bunting to the next docked sibling of the same branch
        // squad, only from z2 up (at z1 it read as scribbles across hulls).
        if (ship.buntingNext && ship.status === 'docked' && zoom >= 2 && revealStep > 3) {
            this._drawSquadBunting(ctx, ship, ship.buntingNext, zoom, markAlpha, profile);
        }
        ctx.restore();

        if (ship.status === 'departing' && ship.convoy && whole) {
            if (ship.convoyNext) {
                this._drawReleaseConvoyLine(ctx, ship, ship.convoyNext, zoom, markAlpha, profile);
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
            this._drawRejectedCautionFlag(ctx, ship, zoom, shipClass);
        }
        if (ship.prShip && flagged) {
            this._drawPullRequestPennant(ctx, ship, zoom, shipClass);
            if (this.checksStateForShip(ship)?.outcome === 'pass') {
                this._drawChecksPassPennant(ctx, ship, zoom, shipClass);
            }
        }
        // Boomerang collision flare at apex (~50% of phase 1).
        if (ship.status === 'rejecting' && ship.boomerangOutbound && Number(ship.boomerangPhaseProgress || 0) > 0.92) {
            this._drawCollisionFlare(ctx, ship.x, ship.y, Math.min(1, (Number(ship.boomerangPhaseProgress) - 0.92) / 0.08));
        }
        // Phase 1.4 — a force push (`--force`, `--force-with-lease`,
        // `--force-if-includes`) flies its storm / warning pennant on every
        // hull class, skiff to stack50, until the hull dissolves past its
        // flags; `--force-if-includes` adds its underline on the repo flag.
        // Only a landed force push sails under it: a docked hull back from a
        // failed, rejected or cancelled force push keeps its plain flag (and
        // its caution flag never shares the masthead with the storm cloth).
        if (forcePennantFlies(ship, flagged)) {
            this._drawForcePennant(ctx, ship, zoom, shipClass);
            if (ship.pushForce === 'includes') this._drawForceIncludesUnderline(ctx, ship, zoom, shipClass);
        }
        // Flagship/dreadnought hoist a secondary pennon at cast-off end.
        if (flagged && (shipClass.key === 'flagship' || shipClass.key === 'dreadnought')
            && ship.status === 'departing'
            && Number(ship.elapsed || 0) >= CAST_OFF_MS
            && Number(ship.elapsed || 0) < CAST_OFF_MS + 1200) {
            this._drawSecondaryPennon(ctx, ship, zoom, profile, shipClass);
        }
        // 3.6 — untethered (no remote) flagship gets a broken-rope chevron.
        if (ship.untetheredFlag && flagged) {
            this._drawUntetheredFlag(ctx, ship, zoom, profile, shipClass);
        }
        // 3.6 — detached HEAD ships get a checkered band on the flag.
        if (ship.detachedHead && !ship.branch && flagged) {
            this._drawDetachedHeadBand(ctx, ship, zoom, shipClass);
        }
        // 3.6 — amended commits show a superscript on the flag.
        if (Number(ship.amendCount || 0) > 0 && flagged) {
            this._drawAmendSuperscript(ctx, ship, zoom, shipClass);
        }
        // Plates, glyphs, crates and the hover label need the whole hull.
        if (!whole) return;
        // 3.2 — inbound pull/fetch ships carry crates per incoming-commit count.
        if (ship.isInbound && Number(ship.inboundCargoCount || 0) > 0) {
            this._drawInboundCrates(ctx, ship, zoom, profile, shipClass);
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

    // The tide's lift for one ship: moored (docked or at anchor, not under
    // way, not mid storage transfer, not a release sloop) only. A state step,
    // never animated; it holds under reduced motion.
    _shipTideLift(ship = {}) {
        if (!this._tideLift) return 0;
        if (ship.status !== 'docked' && ship.status !== 'anchored') return 0;
        if (ship.storageTransfer || ship.releaseSail || this._shipUnderWay(ship)) return 0;
        return this._tideLift;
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

    // The whole-texel rise every mark of a ship rides (positive = up): its
    // heave plus a moored hull's tide lift.
    _shipBob(ship = {}) {
        return this._shipHeave(ship) + this._shipTideLift(ship);
    }

    // Keep the waiting convoy at anchor until each pack's own turn. A
    // publication that caught a returning hull has no mooring to release.
    _sailStep(ship) {
        if (ship.releaseSail || ship.storageTransfer || ship.relocating) return FULL_SAIL;
        if (ship.status === 'anchored') return 0;
        if (ship.status === 'rejecting' && ship.boomerangOutbound !== false) return FULL_SAIL;
        if (ship.status === 'docked' || ship.status === 'scuttling'
            || ship.status === 'rejecting' || ship.status === 'cancelling') return 0;
        if (!(this.motionScale > 0) || ship.status !== 'departing' || ship.pushStatus !== 'success'
            || !ship.castingOff || ship.turnedFromReturn) return FULL_SAIL;
        return clamp(Math.floor(((ship.castOffProgress || 0) - 0.1) * 7), 0, FULL_SAIL);
    }

    // v0.23 A3 / 3.8 — per-ship vertical heave in whole texels (positive = up),
    // phase-seeded off the ship id so a docked flock heaves out of sync.
    // Departing hulls heave harder. Zero under reduced motion.
    _shipHeave(ship = {}) {
        if (this.motionScale <= 0) return 0;
        const { bobPhase, swayPhase } = this._shipPhases(ship);
        const swell = Math.sin(this.frame * 0.032 + bobPhase);
        const chop = Math.sin(this.frame * 0.058 + swayPhase);
        const underSail = ship.status === 'departing' && !ship.castingOff;
        return Math.round((swell * 0.88 + chop * 0.32) * (underSail ? 1.7 : 1));
    }

    // v0.23 A3 / 3.8 — hull roll in degrees (~±1.5°, ~±2.9° departing), a
    // slower off-phase sine so roll and bob never lock. It only selects one of
    // the five baked roll frames (rollFrameIndex); nothing rotates at draw
    // time. Upright under reduced motion.
    _shipRoll(ship = {}) {
        if (this.motionScale <= 0) return 0;
        // Phase 2.4 — a turn beat holds its heel (one baked frame per beat).
        if (ship.turnHeel) return ship.turnHeel;
        const { bobPhase, swingPhase } = this._shipPhases(ship);
        const roll = Math.sin(this.frame * 0.024 + bobPhase + 0.7) * 1.15
            + Math.sin(this.frame * 0.041 + swingPhase) * 0.35;
        if (ship.status !== 'departing') return roll;
        if (!ship.castingOff) return roll * 1.9;
        // The canvas fills, the mast heels once, then the keel rights.
        const pull = clamp(((ship.castOffProgress || 0) - 0.34) / 0.66, 0, 1);
        const side = ship.heading === 'sw' || ship.heading === 'nw' ? -1 : 1;
        return roll * (1 + 0.9 * pull) + side * 2.4 * Math.sin(Math.PI * pull);
    }

    // A new commit fades in as it slides off its slipway. Phase 0.3 —
    // every other coming and going (departures over the horizon, arrivals,
    // scuttles, pack ghosts, the release sloop) is the level-keel 4-step
    // Bayer dissolve (_shipRevealLevel), at full strength.
    _shipAlpha(ship = {}) {
        if (ship.releaseSail) return 1;
        if (ship.status === 'scuttling' || ship.status === 'departing' || ship.ghost) return 1;
        if (ship.status === 'arriving') return 1;
        return ship.launchAlpha ?? 1;
    }

    // Phase 0.3 — Bayer texels kept (of 16: 16, 12, 8, 4 or 0) for a hull
    // coming or going: the release sloop on its own reveal, a scuttled
    // commit dissolving where it lay, a pack ghost into its lead, a
    // departure over its timeline's dissolve window, an arrival backwards.
    _shipRevealLevel(ship = {}) {
        if (ship.releaseSail) return Math.max(0, Math.min(16, Math.round((ship.releaseAlpha ?? 1) * 4) * 4));
        if (ship.status === 'scuttling') {
            if (!(this.motionScale > 0)) return 16;
            return dissolveKeepLevel(Math.max(0, Number(ship.scuttleElapsed) || 0) / SCUTTLE_MS);
        }
        if (ship.ghost) return dissolveKeepLevel(1 - (Number(ship.launchAlpha ?? 1)));
        if (ship.status === 'departing' || ship.status === 'arriving' || ship.status === 'exiting') {
            if (!(this.motionScale > 0)) return 16;
            // Phase 1.6 — a local roadstead → quay transfer stays whole.
            const base = ship.status === 'arriving' && !this._shipSeaEntry(ship)
                ? 16
                : dissolveKeepLevel(Number(ship.horizonProgress) || 0);
            // P1-Fix-B — a cutter turned back mid-dissolve (its exit
            // forgotten for a merge) steps back up from where its dissolve
            // stood, one Bayer step per RELEASE_SAIL_ARRIVE_STEP_MS, never a
            // snap from its last step to whole.
            return ship.status === 'arriving' ? Math.min(base, this._revealBackLevel(ship)) : base;
        }
        return 16;
    }

    // The reveal-back of an arrival that turned back mid-dissolve:
    // `revealFromKeep` (< 16) at `revealFromAt`, then +4 texels of 16 per
    // RELEASE_SAIL_ARRIVE_STEP_MS until whole (16 when none applies).
    _revealBackLevel(ship = {}) {
        const from = Number(ship.revealFromKeep);
        const at = Number(ship.revealFromAt);
        if (!Number.isFinite(from) || from >= 16 || !Number.isFinite(at)) return 16;
        const now = Number.isFinite(Number(ship.revealClockNow))
            ? Number(ship.revealClockNow)
            : (this._hullFrameNow ?? Date.now());
        const steps = Math.floor(Math.max(0, now - at) / RELEASE_SAIL_ARRIVE_STEP_MS);
        const start = Math.max(0, Math.min(16, Math.floor(from / 4) * 4));
        return Math.min(16, start + steps * 4);
    }

    // Phase 1.6 — whether an arrival rises out of the open sea (a pull, a
    // fetch, a PR create, a merge with no cutter waiting): the reducer's
    // `seaEntry` / `fromSea`, else (a hull planned before them) any arrival
    // but a moored PR's merge crossing from its roadstead.
    _shipSeaEntry(ship = {}) {
        if (ship.seaEntry === false || ship.fromSea === false) return false;
        if (ship.seaEntry === true || ship.fromSea === true) return true;
        return !(ship.arrivingKind === 'pr-merge' && ship.prFromTile);
    }

    // 3.8 — the whole-texel hull pose the harbor-hulls category draws: roll
    // frame, bob, a 4-step alpha, the V wake while under way, and the
    // repo-accent livery stripe on skiffs (baked into a cached strip copy).
    // Phase 0.3 — a hull coming or going is a bayerDissolveStrip at its
    // reveal level (`reveal` 0..1, `revealStep` 0..4), level-keel and at
    // full strength, its lamps out until it is whole again.
    _hullPose(ship) {
        const shipClass = this._shipClass(ship);
        let strip = this._hullStripFor(ship, shipClass);
        if (!strip) return null;
        const alpha = Math.round(this._shipAlpha(ship) * 4) / 4;
        if (alpha <= 0) return null;
        const keep = this._shipRevealLevel(ship);
        if (keep <= 0) return null;
        if (shipClass.key === 'skiff') {
            const accent = trafficProfile(ship.project, ship.branch).accent;
            strip = liveryStrip(strip, accent, 4 + (stableHash(`${ship.id || ''}:skiff`) % 4));
        }
        const sailStep = this._sailStep(ship);
        strip = riggedHullStrip(strip, sailStep);
        const reveal = keep / 16;
        // Phase 3.3 — the undissolved strip (livery included): the hull's
        // hit mask is its alpha, whatever dissolve step it draws.
        const baseStrip = strip;
        // Phase 1.3 — a leaving hull builds its dissolve masks ahead of its
        // last stretch, one mask per frame across the harbor.
        if (keep >= 16) this._prebuildDissolve(ship, strip);
        if (keep < 16) strip = bayerDissolveStrip(strip, reveal);
        const frame = rollFrameIndex(this._shipRoll(ship));
        // 5.3 — lamps from dusk to dawn. M05-5 riding lights: moored, one
        // anchor light (the masthead); under way, every lamp, lit in one held
        // step as the ship casts off. Keyed on the ship's own motion, never
        // on agents. Below full reveal a hull carries no lamps (no per-level
        // masked lamp canvases: clearing them puts out every glow, cut and
        // bloom in one step).
        const allLamps = this._lampsLit && reveal >= 1 ? hullLampStrip(this.sprites?.assets, strip) : null;
        const underWay = this._shipUnderWay(ship);
        const litForDeparture = ship.status === 'departing' && ship.pushStatus === 'success' && sailStep === FULL_SAIL;
        const lamps = allLamps && !underWay && !litForDeparture ? anchorLampStrip(allLamps, strip) : allLamps;
        const revealStep = keep >> 2;
        // Phase 1.3 — the 3-step V-wake taper rides the reveal: full while
        // whole and on the first dissolve step, then 2 and the brief
        // trailing foam (1) on the last one (keep 4); none once the hull is
        // gone (revealStep 0). Each step shortens only the open-water tail
        // astern of the hull, so all three read on every hull class.
        const taperStep = Math.max(0, Math.min(3, revealStep));
        const wake = taperStep > 0 && underWay ? this._wakeHeading(ship, shipClass) : null;
        if (wake) wake.taperStep = taperStep;
        return {
            id: ship.id || `${ship.x},${ship.y}`,
            strip,
            baseStrip,
            sailStep,
            lamps,
            direction: strip.direction,
            bowX: strip.bowX,
            frame,
            x: ship.x,
            y: ship.y,
            bob: this._shipHeave(ship),
            tide: this._shipTideLift(ship),
            alpha,
            reveal,
            revealStep,
            taperStep,
            // The waterline collar hugs a whole hull at rest, or a scuttled
            // one dissolving where it lay; never a pack ghost, a hull
            // dissolving over the horizon or the dissolving release sloop.
            collar: !ship.ghost && (keep >= 16 || ship.status === 'scuttling'),
            // On the last dissolve step the V wake is lost with the hull.
            wake,
        };
    }

    // Phase 1.3 — lazy dissolve pre-build: a departing or exiting hull,
    // still whole, within DISSOLVE_PREBUILD_TILES of its route's end builds
    // the next of its three dissolve masks; one mask per frame across the
    // harbor, so a convoy entering its last tiles together never spikes.
    _prebuildDissolve(ship, strip) {
        if (!(this.motionScale > 0) || !strip) return false;
        if (ship.status !== 'departing' && ship.status !== 'exiting') return false;
        const remaining = Number(ship.remainingTiles);
        if (!Number.isFinite(remaining) || remaining > DISSOLVE_PREBUILD_TILES) return false;
        if (this._dissolvePrebuildFrame === this.frame) return false;
        if (!prebuildBayerDissolveLevel(strip)) return false;
        this._dissolvePrebuildFrame = this.frame;
        return true;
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
                ? this._releaseSailProjectedPxPerFrame(item) * zoom
                : this._hullWorldSpeed(item) / 60 * zoom;
            if (pxPerFrame > threshold) return true;
        }
        return false;
    }

    // FP-1b — a release sloop's projected screen travel over one 60 Hz frame
    // at zoom 1 (world px): the distance between two consecutive samples of
    // its route on the iso plane (toWorld's 2:1 projection), never its raw
    // ground speed, so a sloop crossing an iso-foreshortened leg is not
    // counted at its ground pace.
    _releaseSailProjectedPxPerFrame(item) {
        let sail = null;
        for (const entry of this._releaseSails.values()) if (entry.id === item.id) sail = entry;
        if (!sail || sail.castOffAt == null || sail.still || !sail.path) return 0;
        const t = Math.max(0, (this._hullFrameNow ?? Date.now()) - sail.castOffAt);
        const d0 = this._releaseSailDistance(t);
        const d1 = this._releaseSailDistance(t + FAST_HULL_FRAME_MS);
        const a = sampleSailPath(sail.path, d0);
        const b = sampleSailPath(sail.path, d1);
        return Math.hypot(b.x - a.x, b.y - a.y);
    }

    // A drawn hull's world speed (px/s).
    _hullWorldSpeed(item) {
        if (item.releaseSail) {
            let sail = null;
            for (const entry of this._releaseSails.values()) if (entry.id === item.id) sail = entry;
            if (!sail || sail.castOffAt == null || sail.still) return 0;
            const t = Math.max(0, (this._hullFrameNow ?? Date.now()) - sail.castOffAt);
            return RELEASE_SAIL_CRUISE * 1000 * Math.min(1, t / RELEASE_SAIL_ACCEL_MS);
        }
        const m = this._motion.get(item.id);
        return m ? Math.hypot(m.vx, m.vy) : 0;
    }

    // Heading from the route sample `_shipDrawable` stored: the tail point
    // lies astern on every course.
    _wakeHeading(ship, shipClass) {
        const dirX = ship.x - ship.tailX;
        const dirY = ship.y - ship.tailY;
        // The V runs from the bow: fresh (under the hull) to the stern, then a
        // class-scaled open-water tail that ages out in its 4 steps.
        const strip = this._hullStripFor(ship, shipClass);
        const hold = strip ? Math.round(strip.frameWidth * 0.8) : 20;
        const tail = 24 + Math.round(shipClass.wakeScale * 12);
        if (ship.status === 'departing' && ship.pushStatus === 'success' && this.motionScale > 0
            && Number.isFinite(ship.sailedTiles)) {
            const sailed = ship.sailedTiles * HARBOR_GROUND_PX_PER_TILE;
            // Let the split form behind the stern, then carry its combs
            // out to sea. Four holds share the existing wake stamp LRU.
            const reach = ship.turnedFromReturn ? tail : Math.min(tail, 5 + Math.floor(sailed / 8) * 8);
            return { dirX, dirY, hold, length: hold + reach, sternPhase: Math.floor(sailed / 3) % 4 };
        }
        return { dirX, dirY, hold, length: hold + tail };
    }

    // A hull is under way (throws a V wake) while it sails a route: departing
    // past cast-off, rejecting, cancelling, arriving, or mid storage transfer.
    _shipUnderWay(ship = {}) {
        if (ship.releaseSail) return ship.releaseWake === true;
        if (!Number.isFinite(ship.tailX) || !Number.isFinite(ship.tailY)) return false;
        if (Math.abs(ship.x - ship.tailX) + Math.abs(ship.y - ship.tailY) < 0.5) return false;
        if (ship.storageTransfer) return true;
        // Phase 1.3 — its wake runs to the end, tapering with the dissolve.
        if (ship.status === 'departing') return !ship.castingOff && ship.progress > 0.002 && ship.progress < 1;
        // Phase 1.6 — an exiting cutter once its anchor is up.
        if (ship.status === 'exiting') return ship.phase !== 'weighing' && ship.progress > 0.002;
        return ship.status === 'rejecting' || ship.status === 'cancelling' || ship.status === 'arriving';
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
            const pose = this._hullPose(ship);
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

    _drawShipClassOverlay(ctx, ship, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship), zoom = 1) {
        if (hullStrip(this.sprites?.assets, shipClass.spriteId)) {
            this._drawShipTierBadge(ctx, ship, alpha, profile, shipClass, zoom);
            return;
        }

        // No hull art (asset missing or no sprite system): a procedural
        // stand-in at world texels. Phase 2.4 (Rule 1) — rimmed boxes, a
        // 2-texel mast, fillConvex sails and a pixelLine rail: no path, no
        // AA stroke; graded with the other physical marks.
        const cargoRows = Math.max(0, Number(shipClass.cargoRows || 0));
        const mastCount = Math.max(1, Number(shipClass.mastCount || 1));
        const bob = this._shipBob(ship);
        const sx = Math.round(ship.x);
        const sy = Math.round(ship.y);
        const accent = this._tone(profile.accent);
        ctx.save();
        ctx.globalAlpha = 0.92 * alpha;

        const trim = Number(shipClass.trim || 0);
        const deckY = sy - (8 + bob);
        ctx.fillStyle = trim % 2 === 0 ? accent : this._tone('#f5d98b');
        ctx.fillRect(sx - 15, deckY + 7, 24, 2);
        if (trim >= 2) rimmedBox(ctx, sx - 7, sy - (16 + bob), 7, 6, this._tone('#8a5530'), this._tone('#20140e'));

        for (let i = 0; i < cargoRows; i++) {
            const row = Math.floor(i / 2);
            const side = i % 2 === 0 ? -1 : 1;
            const w = 8 + row * 2;
            const h = 7 + row;
            const x = Math.round(sx + side * (5 + row * 4) - w / 2);
            const y = sy - (19 + row * 7 + bob);
            rimmedBox(ctx, x, y, w, h, this._tone(i === 0 ? '#8a5530' : '#6f472d'), this._tone('#20140e'));
            ctx.fillStyle = accent;
            ctx.fillRect(x + 2, y + 3, Math.max(2, w - 4), 1);
        }

        if (shipClass.key !== 'skiff') for (let i = 0; i < mastCount; i++) {
            const mastX = sx + (i === 0 ? 2 : -13);
            const mastTop = sy - (39 + i * 5 + bob);
            const mastBase = sy - (13 + bob);
            ctx.fillStyle = this._tone('#1e1610');
            ctx.fillRect(mastX - 1, mastTop, 2, mastBase - mastTop);
            ctx.fillStyle = this._tone(i === 0 ? '#eee6bd' : '#b1d1d6');
            fillConvex(ctx, [[mastX + 1, mastTop + 4], [mastX + 15 - i * 3, mastTop + 15 + i * 2], [mastX + 1, mastTop + 22 + i * 3]]);
            ctx.fillStyle = accent;
            ctx.fillRect(mastX + 3, mastTop + 12 + i * 2, 11, 2);
        }

        this._drawShipTierBadge(ctx, ship, alpha, profile, shipClass, zoom);

        if (shipClass.key === 'galleon' || shipClass.key === 'dreadnought' || shipClass.key === 'flagship') {
            const railY = sy - (3 + bob);
            ctx.fillStyle = this._tone('#f4dc97');
            pixelLine(ctx, sx - 28, railY + 11, sx + 33, railY - 3);
            ctx.fillStyle = accent;
            const lanternCount = shipClass.key === 'flagship' ? 5 : 3;
            for (let i = 0; i < lanternCount; i++) {
                const t = lanternCount === 1 ? 0 : i / (lanternCount - 1);
                ctx.fillRect(Math.round(sx - 23 + t * 48), Math.round(railY + 8 - t * 11), 3, 3);
            }
        }

        ctx.restore();
    }

    // Phase 3.5 — the hull strip in the view the ship faces (`heading`, set
    // by _settleShipMotion; SW until it has one).
    // A ship's hashed phases: its motion record's, else hashed afresh (a
    // ship this renderer has not drawn yet, or a bare test instance).
    _shipPhases(ship = {}) {
        return this._motion?.get(ship.id)?.phases || shipHashPhases(ship.id || '');
    }

    // Phase 4.3 — the hull class, resolved once per drawable payload and
    // kept on the ship's motion record: a docked payload lives for its whole
    // state version, an under-way one for its frame. A change of payload or
    // of any field harborShipClass / harborShipTier selects on
    // (SHIP_CLASS_KEYS) resolves it again.
    _shipClass(ship = {}) {
        const m = ship?.id && !ship.releaseSail ? this._motion?.get(ship.id) : null;
        if (!m) return harborShipClass(ship);
        const c = m.shipClassCache;
        if (c && c.payload === ship) {
            let same = true;
            for (let i = 0; i < SHIP_CLASS_KEYS.length; i++) {
                if (c.fields[i] !== ship[SHIP_CLASS_KEYS[i]]) {
                    same = false;
                    break;
                }
            }
            if (same) return c.value;
        }
        const value = harborShipClass(ship);
        const fields = c?.fields || new Array(SHIP_CLASS_KEYS.length);
        for (let i = 0; i < SHIP_CLASS_KEYS.length; i++) fields[i] = ship[SHIP_CLASS_KEYS[i]];
        m.shipClassCache = { payload: ship, fields, value };
        return value;
    }

    _hullStripFor(ship, shipClass = this._shipClass(ship)) {
        return hullStrip(this.sprites?.assets, shipClass.spriteId, ship.heading || 'sw');
    }

    // 3.8 — the hull's height above its waterline in world px (the strip's
    // waterline anchor), falling back to the class table.
    _hullLift(ship, shipClass = this._shipClass(ship)) {
        const strip = this._hullStripFor(ship, shipClass);
        return strip ? strip.anchorY : Math.max(0, Number(shipClass.labelLift || 0));
    }

    // 3.8 — plates sit above the hull and its masthead flag at every zoom:
    // screen px (relative to the waterline anchor, zoom cancelled) of the
    // flag's top (the hull's top edge while the strip loads), 4 px up.
    _plateBase(ship, shipClass, zoom) {
        const strip = this._hullStripFor(ship, shipClass);
        const flagTop = strip?.mastheads ? strip.mastheads[2][1] + FLAG_MAST_OVERLAP - 16 : 0;
        const lift = this._hullLift(ship, shipClass) - Math.min(0, flagTop);
        return -Math.round((lift + this._shipBob(ship)) * (zoom || 1)) - 4;
    }

    // At z1 only the repo fleet's lead keeps its pack badge.
    _hasShipBadge(ship, shipClass, zoom = 2) {
        if (ship.prShip) return false;
        if (zoom < 2 && !ship.repoFleetLead) return false;
        return Number(ship.visualPackSize) > 1 && Boolean(shipClass.badge);
    }

    // A titan pack's exact `Nx` count (it stands in for hidden hulls). Class
    // badges (`4+`) and the old `N⚓` fleet banner are retired (V-R4): the
    // lane lead's plate carries the lane's count.
    _drawShipTierBadge(ctx, ship, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship), zoom = 1) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this._deferPlates && this._deferPlate(ctx, '_drawShipTierBadge', [ship, alpha, profile, shipClass, zoom])) return;
        // XP-5 — a postcard frame (or a Pure Stage) flies no plates.
        if (postcardFrame() || this._theatreMode || !this._hasShipBadge(ship, shipClass, zoom)) return;
        const badge = shipClass.badge;
        ctx.save();
        ctx.font = WORLD_DISPLAY_FONT_8;
        const width = Math.max(18, measureLabelText(ctx, badge) + 8);
        const height = 14;
        const left = -Math.round(width / 2);
        const top = this._plateBase(ship, shipClass, zoom) - height;
        // A pack badge over the Harbor house or a pier deck stays hidden (the
        // lane lead's plate still carries the count); else it claims its box.
        const z = zoom || 1;
        const box = { x0: ship.x + (left - 1) / z, x1: ship.x + (left + width + 1) / z, y0: ship.y + (top - 1) / z, y1: ship.y + (top + height + 1) / z };
        const hidden = this._plateDecide(() => {
            if (this._plateOverScenery(box)) return true;
            this._plateBoxes.push(box);
            return false;
        });
        if (!hidden && !this._plateRecord) {
            ctx.translate(ship.x, ship.y);
            ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
            const scale = snapScreenOrigin(ctx);
            // Bake the steady plate's per-layer alpha. Fades draw directly
            // so overlapping ink never gets the fade applied as a group.
            ctx.globalAlpha = 1;
            const key = alpha === 1 ? `${labelFontRevision}|${profile.accent}|${badge}` : null;
            badgeStamps.draw(ctx, key, left - 1, top - 1, width + 2, height + 2, (out, x, y) => {
                out.globalAlpha = 0.94 * alpha;
                out.fillStyle = profile.accent;
                out.fillRect(x, y, width + 2, height + 2);
                out.fillStyle = 'rgba(24, 33, 36, 0.92)';
                out.fillRect(x + 1, y + 1, width, height);
                out.fillStyle = '#f4df9f';
                out.font = WORLD_DISPLAY_FONT_8;
                out.textAlign = 'center';
                out.textBaseline = 'alphabetic';
                out.fillText(badge, x + 1 - left, y + 12);
            }, scale);
        }
        ctx.restore();
    }

    // A harbor crate on the quay: the crate sprite (graded on the ungraded
    // overlay), or a rimmed whole-texel box while it loads, and its accent
    // band. Phase 2.4 (Rule 1) — world texels at every zoom: no 1/zoom
    // shrink, no AA stroke.
    _drawHarborCrate(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        const bob = this._shipBob(ship);
        const shipLift = Math.max(0, Number(shipClass.labelLift || 0)) * 0.35;
        const x = Math.round(ship.x - (18 + shipLift * 0.35));
        const y = Math.round(ship.y - (19 + bob + shipLift));
        ctx.save();
        ctx.globalAlpha = 0.94 * alpha;
        const image = this.sprites ? this._gradedSprite('prop.harborCrates') : null;
        if (this.sprites) {
            this.sprites.drawSprite(ctx, 'prop.harborCrates', x, y + 11, image ? { alpha: 0.96 * alpha, image } : { alpha: 0.96 * alpha });
        } else {
            rimmedBox(ctx, x - 9, y - 7, 18, 14, this._tone('#8a5530'), this._tone('#2d1c12'));
        }
        ctx.fillStyle = this._tone(profile.accent);
        ctx.fillRect(x - 7, y - 1, 14, 2);
        ctx.restore();
    }

    // A sprite's graded copy for the ungraded overlay (null: draw the
    // authored art). One copy per sprite, rebuilt when the grade steps.
    _gradedSprite(id) {
        const grade = this._markGrade;
        if (!grade || typeof document === 'undefined') return null;
        const image = this.sprites?.assets?.get?.(id);
        if (!image?.width || !image?.height) return null;
        const cache = this._gradedSprites || (this._gradedSprites = new Map());
        const hit = cache.get(id);
        if (hit && hit.source === image && hit.grade === grade) return hit.canvas;
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const gctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!gctx) return null;
        gctx.drawImage(image, 0, 0);
        const data = gctx.getImageData(0, 0, canvas.width, canvas.height);
        const px = data.data;
        const rgb = [0, 0, 0];
        for (let i = 0; i < px.length; i += 4) {
            if (!px[i + 3]) continue;
            rgb[0] = px[i] / 255;
            rgb[1] = px[i + 1] / 255;
            rgb[2] = px[i + 2] / 255;
            const out = applyGradeToRgb(rgb, grade);
            px[i] = Math.round(out[0] * 255);
            px[i + 1] = Math.round(out[1] * 255);
            px[i + 2] = Math.round(out[2] * 255);
        }
        gctx.putImageData(data, 0, 0);
        cache.set(id, { source: image, grade, canvas });
        return canvas;
    }

    // The share of a departing hull still up (its Bayer reveal): 0 at its
    // last visible texel.
    _departureAlpha(ship) {
        return this._shipRevealLevel(ship) / 16;
    }

    // A brass cage rises on the mast as the sail fills. Its last hold
    // coincides with the ordinary riding light. The emissive sidecar owns
    // the night glow and reflection, on the same budget as before.
    _drawDepartureLantern(ctx, ship, shipClass) {
        if (!(this.motionScale > 0) || ship.pushStatus !== 'success' || ship.lateJoin
            || ship.turnedFromReturn || !(ship.elapsed >= 180 && ship.elapsed < CAST_OFF_MS + 1200)) return;
        const mast = this._flagAnchor(ship, shipClass);
        const drop = Math.round(10 * (1 - clamp((ship.elapsed - 180) / 900, 0, 1)));
        const x = mast.x;
        const y = mast.y + 14 + drop;
        ctx.fillStyle = this._tone('#231821');
        ctx.fillRect(x - 2, y - 2, 5, 6);
        ctx.fillRect(x - 3, y - 2, 7, 1);
        ctx.fillRect(x - 1, y - 3, 3, 1);
        ctx.fillStyle = this._tone('#d4984e');
        ctx.fillRect(x - 2, y - 2, 4, 1);
        ctx.fillRect(x - 1, y + 2, 3, 1);
        ctx.fillStyle = this._tone(HARBOR_LAMP_COLOR);
        ctx.fillRect(x - 1, y - 1, 3, 3);
        ctx.fillStyle = this._tone('#fff1c2');
        ctx.fillRect(x - 1, y - 1, 2, 2);
    }

    // A short hawser dips from the rail to a painted mooring float. It
    // comes in hand over hand during cast-off, leaving a pair of ripples.
    _drawMooringTick(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship), options = {}) {
        const style = PUSH_STATUS_STYLE[ship.pushStatus] || PUSH_STATUS_STYLE.success;
        const strip = this._hullStripFor(ship, shipClass);
        const side = -(strip?.bowX || -1);
        const width = strip?.frameWidth || 30;
        const water = Math.round(ship.y) - this._shipTideLift(ship);
        const cleat = MOORING_CLEATS[shipClass.key] || MOORING_CLEATS.skiff;
        const view = strip?.view?.startsWith('n') ? 2 : 0;
        const x = Math.round(ship.x) + side * cleat[view];
        const y = water - cleat[view + 1] - this._shipHeave(ship);
        const shrink = clamp(options.shrink ?? 1, 0, 1);
        const bx = Math.round(ship.x) + side * (Math.round(width * 0.45) + 5);
        const end = x + Math.round((bx - x) * shrink);
        const base = water + 1;
        const mid = Math.round((x + end) / 2);
        const low = Math.round(y + (base - y) * shrink);
        ctx.save();
        if (shrink > 0.08) {
            // The same three DDA lines recur across the fleet. Key the
            // relative cleat geometry and actual C2 inks, never the ship.
            const rim = this._tone('#231821');
            const rope = this._tone('#c5b086');
            const left = Math.min(x, end);
            const top = Math.min(y - 1, low - 2);
            const key = shrink === 1 && ctx.globalAlpha === 1 ? `${end - x}|${low - y}|${rim}|${rope}` : null;
            mooringStamps.draw(ctx, key, left, top, Math.abs(end - x) + 1, Math.max(y, low) - top + 1, (out, sx, sy) => {
                const dx = sx - left;
                const dy = sy - top;
                out.fillStyle = rim;
                pixelLine(out, x + dx, y + dy, mid + dx, low + dy);
                pixelLine(out, mid + dx, low + dy, end + dx, low - 2 + dy);
                out.fillStyle = rope;
                pixelLine(out, x + dx, y - 1 + dy, mid + dx, low - 1 + dy);
            });
        }
        if (shrink > 0.35) {
            ctx.fillStyle = this._tone('#1e2433');
            ctx.fillRect(bx - 2, base - 4, 5, 5);
            ctx.fillStyle = this._tone(ship.pushStatus ? style.accent : profile.accent);
            ctx.fillRect(bx - 1, base - 4, 3, 3);
            ctx.fillStyle = this._tone('#dcc9a1');
            ctx.fillRect(bx - 1, base - 5, 2, 1);
        }
        const spread = options.puff ? Math.round(7 * (1 - shrink)) : 0;
        ctx.fillStyle = this._tone(WAKE_FOAM);
        ctx.globalAlpha = spread > 4 ? ALPHA_QUANTA[2] : ALPHA_QUANTA[1];
        ctx.fillRect(bx - 3 - spread, base, 3, 1);
        ctx.fillRect(bx + spread, base + 1, 4, 1);
        ctx.restore();
    }

    // 3.1 / 6.5 / Phase 1.4 — the force pennant hoisted above the repo flag
    // on every hull class (the shared pixel strip, flying downwind): the
    // storm pennant for `--force`, the warning yellow for
    // `--force-with-lease` and `--force-if-includes` (FORCE_PENNANT_STYLE).
    _drawForcePennant(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        const style = FORCE_PENNANT_STYLE[String(ship.pushForce)];
        if (!style) return;
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 14;
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y + 14, {
            accent: style.accent,
            rim: style.rim,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 1 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // W7.9 — the PR cutter's one mark: a parchment pennant hoisted above its
    // repo flag (the shared pixel strip, flying downwind; the rest frame in
    // calm air and under reduced motion), so a PR reads apart from a
    // pull/fetch cutter on the same hull.
    _drawPullRequestPennant(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        const { x, y } = this._flagAnchor(ship, shipClass);
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y, {
            accent: PR_PENNANT_CLOTH,
            rim: PR_PENNANT_RIM,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 2 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // Spec 04 §3.3 — second pennant hoisted above a PR cutter's parchment
    // pennant when verified checks pass.
    _drawChecksPassPennant(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        const { x, y } = this._flagAnchor(ship, shipClass);
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y - 9, {
            accent: CHECKS_PASS_PENNANT_CLOTH,
            rim: CHECKS_PASS_PENNANT_RIM,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 3 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // Phase 3.3 — the orphan checks-pass pennant on a repo's jetty slip: the
    // gold cloth of the cutter's checks pennant on its own short staff
    // (physical mark, graded with the others; whole texels).
    _drawChecksJettyPennant(ctx, payload) {
        const x = snap(payload.x);
        const y = snap(payload.y);
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y - 2, {
            accent: CHECKS_PASS_PENNANT_CLOTH,
            rim: CHECKS_PASS_PENNANT_RIM,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 5 }),
            windX,
            withPole: true,
        });
        ctx.restore();
    }

    // Spec 04 §3.3 — Read-only / single-consume hook for the Lighthouse
    // keeper's lamp 1-frame cream flash on verified checks pass.
    consumeChecksPassFlash() {
        if (!this._pendingChecksPassFlash) return false;
        this._pendingChecksPassFlash = false;
        return true;
    }

    _shipPrNumber(ship) {
        if (!ship) return null;
        const identityNumber = pullRequestIdentity(ship).number;
        if (identityNumber != null) return identityNumber;
        if (Number.isInteger(ship.pr) && ship.pr > 0) return ship.pr;
        // Only accept canonical `PR #N` labels; never scrape free-text `#N` tokens.
        const labelMatch = String(ship.label || '').match(/^PR #(\d+)$/);
        return labelMatch ? Number(labelMatch[1]) : null;
    }

    _isPrShipMergedOrGone(ship) {
        if (!ship?.prShip) return true;
        if (ship.arrivingKind === 'pr-merge' || Number(ship.prMergedAt) > 0) return true;
        return ship.status === 'departing' || ship.status === 'exiting';
    }

    // Phase 3.3 — whether checks `entry` may stand on PR cutter `ship`:
    // both name a PR and it is the same one, or a `gh pr checks` result
    // (source `pr`) with no PR number, read at or after the cutter opened.
    // A `gh run watch` result (source `run`) with no PR never lands on a
    // cutter: it stays on the repo's jetty.
    _checksEntryMatchesCutter(entry, ship) {
        if (!entry || !ship) return false;
        const shipPr = this._shipPrNumber(ship);
        if (entry.pr != null) return shipPr != null && entry.pr === shipPr;
        if (entry.source !== 'pr') return false;
        return Number(entry.at || 0) >= Number(ship.prCreatedAt || ship.createdAt || 0);
    }

    _matchPrCutterForChecks(project, entry) {
        if (!project || !entry) return null;
        let best = null;
        let bestTime = -Infinity;
        for (const ship of this.state.ships.values()) {
            if (!ship?.prShip || this._isPrShipMergedOrGone(ship)) continue;
            if (String(ship.project || '') !== String(project)) continue;
            if (!this._checksEntryMatchesCutter(entry, ship)) continue;
            const t = Number(ship.prCreatedAt || ship.eventTime || ship.createdAt || 0);
            if (!best || t >= bestTime) {
                best = ship;
                bestTime = t;
            }
        }
        return best;
    }

    /**
     * Current active checks state for a PR cutter (`pass` or `fail`), or null
     * when merged, expired (> 60 min), pending, unknown, or absent.
     */
    checksStateForShip(ship, now = Date.now()) {
        const entry = this._liveCutterChecks(ship, now);
        if (!entry || (entry.outcome !== 'pass' && entry.outcome !== 'fail')) return null;
        return { ...entry };
    }

    // A cutter's newest checks entry of any outcome (pending and unknown
    // included), or null when merged, gone or expired.
    _liveCutterChecks(ship, now = Date.now()) {
        if (!ship || this._isPrShipMergedOrGone(ship)) return null;
        const entry = this._checksByShipId.get(ship.id);
        if (!entry) return null;
        if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) {
            this._checksByShipId.delete(ship.id);
            this._bumpChecksVersion();
            return null;
        }
        return entry;
    }

    // Phase 3.3 — the checks a fleet card shows for `ship` (a PR cutter):
    // its own newest entry, else the repo's orphan jetty result for the
    // same PR. Pending and unknown verdicts read too (the card labels them).
    checksForFleetCard(ship, now = Date.now()) {
        const own = this._liveCutterChecks(ship, now);
        if (own) return { ...own };
        if (!ship?.prShip) return null;
        const project = String(ship.project || '');
        let best = null;
        for (const entry of this._jettyChecks.values()) {
            if (entry.project !== project) continue;
            if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) continue;
            if (!this._checksEntryMatchesCutter(entry, ship)) continue;
            if (!best || entry.at > best.at) best = entry;
        }
        return best ? { ...best } : null;
    }

    // Phase 3.3 — a monotonic counter bumped whenever a checks verdict is
    // ingested, transferred, cleared or pruned (TTL), so a pinned
    // `pr-cutter` card refreshes on a checks-only change.
    getChecksVersion() {
        return this._checksVersion;
    }

    _bumpChecksVersion() {
        this._checksVersion = (this._checksVersion || 0) + 1;
    }

    // Phase 3.3 — the orphan checks results standing on a repo's jetty slip
    // (no PR cutter moored to carry them): one visible indicator per repo,
    // `{ project, pr, outcome, at, source, tile }`, pass or fail only. The
    // verdicts are kept per (repo, source, PR) (`_jettyChecks`); the slip
    // shows a failure ahead of a pass, the newest within each.
    jettyChecksMarks(now = Date.now()) {
        const shown = new Map();
        for (const entry of this._jettyChecks.values()) {
            if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) continue;
            if (entry.outcome !== 'pass' && entry.outcome !== 'fail') continue;
            const kept = shown.get(entry.project);
            if (kept) {
                const rank = Number(entry.outcome === 'fail') - Number(kept.outcome === 'fail');
                if (rank < 0 || (rank === 0 && entry.at <= kept.at)) continue;
            }
            shown.set(entry.project, entry);
        }
        const list = [];
        for (const [project, entry] of shown) list.push({ ...entry, project, tile: this._repoSlipTile(project) });
        return list;
    }

    /**
     * Ingest verified `checks` git events directly (called from `reconcile` and
     * available for focused unit testing). Phase 3.3 — each event keeps its
     * `source` (`pr`: `gh pr checks`; `run`: `gh run watch`), and only the
     * newest result per repo, source and PR is kept. A result whose PR
     * cutter is moored stands on that cutter; one with no cutter moored
     * stands on the repo's jetty slip (pass: the gold checks pennant; fail:
     * the standing failure bracket) until a newer pending or unknown verdict
     * clears it, its hold expires, or a matching cutter moors (transfer).
     */
    observeChecksEvents(events = [], now = Date.now(), liveAfter = 0) {
        const newest = new Map();
        for (const raw of Array.isArray(events) ? events : []) {
            if (!raw || String(raw.type || '').toLowerCase() !== 'checks') continue;
            const outcome = ['pass', 'fail', 'pending', 'unknown'].includes(raw.outcome)
                ? raw.outcome
                : 'unknown';
            const project = String(raw.repoRoot || raw.project || '').trim();
            const rawPr = raw.pr ?? raw.number ?? raw.prNumber;
            const prNumber = rawPr != null && rawPr !== '' ? Number(rawPr) : NaN;
            const pr = Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null;
            const source = String(raw.source || '').toLowerCase() === 'run' ? 'run' : 'pr';
            const at = parseEventTime(raw.completedAt || raw.ts || raw.timestamp, 0);
            const id = String(raw.id || `${project}:${pr ?? ''}:${outcome}:${at}`);
            const item = {
                id,
                project,
                pr,
                outcome,
                at,
                source,
                agentId: raw.agentId || raw.sessionId || null,
                counts: raw.counts && typeof raw.counts === 'object' ? { ...raw.counts } : null,
                summary: raw.summary ? String(raw.summary) : '',
                url: raw.url ? String(raw.url) : '',
            };
            // The one-shot Lighthouse flash: every distinct live pass, once.
            const expired = item.at > 0 && now - item.at > CHECKS_PENNANT_HOLD_MS;
            if (item.outcome === 'pass' && !this._seenChecksIds.has(item.id)) {
                this._seenChecksIds.add(item.id);
                while (this._seenChecksIds.size > MAX_SEEN_CHECKS_IDS) {
                    this._seenChecksIds.delete(this._seenChecksIds.values().next().value);
                }
                if (!expired && item.at > liveAfter && item.at <= now) this._pendingChecksPassFlash = true;
            }
            const key = `${project}\x1f${source}\x1f${pr ?? ''}`;
            const kept = newest.get(key);
            if (!kept || item.at > kept.at || (item.at === kept.at && item.id.localeCompare(kept.id) > 0)) newest.set(key, item);
        }
        const list = [...newest.values()].sort((a, b) => (a.at - b.at) || a.id.localeCompare(b.id));

        for (const item of list) {
            if (!item.project) continue;
            const expired = item.at > 0 && now - item.at > CHECKS_PENNANT_HOLD_MS;
            const cutter = this._matchPrCutterForChecks(item.project, item);
            if (cutter) {
                if (expired) {
                    if (this._checksByShipId.delete(cutter.id)) this._bumpChecksVersion();
                } else {
                    const existing = this._checksByShipId.get(cutter.id);
                    if (!existing || existing.at <= item.at) {
                        if (!sameChecksEntry(existing, item)) this._bumpChecksVersion();
                        this._checksByShipId.set(cutter.id, item);
                    }
                }
                // The cutter carries it now: its jetty mark transfers.
                this._clearJettyChecks(item);
                continue;
            }
            this._setJettyChecks(item, now);
        }

        this._pruneChecksState(now);
    }

    // Phase 3.3 — an orphan verdict on the repo's jetty, one slot per
    // (repo, source, PR): the newest wins its slot; a newer pending /
    // unknown (or expired) result clears only its own slot — PR #12 going
    // pending never wipes PR #11's standing failure.
    _setJettyChecks(item, now = Date.now()) {
        const key = checksSlotKey(item);
        const existing = this._jettyChecks.get(key);
        if (existing && existing.at > item.at) return;
        const expired = item.at > 0 && now - item.at > CHECKS_PENNANT_HOLD_MS;
        if (expired || (item.outcome !== 'pass' && item.outcome !== 'fail')) {
            if (existing) {
                this._jettyChecks.delete(key);
                this._bumpChecksVersion();
            }
            return;
        }
        if (sameChecksEntry(existing, item)) return;
        this._jettyChecks.delete(key);
        this._jettyChecks.set(key, item);
        while (this._jettyChecks.size > MAX_JETTY_CHECKS) {
            this._jettyChecks.delete(this._jettyChecks.keys().next().value);
        }
        this._bumpChecksVersion();
    }

    // The slot `item` stood in transfers with it to the cutter now carrying it.
    _clearJettyChecks(item) {
        const key = checksSlotKey(item);
        const existing = this._jettyChecks.get(key);
        if (!existing || existing.at > item.at) return;
        this._jettyChecks.delete(key);
        this._bumpChecksVersion();
    }

    _pruneChecksState(now = Date.now()) {
        // Clear any checks state whose cutter merged, retired, or aged past 60 min.
        for (const [shipId, entry] of [...this._checksByShipId.entries()]) {
            const ship = this.state.ships.get(shipId);
            if (!ship || this._isPrShipMergedOrGone(ship) || (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS)) {
                this._checksByShipId.delete(shipId);
                this._bumpChecksVersion();
            }
        }
        // Phase 3.3 — an orphan jetty verdict expires on the same hold, and
        // transfers to a matching PR cutter that has moored since.
        for (const [key, entry] of [...this._jettyChecks.entries()]) {
            if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) {
                this._jettyChecks.delete(key);
                this._bumpChecksVersion();
                continue;
            }
            // Only onto a cutter it truly matches (_checksEntryMatchesCutter):
            // a PR-less `run` result never transfers.
            const cutter = this._matchPrCutterForChecks(entry.project, entry);
            if (!cutter) continue;
            const existing = this._checksByShipId.get(cutter.id);
            if (!existing || existing.at <= entry.at) this._checksByShipId.set(cutter.id, entry);
            this._jettyChecks.delete(key);
            this._bumpChecksVersion();
        }
    }

    _observeChecksEvents(agents, now = Date.now()) {
        const checks = [];
        const seenSources = new Set();
        for (const agent of agents || []) {
            const source = agent?.gitEvents;
            if (!Array.isArray(source)) continue;
            if (seenSources.has(source)) continue;
            seenSources.add(source);
            for (const event of source) {
                if (event?.type !== 'checks' && String(event?.type || '').toLowerCase() !== 'checks') continue;
                // Phase 3.3 — the canonical repo (wire contract v1), as
                // commits and PRs normalize it: a linked worktree's
                // checks match the PR cutter moored under its repo.
                const checkout = event.project || event.projectPath || agent.projectPath || agent.project || '';
                checks.push({
                    ...event,
                    repoRoot: harborCanonicalRepoRoot(event, agent),
                    project: checkout || agent.repoRoot || '',
                    agentId: event.agentId || agent.id || event.sessionId || null,
                });
            }
        }
        if (this._checksSnapshotAt === null && agents?.length) this._checksSnapshotAt = now;
        if (checks.length || this._checksByShipId.size > 0 || this._jettyChecks.size > 0) {
            this.observeChecksEvents(checks, now, this._checksSnapshotAt);
        }
    }

    // 3.1 — thin yellow underline beneath the flag for --force-if-includes.
    _drawForceIncludesUnderline(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        // One texel under the repo flag's cloth (cloth rows 2-10 of the strip).
        const { x, y } = this._flagAnchor(ship, shipClass);
        ctx.save();
        ctx.fillStyle = this._tone('#ffd34a');
        ctx.fillRect(currentPennantWind() < 0 ? x - 12 : x + 2, y + 11, 11, 1);
        ctx.restore();
    }

    // Secondary pennon hoisted on flagship/dreadnought at cast-off end (6.5:
    // the shared pixel strip, flying downwind).
    _drawSecondaryPennon(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 21;
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y + 14, {
            accent: profile.accent,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 2 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    // Caution pennant on a rejected ship (6.5: the shared pixel strip in the
    // rejected status colour). The caution beat is a V4 palette step, not a
    // fade: every 2 s the cloth swaps to its rim tone for one 0.5 s step on
    // the pennant clock; reduced motion holds the rest tones.
    _drawRejectedCautionFlag(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 7;
        const style = PUSH_STATUS_STYLE.rejected;
        const rim = style.panelBorder || '#ff755d';
        const step = Math.floor(currentPennantTime() / CAUTION_BEAT_STEP_MS) + (Number(ship.berthIndex) || 0);
        const lit = this.motionScale > 0 && ((step % 4) + 4) % 4 === 3;
        const windX = currentPennantWind();
        ctx.save();
        drawPennant(ctx, x, y + 14, {
            accent: lit ? rim : style.accent,
            rim: lit ? style.accent : rim,
            grade: this._pennantGrade(),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase: 3 }),
            windX,
            withPole: false,
        });
        ctx.restore();
    }

    _drawAmendFlash(ctx, ship, profile, step) {
        const x = snap(ship.x);
        const y = snap(ship.y);
        const reach = 16 + step * 4;
        ctx.fillStyle = this._tone(profile.accent);
        for (const side of [-1, 1]) {
            for (let row = -2; row <= 2; row++) {
                const offset = reach - Math.abs(row) * 2;
                ctx.fillRect(x + side * offset - (side < 0 ? 1 : 0), y + row, 2, 1);
            }
        }
    }

    // Red collision flare burst at the boomerang turn point.
    _drawCollisionFlare(ctx, x, y, t) {
        ctx.save();
        const step = Math.min(3, Math.floor(t * 4));
        const radius = 8 + step * 4;
        const style = PUSH_STATUS_STYLE.rejected;
        ellipseArcDots(ctx, snap(x), snap(y) - 12, radius, radius / 2, { step: 3, dot: 2, color: this._tone(style.accent) });
        ctx.fillStyle = this._tone(style.panelBorder || style.accent);
        for (let i = 0; i < 6; i++) {
            const angle = (i / 6) * Math.PI * 2;
            const r = radius + 4;
            ctx.fillRect(Math.round(x + Math.cos(angle) * r), Math.round(y - 12 + Math.sin(angle) * r * 0.5), 2, 2);
        }
        ctx.restore();
    }

    // 3.6 / 6.5 — broken-rope chevron above the repo flag for untethered (no
    // remote): two whole-texel polylines on the art grid, riding the flag's
    // pole and bob and mirrored with the wind like the cloth.
    _drawUntetheredFlag(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        const { x, y: top } = this._flagAnchor(ship, shipClass);
        const y = top - 16;
        const dir = currentPennantWind() < 0 ? -1 : 1;
        ctx.save();
        ctx.fillStyle = this._tone('#d6dadf');
        for (const run of UNTETHERED_CHEVRON) {
            for (let i = 1; i < run.length; i++) {
                pixelLine(ctx, x + dir * run[i - 1][0], y + run[i - 1][1], x + dir * run[i][0], y + run[i][1]);
            }
        }
        ctx.restore();
    }

    // 3.6 / 6.5 — checkered black-and-white band across the flag's hoist for
    // detached HEAD: five 2×2-texel cells on the cloth side of the pole.
    _drawDetachedHeadBand(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        const { x: pole, y: top } = this._flagAnchor(ship, shipClass);
        const y = top + 4;
        const mirror = currentPennantWind() < 0;
        ctx.save();
        for (let i = 0; i < 5; i++) {
            ctx.fillStyle = this._tone(i % 2 === 0 ? '#1a1a1a' : '#f4f0e6');
            ctx.fillRect(mirror ? pole - 2 - i * 2 : pole + 2 + i * 2, y, 2, 2);
        }
        ctx.restore();
    }

    // 3.6 — small superscript on the flag indicating amend count (²).
    _drawAmendSuperscript(ctx, ship, zoom, shipClass = this._shipClass(ship)) {
        const count = Math.max(1, Number(ship.amendCount || 0));
        if (count <= 0 || postcardFrame() || this._theatreMode) return;
        const labels = ['', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'];
        const text = count > 1 ? (labels[count] || `^${count}`) : '¹';
        // C5 — screen-fixed glyphs at the repo flag's fly end (world anchor).
        const { x, y } = this._flagAnchor(ship, shipClass);
        ctx.save();
        const west = currentPennantWind() < 0;
        ctx.translate(x + (west ? -14 : 14), y + 2);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.fillStyle = this._tone('#f6cf60');
        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.textAlign = west ? 'right' : 'left';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, text, 0, 7);
        ctx.restore();
    }

    // 3.2 — small crates ride along inbound ships proportional to incoming
    // commit count. Phase 2.4 (Rule 1) — rimmed 4 x 4 texel boxes on the art
    // grid at every zoom (no 1/zoom shrink, no AA stroke), graded with the
    // other physical marks.
    _drawInboundCrates(ctx, ship, zoom, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        const count = Math.min(4, Math.max(1, Number(ship.inboundCargoCount || 0)));
        const baseY = Math.round(ship.y - Math.max(8, this._hullLift(ship, shipClass) * 0.4) - this._shipBob(ship));
        const body = this._tone('#8a5530');
        const rim = this._tone('#2d1c12');
        const left = Math.round(ship.x - 8);
        ctx.save();
        for (let i = 0; i < count; i++) rimmedBox(ctx, left + i * 5, baseY - i * 2, 4, 4, body, rim);
        ctx.fillStyle = this._tone(profile.accent);
        ctx.fillRect(left, baseY + 5, Math.max(2, count * 5), 1);
        ctx.restore();
    }

    // 3.7 — single channel buoy pulsing in the active storage-transfer repo
    // accent. Phase 2.4 (Rule 1) — whole texels at every zoom: a rimmed
    // pylon and post (graded with the other physical marks on the ungraded
    // overlay), a pennant in the repo accent off the post, and the lantern
    // (its own light, never graded) with a Bayer-dithered stepped halo, not
    // an additive wash. The cast-off flare is the same dithered halo grown.
    _drawLagoonChannelBuoy(ctx, payload, zoom) {
        const profile = payload.profile;
        const muted = !profile;
        const accent = muted ? '#8c95a0' : profile.accent;
        // 3.9 — lantern pulse snapped onto the shared 'harbor' band; muted or
        // reduced-motion buoys hold the legacy static alpha.
        const pulse = (!muted && this.motionScale > 0)
            ? pulseAlpha('harbor', this.frame, this.motionScale, 0.55, 0.95)
            : 0.65;
        const x = Math.round(payload.x);
        const y = Math.round(payload.y);
        ctx.save();
        // Base — pylon rooted into the water, rimmed on the art grid.
        ctx.globalAlpha = 0.95;
        rimmedBox(ctx, x - 4, y - 2, 8, 6, this._tone('#26323a'), this._tone('#0f161c'));
        // Post and pennant (physical: graded).
        ctx.globalAlpha = 1;
        ctx.fillStyle = this._tone('#1a1209');
        ctx.fillRect(x + 3, y - 15, 1, 13);
        ctx.fillStyle = this._tone(accent);
        fillConvex(ctx, [[x + 4, y - 15], [x + 9, y - 13], [x + 4, y - 11]]);
        ctx.restore();
        this._drawLagoonBuoyLantern(ctx, payload, pulse);
    }

    // The channel buoy's lantern, its Bayer halo and the cast-off flare: its
    // own light, never graded. On the Canvas depth pass (graded whole by the
    // atmosphere multiply afterwards) it is held, like a plate, and replayed
    // by drawPostGradePlates on the ungraded overlay, so the night grade
    // never darkens it; on the resident overlay and direct calls it paints
    // at once.
    _drawLagoonBuoyLantern(ctx, payload, pulse) {
        if (this._deferPlate(ctx, '_drawLagoonBuoyLantern', [payload, pulse])) return;
        const profile = payload.profile;
        const muted = !profile;
        const accent = muted ? '#8c95a0' : profile.accent;
        const x = Math.round(payload.x);
        const y = Math.round(payload.y);
        ctx.save();
        // Lantern — pulses in the active repo accent (or muted when idle).
        ctx.globalAlpha = pulse;
        ctx.fillStyle = accent;
        ctx.fillRect(x - 3, y - 10, 6, 7);
        ctx.globalAlpha = Math.min(1, pulse * 1.2);
        ctx.fillStyle = muted ? '#8c95a0' : '#fff6c8';
        ctx.fillRect(x - 2, y - 9, 4, 5);
        // Glow halo when active: Bayer-dithered lantern texels, half within
        // 5 texels, a quarter within 9.
        if (!muted) bayerHalo(ctx, x, y - 7, 5, 9, accent, 0.55 * pulse);
        // v0.23 A5 — cast-off flare: the dithered halo grown in the departing
        // push's accent, even when the buoy is otherwise idle. Reduced motion
        // leaves castOff at 0 so nothing is drawn.
        const castOff = Math.max(0, Number(payload.castOff) || 0);
        if (castOff > 0) {
            const outer = Math.round(8 + 9 * castOff);
            bayerHalo(ctx, x, y - 7, Math.round(outer / 2), outer, payload.castOffAccent || accent, 0.6 * castOff);
        }
        ctx.restore();
    }

    // 6.5 / 3.8 — the flag hoist: the repo flag's pole stands on the hull's
    // masthead (the manifest `masthead` of the strip, turned with the roll
    // frame it draws, riding its bob), its foot FLAG_MAST_OVERLAP texels down
    // the mast so staff and mast read as one spar. Returns the pennant box
    // top-left x at the pole and its top row (the pole foot is y + 16); every
    // other mark on the flag hangs off this. A hull still loading its strip
    // falls back to the class offsets.
    _flagAnchor(ship, shipClass = this._shipClass(ship)) {
        const bob = this._shipBob(ship);
        const strip = this._hullStripFor(ship, shipClass);
        if (!strip?.mastheads) {
            return {
                x: Math.round(ship.x + 13 + (shipClass.flagOffsetX || 0)),
                y: Math.round(ship.y - 31 - (shipClass.flagOffsetY || 0) - bob),
            };
        }
        const frame = rollFrameIndex(this._shipRoll(ship));
        const [mx, my] = strip.mastheads[frame];
        return {
            x: Math.round(ship.x) - strip.anchorX + mx,
            y: Math.round(ship.y) - strip.anchorY - bob + my + FLAG_MAST_OVERLAP - 16,
        };
    }

    // U-P1 — the masthead pennon: its cloth is the repo colour (the hue every
    // surface gives the repo) and its SHAPE is the branch: swallowtail for
    // the default branch, burgee for a feature branch, notched triangle for a
    // branch checked out in a linked worktree. Stepped at 4 fps downwind with
    // the one wind; the rest frame in calm air and under reduced motion.
    _drawRepoFlag(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        const { x, y } = this._flagAnchor(ship, shipClass);
        const windX = currentPennantWind();
        const phase = this._shipPhases(ship).idHash % 4;
        ctx.save();
        ctx.globalAlpha = 0.94 * alpha;
        drawBranchPennon(ctx, x, y + 16, {
            accent: profile.accent,
            lightGrade: this._markGrade,
            kind: ship.pennonKind || branchPennonKind(ship.branch, ship.worktree),
            frame: pennantFrame(currentPennantTime(), windX, { motion: this.motionScale > 0, phase }),
            windX,
        });
        ctx.restore();
    }

    // U-P6 / V-R4 — the repo's heraldry: one small shield (16 texels tall)
    // per fleet, on its lead, beside the hull at deck height so it never
    // covers the sails. Whole-texel row runs (no path): a dark field, a chief
    // and rim in the repo colour, and the collision-checked monogram (`CV`,
    // `CV2`) as a screen-fixed C5 glyph run.
    _drawRepoShield(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this._deferPlates && this._deferPlate(ctx, '_drawRepoShield', [ship, zoom, alpha, profile, shipClass])) return;
        if (this._plateRecord) return; // No placement decision to record.
        const label = String(ship.monogram || '').slice(0, 3);
        const h = 16;
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        const z = Math.max(1, zoom || 1);
        const labelWidth = label ? measureLabelText(ctx, label) : 0;
        const w = Math.max(12, Math.min(20, Math.ceil(labelWidth / z) + 4));
        const radius = harborShipCollisionRadius(ship);
        const cx = Math.round(ship.x - radius * 0.72 - w / 2);
        const top = Math.round(ship.y) - h - 6 - this._shipBob(ship);
        const accent = profile.accent || '#f6d384';
        const panel = profile.panel || 'rgba(24, 33, 36, 0.94)';
        const key = alpha === 1 ? `${accent}|${panel}` : null;
        const offset = Math.round(w / 2) + 1;
        ctx.globalAlpha = 1;
        shieldStamps.draw(ctx, key, cx - offset, top - 1, w + 2, h + 2, (out, left, y0) => {
            const x = left + offset;
            const y = y0 + 1;
            const runs = shieldRuns(w, h);
            out.globalAlpha = Math.max(0, alpha) * 0.96;
            out.fillStyle = 'rgba(8, 12, 16, 0.55)';
            for (const [row, x0, x1] of runs) out.fillRect(x + x0 + 1, y + row + 1, x1 - x0, 1);
            out.fillStyle = accent;
            out.fillRect(x + runs[0][1] - 1, y - 1, w + 2, 1);
            for (const [row, x0, x1] of runs) out.fillRect(x + x0 - 1, y + row, x1 - x0 + 2, 1);
            out.fillRect(x - 1, y + h, 2, 1);
            out.fillStyle = panel;
            for (const [row, x0, x1] of runs) if (row >= 3) out.fillRect(x + x0, y + row, x1 - x0, 1);
            out.fillStyle = accent;
            for (const [row, x0, x1] of runs) if (row < 3) out.fillRect(x + x0, y + row, x1 - x0, 1);
        });
        // The monogram keeps its screen scale independently of the world
        // shield and disappears in Theatre and on postcards.
        if (label && !postcardFrame() && !this._theatreMode) {
            ctx.translate(cx, top + Math.round(h * 0.62));
            ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
            const scale = snapScreenOrigin(ctx);
            const ink = profile.labelText || '#f4df9f';
            const half = Math.ceil(labelWidth / 2) + 3;
            const glyphKey = alpha === 1 ? `${labelFontRevision}|${ink}|${label}` : null;
            monogramStamps.draw(ctx, glyphKey, -half, -9, half * 2, 19, (out, x, y) => {
                out.globalAlpha = Math.max(0, alpha) * 0.96;
                out.font = WORLD_BODY_FONT_11;
                out.fillStyle = ink;
                out.textAlign = 'center';
                out.textBaseline = 'alphabetic';
                this._applyReadableTextShadow(out);
                out.fillText(label, x + half, y + 13);
            }, scale);
        }
        ctx.restore();
    }

    // 4.17 / 6.5: static bunting line between two adjacent docked ships in
    // the same squad, on the art grid: a sagging line of whole texels (each
    // step joined by pixelLine, no stroke) with a hanging pixel pennant at
    // its lowest point. No animation — reduced motion shows the same line.
    _drawSquadBunting(ctx, ship, neighbor, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch)) {
        if (!neighbor || !Number.isFinite(neighbor.x) || !Number.isFinite(neighbor.y)) return;
        const lift = 28; // anchor lift above each ship's deck, texels
        const ax = Math.round(ship.x);
        const ay = Math.round(ship.y - lift);
        const bx = Math.round(neighbor.x);
        const by = Math.round(neighbor.y - lift);
        const sag = Math.round(Math.min(14, Math.hypot(bx - ax, by - ay) * 0.18));
        const steps = Math.max(1, Math.abs(bx - ax), Math.abs(by - ay));
        const at = (t) => [Math.round(ax + (bx - ax) * t), Math.round(ay + (by - ay) * t + 4 * sag * t * (1 - t))];
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.82;
        ctx.fillStyle = this._tone(profile.accent || '#f6d384');
        let [px0, py0] = at(0);
        for (let i = 1; i <= steps; i++) {
            const [px1, py1] = at(i / steps);
            if (px1 !== px0 || py1 !== py0) pixelLine(ctx, px0, py0, px1, py1);
            px0 = px1;
            py0 = py1;
        }
        // Small pennant at the lowest point for a flag-line feel: a hanging
        // triangle, rows filled on whole texels.
        const [px, py] = at(0.5);
        fillConvex(ctx, [[px - 3, py + 1], [px + 3, py + 1], [px, py + 6]]);
        ctx.restore();
    }

    // A release convoy's tow line to the next hull astern: Phase 2.4 (Rule 1)
    // — a dashed run of whole texels on the art grid (6 on, 5 off, by
    // pixelLine), at a fixed world height at every zoom, graded with the
    // other physical marks. No setLineDash, no AA stroke.
    _drawReleaseConvoyLine(ctx, ship, neighbor, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch)) {
        if (!neighbor || !Number.isFinite(neighbor.x) || !Number.isFinite(neighbor.y)) return;
        const ax = Math.round(ship.x);
        const ay = Math.round(ship.y - 18);
        const bx = Math.round(neighbor.x);
        const by = Math.round(neighbor.y - 18);
        const distance = Math.hypot(bx - ax, by - ay);
        if (distance < 8) return;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.5;
        ctx.fillStyle = this._tone(profile.accent || '#f6d384');
        const steps = Math.max(1, Math.round(Math.max(Math.abs(bx - ax), Math.abs(by - ay))));
        const at = (i) => [Math.round(ax + (bx - ax) * i / steps), Math.round(ay + (by - ay) * i / steps)];
        for (let start = 0; start < steps; start += CONVOY_DASH[0] + CONVOY_DASH[1]) {
            const end = Math.min(steps, start + CONVOY_DASH[0] - 1);
            const [x0, y0] = at(start);
            const [x1, y1] = at(end);
            pixelLine(ctx, x0, y0, x1, y1);
        }
        ctx.restore();
    }

    // The convoy cue: two whole-texel chevrons over a convoy hull (physical,
    // graded) and, on the convoy's leader, its `CVY N` plate (semantic:
    // ungraded, held for drawPostGradePlates on Canvas). Phase 2.4 (Rule 1)
    // — fillConvex rows at world texels, no path, no 1/zoom shrink.
    _drawReleaseConvoyCue(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        const anchor = convoyCueAnchor(ship, shipClass);
        ctx.save();
        ctx.translate(anchor.x, anchor.y);
        ctx.globalAlpha = Math.max(0, alpha) * 0.88;
        ctx.fillStyle = this._tone(profile.accent || '#f6d384');
        for (let i = 0; i < 2; i++) {
            const dx = CONVOY_CHEVRON_LEFT + i * 9;
            fillConvex(ctx, [[dx, 0], [dx + 7, 4], [dx, 8]]);
        }
        ctx.restore();
        if (ship.convoyLeader && !postcardFrame() && !this._theatreMode) {
            this._drawReleaseConvoyPlate(ctx, ship, zoom, alpha, profile, shipClass);
        }
    }

    // Phase 3.4 — the convoy leader's reserved lead plate, `repo →
    // origin/main · N`: C5 screen-fixed, whole screen px, hung from the
    // chevrons' own world anchor (convoyCueAnchor) with the zoom cancelled
    // only after that translate, so at its home slot its bottom rim sits
    // CONVOY_PLATE_GAP screen px above the chevrons' top row at every zoom
    // (it never drops across them at z2). Its box is claimed like a fleet
    // lead's (beginPlateFrame reserves it through _claimPlate, forced: a
    // convoy always names itself), so no other plate covers it; it stands
    // down in postcards and Theatre, and on Canvas replays after the grade
    // on the placement its depth pass recorded (_plateDecide).
    _drawReleaseConvoyPlate(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        if (this._deferPlate(ctx, '_drawReleaseConvoyPlate', [ship, zoom, alpha, profile, shipClass])) return;
        if (postcardFrame() || this._theatreMode) return;
        const z = zoom || 1;
        const anchor = convoyCueAnchor(ship, shipClass);
        const claim = this._plateDecide(() => this._convoyPlates.get(ship.id) || this._reserveConvoyPlate(ship, z, shipClass));
        if (!claim) return;
        const { place } = claim;
        const height = CONVOY_PLATE_HEIGHT;
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.94;
        ctx.translate(anchor.x, anchor.y);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_BODY_FONT_11;
        // The reservation's estimate, widened to the measured text (as the
        // fleet lead plates are), never past CONVOY_PLATE_MAX_W.
        const label = fitLabelText(ctx, claim.label, CONVOY_PLATE_MAX_W - 12);
        const width = Math.min(CONVOY_PLATE_MAX_W, Math.max(claim.width, Math.ceil(measureLabelText(ctx, label)) + 12));
        const left = -Math.round(width / 2) + place.dx;
        // Rim bottom (top + height + 1) CONVOY_PLATE_GAP above the anchor.
        const base = -(height + 1 + CONVOY_PLATE_GAP);
        const top = base - place.lift;
        ctx.fillStyle = profile.accent || '#f6d384';
        ctx.fillRect(left - 1, top - 1, width + 2, height + 2);
        ctx.fillStyle = profile.panel || 'rgba(24, 42, 39, 0.9)';
        ctx.fillRect(left, top, width, height);
        ctx.fillStyle = profile.accent || '#f6d384';
        ctx.fillRect(left, top, 2, height);
        ctx.fillStyle = profile.labelText || '#fff0b8';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, label, left + 6, top + 11);
        // A 1-px stem down to the chevrons for a plate lifted off its slot.
        if (place.lift > 0) {
            const stemX = Math.max(left + 2, Math.min(left + width - 3, 0));
            ctx.fillStyle = profile.accent || '#f6d384';
            ctx.fillRect(stemX, top + height + 1, 1, place.lift);
        }
        ctx.restore();
    }

    // Phase 3.4 — claims a convoy leader's plate box (world px, about its
    // chevrons' anchor) through _claimPlate: `{ label, width, place }`.
    _reserveConvoyPlate(ship, zoom = 1, shipClass = this._shipClass(ship)) {
        if (!ship?.id || postcardFrame() || this._theatreMode) return null;
        const z = Number(zoom) > 0 ? Number(zoom) : 1;
        const anchor = convoyCueAnchor(ship, shipClass);
        const count = Math.max(RELEASE_CONVOY_MIN_SHIPS, Number(ship.convoy?.visibleCount || ship.convoy?.count || 0));
        const batch = ship.batchId ? this.state.batches.get(ship.batchId) : null;
        const label = convoyPlateLabel(ship, batch, count);
        // The box claimed is the plate as drawn: the fitted label's measured
        // width (never a per-character estimate that undershoots it).
        const measure = this._plateMeasureCtx();
        measure.font = WORLD_BODY_FONT_11;
        const fitted = fitLabelText(measure, label, CONVOY_PLATE_MAX_W - 12);
        const width = Math.min(CONVOY_PLATE_MAX_W, Math.max(48, Math.ceil(measureLabelText(measure, fitted)) + 12));
        const height = CONVOY_PLATE_HEIGHT;
        const base = -(height + 1 + CONVOY_PLATE_GAP);
        // `above`: the plate only ever lifts above the chevron row, never
        // drops under it onto its own leader's hull.
        const place = this._claimPlate({ id: ship.id, x: anchor.x, y: anchor.y }, -Math.round(width / 2), base, width, height, z, { forced: true, above: true });
        if (!place) return null;
        const claim = { label, width, place };
        this._convoyPlates.set(ship.id, claim);
        return claim;
    }

    // U-P6 / V-R4 — plates carry meaning, not hashes. A repo fleet's lead
    // flies `repo · branch` and its lane count; from z2 the other lane leads
    // fly `branch` and their count, and the other hulls their short SHA. A
    // failed or rejected hull always shows its plate in the failure ink. No
    // plate overlaps another: lead plates reserve theirs first
    // (beginPlateFrame), the rest take the first free lift or stay hidden.
    _drawCommitPennant(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this._deferPlates && this._deferPlate(ctx, '_drawCommitPennant', [ship, zoom, alpha, profile, shipClass])) return;
        const spec = postcardFrame() || this._theatreMode ? null : this._plateSpec(ship, zoom);
        if (!spec) return;
        const z = zoom || 1;
        const bob = this._shipBob(ship);
        ctx.save();
        ctx.font = WORLD_BODY_FONT_11;
        const text = fitLabelText(ctx, spec.text, spec.lead ? 168 : spec.pinned ? 120 : 70);
        const countText = spec.lead ? String(spec.count) : '';
        const countWidth = countText ? Math.ceil(measureLabelText(ctx, countText)) + 8 : 0;
        const width = Math.ceil(measureLabelText(ctx, text)) + 12 + countWidth;
        const height = 15;
        const centred = -Math.round(width / 2);
        const base = this._plateBase(ship, shipClass, z) + Math.round(bob * z) - (this._hasShipBadge(ship, shipClass, z) ? 18 : 0) - height;
        const place = this._plateDecide(() => this._claimPlate(ship, centred, base, width, height, z, spec));
        if (!place || this._plateRecord) {
            ctx.restore();
            return;
        }
        ctx.translate(ship.x, ship.y - bob);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        const scale = snapScreenOrigin(ctx);
        const { lift } = place;
        const left = centred + place.dx;
        const top = base - lift;
        const failedAccent = spec.failed ? (PUSH_STATUS_STYLE[ship.pushStatus] || PUSH_STATUS_STYLE.failed).accent : null;
        const accent = failedAccent || profile.accent;
        const panel = profile.panel || 'rgba(24, 42, 39, 0.9)';
        const ink = failedAccent || (spec.lead ? (profile.labelText || profile.accent) : 'rgba(244, 232, 190, 0.86)');
        const key = alpha === 1 ? `${labelFontRevision}|${accent}|${panel}|${ink}|${countText}|${text}` : null;
        ctx.globalAlpha = 1;
        pennantStamps.draw(ctx, key, left - 1, top - 1, width + 2, height + 2, (out, x, y) => {
            out.globalAlpha = 0.94 * alpha;
            out.fillStyle = accent;
            out.fillRect(x, y, width + 2, height + 2);
            out.fillStyle = panel;
            out.fillRect(x + 1, y + 1, width, height);
            out.fillStyle = accent;
            out.fillRect(x + 1, y + 1, 2, height);
            out.font = WORLD_BODY_FONT_11;
            out.textAlign = 'left';
            out.textBaseline = 'alphabetic';
            out.fillStyle = ink;
            this._fillReadableText(out, text, x + 7, y + 12);
            if (countText) {
                const cellLeft = x + 1 + width - countWidth;
                out.fillStyle = accent;
                out.fillRect(cellLeft, y + 1, countWidth, height);
                out.fillStyle = panel;
                out.fillText(countText, cellLeft + 4, y + 12);
            }
        }, scale);
        // A 1-px stem from the plate's foot down to the masthead (for a
        // plate set aside, from its nearer edge).
        if (lift > 0) {
            ctx.globalAlpha = 0.94 * alpha;
            ctx.fillStyle = accent;
            const stemX = Math.max(left + 2, Math.min(left + width - 3, 0));
            ctx.fillRect(stemX, top + height + 1, 1, lift);
        }
        ctx.restore();
    }

    // z1 — a failed or rejected hull, or a PR cutter, carries a 7 × 9
    // screen-px glyph over its masthead instead of a plate: `!` on the
    // failure (or caution) colour, a parchment tab for a pull request.
    _drawCompactGlyph(ctx, ship, zoom, alpha = 1, shipClass = this._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this._deferPlate(ctx, '_drawCompactGlyph', [ship, zoom, alpha, shipClass])) return;
        const failed = ship.status === 'docked' && (ship.pushStatus === 'failed' || ship.pushStatus === 'rejected');
        if (!failed && !ship.prShip) return;
        const z = zoom || 1;
        ctx.save();
        ctx.globalAlpha = 0.96 * alpha;
        ctx.translate(ship.x, ship.y - this._shipBob(ship));
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        const top = this._plateBase(ship, shipClass, z) + Math.round(this._shipBob(ship) * z) - 9;
        const fill = failed ? (PUSH_STATUS_STYLE[ship.pushStatus] || PUSH_STATUS_STYLE.failed).accent : PR_PENNANT_CLOTH;
        ctx.fillStyle = failed ? 'rgba(20, 12, 10, 0.92)' : PR_PENNANT_RIM;
        ctx.fillRect(-4, top - 1, 9, 11);
        ctx.fillStyle = fill;
        ctx.fillRect(-3, top, 7, 9);
        ctx.fillStyle = failed ? 'rgba(20, 12, 10, 0.92)' : PR_PENNANT_RIM;
        if (failed) {
            ctx.fillRect(0, top + 1, 1, 5);
            ctx.fillRect(0, top + 7, 1, 1);
        } else {
            ctx.fillRect(-1, top + 2, 3, 1);
            ctx.fillRect(-1, top + 4, 3, 1);
            ctx.fillRect(-1, top + 6, 2, 1);
        }
        ctx.restore();
    }

    // What a ship's plate says, or null when it shows none at this zoom.
    _plateSpec(ship, zoom = 1) {
        // W7.9 — a PR cutter always carries its pull identity.
        // z1 shows one plate per repo; everything else waits for z2 (a
        // failed hull and a PR cutter fly a compact glyph there instead).
        if (ship.prShip) return zoom < 2 ? null : { lead: false, pinned: true, text: commitPennantLabel(ship), count: 1, failed: false };
        const failed = ship.pushStatus === 'failed' || ship.pushStatus === 'rejected';
        const docked = ship.status === 'docked';
        if (docked && ship.repoFleetLead && zoom < 2) {
            const lanes = Number(ship.repoLaneCount) || 1;
            const text = `${middleTruncate(repoDisplayName(ship.project), 16)}${lanes > 1 ? ` · ${lanes} br` : ''}`;
            return { lead: true, text, count: Math.max(1, Number(ship.repoTotal) || Number(ship.repoDockCount) || 1), failed };
        }
        if (zoom < 2) return null;
        if (docked && ship.laneLead) {
            const branch = ship.branchConvoy
                ? `${ship.branchConvoy} branches`
                : ship.branch ? middleTruncate(ship.branch, 16) : 'detached';
            const text = ship.repoFleetLead ? `${middleTruncate(repoDisplayName(ship.project), 14)} · ${branch}` : branch;
            return { lead: true, text, count: Math.max(1, Number(ship.repoDockCount) || 1), failed };
        }
        if (!failed && ship.showCommitLabel === false) return null;
        return { lead: false, text: shortGitLabel(commitPennantLabel(ship), 10, '…'), count: 1, failed };
    }

    // Plate placement for this frame. Lead plates use the lift their
    // reservation found; other plates take the first free lift (0, 18 or 36
    // screen px up), registering their box, or return null (not drawn). The
    // hovered ship's plate always draws.
    // Plate placement for this frame, `{ lift, dx }` (screen px) or null.
    // Candidates: above the masthead at three lifts, then on the water under
    // the hull (a negative lift: the plate's top 10 px below the waterline),
    // each centred, then set aside left and right. A plate never covers
    // another plate, a pier deck or the Harbor house (D2: fleets moor in the
    // pier channels). Lead plates use the slot their reservation found; a
    // repo fleet's lead, a PR cutter and the hovered hull always draw (at
    // the first candidate when none is free), any other plate stays hidden.
    _claimPlate(ship, left, base, width, height, zoom, spec) {
        if (spec.lead && this._leadPlateLift.has(ship.id)) return this._leadPlateLift.get(ship.id);
        const z = zoom || 1;
        const force = spec.forced || spec.pinned || ship.id === this.hoveredShipId;
        const aside = Math.round(width / 2) + 12;
        // Try each box in priority order. Most plates fit the first one.
        // Only a forced plate needs to remember an occupied fallback.
        let first = null;
        let clearOfScenery = null;
        const lifts = spec.above ? PLATE_LIFTS_ABOVE : [0, 18, 36, base - 10, base - 28];
        for (const dx of [0, -aside, aside, 2 * aside]) {
            for (const lift of lifts) {
                const box = {
                    x0: ship.x + (left + dx - 2) / z,
                    x1: ship.x + (left + dx + width + 2) / z,
                    y0: ship.y + (base - lift - 2) / z,
                    y1: ship.y + (base - lift + height + 2) / z,
                };
                const occupied = this._plateBoxesHit(box);
                if (occupied && (!force || clearOfScenery)) continue;
                if (force && !first) first = { lift, dx, box };
                if (this._plateOverScenery(box)) continue;
                if (!occupied) {
                    this._plateBoxes.push(box);
                    return { lift, dx };
                }
                clearOfScenery = { lift, dx, box };
            }
        }
        const chosen = clearOfScenery || first;
        if (!chosen) return null;
        this._plateBoxes.push(chosen.box);
        return { lift: chosen.lift, dx: chosen.dx };
    }

    _plateBoxesHit(box) {
        return this._plateBoxes.some(other => box.x0 < other.x1 && box.x1 > other.x0 && box.y0 < other.y1 && box.y1 > other.y0);
    }

    // Whether a plate box (world px) lies over a padded pier deck, the North
    // pier flagpole or the Harbor house's drawn pixels.
    _plateOverScenery(box) {
        if (boxHitsHarborPierPolygons(box)) return true;
        const house = this._harborHouseHit();
        for (let j = 0; j <= 2; j++) {
            const y = box.y0 + (box.y1 - box.y0) * j / 2;
            for (let i = 0; i <= 4; i++) {
                const x = box.x0 + (box.x1 - box.x0) * i / 4;
                const tile = toTile(x, y);
                if (HARBOR_PIER_DECKS.some(deck => tile.tileX >= deck.x0 && tile.tileX <= deck.x1 && tile.tileY >= deck.y0 && tile.tileY <= deck.y1)) return true;
                if (house && house(x, y)) return true;
            }
        }
        return false;
    }

    _harborHouseHit() {
        const sprites = this.sprites;
        if (typeof sprites?.hitTest !== 'function') return null;
        if (this._houseHit !== undefined) return this._houseHit;
        const def = BUILDING_DEFS.find(item => item.type === 'harbor');
        const anchor = def && sprites.assets?.getAnchor?.('building.harbor');
        if (!def || !anchor || !sprites.assets?.getMask?.('building.harbor')) return null;
        const center = buildingCenterToWorld(def);
        const dx = Math.round(center.x - anchor[0]);
        const dy = Math.round(center.y - anchor[1]);
        this._houseHit = (x, y) => sprites.hitTest('building.harbor', x, y, dx, dy);
        return this._houseHit;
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

    // A 2D context to measure plate text in (a stub sized by
    // _plateCharWidth where no canvas exists).
    _plateMeasureCtx() {
        if (this._plateMeasure) return this._plateMeasure;
        let ctx = null;
        if (typeof document !== 'undefined') ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            const charWidth = this._plateCharWidth();
            ctx = { font: '', measureText: text => ({ width: String(text).length * charWidth }) };
        }
        this._plateMeasure = ctx;
        return ctx;
    }

    _plateCharWidth() {
        if (this._plateCharWidthPx) return this._plateCharWidthPx;
        let width = 6;
        if (typeof document !== 'undefined') {
            const ctx = document.createElement('canvas').getContext('2d');
            if (ctx) {
                ctx.font = WORLD_BODY_FONT_11;
                width = measureLabelText(ctx, 'abcdefghij') / 10 || width;
            }
        }
        this._plateCharWidthPx = width;
        return width;
    }

    // 3.6 — hover lore: cargo label above the hovered ship carrying the commit subject.
    _drawHoverCargoLabel(ctx, ship, zoom, alpha = 1, profile = trafficProfile(ship.project, ship.branch), shipClass = this._shipClass(ship)) {
        // Phase 2.3 — a semantic plate: ungraded on both backends.
        if (this._deferPlate(ctx, '_drawHoverCargoLabel', [ship, zoom, alpha, profile, shipClass])) return;
        const label = shortGitLabel(this._hoverCargoText(ship), 44, '…');
        if (!label || postcardFrame() || this._theatreMode) return;
        const base = this._plateBase(ship, shipClass, zoom) - (this._hasShipBadge(ship, shipClass, zoom) ? 18 : 0);
        ctx.save();
        ctx.globalAlpha = Math.min(1, 0.96 * alpha);
        // C5 — screen-fixed plate: zoom cancelled, whole screen px, width
        // measured.
        ctx.translate(ship.x, ship.y);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_BODY_FONT_11;
        const width = Math.max(54, measureLabelText(ctx, label) + 26);
        const height = 16;
        const left = -Math.round(width / 2);
        const top = base - 38 - height;
        ctx.fillStyle = profile.accent;
        ctx.fillRect(left - 1, top - 1, width + 2, height + 2);
        ctx.fillStyle = profile.panel || 'rgba(24, 42, 39, 0.92)';
        ctx.fillRect(left, top, width, height);
        this._drawRepoLabelIcon(ctx, left + 9, top + height / 2, 6, profile);
        ctx.fillStyle = profile.labelText || profile.accent;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, label, left + 17, top + 12);
        // Short stem tying the cargo label to its ship.
        ctx.fillStyle = profile.accent;
        ctx.fillRect(-1, top + height, 2, 6);
        ctx.restore();
    }

    // U-P9 — a pack names its size and newest subject (`14 commits · newest:
    // Fix plates`), a single hull its short SHA and subject.
    _hoverCargoText(ship = {}) {
        if (ship.prShip) return pullRequestShipLabel(ship);
        const packSize = Number(ship.visualPackSize);
        if (Number.isFinite(packSize) && packSize > 1) {
            const members = this._packMembers(ship);
            const newest = members.reduce((best, item) => ((item.eventTime || 0) > (best?.eventTime || 0) ? item : best), null) || ship;
            const subject = cachedCleanCommitSubject(newest.label || '');
            return `${Math.round(packSize)} ${ship.branchConvoy ? 'branches' : 'commits'}${subject ? ` · newest: ${subject}` : ''}`;
        }
        const subject = cachedCleanCommitSubject(ship.label || '');
        const sha = commitIdFragment(ship.sha || '');
        return [sha, subject].filter(Boolean).join(' · ') || `commit ${commitPennantLabel(ship)}`;
    }

    // The docked ships one titan pack stands for: its lane's ships in dock
    // order, from the pack's start index to its end index; for a branch
    // convoy, the ship of every branch folded into it.
    _packMembers(ship = {}) {
        if (ship.branchConvoy) {
            const byShipId = this._dockLayout?.byShipId;
            return [...this.state.ships.values()].filter(other => other.project === ship.project && byShipId?.get(other.id)?.visualLeadId === ship.id);
        }
        const lane = [];
        for (const other of this.state.ships.values()) {
            if (other.status !== 'docked' || other.project !== ship.project) continue;
            if (normalizeRepoBranch(other.branch) !== normalizeRepoBranch(ship.branch)) continue;
            lane.push(other);
        }
        lane.sort((a, b) => ((a.eventTime || 0) - (b.eventTime || 0)) || String(a.id).localeCompare(String(b.id)));
        const start = Math.max(0, Number(ship.visualPackStartIndex) || 0);
        const end = Number.isFinite(Number(ship.visualPackEndIndex)) ? Number(ship.visualPackEndIndex) : start;
        return lane.slice(start, end + 1);
    }

    // #18 — small flickering flame atop an active repo buoy; colours come
    // from ParticleSystem's shared `buoyTorch` palette. 5.8 — reduced motion
    // draws a single static frame instead of suppressing the flame entirely.
    _drawBuoyTorch(ctx, x, topY, slot = 0) {
        // A 2-texel pixel flame on the shared buoyTorch palette whose height
        // steps between three frames; neighbours are phase-offset by slot so
        // the anchorage never flickers in lockstep. Reduced motion holds one.
        const moving = this.motionScale > 0;
        const phase = (moving ? this.frame * 0.32 : 0) + slot * 1.7;
        const height = 5 + Math.round(Math.sin(phase));
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        drawPixelFlame(ctx, x, topY, height, 2, {
            outer: BUOY_TORCH_COLORS[0],
            inner: BUOY_TORCH_COLORS[1] || BUOY_TORCH_COLORS[0],
            tip: BUOY_TORCH_COLORS[2] || BUOY_TORCH_COLORS[BUOY_TORCH_COLORS.length - 1],
        });
        ctx.restore();
    }

    _drawRepoAnchorage(ctx, payload, zoom) {
        const x = payload.x;
        const y = payload.y;

        // Overflow chip — repos that did not get their own anchorage slot.
        if (payload.overflowMore) {
            // Phase 2.3 — the overflow chip is a semantic plate.
            if (this._deferPlate(ctx, '_drawRepoAnchorage', [payload, zoom])) return;
            if (postcardFrame() || this._theatreMode) return;
            const text = payload.repoName || `+${payload.overflowMore}`;
            // C5 — screen-fixed chip: zoom cancelled, whole screen px.
            ctx.save();
            ctx.translate(x, y);
            ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
            snapScreenOrigin(ctx);
            ctx.font = WORLD_BODY_FONT_11;
            const w = Math.max(30, measureLabelText(ctx, text) + 12);
            const h = 14;
            let left = -Math.round(w / 2);
            let top = -Math.round(h / 2);
            const vp = this._plateViewport;
            const cam = this._plateCamera;
            if (cam?.worldToScreen && vp?.width > 0 && vp?.height > 0) {
                const pt = cam.worldToScreen(x, y);
                if (pt.x >= -w && pt.x <= vp.width + w && pt.y >= -h && pt.y <= vp.height + h) {
                    const margin = 8;
                    const sLeft = pt.x + left;
                    const cLeft = Math.max(margin, Math.min(Math.max(margin, vp.width - margin - w), sLeft));
                    left += Math.round(cLeft - sLeft);
                    const sTop = pt.y + top;
                    const cTop = Math.max(margin, Math.min(Math.max(margin, vp.height - margin - h), sTop));
                    top += Math.round(cTop - sTop);
                }
            }
            ctx.globalAlpha = 0.78;
            ctx.fillStyle = 'rgba(159, 185, 181, 0.7)';
            ctx.fillRect(left - 1, top - 1, w + 2, h + 2);
            ctx.fillStyle = 'rgba(20, 30, 34, 0.82)';
            ctx.fillRect(left, top, w, h);
            ctx.globalAlpha = 1;
            ctx.fillStyle = '#cdd9d6';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            this._fillReadableText(ctx, fitLabelText(ctx, text, w - 6), left + Math.round(w / 2), top + 11);
            ctx.restore();
            return;
        }

        // An empty berth's marker and label fade with its fleet.
        const fade = this._markerFade(payload.project, payload.present !== false);
        if (fade <= 0.02) return;
        const profile = payload.profile || repoProfile(payload.project);
        const lively = payload.lively !== false;
        const failed = Number(payload.failed || 0) > 0;
        const moving = this.motionScale > 0;

        // #18 — phase-offset vertical bob so neighbouring buoys never bob in
        // lockstep. Slot index seeds the phase; failed repos sit low ("droop")
        // and bob with a smaller amplitude. Whole texels; reduced motion = none.
        const slot = Number(payload.slot) || 0;
        // D2 — a pier berth's marker stands on the deck: no bob, no water.
        const deckLift = Number(payload.deckLift) || 0;
        const bobBand = pulseValue('harbor', this.frame + slot * 11, this.motionScale) - 0.62;
        const bobAmp = failed ? 0.7 : 1.6;
        const bob = moving && !deckLift ? Math.round(bobBand * bobAmp) : 0;
        const droop = failed && !deckLift ? 3 : 0;
        const bx = snap(x);
        const buoyY = snap(y) - deckLift + bob + droop;

        ctx.save();
        ctx.globalAlpha = fade;
        // Tinted water patch — the repo's "sea area", one flat stepped course.
        // Failed repos lose their colour: a muted grey wash reads as a sunken,
        // troubled anchorage.
        if (!deckLift) {
            const rx = lively ? 17 : 13;
            // Opus Minor 4 — a physical wash: authored on the Canvas depth
            // pass (the frame's multiply grades it once afterwards), C2
            // graded only on the ungraded resident overlay (`_markGrade`).
            const authoredGlow = failed ? 'rgba(96, 104, 110, 0.30)' : (profile.glow || 'rgba(122, 200, 216, 0.32)');
            const waterGlow = this._markGrade ? gradeRgbaTone(authoredGlow, this._markGrade) : authoredGlow;
            ctx.globalAlpha = (failed ? 0.5 : (lively ? 0.85 : 0.45)) * fade;
            fillPixelEllipse(ctx, bx, snap(y), rx, Math.round(rx / 2), waterGlow);
            ctx.globalAlpha = fade;
        }

        // Mooring buoy post + pennant in the repo accent (rides the bob):
        // physical marks, graded on the ungraded overlay (Phase 2.3).
        const topY = buoyY - 13;
        ctx.fillStyle = this._tone('#18100a');
        ctx.globalAlpha = 0.85 * fade;
        ctx.fillRect(bx, topY, 1, 13);
        ctx.globalAlpha = fade;
        // Failed pennant droops — a slack triangle hanging off the post tip.
        ctx.fillStyle = this._tone(failed ? PUSH_STATUS_STYLE.failed.accent : profile.accent);
        fillConvex(ctx, failed
            ? [[bx + 1, topY], [bx + 7, topY + 6], [bx + 1, topY + 7]]
            : [[bx + 1, topY], [bx + 10, topY + 3], [bx + 1, topY + 6]]);

        // #18 — active-repo signal flame: a small flickering torch atop the post
        // whenever the repo is lively (live agent or fresh push). Drawn inline
        // (HarborTraffic owns no particle pool) using the shared buoyTorch
        // palette. Reduced motion draws a single static flame frame instead of
        // suppressing it (5.8).
        if (lively && !failed) {
            this._drawBuoyTorch(ctx, bx, topY, slot);
        }

        // Crest float at the waterline (rides the bob): a rimmed pixel diamond.
        diamond(ctx, bx, buoyY - 2, lively ? 4 : 3, {
            color: this._tone('#fff0b8'),
            fill: this._tone(profile.accent || '#f6d384'),
        });
        ctx.restore();

        // The name and count plate: semantic, ungraded on both backends.
        this._drawRepoAnchoragePlate(ctx, payload, zoom, { fade, lively, failed, deckLift, profile });
    }

    // U-P4 / U-P7 — the repo's name and its whole fleet's count in the
    // ledger grammar (`claude-ville · 7`: the name shrinks from the middle,
    // the count never does), set on the fleet's leading edge (under its lead
    // hull) so it sits with its ships, not off the slot. Phase 2.3 — a
    // semantic plate: held for drawPostGradePlates on Canvas.
    _drawRepoAnchoragePlate(ctx, payload, zoom, { fade = 1, lively = true, failed = false, deckLift = 0, profile = repoProfile(payload.project) } = {}) {
        if (this._deferPlate(ctx, '_drawRepoAnchoragePlate', [payload, zoom, { fade, lively, failed, deckLift, profile }])) return;
        const x = payload.x;
        const y = payload.y;
        const label = ledgerBuoyLabel(payload.repoName || profile.shortName || 'repo', payload.docked);
        const at = payload.docked > 0 && payload.labelAt ? payload.labelAt : null;
        // A one-lane fleet's lead plate already reads `repo · branch N`; a
        // label that would cover a plate, a pier deck or the house is left
        // out (the lead plate and the ledgers still say it).
        // At z1 that plate carries the repo's total (`repo 18 · 3 br`).
        if (at && (payload.laneCount <= 1 || (zoom || 1) < 2)) return;
        const anchorX = at ? at.x : x;
        const anchorY = at ? at.y : y - deckLift;
        const vp = this._plateViewport;
        const cam = this._plateCamera;
        const clampOffset = (w, h, baseLeft, baseTop) => {
            if (!cam?.worldToScreen || !(vp?.width > 0 && vp?.height > 0)) return { dx: 0, dy: 0 };
            const pt = cam.worldToScreen(anchorX, anchorY);
            if (pt.x < -w || pt.x > vp.width + w || pt.y < -80 || pt.y > vp.height + 80) return { dx: 0, dy: 0 };
            const margin = 8;
            const sLeft = pt.x + baseLeft;
            const cLeft = Math.max(margin, Math.min(Math.max(margin, vp.width - margin - w), sLeft));
            const sTop = pt.y + baseTop;
            const cTop = Math.max(margin, Math.min(Math.max(margin, vp.height - margin - h), sTop));
            return { dx: Math.round(cLeft - sLeft), dy: Math.round(cTop - sTop) };
        };
        if (at) {
            const z = zoom || 1;
            const estW = Math.max(40, label.length * this._plateCharWidth() + 12);
            const { dx, dy } = clampOffset(estW, 14, -Math.round(estW / 2), 10);
            const halfW = (estW / 2 + 1) / z;
            const box = {
                x0: at.x - halfW + dx / z,
                x1: at.x + halfW + dx / z,
                y0: at.y + (9 + dy) / z,
                y1: at.y + (25 + dy) / z,
            };
            const hidden = this._plateDecide(() => {
                if (this._plateBoxesHit(box) || this._plateOverScenery(box)) return true;
                this._plateBoxes.push(box);
                return false;
            });
            if (hidden) return;
        }
        if (postcardFrame() || this._theatreMode) return;
        // C5 screen-fixed plate: zoom cancelled, whole screen px.
        ctx.save();
        ctx.translate(anchorX, anchorY);
        ctx.scale(1 / (zoom || 1), 1 / (zoom || 1));
        snapScreenOrigin(ctx);
        ctx.font = WORLD_BODY_FONT_11;
        const w = Math.max(40, measureLabelText(ctx, label) + 12);
        const h = 14;
        const baseLeft = -Math.round(w / 2);
        const baseTop = at ? 10 : 9;
        const { dx, dy } = clampOffset(w, h, baseLeft, baseTop);
        const left = baseLeft + dx;
        const top = baseTop + dy;
        ctx.globalAlpha = (lively ? 0.95 : 0.7) * fade;
        ctx.fillStyle = failed ? PUSH_STATUS_STYLE.failed.accent : (profile.panelBorder || profile.accent);
        ctx.fillRect(left - 1, top - 1, w + 2, h + 2);
        ctx.fillStyle = profile.panel || 'rgba(20, 30, 34, 0.85)';
        ctx.fillRect(left, top, w, h);
        ctx.globalAlpha = fade;
        ctx.fillStyle = lively ? (profile.labelText || profile.accent) : 'rgba(180, 196, 192, 0.78)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        this._fillReadableText(ctx, label, left + Math.round(w / 2), top + 11);
        ctx.restore();
    }

    // A hull still loading its strip: a whole-texel stand-in (Phase 2.4,
    // Rule 1: fillConvex hull and sail, rimmed crates; graded with the marks).
    _drawFallbackBoat(ctx, x, y, alpha, shipClass = FALLBACK_SHIP_CLASS, profile = { accent: '#9fb9b5' }) {
        const sx = Math.round(x);
        const sy = Math.round(y);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = this._tone('#6a3f2a');
        fillConvex(ctx, [[sx - 20, sy + 5], [sx + 17, sy - 4], [sx + 10, sy + 10], [sx - 13, sy + 14]]);
        if ((shipClass.cargoRows || 0) > 0) {
            for (let i = 0; i < Math.min(3, shipClass.cargoRows); i++) {
                rimmedBox(ctx, sx - (8 - i * 7), sy - (9 + i * 2), 7, 6, this._tone('#8a5530'), this._tone('#2d1c12'));
            }
        }
        ctx.fillStyle = this._tone('#d9c99a');
        ctx.fillRect(sx - 3, sy - 23, 3, 22);
        ctx.fillStyle = this._tone('#9fb9b5');
        fillConvex(ctx, [[sx, sy - 22], [sx + 13, sy - 9], [sx + 1, sy - 7]]);
        if (shipClass.badge) {
            ctx.fillStyle = this._tone(profile.accent || '#f4df9f');
            ctx.fillRect(sx - 14, sy - 2, 24, 2);
        }
        ctx.restore();
    }
}
