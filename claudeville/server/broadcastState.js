const crypto = require('crypto');

// Delta clients still get a periodic full snapshot as a self-healing floor.
// SV-5: deltas reconstruct the full state exactly (the live v2-versus-legacy
// oracle matched every frame), and the floor carried half of all bytes at
// 20 s, so it is 2 minutes. Sequence gaps and failed patches still resync
// at once. The override exists for smokes that wait on a real floor.
const DELTA_SNAPSHOT_INTERVAL_MS = Math.min(600_000, Math.max(
  1_000,
  Number(process.env.CLAUDEVILLE_DELTA_SNAPSHOT_INTERVAL_MS || 120_000) || 120_000,
));
const DELTA_MAX_PATCH_OPS = 4000;
// A patch this small is always worth sending. Above it, a patch may grow to
// half of the full state, up to the absolute ceiling, so a busy large village
// stays on deltas instead of re-sending its whole roster.
const DELTA_MAX_PATCH_BYTES = 65_536;
const DELTA_MAX_PATCH_RATIO = 0.5;
const DELTA_MAX_PATCH_CEILING_BYTES = 1024 * 1024;
const GIT_EVENT_TABLE_KEYS = new Set(['gitEventFields', 'gitEventStringTables', 'gitEventsById']);

function buildFullFrame(state, { type = 'update', server, seq, scanning, staleAt, timestamp = Date.now() }) {
  return { type, ...state, server, seq, scanning, staleAt, timestamp };
}

function digestBroadcastState(serializedState) {
  return crypto.createHash('sha1').update(serializedState).digest('hex');
}

function escapeJsonPointerToken(token) {
  return String(token).replace(/~/g, '~0').replace(/\//g, '~1');
}

function keyedBroadcastState(state) {
  const sessionsById = Object.create(null);
  const sessionOrder = [];
  for (const session of state.sessions) {
    if (session?.sessionId === null || session?.sessionId === undefined) return null;
    const id = String(session.sessionId);
    if (!id.trim() || Object.hasOwn(sessionsById, id)) return null;
    sessionsById[id] = session;
    sessionOrder.push(id);
  }
  return {
    sessionsById,
    sessionOrder,
    gitEventFields: state.gitEventFields,
    gitEventStringTables: state.gitEventStringTables,
    gitEventsById: state.gitEventsById,
    collisions: state.collisions,
    teams: state.teams,
    usage: state.usage,
  };
}

// SV-5 — an array whose items carry unique keys (the session ids of
// `sessionOrder`, the ids of `lastResults` rows) is diffed by key, so a new
// result or a session moving to the front is one insert (and one removal)
// rather than a shift that rewrites every later index. Items that keep their
// relative order (a longest increasing run) stay and are diffed in place;
// the rest are removed and re-added. Applied in order, the ops rebuild
// `next` exactly, with RFC 6902 array add (insert) and remove semantics.
function arrayItemKey(item) {
  if (typeof item === 'string') return item ? `s:${item}` : null;
  if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && item.id) return `o:${item.id}`;
  return null;
}

function uniqueArrayKeys(list) {
  const keys = [];
  const seen = new Set();
  for (const item of list) {
    const key = arrayItemKey(item);
    if (key === null || seen.has(key)) return null;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

// Mask of one longest strictly increasing subsequence of `values`.
function increasingRunMask(values) {
  const tails = [];
  const tailIndex = [];
  const previous = new Array(values.length).fill(-1);
  for (let index = 0; index < values.length; index++) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (tails[middle] < values[index]) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[index] = tailIndex[low - 1];
    tails[low] = values[index];
    tailIndex[low] = index;
  }
  const mask = new Array(values.length).fill(false);
  for (let index = tailIndex[tails.length - 1] ?? -1; index >= 0; index = previous[index]) mask[index] = true;
  return mask;
}

function appendKeyedArrayOps(prev, next, basePath, ops) {
  const prevKeys = uniqueArrayKeys(prev);
  const nextKeys = prevKeys && uniqueArrayKeys(next);
  if (!nextKeys) return false;
  // Same keys at the same positions: the index-wise diff is already minimal.
  if (prevKeys.length === nextKeys.length && prevKeys.every((key, index) => key === nextKeys[index])) return false;
  const nextIndex = new Map(nextKeys.map((key, index) => [key, index]));
  const keys = [];
  const items = [];
  for (let index = prev.length - 1; index >= 0; index--) {
    if (!nextIndex.has(prevKeys[index])) ops.push({ op: 'remove', path: `${basePath}/${index}` });
  }
  prevKeys.forEach((key, index) => {
    if (!nextIndex.has(key)) return;
    keys.push(key);
    items.push(prev[index]);
  });
  const stays = increasingRunMask(keys.map(key => nextIndex.get(key)));
  for (let index = keys.length - 1; index >= 0; index--) {
    if (stays[index]) continue;
    ops.push({ op: 'remove', path: `${basePath}/${index}` });
  }
  const keptItems = items.filter((_, index) => stays[index]);
  let kept = 0;
  for (let index = 0; index < next.length && ops.length <= DELTA_MAX_PATCH_OPS; index++) {
    if (kept < keptItems.length && arrayItemKey(keptItems[kept]) === nextKeys[index]) {
      appendJsonPatchOps(keptItems[kept], next[index], `${basePath}/${index}`, ops);
      kept++;
    } else {
      ops.push({ op: 'add', path: `${basePath}/${index}`, value: next[index] });
    }
  }
  return true;
}

function appendCompactSubtreeOps(prev, next, path, ops, threshold) {
  if (prev === next || ops.length > DELTA_MAX_PATCH_OPS) return;
  const granular = [];
  appendJsonPatchOps(prev, next, path, granular);
  if (granular.length <= threshold) {
    ops.push(...granular);
    return;
  }

  // A dictionary shift or a busy session can cost more in repeated paths
  // than the whole subtree. An over-budget diff may also be incomplete.
  const replacement = { op: 'replace', path, value: next };
  if (granular.length + ops.length > DELTA_MAX_PATCH_OPS
    || Buffer.byteLength(JSON.stringify([replacement]), 'utf8') < Buffer.byteLength(JSON.stringify(granular), 'utf8')) {
    ops.push(replacement);
  } else {
    ops.push(...granular);
  }
}

// Minimal JSON-Patch (RFC 6902 subset: add/replace/remove) diff. Session
// identities are object keys; sessionOrder and other arrays are diffed by
// item key when every item has a unique one, else index-wise.
function appendJsonPatchOps(prev, next, basePath, ops) {
  if (prev === next || ops.length > DELTA_MAX_PATCH_OPS) return;
  const prevIsArray = Array.isArray(prev);
  const nextIsArray = Array.isArray(next);
  if (prevIsArray && nextIsArray) {
    if (appendKeyedArrayOps(prev, next, basePath, ops)) return;
    const shared = Math.min(prev.length, next.length);
    for (let i = 0; i < shared; i++) {
      appendJsonPatchOps(prev[i] ?? null, next[i] ?? null, `${basePath}/${i}`, ops);
    }
    for (let i = prev.length - 1; i >= next.length; i--) {
      ops.push({ op: 'remove', path: `${basePath}/${i}` });
    }
    for (let i = prev.length; i < next.length; i++) {
      ops.push({ op: 'add', path: `${basePath}/${i}`, value: next[i] ?? null });
    }
    return;
  }
  const prevIsObject = !prevIsArray && prev !== null && typeof prev === 'object';
  const nextIsObject = !nextIsArray && next !== null && typeof next === 'object';
  if (prevIsObject && nextIsObject) {
    for (const key of Object.keys(prev)) {
      // JSON omits undefined properties on the wire.
      if (prev[key] !== undefined && (!Object.hasOwn(next, key) || next[key] === undefined)) {
        ops.push({ op: 'remove', path: `${basePath}/${escapeJsonPointerToken(key)}` });
      }
    }
    for (const key of Object.keys(next)) {
      if (next[key] === undefined) continue;
      const childPath = `${basePath}/${escapeJsonPointerToken(key)}`;
      if (!Object.hasOwn(prev, key) || prev[key] === undefined) {
        ops.push({ op: 'add', path: childPath, value: next[key] });
      } else if (basePath === '' && GIT_EVENT_TABLE_KEYS.has(key)) {
        appendCompactSubtreeOps(prev[key], next[key], childPath, ops, 1);
      } else if (basePath === '/sessionsById') {
        appendCompactSubtreeOps(prev[key], next[key], childPath, ops, 10);
      } else {
        appendJsonPatchOps(prev[key], next[key], childPath, ops);
      }
    }
    return;
  }
  ops.push({ op: 'replace', path: basePath, value: next });
}

function createJsonPatch(prevState, nextState) {
  try {
    const ops = [];
    appendJsonPatchOps(prevState, nextState, '', ops);
    return ops;
  } catch {
    return null;
  }
}

function deltaPatchByteLimit(fullBytes) {
  return Math.min(
    Math.max(DELTA_MAX_PATCH_BYTES, Math.floor(fullBytes * DELTA_MAX_PATCH_RATIO)),
    DELTA_MAX_PATCH_CEILING_BYTES,
  );
}

function serializeDelta(patch, serializedState, broadcastSeq, timestamp, { scanning = false, staleAt = null } = {}) {
  let serializedDelta = null;
  if (patch && patch.length <= DELTA_MAX_PATCH_OPS) {
    const serializedPatch = JSON.stringify(patch);
    const patchBytes = Buffer.byteLength(serializedPatch);
    const fullBytes = typeof serializedState === 'string' ? Buffer.byteLength(serializedState) : serializedState;
    if (patchBytes <= deltaPatchByteLimit(fullBytes) && patchBytes < fullBytes) {
      const nextSeq = broadcastSeq + 1;
      serializedDelta = `{"type":"update-delta","deltaVersion":2,"baseSeq":${broadcastSeq},"seq":${nextSeq},"patch":${serializedPatch},"scanning":${scanning},"staleAt":${staleAt},"timestamp":${timestamp}}`;
    }
  }
  return serializedDelta;
}

module.exports = {
  buildFullFrame,
  createJsonPatch,
  DELTA_MAX_PATCH_BYTES,
  DELTA_MAX_PATCH_CEILING_BYTES,
  DELTA_MAX_PATCH_OPS,
  DELTA_SNAPSHOT_INTERVAL_MS,
  digestBroadcastState,
  keyedBroadcastState,
  serializeDelta,
};
