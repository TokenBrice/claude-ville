// U-P3 — the fleet card: click a ship (or a Harbor ledger row) and a pinned
// card opens beside that fleet. It names the lane (`repo · branch`, the
// worktree when the branch lives in one), lists its docked commits (subject,
// SHA-7, relative time, the author or "seen by" agent chip, which selects
// that agent) and says where its push stands (with the server's reason).
//
// `buildFleetCardModel` is pure (node-tested); `HarborFleetCard` is the DOM:
// the shared `cv-frame` chrome, keyboard reachable (focus moves into the
// card, Esc closes it and returns focus), and on the `/m/` profile a bottom
// sheet whose layout lives in mobile.css only.

import { isMobileProfile } from './ProfileMode.js';
import { node } from './DomSafe.js';
import { normalizeRepoBranch } from './GitEventIdentity.js';
import { ledgerAge, ledgerFailureText, middleTruncate } from './HarborLedger.js';
import { normalizeChecksOutcome, safeExternalUrl } from './HarborPanelEvents.js';
import { branchPennonKind, repoDisplayName, repoProfile } from './RepoColor.js';
import {
    BOOMERANG_IN_MS,
    BOOMERANG_OUT_MS,
    CANCEL_RETURN_MS,
    isForcePush,
    pullRequestIdentity,
} from '../character-mode/HarborState.js';
import { decorateCloseButton, HARBOR_EMBLEM_CLASSES, harborEmblemPath } from './UiAssets.js';

const FLEET_SHIP_TIERS = Object.freeze([
    Object.freeze({ key: 'flagship', minCommits: 10 }),
    Object.freeze({ key: 'dreadnought', minCommits: 8 }),
    Object.freeze({ key: 'galleon', minCommits: 6 }),
    Object.freeze({ key: 'brigantine', minCommits: 4 }),
    Object.freeze({ key: 'sloop', minCommits: 3 }),
    Object.freeze({ key: 'cutter', minCommits: 2 }),
    Object.freeze({ key: 'skiff', minCommits: 1 }),
]);
const ALL_EMBLEM_CLASSES = new Set(HARBOR_EMBLEM_CLASSES);

function shipClassFromCommitCount(count) {
    const n = Math.max(1, Math.floor(Number(count) || 1));
    const tier = FLEET_SHIP_TIERS.find(item => n >= item.minCommits)
        || FLEET_SHIP_TIERS[FLEET_SHIP_TIERS.length - 1];
    return tier.key;
}

/**
 * Resolve one of the 9 Harbor Ship-Class Medallions from a ship, batch, and
 * fleet commit count (`skiff`, `cutter`, `sloop`, `brigantine`, `galleon`,
 * `dreadnought`, `flagship`, `pr-cutter`, `release-sloop`).
 */
export function resolveFleetShipClass(ship = null, { total = 0, batch = null } = {}) {
    if (isPullRequestShip(ship)) return 'pr-cutter';
    if (
        ship?.releaseSail
        || ship?.releaseSloop
        || ship?.isRelease
        || batch?.convoy?.isRelease
        || batch?.isRelease
    ) {
        return 'release-sloop';
    }
    const explicitKey = String(ship?.departTierKey || ship?.tierKey || batch?.tierKey || '').trim().toLowerCase();
    if (ALL_EMBLEM_CLASSES.has(explicitKey)) return explicitKey;
    if (explicitKey.startsWith('stack')) {
        const stackN = Number(explicitKey.slice(5)) || 0;
        return stackN >= 10 ? 'flagship' : 'brigantine';
    }
    if (ship) {
        if (ship.isInbound) return 'cutter';
        const packCount = Math.max(
            Number(ship.departCargoCount) || 0,
            Number(ship.visualPackSize) || 0,
            Number(ship.packSize) || 0,
        );
        if (packCount > 1) return shipClassFromCommitCount(packCount);
    }
    if (total > 0) return shipClassFromCommitCount(total);
    return 'skiff';
}

const FLEET_CARD_COMMIT_LIMIT = 12;
const FLEET_CARD_SELECTOR = '.harbor-fleet-card';
// Phase 3 — a card tracking a moving hull keeps its side until the other
// side wins by this many pixels, so it never flickers left/right at the
// viewport's edge.
export const FLEET_CARD_SIDE_HYSTERESIS_PX = 48;
const FLEET_CARD_GAP_PX = 28;
const FLEET_CARD_EDGE_PX = 12;

// #7 — the card is ordinary page chrome for the keyboard: the World's own
// keys (Tab agent cycling, arrow panning, B, Escape) never act inside it.
export function isInFleetCard(element) {
    return Boolean(element?.closest?.(FLEET_CARD_SELECTOR));
}

const KIND_LABEL = Object.freeze({
    default: 'default branch',
    feature: 'branch',
    worktree: 'worktree branch',
    detached: 'detached HEAD',
});

function shortSha(value) {
    const match = String(value || '').match(/[0-9a-f]{7,40}/i);
    return match ? match[0].slice(0, 7).toLowerCase() : '';
}

// D5 — who made a commit: its git author (and co-authors) when known; the
// agent chip says `by <agent>` when the session ran the commit, `seen by
// <agent>` when it only found the commit in a repo scan.
function commitWho(ship, agentName) {
    const agentId = ship.agentId || '';
    const name = agentId ? agentName(agentId) || ship.agentName || '' : ship.agentName || '';
    const author = ship.author?.name || '';
    const coAuthors = Array.isArray(ship.coAuthors) ? ship.coAuthors : [];
    const scanned = ship.attribution === 'scanned';
    const names = [author, ...coAuthors].filter(Boolean);
    return {
        author: names.length > 1 ? `${names[0]} +${names.length - 1}` : (names[0] || ''),
        authors: names.join(', '),
        agentId: name ? agentId : '',
        agentLabel: name ? `${scanned ? 'seen by' : 'by'} ${name}` : (scanned ? 'seen in a repo scan' : ''),
    };
}

// A pull-request cutter: the harbor's PR hull (moored at the roadstead,
// sailing in to its quay on merge, or weighing out).
export function isPullRequestShip(ship) {
    if (!ship) return false;
    if (ship.prShip) return true;
    if (ship.isInbound && (ship.arrivingKind === 'pr' || ship.arrivingKind === 'pr-merge')) return true;
    return Boolean(ship.prUrl || ship.prNumber);
}

const UNDER_WAY_STATUSES = new Set(['departing', 'rejecting', 'cancelling']);

// A commit hull out on the water after a push: sailing out, or turning home
// after a rejected or cancelled push.
export function isUnderWayShip(ship) {
    return Boolean(ship) && !isPullRequestShip(ship) && !ship.isInbound && UNDER_WAY_STATUSES.has(ship.status);
}

const UNDER_WAY_LABEL = Object.freeze({
    departing: 'Sailing out',
    rejecting: 'Rejected — returning',
    cancelling: 'Cancelled — returning',
});

const FORCE_LABEL = Object.freeze({
    true: 'force',
    lease: 'force-with-lease',
    includes: 'force-if-includes',
});

// The ship list may be a one-shot iterator (`Map.values()`): read it once.
function shipList(ships) {
    if (!ships) return [];
    if (Array.isArray(ships)) return ships;
    if (typeof ships[Symbol.iterator] === 'function') return [...ships];
    return [];
}

function laneHeader(project, branch, { nameFor, profileFor }) {
    const name = nameFor(project) || 'repo';
    return {
        project,
        repoName: name,
        accent: profileFor(project)?.accent || '',
        branch,
        title: `${middleTruncate(name, 22)} · ${branch ? middleTruncate(branch, 26) : 'detached'}`,
    };
}

function commitRow(ship, now, agentName, status) {
    return {
        id: ship.id,
        sha: shortSha(ship.sha || (ship.shas || [])[0]),
        subject: String(ship.label || '').trim() || 'commit',
        branch: normalizeRepoBranch(ship.branch),
        age: ledgerAge(ship.eventTime, now),
        eventTime: Number(ship.eventTime) || 0,
        status,
        ...commitWho(ship, agentName),
    };
}

const byNewest = (a, b) => ((b.eventTime || 0) - (a.eventTime || 0)) || String(a.id).localeCompare(String(b.id));

function durationText(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

// Where an under-way hull stands on its voyage: `{ startAt, endAt }` from
// the clocks the harbor reducer keeps on it, null when it holds none.
function voyageWindow(ship) {
    if (ship.status === 'rejecting') {
        const startAt = Number(ship.boomerangStartedAt) || 0;
        return startAt > 0 ? { startAt, endAt: startAt + BOOMERANG_OUT_MS + BOOMERANG_IN_MS } : null;
    }
    if (ship.status === 'cancelling') {
        const startAt = Number(ship.cancelReturnStartedAt) || 0;
        return startAt > 0 ? { startAt, endAt: startAt + CANCEL_RETURN_MS } : null;
    }
    // A departure runs from its own start (`departStartedAt`, the one clock
    // the reducer keeps) to its dissolve handoff (`dissolveStartAt`): the
    // card reads 100 % the moment the hull hands off to the horizon.
    const startAt = Number(ship.departStartedAt) || 0;
    const endAt = Number(ship.dissolveStartAt) || Number(ship.visualEndAt) || 0;
    return startAt > 0 && endAt > startAt ? { startAt, endAt } : null;
}

function voyageProgress(ship, now) {
    const window = voyageWindow(ship);
    if (!window) return { progress: null, elapsedMs: null, remainingMs: null, text: '' };
    const span = window.endAt - window.startAt;
    const elapsedMs = Math.max(0, Math.min(span, now - window.startAt));
    const remainingMs = Math.max(0, window.endAt - now);
    const progress = span > 0 ? elapsedMs / span : 1;
    const text = now < window.startAt
        ? `casting off in ${durationText(window.startAt - now)}`
        : `${durationText(elapsedMs)} under way · ${remainingMs > 0 ? `${durationText(remainingMs)} to go` : 'arriving'}`;
    return { progress, elapsedMs, remainingMs, text };
}

// `origin/main` from the hull's push: its remote (else the batch's, else
// origin) and the ref it sails for (a refspec's destination side).
function pushTarget(ship, batch) {
    const remote = String(ship.pushRemote || batch?.remote || ship.remote || '').trim() || 'origin';
    const rawRef = String(ship.pushRef || batch?.targetRef || ship.targetRef || batch?.branch || ship.branch || '');
    const destination = rawRef.includes(':') ? rawRef.slice(rawRef.lastIndexOf(':') + 1) : rawRef;
    const ref = normalizeRepoBranch(destination.replace(/^\+/, '')) || normalizeRepoBranch(ship.branch);
    return { remote, ref, text: `→ ${remote}/${ref || 'HEAD'}` };
}

function findBatch(batches, batchId) {
    if (!batchId || !batches) return null;
    if (typeof batches.get === 'function') return batches.get(batchId) || null;
    for (const batch of shipList(batches)) if (batch?.id === batchId) return batch;
    return null;
}

function buildUnderWayModel(ship, list, { batches }, { now, agentName, limit, nameFor, profileFor }) {
    const project = String(ship.project || '');
    const branch = normalizeRepoBranch(ship.branch);
    const batch = findBatch(batches, ship.batchId);
    // The hulls this push carries out (or home): its batch's, else this one.
    const cargo = list.filter(other => isUnderWayShip(other)
        && other.project === project
        && (ship.batchId ? other.batchId === ship.batchId : other.id === ship.id));
    if (!cargo.some(other => other.id === ship.id)) cargo.push(ship);
    cargo.sort(byNewest);
    const commitStatus = ship.status === 'departing' ? 'pushed' : (ship.status === 'rejecting' ? 'rejected' : 'cancelled');
    const commits = cargo.slice(0, Math.max(0, limit)).map(item => commitRow(item, now, agentName, commitStatus));
    const target = pushTarget(ship, batch);
    const force = isForcePush(ship.pushForce) || isForcePush(batch?.force);
    const forceFlag = isForcePush(ship.pushForce) ? ship.pushForce : batch?.force;
    const voyage = voyageProgress(ship, now);
    const statusLabel = UNDER_WAY_LABEL[ship.status];
    const header = laneHeader(project, branch, { nameFor, profileFor });
    const kind = branchPennonKind(branch, ship.worktree?.isMain === false ? ship.worktree : null);
    const shipClass = resolveFleetShipClass(ship, { total: cargo.length, batch });
    return {
        mode: 'under-way',
        key: `under-way\x1f${ship.batchId || ship.id}`,
        ...header,
        shipClass,
        kind,
        kindLabel: 'Under Way',
        worktree: null,
        lanes: [],
        commits,
        hiddenCommits: Math.max(0, cargo.length - commits.length),
        total: cargo.length,
        push: {
            status: ship.status === 'departing' ? 'departing' : (ship.status === 'rejecting' ? 'rejected' : 'cancelled'),
            text: `${statusLabel} ${target.text}`,
            reason: '',
            agentLabel: '',
            agentId: '',
        },
        underWay: {
            status: ship.status,
            statusLabel,
            remote: target.remote,
            ref: target.ref,
            target: target.text,
            force,
            forceLabel: force ? (FORCE_LABEL[String(forceFlag)] || 'force') : '',
            progress: voyage.progress,
            elapsedMs: voyage.elapsedMs,
            remainingMs: voyage.remainingMs,
            progressText: voyage.text,
            cargoCount: cargo.length,
        },
    };
}

const PR_STATE = Object.freeze({
    open: 'Open — Roadstead',
    merging: 'Merging — Quay',
    departing: 'Departing',
});

function pullRequestState(ship) {
    if (ship.status === 'exiting' || ship.status === 'departing') return 'departing';
    if (ship.arrivingKind === 'pr-merge' || ship.prMergedAt) return 'merging';
    return 'open';
}

const CHECKS_LABEL = Object.freeze({
    pass: 'Checks passed',
    fail: 'Checks failed',
    pending: 'Checks pending',
    unknown: 'Checks: no verdict',
});

function checkCount(counts, ...keys) {
    for (const key of keys) {
        const n = Number(counts?.[key]);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return 0;
}

// `options.checks` (an object, or a function of the ship) in the card's
// shape: outcome, label, counts, summary and source (`pr` | `run`).
function normalizeFleetCardChecks(checks) {
    if (!checks || typeof checks !== 'object') return null;
    const outcome = normalizeChecksOutcome(checks.outcome ?? checks.status ?? checks.conclusion);
    const counts = checks.counts && typeof checks.counts === 'object' ? checks.counts : checks;
    const passed = checkCount(counts, 'pass', 'passed');
    const failed = checkCount(counts, 'fail', 'failed');
    const pending = checkCount(counts, 'pending');
    const tally = [
        failed ? `${failed} failed` : '',
        pending ? `${pending} pending` : '',
        passed ? `${passed} passed` : '',
    ].filter(Boolean).join(' · ');
    const source = String(checks.source || '').toLowerCase() === 'run' ? 'run' : 'pr';
    return {
        outcome,
        label: CHECKS_LABEL[outcome],
        counts: { passed, failed, pending, total: passed + failed + pending },
        summary: String(checks.summary || '').trim() || tally,
        source,
        sourceLabel: source === 'run' ? 'workflow run' : 'PR checks',
        url: safeExternalUrl(checks.url),
    };
}

function buildPullRequestModel(ship, { now, checks, nameFor, profileFor }) {
    const project = String(ship.project || '');
    const branch = normalizeRepoBranch(ship.branch);
    const identity = pullRequestIdentity(ship);
    const number = identity.number;
    const state = pullRequestState(ship);
    const header = laneHeader(project, branch, { nameFor, profileFor });
    const label = number ? `PR #${number}` : 'Pull request';
    const prChecks = normalizeFleetCardChecks(typeof checks === 'function' ? checks(ship) : checks);
    const openedAt = Number(ship.prCreatedAt || ship.eventTime) || 0;
    return {
        mode: 'pr-cutter',
        key: `pr-cutter\x1f${ship.id}`,
        ...header,
        shipClass: 'pr-cutter',
        title: `${label} · ${middleTruncate(header.repoName, 22)}`,
        kind: branchPennonKind(branch, null),
        kindLabel: branch ? `from ${middleTruncate(branch, 26)}` : 'pull request',
        worktree: null,
        lanes: [],
        commits: [],
        hiddenCommits: 0,
        total: 0,
        push: {
            status: `pr-${state}`,
            text: PR_STATE[state],
            reason: '',
            agentLabel: '',
            agentId: '',
        },
        pr: {
            number,
            ref: identity.ref || (number ? `#${number}` : ''),
            label,
            title: String(ship.prTitle || '').trim(),
            url: safeExternalUrl(ship.prUrl),
            state,
            stateLabel: PR_STATE[state],
            openedAge: openedAt > 0 ? ledgerAge(openedAt, now) : '',
            checks: prChecks,
        },
    };
}

/**
 * Assembles the card for `query` = `{ project, branch, shipId }` (`branch`
 * null or undefined = the whole repo) from the harbor's ships and push
 * records. `agentName(id)` names a live agent (falsy when gone).
 *
 * Phase 3 — `query.shipId` resolves first: a PR cutter opens the
 * `pr-cutter` card (title, number, link, state and `options.checks`), and a
 * hull under way after a push opens the `under-way` card (target ref, force,
 * status, voyage progress and the commits it carries). Any other ship, or
 * no ship, opens the lane card (`mode: 'lane'`). `ships` may be a one-shot
 * iterator.
 */
export function buildFleetCardModel({ ships = [], pushEvents = [], overflow = [], batches = null } = {}, query = {}, {
    now = Date.now(),
    agentName = () => '',
    limit = FLEET_CARD_COMMIT_LIMIT,
    nameFor = repoDisplayName,
    profileFor = repoProfile,
    checks = null,
} = {}) {
    const list = shipList(ships);
    const shipId = query.shipId == null ? '' : String(query.shipId);
    const target = shipId ? list.find(ship => ship && String(ship.id) === shipId) : null;
    if (target && (!query.project || String(target.project) === String(query.project))) {
        if (isPullRequestShip(target)) return buildPullRequestModel(target, { now, checks, nameFor, profileFor });
        if (isUnderWayShip(target)) return buildUnderWayModel(target, list, { batches }, { now, agentName, limit, nameFor, profileFor });
    }
    const project = String(query.project || '');
    if (!project) return null;
    const wholeRepo = query.branch == null;
    const branch = wholeRepo ? null : normalizeRepoBranch(query.branch);
    const inLane = item => item?.project === project
        && (wholeRepo || normalizeRepoBranch(item.branch) === branch);
    const docked = [];
    const lanes = new Map();
    for (const ship of list) {
        if (!ship || ship.status !== 'docked' || ship.isInbound || isPullRequestShip(ship)) continue;
        if (ship.project !== project) continue;
        const laneBranch = normalizeRepoBranch(ship.branch);
        const lane = lanes.get(laneBranch) || { branch: laneBranch, count: 0, worktree: null };
        lane.count += 1;
        if (!lane.worktree && ship.worktree?.isMain === false) lane.worktree = ship.worktree;
        lanes.set(laneBranch, lane);
        if (inLane(ship)) docked.push(ship);
    }
    // Commits the harbor counts but does not keep as ships (overflow).
    let overflowCount = 0;
    for (const entry of overflow) {
        if (inLane(entry)) overflowCount += Math.max(0, Number(entry.count) || 0);
    }
    docked.sort(byNewest);
    const commits = docked.slice(0, Math.max(0, limit)).map(ship => commitRow(
        ship,
        now,
        agentName,
        ship.pushStatus === 'failed' || ship.pushStatus === 'rejected' ? ship.pushStatus : 'unpushed',
    ));
    const hiddenCommits = overflowCount + Math.max(0, docked.length - commits.length);
    const total = docked.length + overflowCount;

    // The lane's standing push: its newest push record, a failure standing
    // until a later success. A pending retry in flight does not displace the
    // failure (GT-4): only a newer success clears it.
    let push = null;
    let failure = null;
    let lastSuccessAt = 0;
    for (const record of pushEvents) {
        if (!inLane(record) || record.tagsOnly || record.deleted) continue;
        const at = Number(record.eventTime) || 0;
        if (!push || at >= (Number(push.eventTime) || 0)) push = record;
        if (record.status === 'success') lastSuccessAt = Math.max(lastSuccessAt, at);
        if ((record.status === 'failed' || record.status === 'rejected') && (!failure || at >= (Number(failure.eventTime) || 0))) failure = record;
    }
    const standing = failure && (Number(failure.eventTime) || 0) >= lastSuccessAt ? failure : null;
    const pushStatus = push?.status || '';
    const failed = Boolean(standing);
    const oldest = docked.reduce((min, ship) => (ship.eventTime > 0 && (!min || ship.eventTime < min) ? ship.eventTime : min), 0);
    const pushLine = failed
        ? ledgerFailureText({ status: standing.status, at: standing.eventTime, reason: '' }, now)
        : total > 0
            ? `${total} unpushed${oldest ? ` · oldest ${ledgerAge(oldest, now)}` : ''}`
            : (pushStatus === 'success' ? `pushed ${ledgerAge(push.eventTime, now)}` : 'nothing docked');

    const laneInfo = branch != null ? lanes.get(branch) : null;
    const worktree = laneInfo?.worktree || (wholeRepo ? null : docked.find(ship => ship.worktree?.isMain === false)?.worktree) || null;
    const kind = wholeRepo ? 'default' : branchPennonKind(branch, worktree);
    const name = nameFor(project) || 'repo';
    const shipClass = resolveFleetShipClass(target || docked[0] || null, { total });
    return {
        mode: 'lane',
        key: `${project}\x1f${wholeRepo ? '*' : branch}`,
        project,
        repoName: name,
        accent: profileFor(project)?.accent || '',
        shipClass,
        branch,
        kind,
        kindLabel: wholeRepo ? `${lanes.size} ${lanes.size === 1 ? 'branch' : 'branches'}` : KIND_LABEL[kind],
        title: wholeRepo ? middleTruncate(name, 28) : `${middleTruncate(name, 22)} · ${branch ? middleTruncate(branch, 26) : 'detached'}`,
        worktree: worktree ? { name: String(worktree.name || ''), path: String(worktree.path || '') } : null,
        lanes: [...lanes.values()]
            .sort((a, b) => (b.count - a.count) || a.branch.localeCompare(b.branch))
            .map(lane => ({ branch: lane.branch, count: lane.count, kind: branchPennonKind(lane.branch, lane.worktree) })),
        commits,
        hiddenCommits,
        total,
        push: {
            status: failed ? standing.status : (total > 0 ? 'unpushed' : pushStatus || 'none'),
            text: pushLine,
            reason: failed ? String(standing.reason || '') : '',
            agentLabel: failed && standing.agentId ? (agentName(standing.agentId) || standing.agentName || '') : '',
            agentId: failed && standing.agentId && agentName(standing.agentId) ? standing.agentId : '',
        },
    };
}

// ─── DOM ────────────────────────────────────────────────────────────────────

function cssEscape(value) {
    const text = String(value);
    return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(text) : text.replace(/["\\]/g, '\\$&');
}

export class HarborFleetCard {
    /**
     * `host` is the World's canvas container. `onSelectAgent(id)` selects an
     * agent; `onSelectLane({ project, branch })` re-targets the card.
     */
    constructor({ host, onSelectAgent = () => {}, onSelectLane = () => {}, onClose = () => {} } = {}) {
        this.host = host;
        this.onSelectAgent = onSelectAgent;
        this.onSelectLane = onSelectLane;
        this.onClose = onClose;
        this.el = null;
        this.model = null;
        this.query = null;
        this._returnFocus = null;
        this._returnFocusKey = '';
        // 'left' | 'right' once placed (side hysteresis), null before.
        this._placedSide = null;
        this._onKeyDown = (event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            this.close({ restoreFocus: true });
        };
    }

    get isOpen() {
        return Boolean(this.el);
    }

    open(model, query, { focus = false } = {}) {
        if (!model || !this.host) return;
        const sameCard = this.el && this.model?.key === model.key;
        if (!sameCard) this._placedSide = null;
        this.model = model;
        this.query = query;
        if (!this.el) {
            this.el = node('section', 'harbor-fleet-card cv-frame cv-frame--bg2');
            this.el.setAttribute('role', 'dialog');
            this.el.setAttribute('aria-modal', 'false');
            this.el.tabIndex = -1;
            this.el.addEventListener('keydown', this._onKeyDown);
            // A click inside the card never reaches the World's click handler.
            this.el.addEventListener('pointerdown', event => event.stopPropagation());
            this.el.addEventListener('click', event => event.stopPropagation());
            this.host.append(this.el);
            if (typeof ResizeObserver === 'function') {
                this._resizeObserver = new ResizeObserver(() => { this._dimensions = null; });
                this._resizeObserver.observe(this.host);
                this._resizeObserver.observe(this.el);
            }
        }
        this._render(model);
        if (focus && !sameCard) {
            this._returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            this._returnFocusKey = this._returnFocus?.dataset?.focusKey || '';
            this.el.focus({ preventScroll: true });
        }
    }

    refresh(model) {
        if (!this.el || !model) return;
        this.model = model;
        this._render(model);
    }

    close({ restoreFocus = false } = {}) {
        if (!this.el) return;
        const hadFocus = this.el.contains(document.activeElement);
        this.el.removeEventListener('keydown', this._onKeyDown);
        this._resizeObserver?.disconnect();
        this._resizeObserver = null;
        this._dimensions = null;
        this._renderedKey = null;
        this.el.remove();
        this.el = null;
        this.model = null;
        this.query = null;
        this._placedSide = null;
        if (restoreFocus || hadFocus) this._returnFocusTarget()?.focus({ preventScroll: true });
        this._returnFocus = null;
        this._returnFocusKey = '';
        this.onClose();
    }

    // The trigger, or, when a live refresh replaced it while the card was
    // open (a Harbor quay lane rebuilt), its successor by `data-focus-key`.
    _returnFocusTarget() {
        if (this._returnFocus?.isConnected) return this._returnFocus;
        const key = this._returnFocusKey;
        if (!key) return null;
        for (const node of document.querySelectorAll('[data-focus-key]')) {
            if (node.dataset?.focusKey === key && node.isConnected && node !== this.el) return node;
        }
        return null;
    }

    // Anchors the card beside a screen point (the fleet's lead), clamped
    // into the host and clear of `reserved` chrome rects.
    position(point, reserved = []) {
        if (!this.el || !point) return;
        if (isMobileProfile()) {
            this.el.style.left = '';
            this.el.style.top = '';
            this._placedSide = null;
            return;
        }
        // The anchor moves every frame. Read layout only after a content
        // change or resize, before writing the new position.
        this._dimensions ??= {
            hostRect: this.host.getBoundingClientRect(),
            width: this.el.offsetWidth,
            height: this.el.offsetHeight,
        };
        const { hostRect, width, height } = this._dimensions;
        const side = this._chooseSide(point.x, width, hostRect.width);
        this._placedSide = side;
        let x = side === 'right' ? point.x + FLEET_CARD_GAP_PX : point.x - width - FLEET_CARD_GAP_PX;
        x = Math.max(FLEET_CARD_EDGE_PX, Math.min(hostRect.width - width - FLEET_CARD_EDGE_PX, x));
        let y = Math.max(12, Math.min(hostRect.height - height - 12, point.y - height / 2));
        // Reserved rects are in the World frame's space (the host's).
        for (const { left, right, top, bottom } of reserved) {
            if (x < right && x + width > left && y < bottom && y + height > top) {
                y = top - height - 8 >= 12 ? top - height - 8 : Math.min(hostRect.height - height - 12, bottom + 8);
            }
        }
        this.el.style.left = `${Math.round(x)}px`;
        this.el.style.top = `${Math.round(y)}px`;
    }

    // Phase 3 — side hysteresis (a Schmitt trigger on the anchor's x): the
    // card sits right of its anchor while it fits and flips left the moment
    // it would overflow; once left it returns right only when the right side
    // fits with FLEET_CARD_SIDE_HYSTERESIS_PX to spare (or the left side no
    // longer fits at all). A card tracking a moving hull near the viewport's
    // edge so never oscillates between sides.
    _chooseSide(anchorX, width, hostWidth) {
        const limit = hostWidth - FLEET_CARD_EDGE_PX;
        const rightEdge = anchorX + FLEET_CARD_GAP_PX + width;
        const leftEdge = anchorX - FLEET_CARD_GAP_PX - width;
        const rightFits = rightEdge <= limit;
        if (this._placedSide !== 'left') return rightFits ? 'right' : 'left';
        if (rightEdge <= limit - FLEET_CARD_SIDE_HYSTERESIS_PX) return 'right';
        if (leftEdge < FLEET_CARD_EDGE_PX && rightFits) return 'right';
        return 'left';
    }

    _render(model) {
        const el = this.el;
        // #7 — a refresh rebuilds the card's controls; whichever one had
        // focus (by its stable focus key) gets it back, else the card does.
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const hadFocus = Boolean(active && el.contains(active));
        const focusKey = hadFocus ? active.dataset?.focusKey || '' : '';
        el.style.setProperty('--cv-repo-color', model.accent || 'var(--ink-4)');
        el.setAttribute('aria-label', model.mode === 'pr-cutter'
            ? `Pull request ${model.title}`
            : model.mode === 'under-way' ? `Under way ${model.title}` : `Fleet ${model.title}`);
        el.dataset.mode = model.mode || 'lane';
        const shipClass = model.shipClass || 'skiff';
        el.dataset.shipClass = shipClass;
        const head = node('header', 'harbor-fleet-card__head');
        const headRow = node('div', 'harbor-fleet-card__head-row');
        const crest = node('div', 'harbor-fleet-card__crest cv-frame cv-frame--walnut cv-frame--ornate');
        crest.setAttribute('aria-hidden', 'true');
        const emblem = node('img', 'harbor-fleet-card__emblem');
        emblem.setAttribute('src', harborEmblemPath(shipClass));
        emblem.setAttribute('width', '64');
        emblem.setAttribute('height', '64');
        emblem.setAttribute('alt', '');
        emblem.setAttribute('decoding', 'async');
        emblem.onerror = () => emblem.remove?.();
        crest.append(emblem);
        const headCopy = node('div', 'harbor-fleet-card__head-copy');
        const titleRow = node('div', 'harbor-fleet-card__title-row');
        titleRow.append(node('span', `harbor-fleet-card__pennon harbor-fleet-card__pennon--${model.kind}`));
        const title = node('h2', 'harbor-fleet-card__title', model.title);
        title.title = model.branch ? `${model.project} (${model.branch})` : model.project;
        titleRow.append(title);
        const close = decorateCloseButton(node('button', 'harbor-fleet-card__close', '×'));
        close.type = 'button';
        close.dataset.focusKey = 'close';
        close.setAttribute('aria-label', model.mode === 'pr-cutter' ? 'Close pull request card' : 'Close fleet card');
        close.addEventListener('click', () => this.close({ restoreFocus: true }));
        titleRow.append(close);
        headCopy.append(titleRow);
        const meta = [model.kindLabel, model.worktree ? `worktree ${middleTruncate(model.worktree.name, 24)}` : '']
            .filter(Boolean).join(' · ');
        const metaEl = node('div', 'harbor-fleet-card__meta', meta);
        if (model.worktree?.path) metaEl.title = model.worktree.path;
        headCopy.append(metaEl);

        const push = node('div', `harbor-fleet-card__push harbor-fleet-card__push--${model.push.status}`);
        push.append(node('span', 'harbor-fleet-card__push-text', model.push.text));
        if (model.push.agentLabel) push.append(this._agentChip(model.push.agentId, `by ${model.push.agentLabel}`, 'push-agent'));
        headCopy.append(push);
        headRow.append(crest, headCopy);
        head.append(headRow);
        if (model.push.reason) head.append(node('div', 'harbor-fleet-card__reason', model.push.reason));

        if (model.mode === 'pr-cutter') {
            this._finishRender(el, [head, this._pullRequestSection(model.pr)], hadFocus, focusKey);
            return;
        }
        if (model.mode === 'under-way') head.append(this._underWaySection(model.underWay));

        if (model.mode !== 'under-way' && (model.lanes.length > 1 || model.branch == null)) {
            const lanes = node('div', 'harbor-fleet-card__lanes');
            lanes.setAttribute('role', 'group');
            lanes.setAttribute('aria-label', 'Branches in this fleet');
            const all = node('button', 'harbor-fleet-card__lane', 'all');
            all.type = 'button';
            all.dataset.focusKey = 'lane:*';
            all.setAttribute('aria-pressed', String(model.branch == null));
            all.addEventListener('click', () => this.onSelectLane({ project: model.project, branch: null }));
            lanes.append(all);
            for (const lane of model.lanes) {
                const chip = node('button', `harbor-fleet-card__lane harbor-fleet-card__lane--${lane.kind}`);
                chip.type = 'button';
                chip.append(node('span', 'harbor-fleet-card__lane-name', middleTruncate(lane.branch || 'detached', 18)), node('span', 'harbor-fleet-card__lane-count', lane.count));
                chip.title = lane.branch || 'detached HEAD';
                chip.dataset.focusKey = `lane:${lane.branch}`;
                chip.setAttribute('aria-pressed', String(model.branch === lane.branch));
                chip.addEventListener('click', () => this.onSelectLane({ project: model.project, branch: lane.branch }));
                lanes.append(chip);
            }
            head.append(lanes);
        }

        const list = node('ol', 'harbor-fleet-card__commits');
        list.setAttribute('aria-label', model.mode === 'under-way' ? 'Commits under way, newest first' : 'Docked commits, newest first');
        for (const commit of model.commits) {
            const item = node('li', `harbor-fleet-card__commit harbor-fleet-card__commit--${commit.status}`);
            const line = node('div', 'harbor-fleet-card__commit-line');
            line.append(node('span', 'harbor-fleet-card__subject', commit.subject));
            line.append(node('span', 'harbor-fleet-card__age', commit.age));
            item.append(line);
            const sub = node('div', 'harbor-fleet-card__commit-sub');
            if (commit.sha) sub.append(node('code', 'harbor-fleet-card__sha', commit.sha));
            if (model.branch == null && commit.branch) sub.append(node('span', 'harbor-fleet-card__branch', middleTruncate(commit.branch, 16)));
            if (commit.author) {
                const author = node('span', 'harbor-fleet-card__author', commit.author);
                author.title = commit.authors;
                sub.append(author);
            }
            if (commit.agentLabel) sub.append(this._agentChip(commit.agentId, commit.agentLabel, `agent:${commit.id}`));
            item.append(sub);
            list.append(item);
        }
        if (!model.commits.length) list.append(node('li', 'harbor-fleet-card__empty', model.mode === 'under-way' ? 'No commits aboard.' : 'No commits docked.'));
        const body = [head, list];
        if (model.hiddenCommits > 0) body.push(node('div', 'harbor-fleet-card__more', `+${model.hiddenCommits} more commits`));
        this._finishRender(el, body, hadFocus, focusKey);
    }

    _finishRender(el, body, hadFocus, focusKey) {
        const sameCard = this._renderedKey === this.model.key;
        const scrollTop = sameCard ? el.querySelector('.harbor-fleet-card__commits')?.scrollTop : 0;
        this._renderedKey = this.model.key;
        this._dimensions = null;
        el.replaceChildren(...body);
        if (scrollTop) {
            const list = el.querySelector('.harbor-fleet-card__commits');
            if (list) list.scrollTop = scrollTop;
        }
        if (hadFocus) {
            const target = focusKey ? el.querySelector(`[data-focus-key="${cssEscape(focusKey)}"]`) : null;
            (target || el).focus({ preventScroll: true });
        }
    }

    // Phase 3 — the `under-way` card's voyage block: target ref, force
    // badge, status and progress.
    _underWaySection(underWay) {
        const section = node('div', `harbor-fleet-card__under-way harbor-fleet-card__under-way--${underWay.status}`);
        section.setAttribute('role', 'group');
        section.setAttribute('aria-label', 'Under Way');
        const heading = node('div', 'harbor-fleet-card__under-way-head');
        heading.append(node('span', 'harbor-fleet-card__under-way-title', 'Under Way'));
        heading.append(node('code', 'harbor-fleet-card__target', underWay.target));
        if (underWay.force) {
            const badge = node('span', 'harbor-fleet-card__force', underWay.forceLabel || 'force');
            badge.title = 'Force push: rewrites the remote branch';
            heading.append(badge);
        }
        section.append(heading);
        section.append(node('div', 'harbor-fleet-card__reason harbor-fleet-card__voyage-status', underWay.statusLabel));
        if (underWay.progress != null) {
            const percent = Math.round(Math.max(0, Math.min(1, underWay.progress)) * 100);
            const bar = node('div', 'harbor-fleet-card__voyage');
            bar.setAttribute('role', 'progressbar');
            bar.setAttribute('aria-valuemin', '0');
            bar.setAttribute('aria-valuemax', '100');
            bar.setAttribute('aria-valuenow', String(percent));
            bar.setAttribute('aria-valuetext', underWay.progressText);
            const fill = node('span', 'harbor-fleet-card__voyage-fill');
            fill.style.width = `${percent}%`;
            bar.append(fill);
            section.append(bar);
            section.append(node('div', 'harbor-fleet-card__meta harbor-fleet-card__voyage-text', underWay.progressText));
        }
        return section;
    }

    // Phase 3 — the `pr-cutter` card's body: title, number/ref and link,
    // its harbor state and its checks.
    _pullRequestSection(pr) {
        const section = node('div', `harbor-fleet-card__pr harbor-fleet-card__pr--${pr.state}`);
        if (pr.title) section.append(node('div', 'harbor-fleet-card__subject harbor-fleet-card__pr-title', pr.title));
        const refLine = node('div', 'harbor-fleet-card__commit-sub harbor-fleet-card__pr-ref');
        if (pr.url) {
            const link = node('a', 'harbor-fleet-card__pr-link', pr.ref || pr.label);
            link.setAttribute('href', pr.url);
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
            link.title = pr.url;
            link.dataset.focusKey = 'pr-link';
            refLine.append(link);
        } else if (pr.ref || pr.label) {
            refLine.append(node('code', 'harbor-fleet-card__sha', pr.ref || pr.label));
        }
        if (pr.openedAge) refLine.append(node('span', 'harbor-fleet-card__age', `opened ${pr.openedAge}`));
        section.append(refLine);
        const checks = pr.checks;
        const checksEl = node('div', `harbor-fleet-card__checks harbor-fleet-card__checks--${checks?.outcome || 'none'}`);
        if (checks) {
            checksEl.append(node('span', 'harbor-fleet-card__checks-label', checks.label));
            const detail = [checks.summary, checks.sourceLabel].filter(Boolean).join(' · ');
            if (detail) checksEl.append(node('span', 'harbor-fleet-card__meta harbor-fleet-card__checks-detail', detail));
        } else {
            checksEl.append(node('span', 'harbor-fleet-card__checks-label', 'Checks not seen yet'));
        }
        section.append(checksEl);
        return section;
    }

    _agentChip(agentId, label, focusKey = '') {
        if (!agentId) return node('span', 'harbor-fleet-card__agent harbor-fleet-card__agent--gone', label);
        const chip = node('button', 'harbor-fleet-card__agent', label);
        chip.type = 'button';
        if (focusKey) chip.dataset.focusKey = focusKey;
        chip.title = 'Select this agent';
        chip.addEventListener('click', () => this.onSelectAgent(agentId));
        return chip;
    }
}
