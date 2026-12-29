import { canvasDpr } from './CanvasBudget.js';
import { MonumentPlanter, MonumentRules, milestoneTitle } from '../../application/MonumentRules.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { RepoStones } from './RepoStones.js';
import { collectCommitEvents, verifiedOutcomeFromGitEvent } from './ChronicleEvents.js';
import { INNER_QUAY_BASIN_TILE } from './HarborLayout.js';
import { harborCanonicalRepoRoot } from './HarborState.js';
import { tileToWorld } from './Projection.js';
import {
    ALPHA_QUANTA,
    GOLD,
    GOLD_RAMP,
    PEAK,
    claimMajorMoment,
    createCueGate,
    CROWN_OVERHANG,
    crown,
    crownSeal,
    cueGatedAge,
    defineMoment,
    drawMomentThread,
    momentPhase,
    quantStep,
    queueMomentEdgePlate,
    releaseMajorMoment,
    resolveMomentAnchor,
    successGrammarDeferred,
} from './EffectStamps.js';
import { scheduleAccent } from '../shared/audio/CueScore.js';
import { WORLD_DISPLAY_FONT_8 } from '../../config/theme.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { LABEL_INK, measureLabelText, snapScreenOrigin } from './WorldLabelKit.js';
import { materialClassId } from './MaterialRegistry.js';
import { noteMoment } from './MomentTally.js';
import { postcardFrame } from './Postcard.js';
import { getReservedRects } from '../shared/ReservedRects.js';

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const KIND_COLORS = {
    release: '#80e8ff',
    feature: '#f2bc5e',
    fix: '#8fd48e',
    performance: '#d5a6ff',
    verified: '#f7f0a3',
    docs: '#a9c4e6',
    test: '#c6dc86',
    upkeep: '#b49f80',
    merge: '#e8dcb8',
};

// Every Chronicle stone grades and takes light as masonry on the resident path.
const STONE_MATERIAL = materialClassId('stone');
// A reused record per stone; past this many ids the map starts over.
const MAX_GPU_RECORDS = 128;

// 6.4 / 8.2 — the release crown: one Major moment over the release's own
// sloop, only for a planted release record (MonumentRules plants only
// verified releases). The sloop (HarborTraffic) hoists a gold pennant in
// three held steps through the anticipation and takes the one cream frame on
// its sail outline at the peak (with a cream crown just above the pennant
// staff); 8 gold spokes grow in three held steps as it casts off, the core
// opens and the figure dissolves on a Bayer order in the falloff, then a
// small static seal rides out over the masthead for 6 s. One at a time;
// further releases fold into its count. A verified failure on screen defers
// it.
const RELEASE_CROWN = defineMoment('major', { anticipation: 200, peak: 80, follow: 1200, residue: 6000 });
const CROWN_GROW_MS = 300;
const CROWN_RADIUS = 12;
const CROWN_DEFER_MAX_MS = 30000;
const CROWN_MAJOR_ID = 'release-crown';
// V8 — the largest frame around its seat, in world texels: the grown crown's
// jewels and ink (CROWN_RADIUS + CROWN_OVERHANG), the residue seal (±7); the
// frame's bottom stands CROWN_MAST_GAP texels above the top of the sloop's
// pennant staff, so the crown sits on the masthead with no stem.
const CROWN_REACH = CROWN_RADIUS + CROWN_OVERHANG;
const CROWN_EXTENT = Object.freeze({ left: -CROWN_REACH, top: -CROWN_REACH, right: CROWN_REACH, bottom: CROWN_REACH });
const SEAL_EXTENT = Object.freeze({ left: -7, top: -7, right: 7, bottom: 7 });
const CROWN_MAST_GAP = 2;
// 8.3 — the peal's first note is declared this long after the predicted
// cream frame (one 60 Hz frame), so the gate holds the peak onto it.
const CROWN_ACCENT_LATE_MS = 17;
// The crown's 1-texel ink rim (the world labels' plate ink).
const CROWN_INK = LABEL_INK.plateOutline;
// M16 — the day pennant's answer is re-derived at most this often.
const DAY_PENNANT_REFRESH_MS = 500;
const MAX_PLANTER_SEEN = 4096;
const MAX_COMMIT_SEEN = 4096;
const MAX_COMMIT_WATERMARKS = 512;
const MAX_CHRISTENED_REPOS = 512;
export const CHRISTENED_REPOS_META_KEY = 'harbor.christenedRepos';

// Story-beat banner tiers. `homeWaters` is the one-time christening of a
// repo's first coastal anchorage; `maiden` is its lifetime commit #1 (the
// RepoStones cairn tier, banner "Keel Laid"); `ribbon` / `flagship` / `aurora`
// are commits 10 / 100 / 1000. "Maiden Voyage" is reserved for a repo's first
// landed push and is never raised by either tier here.
export const MILESTONE_DURATIONS_MS = Object.freeze({
    homeWaters: 6000,
    maiden: 6000,
    ribbon: 8000,
    flagship: 12000,
    aurora: 10000,
});

// Per-tier banner plate style: rim/ink accent and the lift (px above the
// anchor). Keep `lift` in step with IsometricRenderer's banner reservation,
// which lifts flagship -84, ribbon -56 and every other tier -48. Home Waters
// takes the pale sea-path stop so the anchorage christening reads as water,
// not as the commit-count maiden cairn green.
export const BANNER_TIER_STYLES = Object.freeze({
    homeWaters: Object.freeze({ accent: ART_RAMPS.seaPath[3], lift: -48 }),
    maiden: Object.freeze({ accent: '#e8f6c8', lift: -48 }),
    ribbon: Object.freeze({ accent: '#ffea9b', lift: -56 }),
    flagship: Object.freeze({ accent: '#ffd27a', lift: -84 }),
    aurora: Object.freeze({ accent: '#bff0ff', lift: -48 }),
});

function bannerTierStyle(tier) {
    return BANNER_TIER_STYLES[tier] || BANNER_TIER_STYLES.maiden;
}

/** The Home Waters christening banner text for a repo's first anchorage. */
export function christeningText(repo) {
    return `Home Waters - ${repo}`;
}

function toWorld(tileX, tileY) {
    return tileToWorld(tileX, tileY);
}

function projectName(project) {
    const parts = String(project || 'unknown').split(/[\\/]/).filter(Boolean);
    return parts.at(-1) || 'unknown';
}

const UNVERIFIED_COMMIT_STATUSES = new Set([
    'failed', 'failure', 'fail', 'error', 'errored',
    'cancelled', 'canceled', 'timed_out', 'timeout', 'rejected',
    'pending', 'running', 'queued', 'in_progress', 'unknown',
]);

function isVerifiedCommitEvent(event) {
    if (!event || event.type !== 'commit') return false;
    if (event.dryRun === true || event.unresolved === true || event.inferredFailure === true) return false;
    if (event.success === false) return false;
    const exitCode = event.exitCode ?? event.exit_code ?? event.code ?? event.returnCode ?? event.return_code;
    if (exitCode != null && exitCode !== '' && Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0) return false;
    const rawStatus = String(
        event.status ?? event.outcome ?? event.conclusion ?? event.result ?? event.state ?? ''
    ).toLowerCase();
    if (rawStatus && UNVERIFIED_COMMIT_STATUSES.has(rawStatus)) return false;
    if (verifiedOutcomeFromGitEvent(event)) return true;
    if (String(event.sha || '').trim()) return true;
    if (event.attribution === 'scanned') return true;
    if (event.scanSeq != null && event.scanSeq !== '' && Number.isFinite(Number(event.scanSeq))) return true;
    // Normalized or outcome-annotated events without verified success/SHA are
    // pending or unresolved and must not increment commit milestones.
    const hasOutcomeMetadata = 'success' in event || 'exitCode' in event || 'exit_code' in event
        || 'status' in event || 'outcome' in event || 'conclusion' in event
        || 'result' in event || 'state' in event || 'inferred' in event
        || 'observed' in event || 'completedAt' in event;
    return !hasOutcomeMetadata;
}

function commitProjectId(event) {
    return harborCanonicalRepoRoot(event) || event?.project || 'unknown';
}

function commitIdentity(event) {
    return String(
        event?.sha
        || event?.sourceId
        || event?.commandHash
        || event?.id
        || `${commitProjectId(event)}:${event?.timestamp || event?.ts || ''}`,
    );
}

function commitDedupKey(projectId, commitId) {
    return `${projectId}\x1f${commitId}`;
}

function commitTimestamp(event, fallback) {
    const raw = event?.timestamp ?? event?.ts ?? event?.time ?? event?.completedAt;
    if (Number.isFinite(Number(raw))) return Number(raw);
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function compareCommitOrder(a, b) {
    return a.orderAt - b.orderAt || (a.commitId < b.commitId ? -1 : a.commitId > b.commitId ? 1 : 0);
}

function watermarkCoversCommit(watermark, entry) {
    if (!watermark) return false;
    if (entry.orderAt < watermark.at) return true;
    return entry.orderAt === watermark.at && watermark.seenAtBoundary.has(entry.commitId);
}

function reducedMotionPreferred() {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    try {
        return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
        return false;
    }
}

export class ChronicleMonuments {
    constructor({
        store = null,
        rules = new MonumentRules(),
        eventTarget = eventBus,
        chronicleStore = null,
        auroraGate = null,
        assets = null,
        harbor = null,
    } = {}) {
        this.store = store;
        this.rules = rules;
        this.eventBus = eventTarget;
        this.records = new Map();
        this.planter = new MonumentPlanter({ store, rules, eventTarget });
        this._loaded = false;
        this._pendingHydrate = null;
        // Optional AssetManager for the repo stones, wired by the renderer.
        this.assets = assets;
        // 8.2 — the HarborTraffic whose release sloop the crown rides (wired by
        // the renderer); without it no crown is staged.
        this.harbor = harbor;
        this._dayPennant = { at: -Infinity, up: false };
        // ChronicleStore is used for lifetime commit-count milestones. It may
        // be the same instance as `store`, but kept as a separate slot so tests
        // can inject a stub.
        this.chronicleStore = chronicleStore || store;
        // AuroraGate is optional. When passed, the 1000th-commit milestone calls
        // `forceTrigger('milestone-1000')` to bypass the daily cap. When absent
        // (current IsometricRenderer wiring), the aurora is omitted but the
        // banner still appears.
        this.auroraGate = auroraGate;
        this._gitSources = new WeakMap();
        this._seenCommitIds = new Map();
        this._pendingCommitIds = new Map();
        this._commitWatermarks = new Map();
        // 6.4 — the one release crown (queued, playing, or holding its residue).
        this._crown = null;
        this._activeBanners = [];
        // #18 — christening: HarborTraffic fires `harbor:repo-christened` the
        // first time a repo earns a Home-Waters anchorage. Raise a homeWaters
        // banner over its buoy. Christened repos persist in the Chronicle store (S-L2),
        // so a reload never christens a repo twice; emits that arrive before
        // that set loads wait for it.
        this._christenedRepos = new Set();
        this._christeningsLoaded = !store?.getMeta;
        this._pendingChristenings = [];
        this._onRepoChristened = (event) => this._christenRepo(event);
        this._unsubscribeRepoChristened = this.eventBus?.on?.('harbor:repo-christened', this._onRepoChristened) || null;
        this._disposed = false;
        this._lifecycleGeneration = 0;
        // W7.7 — repo standing stones on the Harbor quay slots.
        this.repoStones = new RepoStones({ assets });
        // Repo stones on the resident GPU path: the drawables carry
        // `buildGpuRecord` (the DrawablePass seam), answered from the same
        // baked images the Canvas draw blits; one reused record per stone.
        this._gpuRecords = new Map();
        this._buildGpuRecord = (context, drawable) => this._gpuRecordFor(drawable, context);
    }

    async hydrate(now = Date.now()) {
        if (this._disposed || !this.store || this._loaded) return;
        if (this._pendingHydrate) return this._pendingHydrate;
        const generation = this._lifecycleGeneration;
        this._loadChristenings(generation);
        this._pendingHydrate = this.store.queryRange('monuments', 'plantedAt', now - MONTH_MS, now + MONTH_MS)
            .then((records) => {
                if (this._disposed || generation !== this._lifecycleGeneration) return;
                for (const record of records || []) this.records.set(record.id, record);
                this._loaded = true;
            })
            .catch(() => {
                if (this._disposed || generation !== this._lifecycleGeneration) return;
                this._loaded = true;
            });
        return this._pendingHydrate;
    }

    async update(agents, context = {}, now = Date.now()) {
        if (this._disposed) return [];
        const generation = this._lifecycleGeneration;
        await this.hydrate(now);
        if (this._disposed || generation !== this._lifecycleGeneration) return [];
        const { gitEvents, pushEvents, sources } = this._changedGitEvents(agents);
        const sourceEvents = gitEvents.concat(pushEvents).slice(-MAX_PLANTER_SEEN);
        // 8.2 / M16 — a planted release's bunting pennant waits for its crown
        // (`_endReleaseCrown` reveals it), like the day pennant. The crown is
        // scheduled at the plant itself, in the task that emits the milestone
        // its peal answers (8.3: the cream frame declares its time first).
        const planted = await this.planter.processEvents(sourceEvents, {
            ...context,
            now,
            monuments: sourceEvents.length ? [...this.records.values()] : [],
            holdReleases: true,
            isActive: () => !this._disposed && generation === this._lifecycleGeneration,
            onPlanted: (record, event) => {
                // The releasing agent, for the residue thread (V8).
                if (record.kind === 'release') this._scheduleReleaseCrown(record, Date.now(), event?.agentId ?? null);
            },
        });
        if (this._disposed || generation !== this._lifecycleGeneration) return [];
        if (this.planter?.seen?.size > MAX_PLANTER_SEEN) {
            this.planter.seen = new Set([...this.planter.seen].slice(-MAX_PLANTER_SEEN));
        }
        for (const record of planted) this.records.set(record.id, record);
        const complete = await this._processCommitMilestones(gitEvents, now, generation);
        if (this._disposed || generation !== this._lifecycleGeneration) return [];
        if (complete) {
            // The array is the snapshot. Retain only a receipt once its
            // normalized events have been consumed, including empty batches.
            for (const source of sources) source.events = null;
        }
        await this.repoStones?.refresh(this.harbor, this.chronicleStore, now);
        if (this._disposed || generation !== this._lifecycleGeneration) return [];
        this._dropExpired(now);
        this._dropExpiredOverlays(now);
        return planted;
    }

    getDiagnostics() {
        return {
            records: this.records.size,
            seenCommitIds: this._seenCommitIds.size,
            planterSeen: this.planter?.seen?.size || 0,
            christenedRepos: this._christenedRepos.size,
            releaseCrown: this._crown
                ? { count: this._crown.count, started: this._crown.startedAt != null, phase: this._crown.stage?.phase ?? null }
                : null,
            activeBanners: this._activeBanners.length,
            disposed: this._disposed,
        };
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._lifecycleGeneration++;
        if (typeof this._unsubscribeRepoChristened === 'function') {
            this._unsubscribeRepoChristened();
        } else {
            this.eventBus?.off?.('harbor:repo-christened', this._onRepoChristened);
        }
        this._unsubscribeRepoChristened = null;
        this._onRepoChristened = null;
        this.records.clear();
        this._gitSources = new WeakMap();
        this._seenCommitIds.clear();
        this._pendingCommitIds.clear();
        this._commitWatermarks.clear();
        this.planter?.seen?.clear?.();
        this.planter?.dressing?.reveal?.();
        this._christenedRepos.clear();
        this._pendingChristenings.length = 0;
        if (this._crown?.startedAt != null) releaseMajorMoment(CROWN_MAJOR_ID);
        this._crown = null;
        this.harbor = null;
        this._activeBanners.length = 0;
        this.store = null;
        this.chronicleStore = null;
        this.auroraGate = null;
        this.assets = null;
        this._gpuRecords.clear();
        this.repoStones?.dispose();
    }

    enumerateDrawables(_now = Date.now(), camera = null) {
        const drawables = [];
        // Milestone banners and the release crown are not depth drawables: they
        // draw on the ungraded upper overlay in drawMoments across all backends.
        if (this.repoStones) {
            for (const drawable of this.repoStones.drawables(camera)) {
                drawable.buildGpuRecord = this._buildGpuRecord;
                drawables.push(drawable);
            }
        }
        return drawables;
    }

    draw(ctx, drawable, zoom = 1, now = Date.now()) {
        const record = drawable?.payload || drawable;
        if (!record) return;
        if (record.kind === 'repo-stone') {
            // The renderer may wire `assets` after construction.
            if (this.repoStones) {
                this.repoStones.assets = this.assets;
                this.repoStones.draw(ctx, record);
            }
            return;
        }
        if (drawable?.kind === 'chronicle-banner' || record.kind === 'chronicle-banner') {
            this._drawBanner(ctx, record, zoom, now);
        }
    }

    // The resident twin of `draw` for the repo stones: one V9 record over the
    // very image the Canvas draw blits, at the same world rect, graded and lit
    // as stone, depth-keyed by GpuSceneBuilder from the drawable's sortY.
    // Milestone banners draw on the ungraded upper overlay in drawMoments.
    _gpuRecordFor(drawable, context = {}) {
        const record = drawable?.payload;
        if (record?.kind !== 'repo-stone' || !this.repoStones) return null;
        this.repoStones.assets = this.assets;
        const image = this.repoStones.image(record);
        if (!image) return null;
        const gpu = this._stoneRecord(`chronicle:repo:${record.slot}`, image,
            Math.round(record.worldX - image.ax), Math.round(record.worldY - image.ay),
            record.worldY, 1, context?.sequence ?? 0);
        this._stoneSurface(gpu, record.spriteId, image);
        return gpu;
    }

    // Surface-v1 — the stone's `prop.repoStone.*` sprite names its relief page;
    // GpuSceneBuilder attaches it. The baked face pads the sprite left and
    // right (the contact shadow) and never above, so the page is read through
    // that inset: record texel (u, v) is sprite texel (u - insetX, v - insetY).
    _stoneSurface(gpu, spriteId, image) {
        const sprite = spriteId ? this.assets?.get?.(spriteId) : null;
        const spriteW = Number(sprite?.width) || 0;
        const spriteH = Number(sprite?.height) || 0;
        if (!spriteId || !(spriteW > 0) || !(spriteH > 0)) {
            gpu.surfaceAssetId = null;
            gpu.surfaceInset = null;
            gpu.surfaceMinSize = null;
            return gpu;
        }
        const insetX = Math.max(0, Math.round((image.canvas.width - spriteW) / 2));
        if (gpu.surfaceAssetId !== spriteId || gpu.surfaceInset?.[0] !== insetX) {
            // A new sprite (a tier step) re-resolves its own page.
            gpu.surfacePage = false;
            gpu.surfaceSource = null;
        }
        gpu.surfaceAssetId = spriteId;
        gpu.surfaceInset = [insetX, 0];
        gpu.surfaceMinSize = [spriteW, spriteH];
        return gpu;
    }

    _stoneRecord(id, image, x, y, groundY, alpha, sequence) {
        let record = this._gpuRecords.get(id);
        if (!record) {
            if (this._gpuRecords.size >= MAX_GPU_RECORDS) this._gpuRecords.clear();
            record = { id, stableKey: id, sx: 0, sy: 0, material: STONE_MATERIAL, emissive: 0, sourceKind: 'individual' };
            this._gpuRecords.set(id, record);
        }
        const width = image.canvas.width;
        const height = image.canvas.height;
        record.textureKey = `chronicle:${image.key}`;
        record.source = image.canvas;
        record.textureRevision = image.revision;
        // Stone faces carry no emissive channel.
        record.emissiveSource = null;
        record.sidecarKey = '';
        record.sidecarRevision = null;
        record.sourceWidth = width;
        record.sourceHeight = height;
        record.sw = width;
        record.sh = height;
        record.x = x;
        record.y = y;
        record.width = width;
        record.height = height;
        // V5 — a stone receives light at its own ground line.
        record.footY = Math.round(groundY);
        record.alpha = alpha;
        record.elevation = height > 70 ? 0.58 : 0.34;
        record.occluder = height > 36 ? 0.58 : 0.2;
        // Opaque faces write painter depth (an aged, faded monument cannot:
        // assignGpuRecordV9Fields gates it on alpha 1); stamped per frame.
        record.writesDepth = true;
        record.depthSortY = null;
        record.sequence = sequence;
        return record;
    }

    _scheduleReleaseCrown(record, now, actorId = null) {
        noteMoment('crown');
        const color = KIND_COLORS[record.kind] || KIND_COLORS.release;
        this.eventBus?.emit?.('harbor:release-burst', {
            project: record.project,
            label: record.label,
            ts: now,
            color,
        });
        // Max one crown: a release landing while one is up folds into it.
        if (this._crown) {
            this._crown.count += 1;
            this._crown.recordIds.push(record.id);
            return;
        }
        this._crown = {
            key: record.id,
            recordIds: [record.id],
            queuedAt: now,
            startedAt: null,
            reduced: false,
            count: 1,
            project: record.project || null,
            label: record.label || null,
            actorId,
            cue: null,
            stage: null,
        };
        this._dayPennant.at = -Infinity;
        // 8.2 — the release's sloop reveals at the Harbor's release slip,
        // bare-masted, and reads the crown's clock before the overlay draws.
        const key = record.id;
        const arrivesInMs = this.harbor?.launchReleaseSail?.({
            key,
            project: record.project,
            label: record.label,
            clock: at => this._sailClock(key, at),
            now,
        });
        // 8.3 — the crown's cream frame is a body-led accent: declared now,
        // in the task that emits the milestone, so the peal's first note is
        // scheduled onto it (the sloop's arrival, then the anticipation; one
        // frame late, so the gate holds the peak rather than chasing a note
        // already struck). Keyed as the peal is (AgentManager voices it from
        // the record's agent). Reduced motion never gates.
        if (Number.isFinite(arrivesInMs) && !reducedMotionPreferred() && !successGrammarDeferred()) {
            scheduleAccent(record.agentId == null ? null : String(record.agentId), performance.now() + arrivesInMs + RELEASE_CROWN.anticipation + CROWN_ACCENT_LATE_MS, 'release');
        }
    }

    // The crown is over (or dropped before it could start): the sloop sails
    // on (bare-masted if it never hoisted), the day pennant may fly and the
    // bunting strings its pennants.
    _endReleaseCrown(now) {
        const state = this._crown;
        if (!state) return;
        this.harbor?.endReleaseSail?.(state.key, now);
        this.planter?.dressing?.reveal?.(state.recordIds);
        this._crown = null;
        this._dayPennant.at = -Infinity;
    }

    // 6.4 / 8.2 — drawn on the upper overlay (both backends) in world space,
    // over the release's own sloop: above its pennant staff, kept in the safe
    // area, off chrome and plaques and clear of any building in front of the
    // ship by V8's resolveMomentAnchor (else up the ship's own column, else an
    // edge plate). Seated just above the masthead's pennant staff (no stem),
    // the cream frame and the gold spokes carry a 1-texel ink rim, so the
    // crown reads as the sloop's own over the Harbor's timber behind it. The
    // crown waits while a verified failure holds success grammar, for the
    // single Major slot and for its sloop to reveal at the slip; a crown that
    // cannot start within 30 s is dropped (the monument and the parade plate
    // still record the release, and the sloop sails bare-masted).
    drawMoments(ctx, zoom = 1, now = Date.now()) {
        if (!ctx) return;
        this._drawBanners(ctx, zoom, now);
        const phase = this._crownClock(now);
        const state = this._crown;
        if (!phase || !state) return;
        const mast = this.harbor?.stageReleaseSail?.(state.key, {
            phase: phase.phase,
            step: phase.step,
            reduced: state.reduced,
            now,
        });
        if (!mast) return;
        const residue = phase.phase === 'residue';
        const extent = residue ? SEAL_EXTENT : CROWN_EXTENT;
        // The crown's centre is a texel corner: its middle 2×2 takes the
        // staff's column and the one east of it.
        const anchor = resolveMomentAnchor({ x: mast.x + 1, y: mast.flagTop - CROWN_MAST_GAP - extent.bottom }, {
            actorId: state.actorId,
            depthY: mast.depthY,
            extent,
            id: CROWN_MAJOR_ID,
            kind: 'release',
            tier: 'major',
            phase: phase.phase,
        });
        state.stage = { phase: phase.phase, step: phase.step, mode: anchor.mode, screen: anchor.screen, world: anchor.rect, depthY: anchor.depthY, tiedUp: mast.tiedUp };
        if (anchor.mode === 'edge') {
            // 10.2 — a verified release: its cream peak cell is a role-2 mark.
            queueMomentEdgePlate(anchor, { word: 'RELEASE', color: GOLD, peak: phase.phase === 'peak', peakMark: true, ctx });
            return;
        }
        // The anticipation is the pennant climbing the sloop's mast.
        if (phase.phase === 'anticipation') return;
        const x = Math.round(anchor.x);
        const y = Math.round(anchor.y);
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        switch (phase.phase) {
        case 'peak':
            // The one cream frame (with the sloop's sail outline). 10.2 — a
            // verified success: on the resident path its cream is a role-2
            // GPU mark at the mark gain for this frame only.
            crown(ctx, x, y, { radius: 9, ramp: [PEAK, PEAK, PEAK], jewel: PEAK, core: PEAK, outline: CROWN_INK, peakMark: true });
            break;
        case 'follow': {
            const ms = phase.t * RELEASE_CROWN.follow;
            if (ms < CROWN_GROW_MS) {
                const step = quantStep(ms / CROWN_GROW_MS, 3);
                crown(ctx, x, y, { radius: [8, 10, CROWN_RADIUS][step], ramp: GOLD_RAMP, core: PEAK, outline: CROWN_INK });
            } else {
                // Falloff: full strength for its first step, then the core
                // opens and the spokes retreat outward as the figure drops
                // whole texels on a Bayer order.
                const u = (ms - CROWN_GROW_MS) / Math.max(1, RELEASE_CROWN.follow - CROWN_GROW_MS);
                const step = quantStep(u, 3);
                crown(ctx, x, y, {
                    radius: CROWN_RADIUS,
                    inner: [0, 4, 8][step],
                    ramp: GOLD_RAMP,
                    core: step === 0 ? PEAK : null,
                    outline: CROWN_INK,
                    fade: ALPHA_QUANTA[step],
                });
            }
            break;
        }
        case 'residue':
            crownSeal(ctx, x, y, { radius: 5, ramp: GOLD_RAMP });
            // The releasing agent → the seal, while both are in view.
            drawMomentThread(ctx, anchor, { color: GOLD_RAMP[1], targetLift: -7 });
            break;
        default:
            break;
        }
        ctx.restore();
    }

    // The crown's moment clock at `now`, idempotent within a frame (like
    // cueGatedAge): starts a queued crown once success grammar is free, its
    // sloop has faded in at the slip and the Major slot is its, drops one that
    // waited 30 s, ends a finished one. The release sloop (HarborTraffic,
    // before the overlay draws) and the overlay both read it. Returns the
    // momentPhase, or null.
    _crownClock(now) {
        const state = this._crown;
        if (!state) return null;
        if (state.startedAt == null) {
            if (successGrammarDeferred()) {
                if (now - state.queuedAt > CROWN_DEFER_MAX_MS) this._endReleaseCrown(now);
                return null;
            }
            const reduced = reducedMotionPreferred();
            if (this.harbor?.releaseSailArrived?.(state.key, now, { reduced }) === false) return null;
            if (!reduced && !claimMajorMoment(CROWN_MAJOR_ID, RELEASE_CROWN.active)) {
                if (now - state.queuedAt > CROWN_DEFER_MAX_MS) this._endReleaseCrown(now);
                return null;
            }
            state.startedAt = now;
            state.reduced = reduced;
            // 8.3 — the cream frame waits for the peal's first note; the seal
            // for its closing chord.
            state.cue = reduced ? null : createCueGate('release', null);
        }
        // Callers' clocks may trail the start by a millisecond within a frame.
        const age = cueGatedAge(state.cue, Math.max(0, now - state.startedAt), RELEASE_CROWN.anticipation,
            RELEASE_CROWN.anticipation + RELEASE_CROWN.peak + RELEASE_CROWN.follow, { reduced: state.reduced });
        const phase = momentPhase(age, RELEASE_CROWN, { reduced: state.reduced });
        if (phase.phase === 'done') {
            releaseMajorMoment(CROWN_MAJOR_ID);
            this._endReleaseCrown(now);
            return null;
        }
        return phase;
    }

    // The release sloop's view of the crown clock (HarborTraffic).
    _sailClock(key, now) {
        const phase = this._crownClock(now);
        const state = this._crown;
        return phase && state?.key === key ? { phase: phase.phase, step: phase.step, reduced: state.reduced } : null;
    }

    // 8.2 / M16 — a verified release flies one gold pennant on the Harbor for
    // the local day: once its crown is over (the sloop has carried its own
    // pennant out; at once for a release planted earlier today) until local
    // midnight. A static fact from the Chronicle store, never motion;
    // MonumentRules plants release records only for verified releases, so an
    // unverified or failed release flies nothing.
    dayPennantUp(now = Date.now()) {
        const cache = this._dayPennant;
        if (now - cache.at < DAY_PENNANT_REFRESH_MS && now >= cache.at) return cache.up;
        const midnight = new Date(now);
        midnight.setHours(0, 0, 0, 0);
        const since = midnight.getTime();
        const pending = this._crown?.recordIds ?? null;
        let up = false;
        for (const record of this.records.values()) {
            if (record.kind !== 'release' || pending?.includes(record.id)) continue;
            if (Number(record.plantedAt || record.ts || 0) >= since) {
                up = true;
                break;
            }
        }
        cache.at = now;
        cache.up = up;
        return up;
    }

    async _processCommitMilestones(gitEvents, now, generation = this._lifecycleGeneration) {
        const store = this.chronicleStore;
        if (!store || (!store.recordCommit && !store.recordCommitEvent && !store.recordCommitEvents)) return true;
        if (this._disposed || generation !== this._lifecycleGeneration) return false;
        const fresh = [];
        const batch = [];
        let complete = true;
        for (const event of gitEvents || []) {
            if (!isVerifiedCommitEvent(event)) continue;
            const projectId = commitProjectId(event);
            const commitId = commitIdentity(event);
            const dedupKey = commitDedupKey(projectId, commitId);
            if (this._seenCommitIds.has(dedupKey)) continue;
            const entry = {
                projectId,
                commitId,
                dedupKey,
                orderAt: commitTimestamp(event, 0),
                observedAt: commitTimestamp(event, now),
            };
            const watermark = this._commitWatermarks.get(entry.projectId);
            if (watermarkCoversCommit(watermark, entry)) continue;
            if (this._pendingCommitIds.has(dedupKey)) {
                // A concurrent poll may still fail. Leave this source retryable.
                if (this._pendingCommitIds.get(dedupKey) !== batch) complete = false;
                continue;
            }
            this._pendingCommitIds.set(dedupKey, batch);
            fresh.push(event);
            batch.push(entry);
        }
        if (!batch.length) return complete;

        try {
            const bulk = typeof store.recordCommitEvents === 'function';
            const results = bulk ? await store.recordCommitEvents(batch) : null;
            for (let index = 0; index < batch.length; index++) {
                if (this._disposed || generation !== this._lifecycleGeneration) return false;
                const entry = batch[index];
                let result;
                if (bulk) {
                    result = results?.[index];
                } else {
                    try {
                        result = typeof store.recordCommitEvent === 'function'
                            ? await store.recordCommitEvent(entry.projectId, entry.commitId, entry.observedAt)
                            : { count: await store.recordCommit(entry.projectId, now), recorded: true };
                    } catch {
                        complete = false;
                        continue;
                    }
                    if (this._disposed || generation !== this._lifecycleGeneration) return false;
                }
                this._seenCommitIds.set(entry.dedupKey, entry);
                if (!result?.recorded) continue;
                const tier = this.rules?.classifyMilestone?.(result.count) ?? null;
                if (tier) this._spawnMilestone(tier, fresh[index], result.count, now);
            }
            return complete;
        } finally {
            for (const entry of batch) this._pendingCommitIds.delete(entry.dedupKey);
            this._pruneCommitIds();
        }
    }

    _pruneCommitIds() {
        const excess = this._seenCommitIds.size - MAX_COMMIT_SEEN;
        if (excess <= 0) return;
        // Seal only evicted history, in event time. Track exact identities at
        // the boundary timestamp so a later, lexically-smaller SHA at the same
        // instant is still recorded instead of skipped.
        const oldest = [...this._seenCommitIds.values()].sort(compareCommitOrder);
        for (let i = 0; i < excess; i++) {
            const entry = oldest[i];
            this._seenCommitIds.delete(entry.dedupKey);
            const previous = this._commitWatermarks.get(entry.projectId);
            if (!previous || entry.orderAt > previous.at) {
                this._commitWatermarks.delete(entry.projectId);
                this._commitWatermarks.set(entry.projectId, {
                    at: entry.orderAt,
                    seenAtBoundary: new Set([entry.commitId]),
                });
            } else if (entry.orderAt === previous.at && previous.seenAtBoundary.size < MAX_COMMIT_SEEN) {
                previous.seenAtBoundary.add(entry.commitId);
            }
        }
        while (this._commitWatermarks.size > MAX_COMMIT_WATERMARKS) {
            const oldestProject = this._commitWatermarks.keys().next().value;
            this._commitWatermarks.delete(oldestProject);
        }
    }

    _spawnMilestone(tier, event, count, now) {
        const project = String(event.project || 'unknown');
        const repo = projectName(project);
        const duration = MILESTONE_DURATIONS_MS[tier] || 6000;
        const banner = {
            tier,
            project,
            repo,
            count,
            startedAt: now,
            expiresAt: now + duration,
            tileX: INNER_QUAY_BASIN_TILE.tileX,
            tileY: INNER_QUAY_BASIN_TILE.tileY,
            text: this._milestoneText(tier, repo, count),
        };
        if (tier === 'aurora') {
            // 1000th commit: force aurora regardless of daily cap.
            this.auroraGate?.forceTrigger?.('milestone-1000', now);
        }
        this._activeBanners.push(banner);
        // Cap banners to keep overdraw bounded.
        if (this._activeBanners.length > 6) {
            this._activeBanners.splice(0, this._activeBanners.length - 6);
        }
        this.eventBus?.emit?.('chronicle:milestone-banner', banner);
    }

    // #18 — first-sighting christening. Raises a `homeWaters` banner over the
    // repo's own buoy (the event carries its anchorage tile), distinct from the
    // commit-#1 `maiden` milestone ("Keel Laid") at the inner quay basin.
    _loadChristenings(generation) {
        if (this._christeningsLoaded || this._christeningsLoad) return;
        this._christeningsLoad = Promise.resolve()
            .then(() => this.store.getMeta(CHRISTENED_REPOS_META_KEY, []))
            .catch(() => [])
            .then((saved) => {
                if (this._disposed || generation !== this._lifecycleGeneration) return;
                for (const project of Array.isArray(saved) ? saved : []) this._christenedRepos.add(String(project));
                this._christeningsLoaded = true;
                const pending = this._pendingChristenings.splice(0);
                for (const event of pending) this._christenRepo(event);
            });
    }

    _christenRepo(event = {}) {
        if (this._disposed) return;
        if (!this._christeningsLoaded) {
            if (this._pendingChristenings.length < MAX_CHRISTENED_REPOS) this._pendingChristenings.push(event);
            if (this.store?.getMeta) this._loadChristenings(this._lifecycleGeneration);
            return;
        }
        const project = String(event.project || 'unknown');
        if (this._christenedRepos.has(project)) return;
        this._christenedRepos.add(project);
        if (this._christenedRepos.size > MAX_CHRISTENED_REPOS) {
            this._christenedRepos.delete(this._christenedRepos.values().next().value);
        }
        this.store?.setMeta?.(CHRISTENED_REPOS_META_KEY, [...this._christenedRepos])?.catch?.(() => {});
        const repo = event.repoName || projectName(project);
        const now = Number(event.ts) || Date.now();
        const duration = MILESTONE_DURATIONS_MS.homeWaters || 6000;
        const tileX = Number.isFinite(Number(event.tileX)) ? Number(event.tileX) : INNER_QUAY_BASIN_TILE.tileX;
        const tileY = Number.isFinite(Number(event.tileY)) ? Number(event.tileY) : INNER_QUAY_BASIN_TILE.tileY;
        const banner = {
            tier: 'homeWaters',
            project,
            repo,
            startedAt: now,
            expiresAt: now + duration,
            tileX,
            tileY,
            text: christeningText(repo),
        };
        this._activeBanners.push(banner);
        if (this._activeBanners.length > 6) {
            this._activeBanners.splice(0, this._activeBanners.length - 6);
        }
        this.eventBus?.emit?.('chronicle:milestone-banner', banner);
    }

    _milestoneText(tier, repo, count) {
        return milestoneTitle(tier, repo, count);
    }

    // Draws active milestone banners on the ungraded upper overlay (WebGPU,
    // WebGL2, and Canvas), stacked vertically so concurrent banners never
    // overlap and clamped inside the visible viewport clear of reserved chrome.
    _drawBanners(ctx, zoom, now) {
        if (!this._activeBanners.length || postcardFrame()) return;
        const z = zoom > 0 ? zoom : 1;
        const reduced = reducedMotionPreferred();
        const matrix = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
        const cssW = ctx.canvas?._claudeVilleCssWidth || ctx.canvas?.clientWidth || 0;
        const cssH = ctx.canvas?._claudeVilleCssHeight || ctx.canvas?.clientHeight || 0;
        const dpr = cssW > 0 && ctx.canvas?.width ? ctx.canvas.width / cssW : (canvasDpr(ctx.canvas));
        const vpW = cssW || (ctx.canvas?.width ? ctx.canvas.width / dpr : 0);
        const vpH = cssH || (ctx.canvas?.height ? ctx.canvas.height / dpr : 0);
        const hasViewport = Boolean(matrix && vpW > 0 && vpH > 0);
        const edgeMargin = 8;
        const stackGap = 4;
        const bgH = 18;
        const reserved = hasViewport ? getReservedRects() : [];
        const placed = [];
        const hits = (a, b, pad = 0) => a.left < b.right + pad && a.right + pad > b.left
            && a.top < b.bottom + pad && a.bottom + pad > b.top;

        ctx.save();
        ctx.font = WORLD_DISPLAY_FONT_8;
        for (const banner of this._activeBanners) {
            if (Number(banner.expiresAt || 0) <= now) continue;
            const world = toWorld(banner.tileX, banner.tileY);
            const text = banner.text || '';
            const tier = banner.tier || 'maiden';
            const bgW = measureLabelText(ctx, text) + 16;
            const pennantExtra = !reduced && tier === 'ribbon' ? 12 : 0;
            const totalW = bgW + pennantExtra;
            const lift = bannerTierStyle(tier).lift;
            let box = null;
            let anchorScreenX = 0;
            let anchorScreenY = 0;
            if (hasViewport) {
                anchorScreenX = (matrix.a * world.x + matrix.c * world.y + matrix.e) / dpr;
                anchorScreenY = (matrix.b * world.x + matrix.d * world.y + matrix.f) / dpr;
                const maxLeft = Math.max(edgeMargin, vpW - edgeMargin - totalW);
                const maxTop = Math.max(edgeMargin, vpH - edgeMargin - bgH);
                const left = Math.max(edgeMargin, Math.min(maxLeft, Math.round(anchorScreenX - bgW / 2)));
                let top = Math.max(edgeMargin, Math.min(maxTop, Math.round(anchorScreenY + lift - bgH)));
                const collides = (cand) => placed.some(other => hits(cand, other, stackGap))
                    || reserved.some(chrome => hits(cand, chrome, 2));
                const step = bgH + stackGap;
                let cand = { left, top, right: left + totalW, bottom: top + bgH };
                for (let tries = 0; tries < 16 && collides(cand); tries++) {
                    const nextTop = cand.top - step;
                    if (nextTop < edgeMargin) break;
                    cand = { left, top: nextTop, right: left + totalW, bottom: nextTop + bgH };
                }
                if (collides(cand)) {
                    let downTop = top;
                    for (let tries = 0; tries < 16 && collides(cand); tries++) {
                        downTop += step;
                        if (downTop > maxTop) break;
                        cand = { left, top: downTop, right: left + totalW, bottom: downTop + bgH };
                    }
                }
                box = cand;
            } else {
                const left = Math.round(world.x * z - bgW / 2);
                let top = Math.round(world.y * z + lift - bgH);
                const step = bgH + stackGap;
                let cand = { left, top, right: left + totalW, bottom: top + bgH };
                for (let tries = 0; tries < 16 && placed.some(other => hits(cand, other, stackGap)); tries++) {
                    top -= step;
                    cand = { left, top, right: left + totalW, bottom: top + bgH };
                }
                box = cand;
            }
            placed.push(box);
            this._drawBanner(ctx, { ...banner, worldX: world.x, worldY: world.y }, z, now, {
                hasViewport,
                dpr,
                screenLeft: box.left,
                screenTop: box.top,
                offsetY: hasViewport ? 0 : box.top - Math.round(world.y * z + lift - bgH),
            });
        }
        ctx.restore();
    }

    _drawBanner(ctx, payload, zoom, now, placement = null) {
        // XP-5 — the banner is a label: a postcard frame flies none.
        if (postcardFrame()) return;
        const reduced = reducedMotionPreferred();
        const elapsed = Math.max(0, now - Number(payload.startedAt || now));
        const duration = Math.max(1, Number(payload.expiresAt || now) - Number(payload.startedAt || now));
        const t = Math.min(1, elapsed / duration);
        const fade = reduced ? 1 : Math.min(1, t < 0.15 ? t / 0.15 : (1 - t) / 0.2);
        if (fade <= 0) return;
        const text = payload.text || '';
        const tier = payload.tier || 'maiden';
        const { accent, lift } = bannerTierStyle(tier);
        // Screen-fixed square plate, 8 px Press Start 2P (5.4): 1 px accent
        // rim, integer geometry, no stroke or blur.
        const z = zoom > 0 ? zoom : 1;
        ctx.save();
        ctx.translate(payload.worldX, payload.worldY);
        ctx.scale(1 / z, 1 / z);
        snapScreenOrigin(ctx);
        ctx.globalAlpha = fade;
        ctx.font = WORLD_DISPLAY_FONT_8;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        const bgW = measureLabelText(ctx, text) + 16;
        const bgH = 18;
        let x = -Math.round(bgW / 2);
        let y = lift - bgH + (placement?.offsetY || 0);
        if (placement?.hasViewport && typeof ctx.getTransform === 'function') {
            const localM = ctx.getTransform();
            const dpr = placement.dpr || 1;
            x = Math.round(placement.screenLeft - localM.e / dpr);
            y = Math.round(placement.screenTop - localM.f / dpr);
        }
        ctx.fillStyle = LABEL_INK.plateOutline;
        ctx.fillRect(x - 1, y - 1, bgW + 2, bgH + 2);
        ctx.fillStyle = accent;
        ctx.fillRect(x, y, bgW, bgH);
        ctx.fillStyle = '#100c18';
        ctx.fillRect(x + 1, y + 1, bgW - 2, bgH - 2);
        ctx.fillStyle = accent;
        ctx.fillText(text, x + 8, y + 13);
        if (!reduced && tier === 'ribbon') {
            // Small stepped pennant off the plate's right edge.
            for (let col = 0; col < 12; col++) {
                const half = Math.max(0, 6 - Math.floor(col / 2));
                if (half) ctx.fillRect(x + bgW + col, y + bgH / 2 - half, 1, half * 2);
            }
        }
        ctx.restore();
    }

    _changedGitEvents(agents) {
        const gitEvents = [];
        const pushEvents = [];
        const sources = new Set();
        for (const agent of agents || []) {
            const raw = agent?.gitEvents;
            if (!Array.isArray(raw) || !raw.length) continue;
            let source = this._gitSources.get(raw);
            if (!source || source.length !== raw.length || source.first !== raw[0] || source.last !== raw.at(-1)) {
                source = {
                    length: raw.length, first: raw[0], last: raw.at(-1),
                    events: { commits: collectCommitEvents([agent]), pushes: this._collectPushEvents([agent]) },
                };
                this._gitSources.set(raw, source);
            }
            if (!source.events || sources.has(source)) continue;
            sources.add(source);
            for (const event of source.events.commits) gitEvents.push(event);
            for (const event of source.events.pushes) pushEvents.push(event);
        }
        if (sources.size > 1) gitEvents.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
        return { gitEvents, pushEvents, sources };
    }

    _collectPushEvents(agents) {
        const events = [];
        for (const agent of agents || []) {
            const source = agent?.gitEvents;
            if (!Array.isArray(source)) continue;
            for (const event of source) {
                const type = String(event?.type || event?.kind || '').toLowerCase();
                // W7.9 — a `gh pr merge` is a pr-merge stone candidate.
                const prMerge = type === 'pr' && String(event?.action || '').toLowerCase() === 'merge';
                if (type === 'push' || type === 'tag' || prMerge) {
                    events.push({
                        ...event,
                        ...(prMerge ? { type: 'pr-merge' } : null),
                        project: event.project || agent.project,
                        provider: event.provider || agent.provider,
                        agentId: event.agentId ?? agent.id ?? null,
                    });
                }
            }
        }
        return events;
    }

    _dropExpired(now) {
        for (const [id, record] of this.records) {
            if (now - Number(record.plantedAt || record.ts || 0) > MONTH_MS) {
                this.records.delete(id);
            }
        }
    }

    _dropExpiredOverlays(now) {
        if (this._activeBanners.length) {
            this._activeBanners = this._activeBanners.filter(b => Number(b.expiresAt || 0) > now);
        }
    }

    /** True while a release crown is queued or playing (the calendar holds its turn). */
    releaseRevealLive() {
        return Boolean(this._crown);
    }
}
