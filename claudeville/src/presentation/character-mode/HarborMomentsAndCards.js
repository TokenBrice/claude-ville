import { isMobileProfile } from '../shared/ProfileMode.js';
import { WORLD_BODY_FONT_11, WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { fitLabelText, measureLabelText } from './WorldLabelKit.js';
import { normalizeRepoBranch, repoDisplayName, repoProfile } from '../shared/RepoColor.js';
import { middleTruncate } from '../shared/HarborLedger.js';
import { buildFleetCardModel } from '../shared/HarborFleetCard.js';
import { BUILDING_DEFS } from '../../config/buildings.js';
import { buildingCenterToWorld } from './Projection.js';
import { shortGitLabel } from '../shared/GitEventIdentity.js';
import { getReservedRects } from '../shared/ReservedRects.js';
import {
    ALPHA_QUANTA,
    FAILURE,
    FAILURE_OUTLINE,
    GOLD,
    GOLD_RAMP,
    PEAK,
    bracket,
    defineMoment,
    ellipseArcDots,
    createCueGate,
    cueGatedAge,
    drawMomentThread,
    majorMomentActive,
    momentPhase,
    quantStep,
    peakMarkSink,
    successGrammarDeferred,
    resolveMomentAnchor,
    wakeV,
} from './EffectStamps.js';
import { PENNANT_REST_FRAME, currentPennantTime, currentPennantWind, drawPennant, pennantFrame } from './PixelPennant.js';
import { WAKE_CREST, WAKE_FOAM, hullGeometry, hullHeadingDirection, hullMasthead, hullStrip } from './HarborHulls.js';
import {
    HARBOR_PIER_DECKS,
    HARBOR_PIER_DECK_LIFT_PX,
    boxHitsHarborPierPolygons,
    COAST_ANCHORAGE_SLOTS,
    HARBOR_GROUND_PX_PER_TILE,
    repoAnchorageSlot,
    toTile,
    toWorld,
} from './HarborLayout.js';
import {
    MAX_HARBOR_BATCHES,
    RELEASE_CONVOY_MIN_SHIPS,
    PUSH_SUMMARY_WINDOW_MS,
    SCREEN_SUMMARY_MS,
    cachedCleanCommitSubject,
    departureTimeline,
    inboundExitTimeline,
    isForcePush,
    pullRequestShipLabel,
} from './HarborState.js';
import { CHRISTENED_REPOS_META_KEY, christeningText } from './ChronicleMonuments.js';
import { REPO_ANCHORAGE_ACTIVE_MS, trafficProfile, trafficLabel } from './HarborEventIngest.js';
import { RELEASE_SAIL_ARRIVE_STEP_MS, RELEASE_SAIL_CLASS, sailPath, sampleSailPath, sailTail, HARBOR_SLIPWAY } from './HarborMotion.js';
import {
    PUSH_STATUS_STYLE,
    CONVOY_PLATE_GAP,
    CONVOY_PLATE_HEIGHT,
    CONVOY_PLATE_MAX_W,
    convoyCueAnchor,
    forcePennantFlies,
} from './HarborMarkPainters.js';

export const MAX_REPO_FIRST_SEEN = 512;
const MAX_SIMULTANEOUS_CHRISTENINGS = 2;
const CHRISTENING_BANNER_TTL_MS = 6000;
const CHRISTENING_STAGGER_MS = 1800;
const MAX_PENDING_CHRISTENINGS = 12;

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
export const CAST_OFF_MOMENT_MAX = 4;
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

// Project the release sloop one 60 Hz frame ahead for the pacing gate.
const FAST_HULL_FRAME_MS = 1000 / 60;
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
const PLATE_LIFTS_ABOVE = Object.freeze([0, 18, 36]);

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

const REPO_ANCHORAGE_OVERFLOW_TILE = Object.freeze({ tileX: 17.2, tileY: 11.4 });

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

// Lexicographic order of two equal-length numeric ranks (Infinity last).
function compareRanks(a, b) {
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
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

// A batch shares one slip, clock and cue gate across its cast-off and card.
// Rewinding clears the live marks but retains the Chronicle's durable history.
export class HarborMomentsAndCards {
    constructor({ frame, fleet, view, motion, ingest, marks, invalidateFrame }) {
        this.frame = frame;
        this.fleet = fleet;
        this.view = view;
        this.motion = motion;
        this.ingest = ingest;
        this.marks = marks;
        this.invalidateFrame = invalidateFrame;
        // 6.5 — first sighting of each repo's failure bracket: { firstSeen, fresh }.
        this._failureBrackets = new Map();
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
        // 8.2 — release sloops by crown key (see launchReleaseSail).
        this._releaseSails = new Map();
        // Phase 1.5 — per push batch: its frozen slip origin, first sighting
        // and cast-off cue gate (one beat and one card per batch).
        this._batchMarks = new Map();
        // Phase 1.5 — the quiet offshore farewells: per pushed hull, where
        // its last texel dissolved (`_noteFarewell`).
        this._farewells = new Map();
    }

    reset() {
        this._fleetAnchorLast = null;
        this._batchMarks.clear();
        this._farewells.clear();
        // Keep the Chronicle's persistent repo history, clear the replay's batches.
        this._maidenVoyageBatches.clear();
        this._maidenVoyageDecided.clear();
        this._releaseSails.clear();
        this._repoFirstSeen.clear();
        this._christeningQueue.length = 0;
        this._activeChristenings.length = 0;
        this._lastChristeningEmitAt = -Infinity;
        this._failureBrackets.clear();
    }

    settleReducedMotion() {
        // Phase 1.5 — reduced motion plays no farewell.
        this._farewells.clear();
        // Phase 4 fix — a release sloop already under way (or handed to
        // open water) settles at once; one still at its slip stays with
        // its static crown (endReleaseSail clears it).
        for (const [key, sail] of this._releaseSails) {
            if (sail.castOffAt != null || sail.ended) this._releaseSails.delete(key);
        }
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
        for (const batch of this.view.state.batches.values()) {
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
        for (const ship of this.view.state.ships.values()) {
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
        for (const push of this.view.state.pushEvents.values()) {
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
        if (query?.shipId && this.view.dockLayout?.byShipId?.get(query.shipId)?.branchConvoy) query = { ...query, branch: null };
        return buildFleetCardModel({
            ships: this.view.state.ships.values(),
            pushEvents: [...this.view.state.pushEvents.values()],
            overflow: [...this.view.state.overflowDockCounts.values()],
            batches: this.view.state.batches,
        }, query, { agentName, now, checks: ship => this.ingest.checksForFleetCard(ship, now) });
    }

    // Phase 3.3 — the query a pinned fleet card should show now. A card
    // pinned to a departing (or exiting) hull follows it until its Bayer
    // dissolve begins (`dissolveStartAt`); from then on, or once the hull
    // retired, it hands off to its repo/branch lane card while that lane
    // still has docked hulls, else it closes (null). Any other query is
    // returned unchanged (the same object).
    fleetCardHandoff(query = {}, now = Date.now()) {
        if (!query?.shipId) return query;
        const ship = this.view.state.ships.get(query.shipId);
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
        for (const other of this.view.state.ships.values()) {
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
            const hit = this.view.shipHitEntries.find(entry => entry.id === query.shipId);
            if (hit) {
                this._fleetAnchorLast = { shipId: query.shipId, x: hit.x, y: hit.y };
                return { x: hit.x, y: hit.y };
            }
            const last = this._fleetAnchorLast;
            if (last?.shipId === query.shipId && this.view.state.ships.has(query.shipId)) return { x: last.x, y: last.y };
        }
        const branch = query.branch == null ? null : normalizeRepoBranch(query.branch);
        let fallback = null;
        for (const entry of this.view.packedDockedEntries) {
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
        const failed = this.view.pendingRepoSummaries.some(row => row.project === project && row.failedPushes > 0
            && (branch == null || normalizeRepoBranch(row.branch) === branch));
        if (!failed) return null;
        const tile = this.ingest._repoSlipTile(project);
        return toWorld(tile.tileX, tile.tileY);
    }

    /**
     * Home Waters anchorages: one persistent buoy per active repo on the
     * coastal slot the reducer allocated (`state.repoAnchorages`), so the buoy
     * and that repo's docked fleet always share a position. Repos without a
     * slot (pool exhausted) fold into an overflow chip beside the Commit Lagoon.
     */
    _repoAnchorageDrawables(repoSummaries = new Map(), now = Date.now()) {
        const active = this.ingest._activeRepoAnchorages;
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
            const slot = repoAnchorageSlot(this.view.state, repo.project);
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
        for (const ship of this.view.state.ships.values()) projects.add(ship.project);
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
                    labelAt: this.fleet.leads.get(repo.key) || null,
                    laneCount: this.fleet.lanes.get(repo.key) || 0,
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
                if (this.view.disposed || generation !== this._maidenVoyageGeneration) return;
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
            ...(this.view.state.christenedRepos || []),
            ...(this.view.state.lastLandedPushAt?.keys?.() || []),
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
        const batches = [...this.view.state.batches.values()]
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
        for (const [project, landedAt] of this.view.state.lastLandedPushAt || []) {
            const repo = String(project || '');
            if (!repo || this._maidenVoyageRepos.has(repo)) continue;
            const live = firstLive.get(repo);
            if (!live || Number(landedAt) < live.at) record(repo);
        }
        if (firstLive.size) {
            for (const push of this.view.state.pushEvents?.values?.() || []) {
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

    hasPendingChristenings() {
        return this._christeningQueue.length > 0;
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
        if (!(this.frame.motionScale > 0)) return effects;
        for (const [id, farewell] of this._farewells) {
            const age = now - farewell.endAt;
            if (age > FAREWELL_MS || age < -60000) {
                this._farewells.delete(id);
                continue;
            }
            if (age < 0) continue;
            const batch = farewell.batchId ? this.view.state.batches.get(farewell.batchId) : null;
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
        if (!ship?.id || !(this.frame.motionScale > 0) || !Number.isFinite(endAt)) return;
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
        for (const batch of this.view.state.batches.values()) {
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
            if (!this.view.state.batches.has(id)) this._batchMarks.delete(id);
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
            const tile = this.motion._shipStartTile(lead);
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
            const ship = this.view.state.ships.get(shipId);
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
        const reduced = !(this.frame.motionScale > 0);
        const deferred = successGrammarDeferred();
        for (const batch of this.view.state.batches.values()) {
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
            const ship = this.view.state.ships.get(shipId);
            // Phase 3.1 — late cargo never takes the cast-off beat's mast.
            if (!ship || ship.status !== 'departing' || ship.lateJoin === true) continue;
            const item = this.view.hullItemPool.get(ship.id);
            if (!item?.pose || item.frameSerial !== this.frame.hullSerial) continue;
            const at = Number(ship.departStartedAt);
            const key = Number.isFinite(at) ? at : Infinity;
            if (!best || key < best.key || (key === best.key && (ship.departSquadIndex || 0) < (best.ship.departSquadIndex || 0))) {
                best = { ship, item, key };
            }
        }
        return best;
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
                frame: pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 1 }),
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
        for (const ship of this.view.state.ships.values()) {
            if (ship.status !== 'docked') continue;
            if (ship.pushStatus !== 'failed' && ship.pushStatus !== 'rejected') continue;
            const key = String(ship.project || 'unknown');
            if (marks.has(key)) continue;
            marks.set(key, {
                key,
                tile: this.motion._shipStartTile(ship),
                onShip: true,
                status: ship.pushStatus,
                agentId: ship.agentId || null,
                eventTime: Number(ship.failedAt || ship.rejectedAt || 0),
            });
        }
        for (const push of this.view.state.pushEvents.values()) {
            const status = push.status || 'unknown';
            if ((status !== 'failed' && status !== 'rejected') || push.batchId || !push.project) continue;
            const key = String(push.project);
            if (marks.has(key)) continue;
            marks.set(key, {
                key,
                tile: this.ingest._repoSlipTile(push.project),
                onShip: false,
                status,
                agentId: push.agentId || null,
                eventTime: Number(push.eventTime || 0),
            });
        }
        // Spec 04 §3.3 — verified `checks` fail stands the existing failure
        // bracket on the matching PR cutter.
        for (const ship of this.view.state.ships.values()) {
            const checks = this.ingest.checksStateForShip(ship, now);
            if (!checks || checks.outcome !== 'fail') continue;
            const key = `checks:${ship.id}`;
            if (marks.has(key)) continue;
            marks.set(key, {
                key,
                tile: this.motion._shipStartTile(ship),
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
        for (const mark of this.ingest.jettyChecksMarks(now)) {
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
        const id = `release-sail:${key}`;
        // 0.4 — the route in ground tiles (sailPath), its world polyline
        // for drawing. Guard disconnected routes before spreading or evicting.
        const tail = this.motion._shipRouteTiles({ id, departFromTile: RELEASE_SAIL_OUT, laneIndex: 0 });
        if (!tail?.length) return null;
        const path = sailPath([RELEASE_SAIL_SLIP, ...tail]);
        if (!path?.points?.length) return null;
        while (this._releaseSails.size >= RELEASE_SAIL_LIMIT) {
            this._releaseSails.delete(this._releaseSails.keys().next().value);
        }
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
        this.invalidateFrame();
        return this.frame.motionScale > 0 ? RELEASE_SAIL_ARRIVE_STEP_MS * 4 : 0;
    }

    // Whether the release sloop has revealed at its slip and sat whole for
    // one step (so no frame hoists on a part-revealed hull); at once under
    // reduced motion, and a sloop that is gone never holds the crown.
    releaseSailArrived(key, now = Date.now(), { reduced = false } = {}) {
        const sail = this._releaseSails.get(key);
        if (!sail || reduced || sail.still || this.frame.motionScale <= 0) return true;
        return now - sail.launchedAt >= RELEASE_SAIL_ARRIVE_STEP_MS * 4;
    }

    // The arrival's reveal level (the share of hull texels up): 1/4 → 4/4,
    // one step per RELEASE_SAIL_ARRIVE_STEP_MS; 1 when motion is off.
    _releaseSailArrivalAlpha(sail, now, reduced = false) {
        if (reduced || sail.still || this.frame.motionScale <= 0) return 1;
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
        const still = reduced || this.frame.motionScale <= 0;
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
            this.invalidateFrame();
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
        if (sail.still || this.frame.motionScale <= 0) this._releaseSails.delete(key);
        else if (sail.castOffAt == null) sail.castOffAt = this._releaseSailCastOffAt(sail, now);
        this.invalidateFrame();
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
        const pose = this.motion._hullPose(ship);
        const mast = pose ? hullMasthead(pose) : { x: Math.round(ship.x), y: Math.round(ship.y) - 40 };
        const flag = this.marks._flagAnchor(ship, RELEASE_SAIL_CLASS);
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
        if (sail.castOffAt != null && this.frame.motionScale <= 0) {
            this._releaseSails.delete(sail.key);
            this.invalidateFrame();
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
        const strip = hullStrip(this.frame.sprites?.assets, RELEASE_SAIL_CLASS.spriteId, ship.heading || 'sw');
        const pose = strip ? this.motion._hullPose(ship) : null;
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
            const { x, y } = this.marks._flagAnchor(ship, RELEASE_SAIL_CLASS);
            const flown = ship.hoist >= 3;
            const windX = currentPennantWind();
            drawPennant(ctx, x, y + 16 + RELEASE_SAIL_HOIST_DROP[Math.min(3, ship.hoist)], {
                accent: GOLD,
                shade: GOLD_RAMP[0],
                grade: this.marks._pennantGrade(),
                frame: flown ? pennantFrame(currentPennantTime(), windX, { motion: this.frame.motionScale > 0, phase: 1 }) : PENNANT_REST_FRAME,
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
        const animated = mark.fresh && this.frame.motionScale > 0;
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
    drawScreenSummary(ctx, canvas, camera, now, options, queue) {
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
            const box = this.view.drawSummaryCard(ctx, canvas, camera, queue[i], now, layout);
            if (box) {
                placed.push(box);
                last = box;
            }
        }
        // `+N more` counts every card actually left off: past the cap, and
        // any within it that found no clear spot.
        const overflow = queue.length - placed.length;
        if (overflow > 0 && last) this.view.drawSummaryOverflow(ctx, canvas, overflow, last, layout);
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
        const style = PUSH_STATUS_STYLE[summary.status] || PUSH_STATUS_STYLE.unknown;
        const profile = trafficProfile(summary.project, summary.branch);
        const age = this._batchSummaryAge(summary, now);
        const fade = this.frame.motionScale === 0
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
        this.marks._fillReadableText(ctx, fitLabelText(ctx, titleLine, width - 40), x + 26, y + 20);
        this.marks._drawRepoLabelIcon(ctx, x + 27, y + 44, 8, profile);
        ctx.fillStyle = profile.labelText || profile.accent;
        ctx.font = WORLD_BODY_FONT_11;
        this.marks._fillReadableText(ctx, fitLabelText(ctx, detailLine, width - 52), x + 38, y + 48);
        ctx.fillStyle = 'rgba(244, 232, 190, 0.62)';
        this.marks._fillReadableText(ctx, fitLabelText(ctx, statusLine, width - 40), x + 26, y + 68);
        ctx.fillStyle = 'rgba(244, 232, 190, 0.22)';
        ctx.fillRect(x + 26, y + 56, Math.max(34, width - 46), 1);
        ctx.restore();
        return { left: x - 1, top: y - 1, right: x + width + 3, bottom: y + height + 3, batchId: summary.id };
    }

    // The overflow line under the last card (or above it when no room):
    // one compact plate, `+N more`.
    _drawSummaryOverflow(ctx, canvas, overflow, last, { reserved = [], placed = [] } = {}) {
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
        this.marks._fillReadableText(ctx, text, x + 8, y + 12);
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
        const direct = this.view.state.pushEvents.get(batch.id);
        if (direct?.batchId === batch.id || direct) return direct;
        for (const push of this.view.state.pushEvents.values()) {
            if (push.batchId === batch.id) return push;
        }
        return null;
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
        const t = Math.max(0, (this.frame.hullTime ?? Date.now()) - sail.castOffAt);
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
            const t = Math.max(0, (this.frame.hullTime ?? Date.now()) - sail.castOffAt);
            return RELEASE_SAIL_CRUISE * 1000 * Math.min(1, t / RELEASE_SAIL_ACCEL_MS);
        }
        const m = this.motion.byShipId.get(item.id);
        return m ? Math.hypot(m.vx, m.vy) : 0;
    }

    // Phase 3.4 — claims a convoy leader's plate box (world px, about its
    // chevrons' anchor) through _claimPlate: `{ label, width, place }`.
    _reserveConvoyPlate(ship, zoom = 1, shipClass = this.motion._shipClass(ship)) {
        const z = Number(zoom) > 0 ? Number(zoom) : 1;
        const anchor = convoyCueAnchor(ship, shipClass);
        const count = Math.max(RELEASE_CONVOY_MIN_SHIPS, Number(ship.convoy?.visibleCount || ship.convoy?.count || 0));
        const batch = ship.batchId ? this.view.state.batches.get(ship.batchId) : null;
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
        const place = this.view.claimPlate({ id: ship.id, x: anchor.x, y: anchor.y }, -Math.round(width / 2), base, width, height, z, { forced: true, above: true });
        if (!place) return null;
        const claim = { label, width, place };
        this.view.convoyPlates.set(ship.id, claim);
        return claim;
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
        if (spec.lead && this.view.leadPlateLift.has(ship.id)) return this.view.leadPlateLift.get(ship.id);
        const z = zoom || 1;
        const force = spec.forced || spec.pinned || ship.id === this.view.hoveredShipId;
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
                    this.view.plateBoxes.push(box);
                    return { lift, dx };
                }
                clearOfScenery = { lift, dx, box };
            }
        }
        const chosen = clearOfScenery || first;
        if (!chosen) return null;
        this.view.plateBoxes.push(chosen.box);
        return { lift: chosen.lift, dx: chosen.dx };
    }

    _plateBoxesHit(box) {
        return this.view.plateBoxes.some(other => box.x0 < other.x1 && box.x1 > other.x0 && box.y0 < other.y1 && box.y1 > other.y0);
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
        const sprites = this.frame.sprites;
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
            const byShipId = this.view.dockLayout?.byShipId;
            return [...this.view.state.ships.values()].filter(other => other.project === ship.project && byShipId?.get(other.id)?.visualLeadId === ship.id);
        }
        const lane = [];
        for (const other of this.view.state.ships.values()) {
            if (other.status !== 'docked' || other.project !== ship.project) continue;
            if (normalizeRepoBranch(other.branch) !== normalizeRepoBranch(ship.branch)) continue;
            lane.push(other);
        }
        lane.sort((a, b) => ((a.eventTime || 0) - (b.eventTime || 0)) || String(a.id).localeCompare(String(b.id)));
        const start = Math.max(0, Number(ship.visualPackStartIndex) || 0);
        const end = Number.isFinite(Number(ship.visualPackEndIndex)) ? Number(ship.visualPackEndIndex) : start;
        return lane.slice(start, end + 1);
    }

}
