/**
 * Rollout day-directory warm/reconcile discovery store and MCP thread linking
 * helpers for the OpenAI Codex CLI adapter.
 */
const fs = require('fs');
const path = require('path');
const {
  readStateWindow,
  stateFileStat,
  noteReadFailure,
  safeJsonParse,
} = require('../shared');

const MCP_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

// ─── MCP journal & thread linking helpers ─────────────────

function applyMcpRecord(jobs, row) {
  if (typeof row?.job_id !== 'string' || !MCP_ID.test(row.job_id)
    || !['queued', 'started', 'finished'].includes(row.event) || !Number.isSafeInteger(row.ts) || row.ts <= 0) return;
  const job = jobs.get(row.job_id) || { jobId: row.job_id };
  jobs.set(row.job_id, job);
  job.updatedAt = Math.max(job.updatedAt ?? 0, row.ts);
  if (typeof row.label === 'string' && row.label.trim()) job.label = row.label.trim().slice(0, 128);
  if (row.event === 'started') {
    job.startedAt = row.ts;
    job.ownerPid = row.pid;
    job.ownerStart = typeof row.pid_start === 'string' ? row.pid_start : null;
  }
  if (row.event === 'finished') {
    job.endedAt = row.ts;
    job.status = row.status;
    job.errorKind = typeof row.error_kind === 'string' && /^[a-z0-9_-]{1,64}$/i.test(row.error_kind) ? row.error_kind : null;
    if (typeof row.session_id === 'string' && MCP_ID.test(row.session_id)) job.threadId = row.session_id;
  }
}

function readMcpTail(file, stat, maxBytes, maxLines) {
  const text = readStateWindow(file, stat, maxBytes, 'tail');
  return text === null ? null : text.split('\n').slice(-maxLines).map(safeJsonParse);
}

function mcpThreadFromEvents(jobDir, previousThread) {
  const file = path.join(jobDir, 'events.jsonl');
  const stat = stateFileStat(file);
  if (!stat) return null;
  const text = readStateWindow(file, stat, 4096, 'head');
  if (text === null) return previousThread;
  if (!text) return null;
  try {
    const event = JSON.parse(text.split('\n', 1)[0]);
    return event?.type === 'thread.started' && typeof event.thread_id === 'string' && MCP_ID.test(event.thread_id)
      ? event.thread_id : null;
  } catch { return null; }
}

// ─── Rollout day-directory discovery store ────────────────

// A journal end can arrive after the rollout stopped writing. Its filename
// locates a candidate cheaply; session_meta must still confirm its thread.
function mcpRolloutCandidate(fileName, activeThreads) {
  if (!activeThreads?.size) return false;
  const thread = /^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?(.+)\.jsonl$/.exec(fileName)?.[1];
  return activeThreads.has(thread);
}

function readRolloutFileNames(dayDir) {
  try {
    return fs.readdirSync(dayDir)
      .filter(f => f.startsWith('rollout-') && f.endsWith('.jsonl'))
      .sort()
      .reverse();
  } catch (error) {
    noteReadFailure(error, dayDir);
    return null;
  }
}

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (error) {
    noteReadFailure(error, filePath);
    return error.code === 'ENOENT' ? null : undefined;
  }
}

/**
 * Scan rollout files by file mtime, not date-directory recency.
 * Long-running sessions keep appending to their original day folder.
 *
 * The bounded historical index is revisited during reconciliation. Ordinary
 * polling stats only warm files plus a small newest-day discovery frontier.
 */
function createRolloutDiscoveryStore({
  sessionsDir,
  maxRolloutDayDirs,
  maxRolloutFiles,
  maxWarmRolloutDayDirs,
  dirMtimeEpsilonMs,
}) {
  const cache = {
    initialized: false,
    filesByPath: new Map(),
    dayDirMtimes: new Map(),
    warmFilePaths: new Set(),
    activeThreads: new Set(),
    reconcileRequested: true,
  };
  let stats = {
    at: null,
    mode: null,
    activeThresholdMs: null,
    dayDirsScanned: 0,
    rolloutFilesScanned: 0,
    cachedFileStats: 0,
    resultCount: 0,
    capped: false,
    warning: null,
  };

  function readSortedChildDirs(parentDir, counters) {
    try {
      return fs.readdirSync(parentDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort()
        .reverse();
    } catch (error) {
      noteReadFailure(error, parentDir === sessionsDir ? null : parentDir);
      if (error.code !== 'ENOENT') counters.retry = true;
      return [];
    }
  }

  function rememberRolloutFile(filePath, fileName, mtime, dayDir) {
    cache.filesByPath.set(filePath, { fileName, mtime, dayDir });
  }

  function prune({ validateDayDirs = false } = {}) {
    if (validateDayDirs) {
      const missingDayDirs = new Set();
      for (const dayDir of cache.dayDirMtimes.keys()) {
        if (statMtimeMs(dayDir) === null) missingDayDirs.add(dayDir);
      }
      for (const dayDir of missingDayDirs) {
        cache.dayDirMtimes.delete(dayDir);
      }
      if (missingDayDirs.size > 0) {
        for (const [filePath, cached] of cache.filesByPath) {
          if (missingDayDirs.has(cached.dayDir)) cache.filesByPath.delete(filePath);
        }
        for (const filePath of cache.warmFilePaths) {
          if (missingDayDirs.has(path.dirname(filePath))) {
            cache.warmFilePaths.delete(filePath);
          }
        }
      }
    }

    if (cache.filesByPath.size > maxRolloutFiles) {
      const victims = Array.from(cache.filesByPath.entries())
        .sort((left, right) => {
          const leftWarm = cache.warmFilePaths.has(left[0]) ? 1 : 0;
          const rightWarm = cache.warmFilePaths.has(right[0]) ? 1 : 0;
          return leftWarm - rightWarm || (left[1].mtime || 0) - (right[1].mtime || 0);
        });
      const removeCount = cache.filesByPath.size - maxRolloutFiles;
      for (let index = 0; index < removeCount; index++) {
        const [filePath] = victims[index];
        cache.filesByPath.delete(filePath);
      }
    }

    const warmDayDirs = new Set(
      Array.from(cache.warmFilePaths, filePath => path.dirname(filePath)),
    );
    while (cache.dayDirMtimes.size > maxRolloutDayDirs) {
      const dayDirs = Array.from(cache.dayDirMtimes.keys());
      const victim = dayDirs.find(dayDir => !warmDayDirs.has(dayDir)) || dayDirs[0];
      cache.dayDirMtimes.delete(victim);
    }
  }

  function collectWarmRollouts(activeCutoffMs, recentCutoffMs, counters, activeThreads) {
    const results = [];

    for (const filePath of cache.warmFilePaths) {
      counters.cachedFileStats++;
      const mtime = statMtimeMs(filePath);
      if (mtime === null) {
        cache.filesByPath.delete(filePath);
        cache.warmFilePaths.delete(filePath);
        continue;
      }
      if (mtime === undefined) continue;

      const cached = cache.filesByPath.get(filePath);
      if (cached) cached.mtime = mtime;
      const fileName = cached?.fileName || path.basename(filePath);
      const fleet = mtime < activeCutoffMs && mcpRolloutCandidate(fileName, activeThreads);
      if (mtime < recentCutoffMs && !fleet) {
        cache.warmFilePaths.delete(filePath);
      }
      if (mtime < activeCutoffMs && !fleet) continue;

      results.push({
        filePath,
        mtime,
        fileName,
      });
    }

    return results;
  }

  function scanRolloutDayDir(dayDir, activeCutoffMs, recentCutoffMs, resultsByPath, counters, activeThreads) {
    const fileNames = readRolloutFileNames(dayDir);
    if (!fileNames) return false;
    let complete = true;

    for (const fileName of fileNames) {
      if (counters.files >= maxRolloutFiles) {
        counters.limited = true;
        return false;
      }

      const filePath = path.join(dayDir, fileName);
      const mtime = statMtimeMs(filePath);
      counters.files++;
      if (mtime === undefined) complete = false;
      if (mtime == null) continue;

      rememberRolloutFile(filePath, fileName, mtime, dayDir);
      const fleet = mtime < activeCutoffMs && mcpRolloutCandidate(fileName, activeThreads);
      if (mtime >= recentCutoffMs || fleet) {
        cache.warmFilePaths.add(filePath);
      } else {
        cache.warmFilePaths.delete(filePath);
      }
      if (mtime < activeCutoffMs && !fleet) continue;

      resultsByPath.set(filePath, { filePath, mtime, fileName });
    }
    return complete;
  }

  function readNewestRolloutDayDirs(counters, limit = maxWarmRolloutDayDirs) {
    const dayDirs = [];
    const years = readSortedChildDirs(sessionsDir, counters);

    outer:
    for (const year of years) {
      const yearDir = path.join(sessionsDir, year);
      const months = readSortedChildDirs(yearDir, counters);
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = readSortedChildDirs(monthDir, counters);
        for (const day of days) {
          dayDirs.push(path.join(monthDir, day));
          if (dayDirs.length >= limit) break outer;
        }
      }
    }

    return dayDirs;
  }

  function collectWarmRolloutDayDirs(counters) {
    const dayDirs = new Set();
    for (const filePath of cache.warmFilePaths) {
      dayDirs.add(path.dirname(filePath));
    }
    for (const dayDir of readNewestRolloutDayDirs(counters)) dayDirs.add(dayDir);
    return dayDirs;
  }

  function recordStats(startedAt, activeThresholdMs, counters, resultCount, mode) {
    const capped = Boolean(counters.limited);
    stats = {
      at: Date.now(),
      durationMs: Date.now() - startedAt,
      mode,
      activeThresholdMs,
      dayDirsScanned: counters.dayDirs,
      rolloutFilesScanned: counters.files,
      cachedFileStats: counters.cachedFileStats,
      resultCount,
      capped,
      caps: {
        dayDirs: maxRolloutDayDirs,
        rolloutFiles: maxRolloutFiles,
      },
      warning: capped
        ? `Codex rollout discovery hit scan cap after ${counters.dayDirs} day directories and ${counters.files} rollout files`
        : null,
    };
  }

  function scanRecentRollouts(activeThresholdMs, { force = false, activeThreads } = {}) {
    const startedAt = Date.now();
    const normalizedThresholdMs = Number.isFinite(activeThresholdMs)
      ? Math.max(0, activeThresholdMs)
      : 0;
    const activeCutoffMs = startedAt - normalizedThresholdMs;
    const recentCutoffMs = activeCutoffMs - Math.max(normalizedThresholdMs, 60 * 1000);
    const resultsByPath = new Map();
    const counters = { dayDirs: 0, files: 0, cachedFileStats: 0, limited: false, retry: false };
    const reconcile = force
      || !cache.initialized
      || cache.reconcileRequested;

    const rootMtime = statMtimeMs(sessionsDir);
    if (rootMtime === undefined) return [];
    if (rootMtime === null) {
      cache.initialized = false;
      cache.filesByPath.clear();
      cache.dayDirMtimes.clear();
      cache.warmFilePaths.clear();
      cache.reconcileRequested = true;
      recordStats(startedAt, activeThresholdMs, counters, 0, 'reconcile');
      return [];
    }

    if (!reconcile) {
      // A delegate or journal update need not touch the rollout or its day
      // directory. Re-admit matching cold files before polling the warm set.
      if (activeThreads?.size && [...activeThreads].some(id => !cache.activeThreads.has(id))) {
        for (const [file, cached] of cache.filesByPath) {
          if (mcpRolloutCandidate(cached.fileName, activeThreads)) cache.warmFilePaths.add(file);
        }
      }
      for (const rollout of collectWarmRollouts(activeCutoffMs, recentCutoffMs, counters, activeThreads)) {
        resultsByPath.set(rollout.filePath, rollout);
      }
    }

    const scanDay = (dayDir, mtime) => {
      if (scanRolloutDayDir(dayDir, activeCutoffMs, recentCutoffMs, resultsByPath, counters, activeThreads)) {
        cache.dayDirMtimes.set(dayDir, mtime);
      } else if (reconcile && !counters.limited) {
        counters.retry = true;
      }
    };

    try {
      if (!reconcile) {
        for (const dayDir of collectWarmRolloutDayDirs(counters)) {
          if (counters.dayDirs >= maxRolloutDayDirs) {
            counters.limited = true;
            break;
          }

          const dayDirMtime = statMtimeMs(dayDir);
          if (dayDirMtime == null) continue;

          counters.dayDirs++;
          const previousDayDirMtime = cache.dayDirMtimes.get(dayDir);
          if (
            previousDayDirMtime !== undefined
            && Math.abs(dayDirMtime - previousDayDirMtime) <= dirMtimeEpsilonMs
          ) {
            continue;
          }

          scanDay(dayDir, dayDirMtime);
          if (counters.limited) break;
        }
      } else {
        const years = readSortedChildDirs(sessionsDir, counters);

        yearLoop:
        for (const year of years) {
          const yearDir = path.join(sessionsDir, year);
          const months = readSortedChildDirs(yearDir, counters);

          for (const month of months) {
            const monthDir = path.join(yearDir, month);
            const days = readSortedChildDirs(monthDir, counters);

            for (const day of days) {
              const dayDir = path.join(monthDir, day);

              if (counters.dayDirs >= maxRolloutDayDirs) {
                counters.limited = true;
                break yearLoop;
              }

              const dayDirMtime = statMtimeMs(dayDir);
              if (dayDirMtime === undefined) counters.retry = true;
              if (dayDirMtime == null) continue;

              counters.dayDirs++;
              scanDay(dayDir, dayDirMtime);
              if (counters.limited) break yearLoop;
            }
          }
        }
      }
    } catch { /* ignore */ }

    cache.activeThreads = activeThreads || new Set();
    cache.initialized = true;
    cache.reconcileRequested = counters.retry;
    prune({ validateDayDirs: reconcile });
    const rollouts = Array.from(resultsByPath.values()).sort((a, b) => b.mtime - a.mtime);
    recordStats(
      startedAt,
      activeThresholdMs,
      counters,
      rollouts.length,
      reconcile ? 'reconcile' : 'warm',
    );
    return rollouts;
  }

  function newestFiles(limit) {
    return Array.from(cache.filesByPath, ([filePath, cached]) => ({ filePath, mtime: cached.mtime || 0 }))
      .sort((left, right) => right.mtime - left.mtime)
      .slice(0, limit);
  }

  function markWarmFile(filePath) {
    cache.warmFilePaths.add(filePath);
  }

  function requestReconcile() {
    cache.reconcileRequested = true;
  }

  function getStats() {
    return {
      ...stats,
      cachedFiles: cache.filesByPath.size,
      cachedDayDirectories: cache.dayDirMtimes.size,
      warmFiles: cache.warmFilePaths.size,
    };
  }

  return {
    scanRecentRollouts,
    newestFiles,
    markWarmFile,
    requestReconcile,
    getStats,
  };
}

module.exports = {
  applyMcpRecord,
  readMcpTail,
  mcpThreadFromEvents,
  createRolloutDiscoveryStore,
};
