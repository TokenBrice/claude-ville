'use strict';

const nodePath = require('path');
const os = require('os');
const { TurnState } = require('../src/domain/services/StatusResolver.js');

// Keep collision work bounded even if a provider starts returning a much
// larger working set than the F3 contract permits.
const MAX_WORKING_SET_ITEMS = 16;
const MAX_COLLISIONS_PER_PROJECT = 32;
const MAX_AGENTS_PER_COLLISION = 16;
const DEPARTED_GRACE_MS = 10 * 60 * 1000;
// 4.5 — two observations of the same path count as concurrent evidence only
// when the adapters saw them within a minute of each other. Anything wider is
// still real overlap, but it is *recent* overlap, not simultaneous work.
const CONCURRENT_WINDOW_MS = 60 * 1000;

function finiteTimestamp(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function sessionId(session) {
  const value = session?.sessionId ?? session?.id ?? session?.agentId;
  return value === null || value === undefined ? '' : String(value);
}

function sessionProject(session) {
  const value = session?.project ?? session?.projectPath;
  const project = value === null || value === undefined ? '' : String(value).trim();
  return project && project !== '_unknown' ? project : '';
}

function isWithinDepartedGrace(session, now) {
  const ended = session?.turnState === TurnState.AWAITING_INPUT
    || session?.status === 'completed'
    || finiteTimestamp(session?.departedAt) !== null;
  if (!ended) return true;
  const endedAt = finiteTimestamp(session?.departedAt)
    || finiteTimestamp(session?.lastActivity)
    || finiteTimestamp(session?.lastSessionActivity);
  return endedAt !== null && now - endedAt <= DEPARTED_GRACE_MS;
}

function normalizedWorkingSet(session) {
  const byPath = new Map();
  if (!Array.isArray(session?.workingSet)) return byPath;
  for (const item of session.workingSet.slice(0, MAX_WORKING_SET_ITEMS)) {
    const path = typeof item?.path === 'string' ? item.path.trim() : '';
    const op = item?.op === 'write' ? 'write' : (item?.op === 'read' ? 'read' : null);
    if (!path || !op || path.includes('\0')) continue;
    const at = finiteTimestamp(item?.at);
    const previous = byPath.get(path);
    // One agent writing a path dominates its own read of that path; among
    // entries of the same op the newest observation wins, so an edge carries
    // the latest time this agent was actually seen on the path.
    if (!previous || (op === 'write' && previous.op !== 'write')) {
      byPath.set(path, { op, at });
    } else if (previous.op === op && at !== null && (previous.at === null || at > previous.at)) {
      byPath.set(path, { op, at });
    }
  }
  return byPath;
}

// Working-set paths are relative to the session's project, `~/…` or absolute.
function pathInWorktree(path, project, worktree) {
  const absolute = path.startsWith('~/') ? nodePath.join(os.homedir(), path.slice(2)) : nodePath.resolve(project, path);
  const relative = nodePath.relative(worktree, absolute);
  return relative && relative !== '..' && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative)
    ? relative : null;
}

// A helper reading what its lead (or its lead's lead) wrote is a handoff.
function descendsFrom(byId, readerId, writerId) {
  let session = byId.get(readerId);
  for (let depth = 0; session && depth < 8; depth++) {
    if (session.parentSessionId === writerId || session.rootSessionId === writerId) return true;
    session = byId.get(session.parentSessionId);
  }
  return false;
}

function withoutHandoffs(operations, byId) {
  const writers = [...operations.keys()].filter(id => operations.get(id).op === 'write');
  if (writers.length !== 1) return operations;
  return new Map([...operations].filter(([id]) => !descendsFrom(byId, id, writers[0])));
}

// One repository file written in two of its worktrees. The two copies meet at
// merge, so the edge never claims the writers are at work on the same file now.
function worktreeCollisions(repositories) {
  const collisions = [];
  for (const [project, paths] of [...repositories].sort(([a], [b]) => (a < b ? -1 : 1))) {
    collisions.push(...[...paths].sort(([a], [b]) => (a < b ? -1 : 1))
      .filter(([, writers]) => new Set([...writers.values()].map(writer => writer.worktree)).size > 1)
      .slice(0, MAX_COLLISIONS_PER_PROJECT)
      .map(([path, writers]) => {
        const agents = [...writers.keys()].sort().slice(0, MAX_AGENTS_PER_COLLISION);
        return {
          path,
          project,
          agents,
          kind: 'write-write-worktree',
          overlapKind: 'recent',
          observations: agents.map(id => ({ agentId: id, op: 'write', at: writers.get(id).at })),
        };
      }));
  }
  return collisions;
}

/**
 * Find exact canonical-path overlaps inside each project, and files written in
 * more than one worktree of a repository.
 *
 * Adapters own realpath/canonicalisation. This pure service deliberately does
 * not resolve symlinks again: a symlink which canonicalised outside a project is
 * represented by its external path and therefore cannot equal the in-project
 * relative path.
 */
function detectCollisions(sessions, now = Date.now()) {
  const projects = new Map();
  const repositories = new Map();
  const byId = new Map((Array.isArray(sessions) ? sessions : []).map(session => [sessionId(session), session]));
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = sessionId(session);
    const project = sessionProject(session);
    if (!id || !project || !isWithinDepartedGrace(session, now)) continue;
    const workingSet = normalizedWorkingSet(session);
    if (!workingSet.size) continue;
    if (!projects.has(project)) projects.set(project, new Map());
    const paths = projects.get(project);
    for (const [path, observation] of workingSet) {
      if (!paths.has(path)) paths.set(path, new Map());
      paths.get(path).set(id, observation);
    }
    const worktree = session.worktree?.path;
    if (!session.repoRoot || !worktree) continue;
    if (!repositories.has(session.repoRoot)) repositories.set(session.repoRoot, new Map());
    const files = repositories.get(session.repoRoot);
    for (const [path, { op, at }] of workingSet) {
      const file = op === 'write' ? pathInWorktree(path, project, worktree) : null;
      if (!file) continue;
      if (!files.has(file)) files.set(file, new Map());
      files.get(file).set(id, { at, worktree });
    }
  }

  const collisions = [];
  for (const project of [...projects.keys()].sort()) {
    let projectCount = 0;
    const paths = projects.get(project);
    for (const path of [...paths.keys()].sort()) {
      if (paths.get(path).size < 2) continue;
      const operations = withoutHandoffs(paths.get(path), byId);
      if (operations.size < 2) continue;
      const agents = [...operations.keys()].sort().slice(0, MAX_AGENTS_PER_COLLISION);
      const observations = agents.map(id => ({
        agentId: id,
        op: operations.get(id).op,
        at: operations.get(id).at,
      }));
      const writeCount = observations.filter(entry => entry.op === 'write').length;
      // Read/read is intentionally silent. A single writer plus readers is a
      // muted advisory; two or more writers is the loud collision.
      if (writeCount === 0) continue;
      const times = observations.map(entry => entry.at);
      const dated = times.every(at => at !== null);
      collisions.push({
        path,
        project,
        agents,
        kind: writeCount >= 2 ? 'write-write' : 'read-write',
        // Overlap is always real; simultaneity is only claimed when every
        // participant carries a time and those times sit inside one minute.
        overlapKind: dated && Math.max(...times) - Math.min(...times) <= CONCURRENT_WINDOW_MS
          ? 'concurrent'
          : 'recent',
        observations,
      });
      projectCount++;
      if (projectCount >= MAX_COLLISIONS_PER_PROJECT) break;
    }
  }
  return [...collisions, ...worktreeCollisions(repositories)];
}

module.exports = {
  CONCURRENT_WINDOW_MS,
  DEPARTED_GRACE_MS,
  MAX_COLLISIONS_PER_PROJECT,
  detectCollisions,
  normalizedWorkingSet,
};
