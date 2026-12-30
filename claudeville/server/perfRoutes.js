const fs = require('fs');
const path = require('path');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const { getAdapterPerfStats, getGitEnrichmentPerfStats, getJsonlDiagnostics } = require('../adapters');
const { getTailCacheDiagnostics } = require('../adapters/shared');
const { sendApiPayload } = require('./httpStatic');

const PERF_SAMPLE_INTERVAL_MS = 5000;
const PROCESS_ERROR_DETAIL_MAX_LENGTH = 256;
const LINUX_WATCH_SAMPLE_INTERVAL_MS = 15_000;

function estimateJsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return 0;
  }
}

function createPerfRoutes({
  getClientCount, getWatchPerf, getPeerPerf = () => [], WATCH_DYNAMIC_CAP, WATCH_ACTIVE_PROBE_CAP,
}) {
  let perfSampleTimer = null;
  const eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
  let lastEventLoopUtilization = performance.eventLoopUtilization();
  let lastProcessCpuUsage = process.cpuUsage();
  let lastCpuUsageSampleAt = 0;
  let lastGitPerfSample = null;
  let lastTailPerfSample = null;
  let lastLinuxWatchSampleAt = 0;
  const perfDiagnostics = {
    memory: null,
    eventLoop: null,
    processErrors: {
      unhandledRejections: {
        count: 0,
        lastOccurredAt: null,
        lastReason: null,
      },
      uncaughtExceptions: {
        count: 0,
        lastOccurredAt: null,
        lastMessage: null,
      },
    },
    gitRate: null,
    tailRate: null,
    linuxWatchers: {
      supported: process.platform === 'linux',
      sampledAt: null,
      inotifyFds: null,
      watchEntries: null,
      error: null,
    },
  };
  const serverPerf = {
    broadcasts: [],
    skippedWrites: 0,
    lastBroadcast: null,
    activeWatchPaths: 0,
    recursiveWatchFallbacks: 0,
    watchFailures: 0,
    watchFailureDetails: [],
    fallbackScans: 0,
    fallbackChanges: 0,
    fallbackEntriesScanned: 0,
    configuredWatchPaths: 0,
    canonicalWatchPaths: 0,
    stableWatchPaths: 0,
    dynamicWatchPathsRequested: 0,
    dynamicWatchPaths: 0,
    dynamicWatchPathsDropped: 0,
    probeWatchPaths: 0,
    probeScans: 0,
    probeChanges: 0,
    reconciliations: 0,
    dirtyMarks: 0,
    dirtyMarksCoalesced: 0,
    gitStateScans: 0,
    gitStateChanges: 0,
    gitStateProjects: 0,
    lastDirty: null,
    lastBroadcastStateBytes: 0,
  };

  /**
   * GET /api/perf
   * Lightweight runtime counters for manual performance checks.
   */
  function handleGetPerf(req, res) {
    const gitEnrichment = getGitEnrichmentPerfStats();
    sendApiPayload(res, 'Failed to fetch perf counters', () => {
      const watch = getWatchPerf();
      sampleLinuxWatcherCount(Date.now(), { requested: true });
      return {
        websocketClients: getClientCount(),
        activeWatchPaths: serverPerf.activeWatchPaths,
        sessionResidency: watch.sessionResidency,
        recursiveWatchFallbacks: serverPerf.recursiveWatchFallbacks,
        recursiveWatchFallbackDetails: watch.recursiveWatchFallbackDetails,
        providers: getAdapterPerfStats(),
        peers: getPeerPerf(),
        gitEnrichment,
        gitRate: perfDiagnostics.gitRate,
        tailRate: perfDiagnostics.tailRate,
        jsonlDiagnostics: getJsonlDiagnostics(),
        tailCache: getTailCacheDiagnostics(),
        watchFailures: serverPerf.watchFailures,
        recentWatchFailures: serverPerf.watchFailureDetails,
        fallbackScans: serverPerf.fallbackScans,
        fallbackChanges: serverPerf.fallbackChanges,
        fallbackEntriesScanned: serverPerf.fallbackEntriesScanned,
        skippedWrites: serverPerf.skippedWrites,
        lastBroadcast: serverPerf.lastBroadcast,
        recentBroadcasts: serverPerf.broadcasts,
        cacheStampCounter: watch.cacheStampCounter,
        lastBroadcastStamp: watch.lastBroadcastStamp,
        runtime: {
          pid: process.pid,
          uptimeSeconds: Math.round(process.uptime()),
          memory: perfDiagnostics.memory,
          eventLoop: perfDiagnostics.eventLoop,
          processErrors: getProcessErrorTelemetry(),
        },
        watchers: {
          configured: serverPerf.configuredWatchPaths,
          canonical: serverPerf.canonicalWatchPaths,
          installed: serverPerf.activeWatchPaths,
          stableInstalled: serverPerf.stableWatchPaths,
          dynamicRequested: serverPerf.dynamicWatchPathsRequested,
          dynamicInstalled: serverPerf.dynamicWatchPaths,
          dynamicDropped: serverPerf.dynamicWatchPathsDropped,
          dynamicCap: WATCH_DYNAMIC_CAP,
          dynamicEnabled: watch.dynamicWatchersEnabled,
          probePaths: serverPerf.probeWatchPaths,
          probeCap: WATCH_ACTIVE_PROBE_CAP,
          probeScans: serverPerf.probeScans,
          probeChanges: serverPerf.probeChanges,
          reconciliations: serverPerf.reconciliations,
          gitStateScans: serverPerf.gitStateScans,
          gitStateChanges: serverPerf.gitStateChanges,
          gitStateProjects: serverPerf.gitStateProjects,
          lastReconciliationAt: watch.lastReconciliationAt,
          linux: perfDiagnostics.linuxWatchers,
        },
        caches: {
          teams: {
            entries: watch.cachedTeams.length,
            estimatedBytes: estimateJsonBytes(watch.cachedTeams),
          },
          broadcastState: {
            entries: Array.isArray(watch.broadcastSessions) ? watch.broadcastSessions.length : 0,
            estimatedBytes: serverPerf.lastBroadcastStateBytes,
          },
          ...watch.cacheSizes,
          gitStatus: {
            entries: Number(gitEnrichment.statusCacheSize || 0) + Number(gitEnrichment.currentBranchCacheSize || 0),
          },
        },
        dirty: {
          ...watch.dirty,
          marks: serverPerf.dirtyMarks,
          coalesced: serverPerf.dirtyMarksCoalesced,
          last: serverPerf.lastDirty,
        },
        timestamp: Date.now(),
      };
    }, 'Unable to load performance information.');
  }

  function millisecondsFromNanoseconds(value) {
    return Number.isFinite(value) ? Math.round((value / 1e6) * 1000) / 1000 : null;
  }

  function truncateProcessErrorDetail(value) {
    let detail;
    try {
      if (value instanceof Error) {
        detail = value.message || value.name;
      } else if (typeof value === 'string') {
        detail = value;
      } else if (value === null || value === undefined) {
        detail = String(value);
      } else if (['bigint', 'boolean', 'number', 'symbol'].includes(typeof value)) {
        detail = String(value);
      } else {
        const message = value.message;
        detail = typeof message === 'string' && message
          ? message
          : Object.prototype.toString.call(value);
      }
    } catch {
      detail = 'Unable to describe error';
    }

    if (typeof detail !== 'string' || !detail) detail = 'Unknown error';
    if (detail.length <= PROCESS_ERROR_DETAIL_MAX_LENGTH) return detail;
    return `${detail.slice(0, PROCESS_ERROR_DETAIL_MAX_LENGTH - 1)}…`;
  }

  function recordProcessError(entry, detailKey, value, occurredAt = Date.now()) {
    entry.count++;
    entry.lastOccurredAt = occurredAt;
    entry[detailKey] = truncateProcessErrorDetail(value);
  }

  function recordUnhandledRejection(reason, occurredAt = Date.now()) {
    recordProcessError(
      perfDiagnostics.processErrors.unhandledRejections,
      'lastReason',
      reason,
      occurredAt,
    );
  }

  function recordUncaughtException(error, occurredAt = Date.now()) {
    recordProcessError(
      perfDiagnostics.processErrors.uncaughtExceptions,
      'lastMessage',
      error,
      occurredAt,
    );
  }

  function getProcessErrorTelemetry() {
    return {
      unhandledRejections: { ...perfDiagnostics.processErrors.unhandledRejections },
      uncaughtExceptions: { ...perfDiagnostics.processErrors.uncaughtExceptions },
    };
  }

  function resetProcessErrorTelemetry() {
    const { unhandledRejections, uncaughtExceptions } = perfDiagnostics.processErrors;
    unhandledRejections.count = 0;
    unhandledRejections.lastOccurredAt = null;
    unhandledRejections.lastReason = null;
    uncaughtExceptions.count = 0;
    uncaughtExceptions.lastOccurredAt = null;
    uncaughtExceptions.lastMessage = null;
  }

  function sampleLinuxWatcherCount(now = Date.now(), { force = false, requested = false } = {}) {
    if (process.platform !== 'linux') return;
    // Watch reconciliation also calls this hook. While the server is running,
    // leave /proc reads to /api/perf and explicit diagnostic probes.
    if (perfSampleTimer && !requested && !force) return;
    if (!force && lastLinuxWatchSampleAt && now - lastLinuxWatchSampleAt < LINUX_WATCH_SAMPLE_INTERVAL_MS) return;
    lastLinuxWatchSampleAt = now;

    let inotifyFds = 0;
    let watchEntries = 0;
    let error = null;
    try {
      const fdInfoDir = '/proc/self/fdinfo';
      for (const fd of fs.readdirSync(fdInfoDir)) {
        let content = '';
        try {
          content = fs.readFileSync(path.join(fdInfoDir, fd), 'utf8');
        } catch {
          continue;
        }
        const entries = content.match(/^inotify wd:/gm)?.length || 0;
        if (entries > 0) inotifyFds++;
        watchEntries += entries;
      }
    } catch (err) {
      error = err?.message || 'Unable to inspect /proc watcher state';
    }
    perfDiagnostics.linuxWatchers = {
      supported: true,
      sampledAt: now,
      inotifyFds,
      watchEntries,
      error,
    };
  }

  function sampleRuntimePerf() {
    const now = Date.now();
    const memory = process.memoryUsage();
    perfDiagnostics.memory = {
      sampledAt: now,
      rss: memory.rss,
      heapTotal: memory.heapTotal,
      heapUsed: memory.heapUsed,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
    };

    const currentUtilization = performance.eventLoopUtilization();
    const utilizationDelta = performance.eventLoopUtilization(currentUtilization, lastEventLoopUtilization);
    lastEventLoopUtilization = currentUtilization;
    // SV-4 — eventLoopUtilization over-reports while a sampling profiler is
    // attached (an idle server reads 0.66–0.92 under --cpu-prof), so the
    // process-wide cpuUsage delta sits beside it as the honest companion. It
    // covers every thread of this process, so it can read above the loop value.
    const currentCpuUsage = process.cpuUsage();
    const previousCpuSampleAt = lastCpuUsageSampleAt || now - PERF_SAMPLE_INTERVAL_MS;
    const cpuUsageDelta = process.cpuUsage(lastProcessCpuUsage);
    lastProcessCpuUsage = currentCpuUsage;
    lastCpuUsageSampleAt = now;
    const cpuUtilization = (cpuUsageDelta.user + cpuUsageDelta.system) / 1000
      / Math.max(1, now - previousCpuSampleAt);
    perfDiagnostics.eventLoop = {
      sampledAt: now,
      windowMs: PERF_SAMPLE_INTERVAL_MS,
      utilization: Math.round((utilizationDelta.utilization || 0) * 10_000) / 10_000,
      processUtilization: Math.round(cpuUtilization * 10_000) / 10_000,
      delayMs: {
        min: millisecondsFromNanoseconds(eventLoopDelayMonitor.min),
        max: millisecondsFromNanoseconds(eventLoopDelayMonitor.max),
        mean: millisecondsFromNanoseconds(eventLoopDelayMonitor.mean),
        p50: millisecondsFromNanoseconds(eventLoopDelayMonitor.percentile(50)),
        p95: millisecondsFromNanoseconds(eventLoopDelayMonitor.percentile(95)),
        p99: millisecondsFromNanoseconds(eventLoopDelayMonitor.percentile(99)),
      },
    };
    eventLoopDelayMonitor.reset();

    const git = getGitEnrichmentPerfStats();
    if (lastGitPerfSample) {
      const elapsedSeconds = Math.max(0.001, (now - lastGitPerfSample.at) / 1000);
      perfDiagnostics.gitRate = {
        sampledAt: now,
        windowMs: now - lastGitPerfSample.at,
        commandsPerSecond: Math.round(((git.gitCommandCount - lastGitPerfSample.gitCommandCount) / elapsedSeconds) * 1000) / 1000,
        commandTimeMsPerSecond: Math.round(((git.gitCommandTimeMs - lastGitPerfSample.gitCommandTimeMs) / elapsedSeconds) * 1000) / 1000,
        cacheHitsPerSecond: Math.round(((git.cacheHits - lastGitPerfSample.cacheHits) / elapsedSeconds) * 1000) / 1000,
      };
    }
    lastGitPerfSample = {
      at: now,
      gitCommandCount: Number(git.gitCommandCount) || 0,
      gitCommandTimeMs: Number(git.gitCommandTimeMs) || 0,
      cacheHits: Number(git.cacheHits) || 0,
    };

    const tail = getTailCacheDiagnostics().parsed || {};
    if (lastTailPerfSample) {
      const elapsedSeconds = Math.max(0.001, (now - lastTailPerfSample.at) / 1000);
      const rate = (field) => Math.round(
        (((Number(tail[field]) || 0) - (Number(lastTailPerfSample[field]) || 0)) / elapsedSeconds) * 1000,
      ) / 1000;
      perfDiagnostics.tailRate = {
        sampledAt: now,
        windowMs: now - lastTailPerfSample.at,
        parsePassesPerSecond: rate('parsePasses'),
        parsedLinesPerSecond: rate('parsedLines'),
        projectedLinesPerSecond: rate('projectedLines'),
        reusedLinesPerSecond: rate('reusedLines'),
        rejectedEntriesPerSecond: rate('rejectedEntries'),
        bytesReadPerSecond: rate('bytesRead'),
      };
    }
    lastTailPerfSample = {
      at: now,
      parsePasses: Number(tail.parsePasses) || 0,
      parsedLines: Number(tail.parsedLines) || 0,
      projectedLines: Number(tail.projectedLines) || 0,
      reusedLines: Number(tail.reusedLines) || 0,
      rejectedEntries: Number(tail.rejectedEntries) || 0,
      bytesRead: Number(tail.bytesRead) || 0,
    };
  }

  function startRuntimePerfSampling() {
    if (perfSampleTimer) return;
    eventLoopDelayMonitor.enable();
    sampleRuntimePerf();
    perfSampleTimer = setInterval(sampleRuntimePerf, PERF_SAMPLE_INTERVAL_MS);
  }

  function recordSkippedWrite() {
    serverPerf.skippedWrites++;
  }

  function recordBroadcast(broadcast) {
    serverPerf.lastBroadcast = broadcast;
    serverPerf.broadcasts.push(serverPerf.lastBroadcast);
    while (serverPerf.broadcasts.length > 25) serverPerf.broadcasts.shift();
  }

  function recordWatchFailureDetail(detail) {
    serverPerf.watchFailureDetails.push(detail);
    while (serverPerf.watchFailureDetails.length > 20) serverPerf.watchFailureDetails.shift();
  }

  function stopRuntimePerfSampling() {
    clearInterval(perfSampleTimer);
    perfSampleTimer = null;
  }

  return {
    getLinuxWatchers: () => ({ ...perfDiagnostics.linuxWatchers }),
    getProcessErrorTelemetry,
    handleGetPerf,
    recordBroadcast,
    recordSkippedWrite,
    recordUnhandledRejection,
    recordUncaughtException,
    recordWatchFailureDetail,
    resetLinuxWatchSampleAt: (value = 0) => { lastLinuxWatchSampleAt = value; },
    resetProcessErrorTelemetry,
    sampleLinuxWatcherCount,
    serverPerf,
    startRuntimePerfSampling,
    stopRuntimePerfSampling,
    disableEventLoopDelayMonitor: () => eventLoopDelayMonitor.disable(),
  };
}

module.exports = { createPerfRoutes, LINUX_WATCH_SAMPLE_INTERVAL_MS, PROCESS_ERROR_DETAIL_MAX_LENGTH };
