// Pure Harbor repository/branch/SHA/push/PR identity helpers and shared
// voyage timing constants used by both HarborState and shared Harbor UI cards.

import { normalizeRepoBranch } from './GitEventIdentity.js';

export const FULL_SHA_LENGTH = 40;

// Phase 1.4 — the one force-push predicate: `true` (`--force`), `'lease'`
// (`--force-with-lease`) and `'includes'` (`--force-if-includes`). Ships and
// batches keep the original wire value; every rule asks this.
export function isForcePush(flag) {
    return flag === true || flag === 'lease' || flag === 'includes';
}

export const BOOMERANG_OUT_MS = 16000;
export const BOOMERANG_IN_MS = 12000;

// 5.11 — cancelled pushes return to berth half-speed with no collision flare.
export const CANCEL_RETURN_MS = 12000;

// The repo identity of a normalized event (wire contract v1): the server's
// `repoRoot` when it resolved one, else the session project. The reducer
// works on events whose `project` is that key; `checkout` keeps the path the
// command ran in.
export function harborRepoKey(event = {}) {
    return String(event.repoRoot || event.project || 'unknown');
}

export function eventBranch(event = {}) {
    return normalizeRepoBranch(event.branch || event.targetRef || '');
}

export function trafficIdentity(project, branch = '') {
    return `${String(project || 'unknown')}\x1f${normalizeRepoBranch(branch)}`;
}

export function normalizeSha(value) {
    return String(value || '').trim().toLowerCase();
}

// A short sha (7+) and its full form are one commit.
export function shasMatch(left, right) {
    if (!left || !right) return false;
    if (left === right) return true;
    return Math.min(left.length, right.length) >= 7 && (left.startsWith(right) || right.startsWith(left));
}

// The published keys of one repo, whatever the container (a state's Map
// of Maps, or a test stub's Map of Sets / arrays).
function publishedKeysFor(history, repo) {
    if (!history || typeof history.get !== 'function') return null;
    const keys = history.get(repo);
    return keys && (typeof keys.has === 'function' || Array.isArray(keys)) ? keys : null;
}

function keysHave(keys, key) {
    if (!keys || !key) return false;
    return typeof keys.has === 'function' ? keys.has(key) : keys.includes(key);
}

function keysOf(keys) {
    if (!keys) return [];
    if (keys instanceof Map) return keys.keys();
    if (keys instanceof Set) return keys.values();
    return Array.isArray(keys) ? keys : [];
}

// The one symmetric SHA matcher: a 7+-char sha and its full form are one
// commit whichever side is short (the published key or the event's).
function publishedShaMatches(keys, sha) {
    const wanted = normalizeSha(sha);
    if (!keys || !wanted) return false;
    if (keysHave(keys, wanted)) return true;
    if (wanted.length < 7) return false;
    if (wanted.length >= FULL_SHA_LENGTH) {
        // A full sha against a short published one: its prefixes.
        for (let length = 7; length < wanted.length; length++) {
            if (keysHave(keys, wanted.slice(0, length))) return true;
        }
        return false;
    }
    for (const value of keysOf(keys)) {
        if (shasMatch(normalizeSha(value), wanted)) return true;
    }
    return false;
}

// Whether a commit event (its id, or its sha short or full) is in its own
// canonical repository's landed publication history. Guarded for states
// without one.
export function harborCommitPublished(state, event = {}) {
    if (!state || !event) return false;
    const repo = harborRepoKey(event);
    const id = String(event?.id || '');
    if (id && keysHave(publishedKeysFor(state.publishedCommitIds, repo), id)) return true;
    return publishedShaMatches(publishedKeysFor(state.publishedCommitShas, repo), event?.sha);
}

// A pull request's number: an explicit `prNumber` / `number`, else the one
// in its pull URL; null when neither names it.
export function pullRequestNumber(item = {}) {
    for (const value of [item.prNumber, item.number]) {
        const n = Number(value);
        if (value !== null && value !== undefined && value !== '' && Number.isInteger(n) && n > 0) return n;
    }
    const match = String(item.prUrl || item.url || '').match(/\/pull\/(\d+)(?:[/?#]|$)/);
    return match ? Number(match[1]) : null;
}

// Phase 1 fix — a pull request's repo-qualified identity: `repo` (the
// lower-cased `host/owner/repo` its pull URL names, '' when none), its
// number (pullRequestNumber) and `ref` (`owner/repo#N` when both are known).
export function pullRequestIdentity(item = {}) {
    const url = String(item.prUrl || item.url || '');
    const match = url.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:[/?#]|$)/i);
    const repo = match ? `${match[1]}/${match[2]}/${match[3]}`.toLowerCase() : String(item.prRepo || '').toLowerCase();
    const number = pullRequestNumber(item);
    const shortRepo = match ? `${match[2]}/${match[3]}` : repo.split('/').slice(-2).join('/');
    return { repo, number, ref: shortRepo && number !== null ? `${shortRepo}#${number}` : '' };
}
