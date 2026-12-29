const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const { GIT_LANDED_SHAS_MAX, MAX_UNPUSHED_COMMITS_PER_BRANCH } = require('./gitWireCodec');
const { createGitWorkerState, GIT_TRACKING_MAX_PROJECTS } = require('./gitWorkerState');

function createGitWorker(repo, parser, wire) {
  const { _gitWorker, gitWorkerState, noteGitWorkerInvalidation, trimGitWorkerStates } = createGitWorkerState();
  const {
    _gitMetadataSnapshots,
    _repoIdentityCache,
    normalizeLocalBranchName,
    normalizeProjectPath,
    pseudoIdentity,
    repoStateSignature,
    repoWorktreeHeads,
    resolveRepoIdentity,
    scanCwd,
  } = repo;
  const { _frozenGitEventFields, commitSubjectFromCommand, freezeFields, frozenFields } = parser;
  const { GIT_EVENT_TYPES, dedupeGitEvents, eventRepoKey, eventSha, eventTime, scrubEventStrings, stableHash } = wire;

  // Git-state probes invalidate a project's cache when refs change. Keep a slow
  // fallback for missed/provider-external changes without launching a subprocess
  // burst at every 30-second watcher reconciliation.
  const GIT_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
  const RECENT_REPOSITORY_PUSH_TTL_MS = 2 * 60 * 1000;
  const REPOSITORY_UNPUSHED_EVENT_TTL_MS = Math.max(
    60 * 60 * 1000,
    Number(process.env.CLAUDEVILLE_REPOSITORY_UNPUSHED_EVENT_TTL_MS || (7 * 24 * 60 * 60 * 1000)) || (7 * 24 * 60 * 60 * 1000)
  );
  // Branches scanned per repository: every checked-out branch, then the most
  // recently committed ones, bounded so a repository with hundreds of stale
  // branches costs one `git log`. Past the cap, branches with nothing unpushed
  // are dropped first, so they never crowd out ones that have work.
  const MAX_SCANNED_BRANCHES = 24;
  // Ambiguous branch memberships settled per log re-read.
  const MAX_MEMBERSHIP_RESOLUTIONS = 32;
  // Files a squash-merge check compares; a wider branch is judged per patch.
  const MAX_SQUASH_CHECK_PATHS = 1000;
  const MAX_UNPUSHED_COMMITS_PER_SCAN = 600;
  const GIT_TRACKING_TTL_MS = 6 * 60 * 60 * 1000;
  const NO_EVENTS = Object.freeze([]);
  const GIT_WORKER_MAX_CONCURRENCY = boundedIntegerEnv(
    'CLAUDEVILLE_GIT_WORKER_CONCURRENCY',
    2,
    1,
    8,
  );
  const GIT_WORKER_MAX_QUEUE_DEPTH = boundedIntegerEnv(
    'CLAUDEVILLE_GIT_WORKER_QUEUE_DEPTH',
    32,
    1,
    256,
  );
  const GIT_WORKER_TIMEOUT_MS = boundedIntegerEnv(
    'CLAUDEVILLE_GIT_WORKER_TIMEOUT_MS',
    750,
    50,
    10_000,
  );
  const GIT_WORKER_RETRY_BASE_MS = boundedIntegerEnv(
    'CLAUDEVILLE_GIT_WORKER_RETRY_BASE_MS',
    1_000,
    100,
    60_000,
  );
  const GIT_WORKER_RETRY_MAX_MS = boundedIntegerEnv(
    'CLAUDEVILLE_GIT_WORKER_RETRY_MAX_MS',
    30_000,
    GIT_WORKER_RETRY_BASE_MS,
    5 * 60_000,
  );
  // Least time between two rescans of one repository. The initial scan and the
  // rescan after it start at once; a burst of ref changes then costs one
  // trailing rescan per interval.
  const GIT_WORKER_MIN_RESCAN_MS = boundedIntegerEnv(
    'CLAUDEVILLE_GIT_WORKER_MIN_RESCAN_MS',
    2_000,
    0,
    60_000,
  );
  const _repoScans = new Map();
  const _gitTrackingLastSeen = new Map();
  const _perf = {
    disabled: false,
    enrichmentCalls: 0,
    enrichmentTimeMs: 0,
    projectsScanned: 0,
    gitCommandCount: 0,
    gitCommandTimeMs: 0,
    gitCommandErrors: 0,
    gitCommandTimeouts: 0,
    cacheHits: 0,
    headInvalidations: 0,
    lastRun: null,
    recentRuns: [],
  };

  function boundedIntegerEnv(name, fallback, minimum, maximum) {
    const value = Number(process.env[name]);
    if (!Number.isFinite(value)) return fallback;
    return Math.max(minimum, Math.min(maximum, Math.floor(value)));
  }

  function invalidateGitStatusCaches({ project = null } = {}) {
    if (!project) {
      for (const state of _repoScans.values()) state.forceRescan = true;
      if (_gitWorker.enabled) noteGitWorkerInvalidation();
      return;
    }
    const normalized = normalizeProjectPath(project);
    _repoIdentityCache.delete(`${normalized}\0${process.env.GIT_CEILING_DIRECTORIES || ''}`);
    const repoRoot = resolveRepoIdentity(normalized)?.repoRoot || normalized;
    const state = _repoScans.get(repoRoot);
    if (state) state.forceRescan = true;
    if (_gitWorker.enabled && (state || _gitWorker.states.has(repoRoot))) noteGitWorkerInvalidation(repoRoot);
  }

  function pruneGitTrackingState(activeRepoRoots = [], now = Date.now()) {
    for (const repoRoot of activeRepoRoots) {
      if (!repoRoot) continue;
      _gitTrackingLastSeen.delete(repoRoot);
      _gitTrackingLastSeen.set(repoRoot, now);
    }

    const expired = new Set();
    for (const [repoRoot, seenAt] of _gitTrackingLastSeen) {
      if ((now - seenAt) > GIT_TRACKING_TTL_MS) expired.add(repoRoot);
    }
    // Repositories in use this poll are never dropped: rebuilding their scan
    // on every poll would cost far more than tracking them.
    const active = new Set(activeRepoRoots);
    for (const repoRoot of _gitTrackingLastSeen.keys()) {
      if ((_gitTrackingLastSeen.size - expired.size) <= GIT_TRACKING_MAX_PROJECTS) break;
      if (!active.has(repoRoot)) expired.add(repoRoot);
    }

    for (const repoRoot of expired) {
      _gitTrackingLastSeen.delete(repoRoot);
      _repoScans.delete(repoRoot);
      _gitMetadataSnapshots.delete(repoRoot);
    }
  }

  function readTail(file, bytes) {
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, bytes);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      const text = buffer.toString('utf8');
      return length < size ? text.slice(text.indexOf('\n') + 1) : text;
    } catch {
      return '';
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  function isGitEnrichmentDisabled() {
    return ['1', 'true', 'yes'].includes(String(process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT || '').toLowerCase());
  }

  function gitWorkerErrorDetail(error) {
    const detail = error?.message || error?.code || String(error || 'Unknown Git worker error');
    return detail.length <= 256 ? detail : `${detail.slice(0, 255)}…`;
  }

  function isGitWorkerTimeout(error) {
    return error?.code === 'ETIMEDOUT'
      || error?.signal === 'SIGTERM'
      || /timed? out|timeout/i.test(error?.message || '');
  }

  function scheduleGitWorkerRetry(project, state) {
    if (!_gitWorker.enabled || _gitWorker.stopping || isGitEnrichmentDisabled()) return;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    const delay = Math.min(
      GIT_WORKER_RETRY_MAX_MS,
      GIT_WORKER_RETRY_BASE_MS * (2 ** Math.min(state.retryAttempt - 1, 8)),
    );
    state.nextRetryAt = Date.now() + delay;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      state.nextRetryAt = 0;
      if (!_gitWorker.enabled || _gitWorker.stopping || isGitEnrichmentDisabled()) return;
      _gitWorker.retries++;
      requestGitWorkerRefresh(project, { reason: 'retry' });
    }, delay);
    state.retryTimer.unref?.();
  }

  function scheduleTrailingRescan(project, state, delay) {
    if (state.rescanTimer) return;
    state.rescanTimer = setTimeout(() => {
      state.rescanTimer = null;
      requestGitWorkerRefresh(project, { reason: 'trailing-rescan' });
    }, delay);
    state.rescanTimer.unref?.();
  }

  function addObservedGitBranches(state, events = []) {
    const branches = new Set();
    for (const event of events) {
      if (event?.type !== 'commit') continue;
      const branch = eventBranch(event);
      if (branch) branches.add(branch);
    }
    let unseen = false;
    for (const branch of branches) {
      if (!state.observedBranches.has(branch) && !state.jobObservedBranches.has(branch)) unseen = true;
      state.observedBranches.add(branch);
    }
    return unseen;
  }

  function runGitWorkerCommand(project, args) {
    if (!project) return Promise.resolve('');

    const start = Date.now();
    _perf.gitCommandCount++;
    return new Promise((resolve, reject) => {
      let child = null;
      let settled = false;
      let hardTimeout = null;

      const finish = (error, stdout = '') => {
        if (settled) return;
        settled = true;
        if (hardTimeout) clearTimeout(hardTimeout);
        if (child) _gitWorker.activeChildren.delete(child);
        _perf.gitCommandTimeMs += Date.now() - start;

        if (error) {
          _perf.gitCommandErrors++;
          if (isGitWorkerTimeout(error)) _perf.gitCommandTimeouts++;
          reject(error);
          return;
        }
        resolve(String(stdout || '').trim());
      };

      try {
        child = execFile('git', ['-C', project, ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: GIT_WORKER_TIMEOUT_MS,
          killSignal: 'SIGTERM',
          maxBuffer: 4 * 1024 * 1024,
        }, (error, stdout) => finish(error, stdout));
        _gitWorker.activeChildren.add(child);
        hardTimeout = setTimeout(() => {
          const timeoutError = new Error(`git command timed out after ${GIT_WORKER_TIMEOUT_MS}ms`);
          timeoutError.code = 'ETIMEDOUT';
          timeoutError.signal = 'SIGTERM';
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          finish(timeoutError);
        }, GIT_WORKER_TIMEOUT_MS + 250);
        hardTimeout.unref?.();
      } catch (error) {
        finish(error);
      }
    });
  }

  // Everything `repositoryContribution` derives events from. It says what a
  // scan found, not when: `scanSeq` and `scannedAt` move on every scan, so
  // including them would make each no-op rescan look like a change.
  function scanSnapshotFingerprint(state, unpushed) {
    return stableHash(JSON.stringify([
      unpushed.map(({ scanSeq, scannedAt, ...content }) => content),
      [...state.recent.values()].map((event) => [event.id, event.landedShas]).sort(([left], [right]) => (left < right ? -1 : 1)),
      Boolean(state.lastScanFailed),
      Boolean(state.scanSaturated),
      [...(state.equivalentShas || [])].sort(),
      [...(state.scannedBranches || [])].sort(),
      [...(state.headNames || [])].sort(),
    ]));
  }

  // Observed commits and pushes the published scan does not cover yet. If a
  // later unchanged scan already confirmed the snapshot at a newer `scannedAt`,
  // promote that confirmed evidence so late-arriving pushes dated before the
  // confirmation cannot sail commits confirmed unpushed after them.
  function noteObservationTimes(state, info) {
    let publishedAt = state.snapshot?.scannedAt || 0;
    const confirmed = state.confirmedScan;
    if (state.snapshot && confirmed && confirmed.scannedAt > publishedAt) {
      let needsPromotion = false;
      for (const events of [info.observedCommits, info.observedPushes]) {
        for (const event of events) {
          const at = eventTime(event);
          if (at <= confirmed.scannedAt && at + SHA_LESS_SCAN_GRACE_MS > publishedAt) {
            needsPromotion = true;
            break;
          }
        }
        if (needsPromotion) break;
      }
      if (needsPromotion) {
        state.snapshot = {
          ...state.snapshot,
          unpushed: confirmed.unpushed,
          scanSeq: confirmed.scanSeq,
          scannedAt: confirmed.scannedAt,
        };
        publishedAt = confirmed.scannedAt;
      }
    }
    state.observedTimes = [];
    for (const events of [info.observedCommits, info.observedPushes]) {
      for (const event of events) {
        const at = eventTime(event);
        if (at + SHA_LESS_SCAN_GRACE_MS > publishedAt) state.observedTimes.push(at);
      }
    }
  }

  // The harbor orders scan evidence against observed commits and pushes by
  // `scannedAt`: a scan that finds nothing new still settles an observation
  // made since the published one (`SHA_LESS_SCAN_GRACE_MS` included). An
  // observation dated after this scan waits for the next.
  function settlesObservation(state) {
    const publishedAt = state.snapshot?.scannedAt || 0;
    return state.observedTimes.some((at) => at <= state.scannedAt && at + SHA_LESS_SCAN_GRACE_MS > publishedAt);
  }

  // Publish a successful scan, or keep the published events (same objects,
  // same stamp) when it only confirms them. Returns whether it published.
  function adoptScan(state, unpushed, { at, generation, force = false }) {
    // Compared with the last publication rather than the start of this scan: a
    // scan that timed out halfway may already have moved part of the state.
    const fingerprint = scanSnapshotFingerprint(state, unpushed);
    const changed = !state.snapshot || force
      || fingerprint !== state.publishedFingerprint
      || settlesObservation(state);
    const frozenUnpushed = Object.freeze(unpushed);
    state.confirmedScan = {
      unpushed: frozenUnpushed,
      scanSeq: state.scanSeq,
      scannedAt: state.scannedAt,
    };
    if (changed) {
      state.publishedFingerprint = fingerprint;
      state.snapshot = {
        at,
        generation,
        unpushed: frozenUnpushed,
        scanSeq: state.scanSeq,
        scannedAt: state.scannedAt,
      };
    } else {
      state.snapshot.at = at;
      state.snapshot.generation = generation;
    }
    return changed;
  }

  function recordFailedContainment(state, shas, now = Date.now()) {
    for (const sha of shas) {
      if (!sha) continue;
      state.containment.delete(sha);
      state.containment.set(sha, { full: null, missing: false, contained: false, orphaned: false, at: now });
    }
    while (state.containment.size > MAX_CONTAINMENT_ENTRIES) {
      state.containment.delete(state.containment.keys().next().value);
    }
  }

  function cloneStagedState(state) {
    return {
      ...state,
      commits: state.commits?.map(commit => ({
        ...commit,
        ...(Array.isArray(commit.branches) ? { branches: [...commit.branches] } : {}),
      })),
      recent: new Map(state.recent),
      reflogSeen: new Set(state.reflogSeen),
      containment: new Map(state.containment),
      observedBranches: new Set(state.observedBranches),
      lists: state.lists ? new Map(state.lists) : null,
      lastMembership: state.lastMembership ? new Map(state.lastMembership) : undefined,
      equivalentShas: state.equivalentShas ? new Set(state.equivalentShas) : undefined,
      squashedBranches: state.squashedBranches ? new Set(state.squashedBranches) : undefined,
      equivalence: state.equivalence ? new Map(state.equivalence) : undefined,
      branchSets: state.branchSets ? new Map(state.branchSets) : null,
      membershipOverrides: state.membershipOverrides ? new Map(state.membershipOverrides) : undefined,
      membershipIncomplete: state.membershipIncomplete ? new Set(state.membershipIncomplete) : undefined,
      scannedBranches: state.scannedBranches ? new Set(state.scannedBranches) : undefined,
      headNames: state.headNames ? new Set(state.headNames) : undefined,
      unpushedTips: state.unpushedTips ? new Set(state.unpushedTips) : undefined,
    };
  }

  function commitStagedState(state, staged) {
    for (const key of [
      'tipKey', 'unpushedTips', 'truncatedBranches', 'scanSaturated', 'commits',
      'logKey', 'landingKey', 'membershipKey', 'equivalentShas', 'squashedBranches',
      'equivalence', 'branchSets', 'membershipOverrides', 'membershipIncomplete',
      'recent', 'reflogSeen', 'lists', 'lastMembership', 'scanSeq', 'scannedBranches',
      'headNames', 'scannedAt', 'hasRemotes', 'containment',
    ]) {
      if (Object.prototype.hasOwnProperty.call(staged, key)) state[key] = staged[key];
    }
  }

  async function refreshGitWorkerProject(job, workerState) {
    const { project: repoRoot, generation, reason } = job;
    const startedAt = Date.now();
    const identity = resolveRepoIdentity(repoRoot) || pseudoIdentity(repoRoot);
    const state = repoScanState(identity);
    const startSignature = repoStateSignature(identity);
    const observedBranches = new Set(workerState.observedBranches);
    workerState.observedBranches.clear();
    workerState.jobObservedBranches = new Set(observedBranches);
    rememberObservedBranches(state, observedBranches);
    const pendingShas = [...state.pendingShas];
    state.pendingShas.clear();
    const previous = state.snapshot;

    try {
      const staged = cloneStagedState(state);
      if (state.signature !== undefined && startSignature !== state.signature) {
        staged.containment.clear();
      }
      const cwd = scanCwd(identity);
      const result = await runStepsAsync(cwd, scanRepositorySteps(staged, {
        observedBranches: staged.observedBranches,
        now: startedAt,
      }));
      if (result?.ok && pendingShas.length) {
        await runStepsAsync(cwd, containmentSteps(staged, pendingShas, Date.now()));
      }
      const completedAt = Date.now();
      const endSignature = repoStateSignature(identity);
      if (workerState.generation !== generation || startSignature !== endSignature) {
        for (const sha of pendingShas) state.pendingShas.add(sha);
        _gitWorker.staleCompletions++;
        workerState.generation++;
        workerState.rerunRequested = true;
        return;
      }

      commitStagedState(state, staged);
      state.lastScanFailed = !result?.ok;
      let changed;
      if (result?.ok) {
        changed = adoptScan(state, result.unpushed, {
          at: completedAt,
          generation,
          force: pendingShas.length > 0,
        });
        state.signature = startSignature;
      } else {
        if (pendingShas.length) recordFailedContainment(state, pendingShas, completedAt);
        if (!previous) {
          // Not a repository (or git refused): an empty, authoritative answer.
          state.snapshot = { at: completedAt, generation, unpushed: NO_EVENTS };
          state.publishedFingerprint = scanSnapshotFingerprint(state, NO_EVENTS);
          changed = true;
        } else {
          const fingerprint = scanSnapshotFingerprint(state, previous.unpushed);
          changed = fingerprint !== state.publishedFingerprint;
          state.publishedFingerprint = fingerprint;
        }
      }
      // A poll during this refresh kept retired cargo in view; let the next
      // one apply the evidence this scan confirmed.
      changed ||= state.evidenceWithheld;

      workerState.retryAttempt = 0;
      workerState.nextRetryAt = 0;
      workerState.lastCompletedAt = completedAt;
      workerState.lastReason = reason;
      _gitWorker.refreshes++;
      _gitWorker.refreshTimeMs += completedAt - startedAt;
      _gitWorker.lastRefreshAt = completedAt;
      _gitWorker.lastRefreshProject = repoRoot;
      _gitWorker.lastRefreshReason = reason;

      if (changed) {
        const rerunBeforePublish = workerState.rerunRequested;
        const generationBeforePublish = workerState.generation;
        try {
          _gitWorker.onDataReady?.({
            project: repoRoot,
            reason: 'git-enrichment-refresh',
            staleAgeMs: previous ? Math.max(0, completedAt - startedAt) : null,
          });
        } catch (error) {
          _gitWorker.callbackErrors++;
          _gitWorker.lastError = gitWorkerErrorDetail(error);
          _gitWorker.lastErrorAt = Date.now();
        }
        // The server invalidates this repository when it publishes the
        // completion. Keep the published snapshot aligned with that generation
        // without losing a genuinely newer request coalesced during the job.
        if (state.snapshot && state.snapshot.generation === generationBeforePublish) {
          state.snapshot.generation = workerState.generation;
        }
        workerState.rerunRequested = rerunBeforePublish;
      }
    } catch (error) {
      const failedAt = Date.now();
      state.lastScanFailed = true;
      if (pendingShas.length) {
        if (isGitWorkerTimeout(error)) {
          for (const sha of pendingShas) state.pendingShas.add(sha);
        } else {
          // Non-timeout subprocess failure (e.g. exit 128 on a refused/corrupt
          // repo): record pending SHAs as checked so polls do not re-queue them.
          recordFailedContainment(state, pendingShas, failedAt);
        }
      }
      _gitWorker.failures++;
      _gitWorker.lastError = `${repoRoot}: ${gitWorkerErrorDetail(error)}`;
      _gitWorker.lastErrorAt = failedAt;
      workerState.retryAttempt++;
      scheduleGitWorkerRetry(repoRoot, workerState);
    } finally {
      workerState.jobObservedBranches.clear();
    }
  }

  function drainGitWorkerQueue() {
    if (!_gitWorker.enabled || _gitWorker.stopping) return;
    while (_gitWorker.activeJobs < GIT_WORKER_MAX_CONCURRENCY && _gitWorker.queue.length) {
      const job = _gitWorker.queue.shift();
      const state = _gitWorker.states.get(job.project);
      if (!state || !state.queued) continue;
      state.queued = false;
      state.running = true;
      if (_repoScans.get(job.project)?.snapshot) state.lastRescanAt = Date.now();
      state.lastRequestedAt = job.requestedAt;
      state.lastReason = job.reason;
      _gitWorker.activeJobs++;
      Promise.resolve(refreshGitWorkerProject(job, state))
        .catch((error) => {
          _gitWorker.failures++;
          _gitWorker.lastError = gitWorkerErrorDetail(error);
          _gitWorker.lastErrorAt = Date.now();
        })
        .finally(() => {
          _gitWorker.activeJobs--;
          state.running = false;
          if (_gitWorker.enabled && !_gitWorker.stopping && state.rerunRequested) {
            state.rerunRequested = false;
            requestGitWorkerRefresh(job.project, { reason: 'coalesced-change' });
          }
          trimGitWorkerStates();
          drainGitWorkerQueue();
        })
        .catch((error) => {
          _gitWorker.failures++;
          _gitWorker.lastError = gitWorkerErrorDetail(error);
          _gitWorker.lastErrorAt = Date.now();
        });
    }
  }

  function requestGitWorkerRefresh(project, { reason = 'stale', observedEvents = [], force = false } = {}) {
    if (!_gitWorker.enabled || _gitWorker.stopping || isGitEnrichmentDisabled() || !project) return false;
    const normalized = normalizeProjectPath(String(project));
    const normalizedProject = resolveRepoIdentity(normalized)?.repoRoot || normalized;
    _gitWorker.requests++;
    const state = gitWorkerState(normalizedProject);
    const hasUnseenBranches = addObservedGitBranches(state, observedEvents);
    if (state.running || state.queued) {
      _gitWorker.coalesced++;
      if (state.running && (hasUnseenBranches || force)) state.rerunRequested = true;
      return true;
    }
    if (state.nextRetryAt > Date.now()) {
      _gitWorker.coalesced++;
      return true;
    }
    // Clamped so a clock moved backwards never parks a repository.
    const rescanDelay = Math.min(GIT_WORKER_MIN_RESCAN_MS, state.lastRescanAt + GIT_WORKER_MIN_RESCAN_MS - Date.now());
    if (state.lastRescanAt && rescanDelay > 0) {
      _gitWorker.coalesced++;
      if (!state.rescanTimer) _gitWorker.deferredRescans++;
      scheduleTrailingRescan(normalizedProject, state, rescanDelay);
      return true;
    }
    if (_gitWorker.queue.length >= GIT_WORKER_MAX_QUEUE_DEPTH) {
      _gitWorker.sheds++;
      state.observedBranches.clear();
      return false;
    }

    state.queued = true;
    state.lastRequestedAt = Date.now();
    state.lastReason = reason;
    _gitWorker.queue.push({
      project: normalizedProject,
      generation: state.generation,
      reason,
      requestedAt: state.lastRequestedAt,
    });
    _gitWorker.maxQueueDepthObserved = Math.max(_gitWorker.maxQueueDepthObserved, _gitWorker.queue.length);
    drainGitWorkerQueue();
    return true;
  }

  function configureGitEnrichmentWorker({ enabled = true, onDataReady = null } = {}) {
    _gitWorker.enabled = Boolean(enabled);
    _gitWorker.stopping = !_gitWorker.enabled;
    _gitWorker.onDataReady = typeof onDataReady === 'function' ? onDataReady : null;
    if (_gitWorker.enabled) drainGitWorkerQueue();
    return getGitWorkerPerfStats();
  }

  function shutdownGitEnrichmentWorker() {
    _gitWorker.stopping = true;
    _gitWorker.enabled = false;
    _gitWorker.onDataReady = null;
    _gitWorker.droppedOnShutdown += _gitWorker.queue.length;
    _gitWorker.queue.length = 0;
    for (const state of _gitWorker.states.values()) {
      if (state.retryTimer) clearTimeout(state.retryTimer);
      state.retryTimer = null;
      state.nextRetryAt = 0;
      if (state.rescanTimer) clearTimeout(state.rescanTimer);
      state.rescanTimer = null;
      state.queued = false;
      state.rerunRequested = false;
    }
    for (const child of _gitWorker.activeChildren) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }

  function getGitWorkerPerfStats() {
    const now = Date.now();
    let staleProjects = 0;
    let maxStaleAgeMs = 0;
    for (const state of _repoScans.values()) {
      if (!state.snapshot) continue;
      const age = Math.max(0, now - Number(state.snapshot.at || now));
      if (age >= GIT_STATUS_CACHE_TTL_MS) staleProjects++;
      maxStaleAgeMs = Math.max(maxStaleAgeMs, age);
    }
    return {
      enabled: _gitWorker.enabled,
      stopping: _gitWorker.stopping,
      maxConcurrency: GIT_WORKER_MAX_CONCURRENCY,
      maxQueueDepth: GIT_WORKER_MAX_QUEUE_DEPTH,
      timeoutMs: GIT_WORKER_TIMEOUT_MS,
      retryBaseMs: GIT_WORKER_RETRY_BASE_MS,
      retryMaxMs: GIT_WORKER_RETRY_MAX_MS,
      minRescanMs: GIT_WORKER_MIN_RESCAN_MS,
      activeJobs: _gitWorker.activeJobs,
      activeSubprocesses: _gitWorker.activeChildren.size,
      queueDepth: _gitWorker.queue.length,
      stateCount: _gitWorker.states.size,
      requests: _gitWorker.requests,
      refreshes: _gitWorker.refreshes,
      refreshTimeMs: _gitWorker.refreshTimeMs,
      failures: _gitWorker.failures,
      retries: _gitWorker.retries,
      shedCount: _gitWorker.sheds,
      coalescedRequests: _gitWorker.coalesced,
      deferredRescans: _gitWorker.deferredRescans,
      staleCompletions: _gitWorker.staleCompletions,
      droppedOnShutdown: _gitWorker.droppedOnShutdown,
      callbackErrors: _gitWorker.callbackErrors,
      maxQueueDepthObserved: _gitWorker.maxQueueDepthObserved,
      staleProjects,
      maxStaleAgeMs,
      lastError: _gitWorker.lastError,
      lastErrorAt: _gitWorker.lastErrorAt,
      lastRefreshAt: _gitWorker.lastRefreshAt,
      lastRefreshProject: _gitWorker.lastRefreshProject,
      lastRefreshReason: _gitWorker.lastRefreshReason,
    };
  }

  function recordGitEnrichment(label, projectCount, fn) {
    const disabled = isGitEnrichmentDisabled();
    _perf.disabled = disabled;
    _perf.enrichmentCalls++;
    if (disabled) {
      const run = {
        label,
        disabled: true,
        projectCount: Number(projectCount) || 0,
        elapsed: 0,
        ts: Date.now(),
      };
      _perf.lastRun = run;
      _perf.recentRuns.push(run);
      while (_perf.recentRuns.length > 25) _perf.recentRuns.shift();
      return null;
    }

    const start = Date.now();
    const beforeCommands = _perf.gitCommandCount;
    const beforeErrors = _perf.gitCommandErrors;
    const beforeTimeouts = _perf.gitCommandTimeouts;
    try {
      return fn();
    } finally {
      const elapsed = Date.now() - start;
      _perf.enrichmentTimeMs += elapsed;
      _perf.projectsScanned += Number(projectCount) || 0;
      const run = {
        label,
        disabled: false,
        projectCount: Number(projectCount) || 0,
        elapsed,
        gitCommands: _perf.gitCommandCount - beforeCommands,
        errors: _perf.gitCommandErrors - beforeErrors,
        timeouts: _perf.gitCommandTimeouts - beforeTimeouts,
        ts: Date.now(),
      };
      _perf.lastRun = run;
      _perf.recentRuns.push(run);
      while (_perf.recentRuns.length > 25) _perf.recentRuns.shift();
    }
  }

  function getGitEnrichmentPerfStats() {
    const worker = getGitWorkerPerfStats();
    return {
      ..._perf,
      disabled: isGitEnrichmentDisabled(),
      worker,
      workerQueueDepth: worker.queueDepth,
      workerShedCount: worker.shedCount,
      workerActiveJobs: worker.activeJobs,
      repositoryScanCount: _repoScans.size,
      truncatedBranches: [..._repoScans.values()].reduce((sum, state) => sum + (state.truncatedBranches || 0), 0),
      unpushedEventCacheSize: [..._repoScans.values()].filter((state) => state.snapshot).length,
      repoIdentityCacheSize: _repoIdentityCache.size,
      frozenEventCount: _frozenGitEventFields.size,
      unpushedTransitionCacheSize: [..._repoScans.values()].reduce((total, state) => total + (state.lists?.size || 0), 0),
      trackingProjectCount: _gitTrackingLastSeen.size,
      trackingProjectLimit: GIT_TRACKING_MAX_PROJECTS,
    };
  }

  function eventBranch(event) {
    return normalizeLocalBranchName(String(event?.branch || event?.targetRef || '')
      .replace(/^refs\/remotes\/[^/]+\//, ''));
  }

  function shasMatch(left, right) {
    if (!left || !right) return false;
    if (left.length >= 7 && right.length >= 7) return left.startsWith(right) || right.startsWith(left);
    return left === right;
  }

  function normalizeCommitText(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function commitText(event) {
    return normalizeCommitText(
      event?.label || event?.subject || event?.message || commitSubjectFromCommand(event?.command)
    );
  }

  function eventTimesClose(left, right) {
    if (!left || !right) return false;
    return Math.abs(left - right) <= 120000;
  }

  function commitTextsEquivalent(left, right) {
    if (!left || !right) return false;
    if (left === right) return true;
    if (Math.min(left.length, right.length) < 18) return false;
    return left.startsWith(right) || right.startsWith(left);
  }

  function sameCommitEvent(left, right) {
    if (!left || !right || left.type !== 'commit' || right.type !== 'commit') return false;
    if (eventRepoKey(left) !== eventRepoKey(right)) return false;

    const leftSha = eventSha(left);
    const rightSha = eventSha(right);
    if (leftSha && rightSha) return shasMatch(leftSha, rightSha);

    const leftTime = eventTime(left);
    const rightTime = eventTime(right);
    const timesClose = eventTimesClose(leftTime, rightTime);
    if (left.commandHash && right.commandHash && left.commandHash === right.commandHash) {
      return !leftTime || !rightTime || timesClose;
    }

    return timesClose && commitTextsEquivalent(commitText(left), commitText(right));
  }

  function mergeCommitEvents(observed, inferred) {
    const merged = {
      ...inferred,
      ...observed,
    };
    const observedSha = eventSha(observed);
    const inferredSha = eventSha(inferred);
    // The scan knows the full sha; the observed `[branch abc1234]` line only
    // the short form.
    const sha = inferredSha.length > observedSha.length ? inferredSha : (observedSha || inferredSha);
    if (sha) {
      merged.sha = sha;
      // Keep the sha on later re-parses of the transcript, after the commit
      // has left the unpushed list.
      if (observed.id && sha !== observedSha && observed.observed !== false) freezeFields(observed.id, { sha });
    }
    if (!merged.label && inferred.label) merged.label = inferred.label;
    if (!merged.branch && inferred.branch) merged.branch = inferred.branch;
    if (!merged.targetRef && inferred.targetRef) merged.targetRef = inferred.targetRef;
    if (!merged.upstream && inferred.upstream) merged.upstream = inferred.upstream;
    if (!merged.comparisonRef && inferred.comparisonRef) merged.comparisonRef = inferred.comparisonRef;
    if (!merged.author && inferred.author) merged.author = inferred.author;
    if (!merged.coAuthors && inferred.coAuthors) merged.coAuthors = inferred.coAuthors;
    if (typeof merged.hasUpstream !== 'boolean' && typeof inferred.hasUpstream === 'boolean') {
      merged.hasUpstream = inferred.hasUpstream;
    }
    // Membership from a scan newer than the observation supersedes the
    // branch the observation recorded; incomplete scan evidence only adds.
    if (Array.isArray(inferred.branches) && inferred.scannedAt && inferred.scannedAt >= eventTime(observed)) {
      merged.scanSeq = inferred.scanSeq;
      merged.scannedAt = inferred.scannedAt;
      merged.branchesComplete = inferred.branchesComplete;
      const complete = inferred.branchesComplete !== false;
      merged.branches = complete
        ? inferred.branches.slice()
        : [...new Set([...inferred.branches, observed.branch].filter(Boolean))];
      if (complete && observed.branch && !merged.branches.includes(observed.branch)) {
        merged.branch = inferred.branch || merged.branches[0] || null;
      }
    }
    if (inferred.detached && inferred.scannedAt >= eventTime(observed)) {
      merged.branch = merged.targetRef = null;
      merged.detached = true;
    }
    if (observed.inferred !== true) merged.inferred = false;
    return merged;
  }

  // Index only the SHA lengths present in this merge. Full hashes can share
  // their first seven characters and must still have distinct lookup keys.
  // `shared` keeps the indexes of one event list for its other sessions.
  function commitIndex(events, observed, shared = new Map()) {
    const lengths = new Set();
    let needText = false;
    for (const event of observed) {
      if (event?.type !== 'commit') continue;
      const sha = eventSha(event);
      if (!sha) needText = true;
      else if (sha.length >= 7) lengths.add(sha.length);
    }
    const shape = `${needText}:${[...lengths].sort((left, right) => left - right).join(',')}`;
    let lookup = shared.get(shape);
    if (!lookup) shared.set(shape, lookup = buildCommitIndex(events, lengths, needText));
    const used = new Set();
    return (event, consume = false) => {
      const index = lookup(event, used);
      if (consume && index !== -1) used.add(index);
      return index;
    };
  }

  function buildCommitIndex(events, lengths, needText) {
    const repos = new Map();
    const inferredLengths = new Set();
    const keys = (event, lookup) => {
      const result = [];
      const sha = eventSha(event);
      if (sha) {
        result.push('sha:' + sha);
        if (sha.length >= 7) {
          for (const length of lookup ? inferredLengths : lengths) {
            if (length < sha.length) result.push((lookup ? 'sha:' : 'prefix:') + sha.slice(0, length));
          }
          if (lookup) result.push('prefix:' + sha);
          else inferredLengths.add(sha.length);
        }
        if (!lookup && !needText) return result;
      }
      // A text/hash comparison is legal only when at least one SHA is absent.
      const text = commitText(event).slice(0, 18);
      const groups = lookup && !sha ? ['unknown:', 'known:'] : [lookup || !sha ? 'unknown:' : 'known:'];
      for (const group of groups) {
        if (event.commandHash) result.push(group + 'hash:' + event.commandHash);
        if (text) result.push(group + 'text:' + text);
      }
      return result;
    };
    events.forEach((event, index) => {
      if (event?.type !== 'commit') return;
      const repo = eventRepoKey(event);
      if (!repos.has(repo)) repos.set(repo, new Map());
      const buckets = repos.get(repo);
      for (const key of keys(event, false)) {
        if (!buckets.has(key)) buckets.set(key, new Set());
        buckets.get(key).add(index);
      }
    });

    return (event, used) => {
      const buckets = repos.get(eventRepoKey(event));
      if (!buckets) return -1;
      const lookup = keys(event, true);
      // Each bucket is in input order. The earliest match across all buckets
      // wins, even if a later entry has a stronger match (e.g. an exact sha).
      let best = events.length;
      for (const key of lookup) {
        for (const index of buckets.get(key) || []) {
          if (index >= best) break;
          if (used.has(index)) continue;
          if (!sameCommitEvent(event, events[index])) continue;
          best = index;
          break;
        }
      }
      return best === events.length ? -1 : best;
    };
  }

  // Fold each inferred commit into the observed one it matches. `used` holds
  // the inferred events that are now part of an observed one.
  function mergeObservedCommits(observed, inferred, sharedIndexes) {
    const used = new Set();
    let findCommit;
    const events = observed.map((event) => {
      if (event?.type !== 'commit') return event;
      findCommit ??= commitIndex(inferred, observed, sharedIndexes);
      const index = findCommit(event, true);
      if (index === -1) return event;
      used.add(inferred[index]);
      return mergeCommitEvents(event, inferred[index]);
    });
    return { events, used };
  }

  function mergeUnpushedGitEvents(observedEvents, inferredEvents) {
    const observed = Array.isArray(observedEvents) ? observedEvents : [];
    const inferred = Array.isArray(inferredEvents) ? inferredEvents : [];
    if (!inferred.length) return dedupeGitEvents(observed);
    const { events, used } = mergeObservedCommits(observed, inferred);
    return dedupeGitEvents([...events, ...inferred.filter((event) => !used.has(event))]);
  }

  function runGit(project, args) {
    if (!project) return '';
    const start = Date.now();
    _perf.gitCommandCount++;
    try {
      return execFileSync('git', ['-C', project, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 750,
        maxBuffer: 4 * 1024 * 1024,
      }).trim();
    } catch (err) {
      _perf.gitCommandErrors++;
      if (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM' || /timed? out|timeout/i.test(err?.message || '')) {
        _perf.gitCommandTimeouts++;
      }
      throw err;
    } finally {
      _perf.gitCommandTimeMs += Date.now() - start;
    }
  }

  // ─── Repository scan (one per repoRoot) ─────────────────────────────
  //
  // One `for-each-ref` lists every local branch with its upstream and every
  // remote-tracking ref. A commit is unpushed while no remote-tracking ref
  // contains it; one `git log --source <branches> --not --remotes` lists those
  // commits for the checked-out and recently committed branches. The log is
  // skipped when no tip moved. Commits that leave the list either landed (a
  // remote-tracking ref contains the old tip: a push) or were rewritten
  // (reset, amend, rebase, deleted branch). Recent `update by push` entries in
  // the remote-tracking reflogs give real push times and survive a restart.

  const REF_LISTING_FORMAT = '%(refname)%00%(objectname)%00%(upstream:short)%00%(committerdate:unix)%00%(symref)';
  const UNPUSHED_LOG_FORMAT = '%H%x1f%ct%x1f%P%x1f%an%x1f%ae%x1f%s%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)%x1e';
  const OBSERVED_PUSH_MATCH_WINDOW_MS = 5 * 60 * 1000;
  // A sha-less observed commit made this long before the latest scan should
  // have been listed by it.
  const SHA_LESS_SCAN_GRACE_MS = 5000;
  const MAX_REFLOG_SEEN_ENTRIES = 2000;
  const MAX_CONTAINMENT_SHAS_PER_CHECK = 100;
  const MAX_CONTAINMENT_ENTRIES = 4000;

  // Repository events are shared by reference between every session of the
  // repository and across polls, so nothing downstream may edit them.
  function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
    return value;
  }

  function repoScanState(identity) {
    let state = _repoScans.get(identity.repoRoot);
    if (!state) {
      state = {
        repoRoot: identity.repoRoot,
        identity,
        snapshot: null,
        signature: undefined,
        forceRescan: false,
        lists: null,
        commits: null,
        logKey: null,
        scannedAt: 0,
        confirmedScan: null,
        hasRemotes: false,
        recent: new Map(),
        reflogSeen: new Set(),
        containment: new Map(),
        pendingShas: new Set(),
        observedBranches: new Set(),
        seenBranches: new Set(),
        observedTimes: [],
        publishedFingerprint: null,
        evidenceWithheld: false,
        group: null,
        inferredEvents: new Map(),
      };
      _repoScans.set(identity.repoRoot, state);
    }
    state.identity = identity;
    return state;
  }

  function parseRefListing(output) {
    const heads = new Map();
    const remotes = new Map();
    let defaultRemote = null;
    for (const line of String(output || '').split('\n')) {
      const [refname, objectname, upstream, date, symref] = line.split('\0');
      if (!refname || !objectname) continue;
      if (refname === 'refs/remotes/origin/HEAD' && symref?.startsWith('refs/remotes/')) {
        defaultRemote = symref.slice('refs/remotes/'.length);
      }
      if (refname.startsWith('refs/heads/')) {
        heads.set(refname.slice('refs/heads/'.length), {
          tip: objectname,
          upstream: upstream || '',
          date: (Number(date) || 0) * 1000,
        });
      } else if (refname.startsWith('refs/remotes/') && !symref && !refname.endsWith('/HEAD')) {
        remotes.set(refname.slice('refs/remotes/'.length), objectname);
      }
    }
    if (!remotes.has(defaultRemote)) defaultRemote = ['origin/main', 'origin/master'].find((ref) => remotes.has(ref)) || null;
    return { heads, remotes, defaultRemote };
  }

  // Every listed commit's named branches. The listing is closed under
  // ancestry (an ancestor outside it is on a remote, and so are its own
  // ancestors), so a branch's unpushed commits are exactly those reachable from
  // its tip inside the listing. Branches keep scan order: checked-out first.
  // Commits on no named branch came from a detached HEAD.
  function assignBranchMembership(commits, branchTips, branchSets = null) {
    const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
    for (const commit of commits) commit.branches = [];
    for (const [name, tip] of branchTips) {
      const stack = bySha.has(tip) ? [tip] : [];
      const seen = new Set();
      while (stack.length) {
        const sha = stack.pop();
        if (seen.has(sha)) continue;
        seen.add(sha);
        const commit = bySha.get(sha);
        commit.branches.push(name);
        for (const parent of commit.parents) if (bySha.has(parent) && !seen.has(parent)) stack.push(parent);
      }
    }
    if (branchSets) {
      const order = branchTips.map(([name]) => name);
      for (const commit of commits) {
        const names = new Set(commit.branches);
        for (const [name, set] of branchSets) if (set.has(commit.sha)) names.add(name);
        commit.branches = order.filter((name) => names.has(name));
      }
    }
    for (const commit of commits) {
      commit.branch = commit.branches[0] || '';
      commit.detached = commit.branches.length === 0;
    }
  }

  function parseUnpushedLog(output) {
    const commits = [];
    for (const record of String(output || '').split('\x1e')) {
      const [sha, seconds, parents, author, email, subject, trailers] = record.replace(/^\s+/, '').split('\x1f');
      if (!/^[0-9a-f]{40,64}$/.test(sha || '')) continue;
      const ts = Number(seconds) * 1000;
      commits.push({
        sha,
        ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
        parents: String(parents || '').split(' ').filter(Boolean),
        author: author ? { name: author, ...(email ? { email } : {}) } : null,
        subject: subject || '',
        coAuthors: String(trailers || '')
          .split('\x1d')
          .map((value) => value.replace(/<[^>]*>/, '').trim())
          .filter(Boolean),
      });
    }
    return commits.reverse();
  }

  function remoteReflogFile(commonDir, remoteRef) {
    return path.join(commonDir, 'logs', 'refs', 'remotes', ...String(remoteRef).split('/'));
  }

  function remoteReflogEntries(commonDir, remoteRef, since) {
    const file = remoteReflogFile(commonDir, remoteRef);
    try {
      if (fs.statSync(file).mtimeMs < since) return [];
    } catch {
      return [];
    }
    const entries = [];
    for (const line of readTail(file, 16 * 1024).split('\n')) {
      const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) .*? (\d{9,}) [+-]\d{4}\t(.*)$/.exec(line);
      if (!match) continue;
      const ts = Number(match[3]) * 1000;
      if (ts < since) continue;
      entries.push({ old: match[1], next: match[2], ts, push: /^update by push/.test(match[4]) });
    }
    return entries;
  }

  function scannedCommitEvent(state, commit, meta) {
    const repoRoot = state.repoRoot;
    const id = `git-unpushed-${stableHash(`${repoRoot}:${commit.sha}`)}`;
    // The first named branch seen stays the label while the
    // commit is still on it. A branch-less observation is never frozen, so a
    // detached commit later put on a branch gains its name.
    const frozen = frozenFields(id);
    const branch = frozen?.branch && commit.branches.includes(frozen.branch)
      ? frozen.branch
      : commit.branch;
    if (branch && branch !== frozen?.branch) freezeFields(id, { branch });
    const head = meta.heads.get(branch);
    const sameName = meta.remotes.has(`origin/${branch}`) ? `origin/${branch}` : null;
    const upstream = head?.upstream || sameName;
    const worktree = meta.worktreeByBranch.get(branch);
    const event = {
      id,
      type: 'commit',
      command: `git commit ${commit.sha.slice(0, 10)} (${commit.subject || 'unpushed commit'})`,
      project: repoRoot,
      repoRoot,
      provider: 'git',
      sessionId: `git-repo-${stableHash(repoRoot)}`,
      sourceId: 'git-upstream-status',
      source: 'git-upstream-status',
      confidence: 0.72,
      ts: commit.ts,
      commandHash: stableHash(id),
      dryRun: false,
      success: true,
      exitCode: 0,
      completedAt: commit.ts,
      sha: commit.sha,
      label: commit.subject || commit.sha.slice(0, 10),
      inferred: true,
      observed: false,
      branch: branch || null,
      targetRef: branch || upstream || null,
      upstream: upstream || null,
      comparisonRef: upstream || (meta.hasRemotes ? 'remotes' : meta.defaultLocal),
      hasUpstream: Boolean(upstream),
      attribution: 'scanned',
      // Scan recency, independent of the commit time.
      scanSeq: meta.scanSeq,
      scannedAt: meta.scannedAt,
      branchesComplete: commit.branchesComplete !== false,
    };
    if (commit.branches.length) event.branches = commit.branches.slice();
    if (!branch && commit.detached) event.detached = true;
    if (worktree) {
      event.checkout = worktree.path;
      event.worktree = { name: path.basename(worktree.path), path: worktree.path, isMain: worktree.path === repoRoot };
    }
    if (commit.author) event.author = { ...commit.author };
    if (commit.coAuthors.length) event.coAuthors = commit.coAuthors;
    return deepFreeze(scrubEventStrings(event));
  }

  function transitionPushEvent(state, { branch, targetRef, shas, tip, ts }) {
    const repoRoot = state.repoRoot;
    const id = `git-push-transition-${stableHash([repoRoot, branch || 'HEAD', targetRef || 'upstream', tip].join('|'))}`;
    const dst = String(targetRef || '').replace(/^[^/]+\//, '') || branch || '';
    return {
      id,
      type: 'push',
      command: `git push (${targetRef || 'upstream'} now contains ${branch || 'HEAD'})`,
      project: repoRoot,
      repoRoot,
      provider: 'git',
      sessionId: `git-repo-${stableHash(repoRoot)}`,
      sourceId: 'git-upstream-transition',
      source: 'git-upstream-transition',
      confidence: 0.82,
      ts,
      commandHash: stableHash(id),
      dryRun: false,
      success: true,
      exitCode: 0,
      completedAt: ts,
      status: 'success',
      targetRef: targetRef || null,
      branch: branch || null,
      label: targetRef ? `Pushed to ${targetRef}` : 'Pushed',
      inferred: true,
      observed: false,
      synthetic: 'transition',
      refs: [{ src: branch || '', dst, status: 'ok', sha: tip }],
      landedShas: shas.slice(-GIT_LANDED_SHAS_MAX),
    };
  }

  function rewrittenEvent(state, branch, previousList, appeared, now, stamp) {
    const repoRoot = state.repoRoot;
    const oldShas = previousList.map((previous) => previous.sha);
    const used = new Set();
    const replacements = [];
    const bySubject = new Map();
    for (const event of appeared) {
      const text = normalizeCommitText(event.label);
      if (!bySubject.has(text)) bySubject.set(text, []);
      bySubject.get(text).push(event);
    }
    for (const matches of bySubject.values()) matches.reverse();
    for (const previous of previousList) {
      const text = normalizeCommitText(previous.label);
      const matches = text && bySubject.get(text);
      while (matches?.length && used.has(matches.at(-1).sha)) matches.pop();
      const match = matches && matches.pop();
      if (!match) continue;
      used.add(match.sha);
      replacements.push({ oldSha: previous.sha, newSha: match.sha });
    }
    const id = `git-rewritten-${stableHash([repoRoot, branch || 'HEAD', ...oldShas].join('|'))}`;
    const event = {
      id,
      type: 'rewritten',
      command: `git history rewritten (${oldShas.length} commit${oldShas.length === 1 ? '' : 's'} left ${branch || 'HEAD'})`,
      project: repoRoot,
      repoRoot,
      provider: 'git',
      sessionId: `git-repo-${stableHash(repoRoot)}`,
      sourceId: 'git-upstream-status',
      source: 'git-upstream-status',
      confidence: 0.8,
      ts: now,
      completedAt: now,
      commandHash: stableHash(id),
      dryRun: false,
      inferred: true,
      observed: false,
      branch: branch || null,
      oldShas: oldShas.slice(-GIT_LANDED_SHAS_MAX),
      scanSeq: stamp.scanSeq || 0,
      scannedAt: stamp.scannedAt || 0,
      branchesComplete: true,
    };
    if (replacements.length) event.replacements = replacements;
    return event;
  }

  function recentLandedShas(state) {
    const landed = new Set();
    for (const event of state.recent.values()) {
      for (const sha of event.landedShas || []) landed.add(sha);
    }
    return landed;
  }

  function expireRecentRepositoryEvents(state, now = Date.now()) {
    const cutoff = now - RECENT_REPOSITORY_PUSH_TTL_MS;
    for (const [id, event] of state.recent) {
      const ts = Number(event?.completedAt || event?.ts || 0);
      if (!Number.isFinite(ts) || ts < cutoff) state.recent.delete(id);
    }
  }

  // `git diff --raw -z` / `git log --raw -z` entries: `:<old mode> <new mode>
  // <old sha> <new sha> <status>` then the path, each NUL-terminated; a log
  // commit header (`%x01%H`) starts each commit.
  function parseRawEntries(output) {
    const entries = [];
    const tokens = String(output || '').split('\0');
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index].replace(/^\n+/, '');
      if (token.startsWith('\x01')) {
        entries.push({ commit: token.slice(1) });
      } else if (token.startsWith(':')) {
        const [, mode, , sha] = token.slice(1).split(' ');
        entries.push({ path: tokens[++index], blob: `${mode} ${sha}` });
      }
    }
    return entries;
  }

  // How much of `branch` already landed on `base` under other shas, or null
  // when git could not tell. Squashed: at some commit on `base`'s first-parent
  // line since the merge base (its tip included), every file the branch
  // changed read exactly as on the branch tip, so later edits on `base` to
  // those files do not hide a squash merge. Otherwise the commits whose patch
  // `base` carries. Read-only: three calls at most.
  function* branchLandingSteps(base, branch) {
    const changed = yield { args: ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', `${base}...${branch}`, '--'], optional: true };
    if (changed === null) return null;
    const target = new Map(parseRawEntries(changed).filter((entry) => entry.path).map((entry) => [entry.path, entry.blob]));
    if (target.size && target.size <= MAX_SQUASH_CHECK_PATHS) {
      const history = yield {
        args: [
          '--literal-pathspecs', 'log', '--first-parent', '--diff-merges=first-parent', '--reverse',
          '--raw', '-z', '--no-abbrev', '--no-renames', '--format=%x01%H', `${branch}..${base}`, '--', ...target.keys(),
        ],
        optional: true,
      };
      if (history === null) return null;
      // At the merge base every changed file differs from the tip; replay
      // `base`'s changes to those files, checking each commit's state.
      const differing = new Set(target.keys());
      for (const entry of [...parseRawEntries(history), { commit: '' }]) {
        if (entry.commit !== undefined) {
          if (!differing.size) return { squashed: true, shas: [] };
          continue;
        }
        if (!target.has(entry.path)) continue;
        if (entry.blob === target.get(entry.path)) differing.delete(entry.path);
        else differing.add(entry.path);
      }
    }
    const marked = yield { args: ['rev-list', '--cherry-mark', '--right-only', '--no-merges', `${base}...${branch}`, '--'], optional: true };
    if (marked === null) return null;
    return {
      squashed: false,
      shas: marked.split('\n').filter((line) => line.startsWith('=')).map((line) => line.slice(1)),
    };
  }

  // Yields git argument lists and receives each command's stdout (null when it
  // failed); shared by the synchronous path and the background worker.
  function* scanRepositorySteps(state, { observedBranches = new Set(), now = Date.now() } = {}) {
    const identity = state.identity;
    const listing = yield ['for-each-ref', `--format=${REF_LISTING_FORMAT}`, 'refs/heads', 'refs/remotes'];
    if (listing === null) return { ok: false };
    const { heads, remotes, defaultRemote } = parseRefListing(listing);
    const worktrees = repoWorktreeHeads(identity);
    const worktreeByBranch = new Map(worktrees.filter((worktree) => worktree.branch).map((worktree) => [worktree.branch, worktree]));
    const hasRemotes = remotes.size > 0;
    const defaultLocal = hasRemotes ? null : (heads.has('main') ? 'main' : (heads.has('master') ? 'master' : null));
    const remoteTips = new Set(remotes.values());
    const eligible = (name) => {
      const head = heads.get(name);
      if (!head) return false;
      if (!hasRemotes) return Boolean(defaultLocal) && name !== defaultLocal;
      if (remoteTips.has(head.tip)) return false;
      return true;
    };
    const recentBranches = [...heads.entries()]
      .filter(([, head]) => now - head.date <= REPOSITORY_UNPUSHED_EVENT_TTL_MS)
      .sort((left, right) => right[1].date - left[1].date)
      .map(([name]) => name);
    const ordered = [...new Set([
      ...worktrees.map((worktree) => worktree.branch).filter(Boolean),
      ...[...observedBranches].filter(Boolean),
      ...recentBranches,
    ])];
    let eligibleSet = new Set(ordered.filter(eligible));
    const landed = [];
    if (eligibleSet.size > MAX_SCANNED_BRANCHES) {
      // A branch holds unpushed commits exactly when its tip is one of them.
      const names = [...eligibleSet];
      const tips = names.map((name) => heads.get(name).tip);
      const tipKey = stableHash(JSON.stringify([tips, hasRemotes ? [...remotes.values()] : heads.get(defaultLocal)?.tip]));
      if (tipKey !== state.tipKey) {
        const output = yield ['rev-list', ...tips, ...(hasRemotes ? ['--not', '--remotes'] : [`^refs/heads/${defaultLocal}`]), '--'];
        if (output === null) return { ok: false };
        const unpushedShas = new Set(output.split('\n'));
        state.unpushedTips = new Set(tips.filter((tip) => unpushedShas.has(tip)));
        state.tipKey = tipKey;
      }
      landed.push(...names.filter((name) => !state.unpushedTips.has(heads.get(name).tip)));
      eligibleSet = new Set(names.filter((name) => state.unpushedTips.has(heads.get(name).tip)));
    }
    state.truncatedBranches = Math.max(0, eligibleSet.size - MAX_SCANNED_BRANCHES);
    const candidates = [...eligibleSet].slice(0, MAX_SCANNED_BRANCHES);
    const candidateSet = new Set(candidates);
    // Detached checkouts carry cargo on no branch; their HEAD is a scan root.
    const detachedTips = hasRemotes
      ? [...new Set(worktrees.filter((worktree) => worktree.detached && worktree.sha && !remoteTips.has(worktree.sha))
        .map((worktree) => worktree.sha))]
      : [];

    const logKey = stableHash(JSON.stringify([
      candidates.map((name) => [name, heads.get(name).tip]),
      detachedTips,
      hasRemotes ? [...remotes.entries()].sort() : [defaultLocal, heads.get(defaultLocal)?.tip],
    ]));
    let commits = state.commits;
    const maxCount = Math.min(MAX_UNPUSHED_COMMITS_PER_SCAN, MAX_UNPUSHED_COMMITS_PER_BRANCH * (candidates.length + detachedTips.length));
    if (logKey !== state.logKey || !commits) {
      if (!candidates.length && !detachedTips.length) {
        commits = [];
      } else {
        const output = yield [
          '-c',
          'log.showSignature=false',
          'log',
          `--max-count=${maxCount}`,
          `--format=${UNPUSHED_LOG_FORMAT}`,
          ...candidates.map((name) => `refs/heads/${name}`),
          ...detachedTips,
          ...(hasRemotes ? ['--not', '--remotes'] : [`^refs/heads/${defaultLocal}`]),
          '--',
        ];
        if (output === null) return { ok: false };
        commits = parseUnpushedLog(output);
      }
      // The listing is kept as soon as it is read: a later step that times out
      // repeats only itself on the next scan, never the log.
      state.scanSaturated = maxCount > 0 && commits.length >= maxCount;
      state.commits = commits;
      state.logKey = logKey;
      state.landingKey = null;
      state.membershipKey = null;
    }
    if (state.landingKey !== logKey) {
      // Work can land on the default branch under other shas, so the branch's
      // own shas never reach a remote: a squash merge lands the whole branch,
      // a rebase merge or a cherry-pick the commits whose patch it carries.
      // Settled once per (branch tip, default tip).
      const equivalentShas = new Set();
      const squashedBranches = new Set();
      let landingComplete = true;
      const defaultTip = defaultRemote ? remotes.get(defaultRemote) : null;
      const equivalence = new Map();
      if (defaultTip) {
        const tips = new Set(commits.map((commit) => commit.sha));
        for (const name of candidates.filter((name) => tips.has(heads.get(name).tip))) {
          const key = `${heads.get(name).tip}:${defaultTip}`;
          const entry = state.equivalence?.get(key) || (yield* branchLandingSteps(`refs/remotes/${defaultRemote}`, `refs/heads/${name}`));
          if (!entry) {
            landingComplete = false;
            continue;
          }
          equivalence.set(key, entry);
          if (entry.squashed) squashedBranches.add(name);
          for (const sha of entry.shas) equivalentShas.add(sha);
        }
      }
      state.equivalentShas = equivalentShas;
      state.squashedBranches = squashedBranches;
      state.equivalence = equivalence;
      // A failed optional probe leaves the listing usable, but is retried on
      // the next scan even when no refs have moved.
      state.landingKey = landingComplete ? logKey : null;
    }
    if (state.membershipKey !== logKey) {
      // A saturated listing may omit a connecting parent, so the parent walk
      // can miss membership: each branch's own unpushed list settles it. Only
      // when the log is re-read, and at most one call per scanned branch.
      state.branchSets = null;
      if (state.scanSaturated && candidates.length > 1) {
        state.branchSets = new Map();
        for (const name of candidates) {
          const listed = yield {
            args: [
              'rev-list',
              `--max-count=${MAX_UNPUSHED_COMMITS_PER_SCAN}`,
              `refs/heads/${name}`,
              ...(hasRemotes ? ['--not', '--remotes'] : [`^refs/heads/${defaultLocal}`]),
              '--',
            ],
            optional: true,
          };
          if (listed !== null) state.branchSets.set(name, new Set(listed.split('\n').filter(Boolean)));
        }
      }
      // Membership a capped or failed per-branch list cannot settle is
      // ambiguous: settle a bounded number of shas with `for-each-ref
      // --contains`; the rest stay incomplete and never lose a branch.
      state.membershipOverrides = new Map();
      state.membershipIncomplete = new Set();
      if (state.scanSaturated) {
        assignBranchMembership(commits, candidates.map((name) => [name, heads.get(name).tip]), state.branchSets);
        const uncertain = state.branchSets
          ? candidates.filter((name) => !state.branchSets.has(name) || state.branchSets.get(name).size >= MAX_UNPUSHED_COMMITS_PER_SCAN)
          : candidates;
        const ambiguous = commits.filter((commit) => uncertain.some((name) => !commit.branches.includes(name)));
        for (const commit of ambiguous.slice(0, MAX_MEMBERSHIP_RESOLUTIONS)) {
          const output = yield { args: ['for-each-ref', `--contains=${commit.sha}`, '--format=%(refname:short)', 'refs/heads/'], optional: true };
          if (output === null) continue;
          const containing = new Set(output.split('\n').map((line) => line.trim()).filter(Boolean));
          state.membershipOverrides.set(commit.sha, candidates.filter((name) => containing.has(name)));
        }
        for (const commit of ambiguous) {
          if (!state.membershipOverrides.has(commit.sha)) state.membershipIncomplete.add(commit.sha);
        }
      }
      state.membershipKey = logKey;
    }
    assignBranchMembership(commits, candidates.map((name) => [name, heads.get(name).tip]), state.branchSets);
    for (const commit of commits) {
      commit.branchesComplete = true;
      const override = state.membershipOverrides?.get(commit.sha);
      if (override) {
        commit.branches = override;
      } else if (state.membershipIncomplete?.has(commit.sha)) {
        // Incomplete evidence may add a branch, never remove one.
        const previous = state.lastMembership?.get(commit.sha) || [];
        commit.branches = [...new Set([...commit.branches, ...previous.filter((name) => heads.has(name))])];
        commit.branchesComplete = false;
      }
      commit.branch = commit.branches[0] || '';
      commit.detached = commit.branches.length === 0 && commit.branchesComplete;
      if (commit.branches.some((name) => state.squashedBranches?.has(name))) state.equivalentShas?.add(commit.sha);
    }
    // Wall-clock based so a restarted server always outranks the previous
    // lifetime's sequence (unless the clock moves backwards).
    const scanStamp = { scanSeq: Math.max((state.scanSeq || 0) + 1, Date.now()), scannedAt: now };

    const meta = { heads, remotes, hasRemotes, defaultLocal, worktreeByBranch, ...scanStamp };
    const unpushed = commits
      .filter((commit) => !state.equivalentShas?.has(commit.sha))
      .map((commit) => scannedCommitEvent(state, commit, meta));
    const current = new Map(unpushed.map((event) => [event.sha, event]));
    const landedNow = new Set();
    expireRecentRepositoryEvents(state, now);

    if (state.lists) {
      const vanishedByBranch = new Map();
      for (const [sha, previous] of state.lists) {
        if (current.has(sha)) continue;
        // Still listable but outside this scan's branch window: not a change.
        if (eligibleSet.has(previous.branch) && !candidateSet.has(previous.branch)) continue;
        if (!vanishedByBranch.has(previous.branch)) vanishedByBranch.set(previous.branch, []);
        vanishedByBranch.get(previous.branch).push(previous);
      }
      const appeared = unpushed.filter((event) => !state.lists.has(event.sha));
      // Each vanished commit is classified on its own: a remote contains it
      // (landed) or not (rewritten), so one batch can be partly both.
      // A commit that only left a bounded listing (the scan window moved past
      // it) is still on a branch: neither landed nor rewritten.
      const vanished = [...vanishedByBranch.values()].flat().map((previous) => previous.sha);
      const reach = vanished.length
        ? yield* reachabilitySteps(vanished, { hasRemotes, orphans: true })
        : new Map();
      for (const [branch, previousList] of vanishedByBranch) {
        if (!reach) continue;
        const landed = previousList.filter((previous) => reach.get(previous.sha)?.contained || state.equivalentShas?.has(previous.sha));
        const rewritten = previousList.filter((previous) => {
          const entry = reach.get(previous.sha);
          return entry && !entry.contained && (entry.orphaned || entry.missing);
        });
        if (landed.length) {
          const tip = landed[landed.length - 1];
          const output = yield { args: ['for-each-ref', `--contains=${tip.sha}`, '--format=%(refname)', 'refs/remotes/'], optional: true };
          const refs = String(output || '')
            .split('\n')
            .map((ref) => ref.trim())
            .filter((ref) => ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD'))
            .map((ref) => ref.slice('refs/remotes/'.length));
          const upstream = heads.get(branch)?.upstream;
          const targetRef = [upstream, `origin/${branch}`].find((ref) => ref && refs.includes(ref)) || refs[0] || upstream || defaultRemote;
          const moved = targetRef ? remoteReflogEntries(identity.commonDir, targetRef, state.scannedAt - 60_000).at(-1) : null;
          const event = transitionPushEvent(state, {
            branch,
            targetRef,
            shas: landed.map((previous) => previous.sha),
            tip: tip.sha,
            ts: moved && moved.ts <= now ? moved.ts : now,
          });
          state.recent.set(event.id, deepFreeze(event));
          for (const previous of landed) landedNow.add(previous.sha);
        }
        if (rewritten.length) {
          const event = rewrittenEvent(state, branch, rewritten, appeared.filter((candidate) => candidate.branch === branch), now, scanStamp);
          state.recent.set(event.id, deepFreeze(event));
        }
      }
    }

    // Remote-tracking reflogs replay recent pushes on the first scan after a
    // (re)start, when no earlier list can show what left. Later pushes are
    // seen as list transitions, and observed commits pushed between two scans
    // depart through verified containment.
    if (hasRemotes && !state.lists) {
      const since = now - RECENT_REPOSITORY_PUSH_TTL_MS;
      const alreadyLanded = recentLandedShas(state);
      for (const remoteRef of remotes.keys()) {
        for (const entry of remoteReflogEntries(identity.commonDir, remoteRef, since)) {
          if (!entry.push) continue;
          const key = `${remoteRef}:${entry.next}`;
          if (state.reflogSeen.has(key)) continue;
          state.reflogSeen.add(key);
          if (landedNow.has(entry.next) || alreadyLanded.has(entry.next)) continue;
          // A branch's first push (`000…0 → tip`) published what no other
          // remote-tracking ref already had.
          const output = yield {
            args: /^0+$/.test(entry.old)
              ? ['rev-list', `--max-count=${GIT_LANDED_SHAS_MAX}`, entry.next, '--not', `--exclude=${remoteRef}`, '--remotes']
              : ['rev-list', `--max-count=${GIT_LANDED_SHAS_MAX}`, `${entry.old}..${entry.next}`],
            optional: true,
          };
          const shas = String(output || '').split('\n')
            .filter((sha) => /^[0-9a-f]{40,64}$/.test(sha) && !alreadyLanded.has(sha))
            .reverse();
          if (!shas.length) continue;
          const localBranch = [...heads.entries()].find(([, head]) => head.upstream === remoteRef)?.[0]
            || remoteRef.replace(/^[^/]+\//, '');
          const event = transitionPushEvent(state, { branch: localBranch, targetRef: remoteRef, shas, tip: entry.next, ts: entry.ts });
          state.recent.set(event.id, deepFreeze(event));
          for (const sha of shas) alreadyLanded.add(sha);
        }
      }
      while (state.reflogSeen.size > MAX_REFLOG_SEEN_ENTRIES) {
        state.reflogSeen.delete(state.reflogSeen.values().next().value);
      }
    }

    // A remote rewind can put cargo back on the quay, even on our first
    // scan when a push was reconstructed from an older reflog entry.
    for (const [id, event] of state.recent) {
      if (event.type !== 'push' || !event.landedShas.some(sha => current.has(sha))) continue;
      const landedShas = event.landedShas.filter(sha => !current.has(sha));
      if (!landedShas.length) state.recent.delete(id);
      else state.recent.set(id, deepFreeze({ ...event, landedShas, refs: event.refs.map(ref => ({ ...ref, sha: landedShas.at(-1) })) }));
    }

    state.lists = new Map(unpushed.map((event) => [event.sha, { sha: event.sha, branch: event.branch, label: event.label }]));
    state.lastMembership = new Map(unpushed.map((event) => [event.sha, event.branches || []]));
    state.scanSeq = scanStamp.scanSeq;
    // Branches whose unpushed commits this scan knows completely: the scanned
    // ones, and those a remote already contains (nothing unpushed).
    state.scannedBranches = new Set([...candidateSet, ...landed, ...[...heads.keys()].filter((name) => !eligible(name))]);
    state.headNames = new Set(heads.keys());
    state.scannedAt = now;
    state.hasRemotes = hasRemotes;
    return { ok: true, unpushed };
  }

  // Containment of observed commit shas the scan does not list: one call to
  // keep the shas that exist, one to find which of them no remote contains.
  // Reachability of a set of shas, in at most three calls: which exist, which
  // no remote-tracking ref contains, and (optionally) which no ref, HEAD or
  // worktree reaches at all (amended or reset away). Containment is concluded
  // only from a complete listing: a capped listing proves nothing.
  const REACHABILITY_LIST_CAP = 5000;

  function* reachabilitySteps(shas, { hasRemotes, orphans = false }) {
    const result = new Map();
    const pending = [...new Set(shas)].filter(Boolean);
    if (!pending.length) return result;
    const existing = yield { args: ['rev-list', '--ignore-missing', '--no-walk=unsorted', ...pending], optional: true };
    if (existing === null) return null;
    const full = existing.split('\n').filter((sha) => /^[0-9a-f]{40,64}$/.test(sha));
    const listed = (output) => {
      const lines = String(output).split('\n').filter(Boolean);
      return { set: new Set(lines), complete: lines.length < REACHABILITY_LIST_CAP };
    };
    let uncontained = null;
    if (hasRemotes && full.length) {
      const output = yield { args: ['rev-list', '--ignore-missing', `--max-count=${REACHABILITY_LIST_CAP}`, ...full, '--not', '--remotes'], optional: true };
      if (output !== null) uncontained = listed(output);
    }
    let orphaned = null;
    if (orphans && full.length) {
      const output = yield { args: ['rev-list', '--ignore-missing', `--max-count=${REACHABILITY_LIST_CAP}`, ...full, '--not', '--all'], optional: true };
      if (output !== null) orphaned = listed(output);
    }
    const byPrefix = new Map();
    const lengths = new Set(pending.map(sha => sha.length));
    for (const candidate of full) {
      for (const length of lengths) {
        const prefix = candidate.slice(0, length);
        if (!byPrefix.has(prefix)) byPrefix.set(prefix, candidate);
      }
    }
    for (const sha of pending) {
      const match = byPrefix.get(sha) || null;
      result.set(sha, {
        full: match,
        // The repository has no such object: the observation was a ghost
        // (another repository's output, or a commit that never existed here).
        missing: !match,
        contained: Boolean(match && uncontained?.complete && !uncontained.set.has(match)),
        orphaned: Boolean(match && orphaned?.set.has(match)),
      });
    }
    return result;
  }

  // Observed commit shas the scan does not list. A failed check records "not
  // contained" so a broken repository is not re-asked every poll; a ref change
  // clears those entries.
  function* containmentSteps(state, shas, now = Date.now()) {
    const pending = [...new Set(shas)].filter(Boolean).slice(0, MAX_CONTAINMENT_SHAS_PER_CHECK);
    if (!pending.length) return;
    const reach = yield* reachabilitySteps(pending, { hasRemotes: state.hasRemotes, orphans: true });
    for (const sha of pending) {
      const entry = reach?.get(sha) || { full: null, missing: false, contained: false, orphaned: false };
      state.containment.delete(sha);
      state.containment.set(sha, { ...entry, at: now });
    }
    while (state.containment.size > MAX_CONTAINMENT_ENTRIES) {
      state.containment.delete(state.containment.keys().next().value);
    }
  }

  function runStepsSync(cwd, steps) {
    let step = steps.next();
    while (!step.done) {
      const args = Array.isArray(step.value) ? step.value : step.value.args;
      let output = null;
      try {
        output = runGit(cwd, args);
      } catch {
        output = null;
      }
      step = steps.next(output);
    }
    return step.value;
  }

  async function runStepsAsync(cwd, steps) {
    let step = steps.next();
    while (!step.done) {
      const isOptional = !Array.isArray(step.value) && Boolean(step.value?.optional);
      const args = Array.isArray(step.value) ? step.value : step.value.args;
      let output = null;
      try {
        output = await runGitWorkerCommand(cwd, args);
      } catch (error) {
        // Landing/membership/reachability checks are optional. Required-step
        // failures (exit 128, timeout, maxBuffer, ENOENT) propagate as worker
        // errors with retry backoff instead of renewing snapshot freshness.
        if (error?.code === 'ENOENT' || !isOptional) throw error;
        output = null;
      }
      step = steps.next(output);
    }
    return step.value;
  }

  function containmentFor(state, sha) {
    if (!sha) return null;
    const direct = state.containment.get(sha);
    if (direct) return direct;
    for (const [key, entry] of state.containment) {
      if (shasMatch(key, sha) || (entry.full && shasMatch(entry.full, sha))) return entry;
    }
    return null;
  }

  function shaIndex(shas) {
    const index = new Map();
    for (const sha of shas) {
      if (typeof sha !== 'string' || !sha) continue;
      const prefix = sha.slice(0, 7);
      if (!index.has(prefix)) index.set(prefix, []);
      index.get(prefix).push(sha);
    }
    return index;
  }

  const _unpushedShaIndexes = new WeakMap();

  function unpushedShaIndex(unpushed) {
    let index = _unpushedShaIndexes.get(unpushed);
    if (!index) _unpushedShaIndexes.set(unpushed, index = shaIndex(unpushed.map(event => event.sha)));
    return index;
  }

  function listedSha(index, sha) {
    const matches = index.get(String(sha || '').slice(0, 7));
    return matches?.some(full => shasMatch(full, sha)) || false;
  }

  // Repositories touched by a set of sessions: each session's own repository
  // plus every repository its observed commands ran in (`cd`, `git -C`).
  function collectRepositories(sessions, extraProjects) {
    const repos = new Map();
    const identities = new Map();
    const identityOf = (dir) => {
      if (!identities.has(dir)) identities.set(dir, resolveRepoIdentity(dir));
      return identities.get(dir);
    };
    const ensure = (identity) => {
      let info = repos.get(identity.repoRoot);
      if (!info) {
        info = {
          identity,
          branches: new Set(),
          observedCommits: [],
          observedPushes: [],
          watch: false,
        };
        repos.set(identity.repoRoot, info);
      }
      return info;
    };
    const sessionRepos = sessions.map((session) => {
      const roots = new Set();
      const identity = session?.project ? identityOf(session.project) : null;
      if (identity) roots.add(ensure(identity).identity.repoRoot);
      for (const event of Array.isArray(session?.gitEvents) ? session.gitEvents : []) {
        if (!event?.repoRoot || event.observed === false) continue;
        if (event.type !== 'commit' && event.type !== 'push') continue;
        const eventIdentity = identityOf(event.repoRoot);
        if (!eventIdentity || eventIdentity.repoRoot !== event.repoRoot) continue;
        const info = ensure(eventIdentity);
        roots.add(eventIdentity.repoRoot);
        if (event.type === 'commit') {
          info.observedCommits.push(event);
          if (event.branch) info.branches.add(normalizeLocalBranchName(event.branch));
        } else if (event.type === 'push') {
          info.observedPushes.push(event);
        }
      }
      return { identity, roots };
    });
    for (const project of extraProjects) {
      const identity = identityOf(project);
      if (identity) ensure(identity).watch = true;
    }
    return { repos, sessionRepos };
  }

  function pendingContainmentShas(state, info) {
    const index = unpushedShaIndex(state.snapshot?.unpushed || NO_EVENTS);
    const pending = [];
    for (const commit of info.observedCommits) {
      const sha = eventSha(commit);
      if (!sha || commit.success === false || listedSha(index, sha)) continue;
      if (containmentFor(state, sha)) continue;
      pending.push(sha);
    }
    return pending;
  }

  // Branches observed commits named stay in the scan window even when old;
  // the most recent ones win when a long session names many.
  function rememberObservedBranches(state, branches) {
    let unseen = false;
    for (const branch of branches) {
      if (!state.seenBranches.has(branch)) unseen = true;
      state.seenBranches.add(branch);
    }
    while (state.seenBranches.size > 512) state.seenBranches.delete(state.seenBranches.values().next().value);
    for (const branch of branches) {
      state.observedBranches.delete(branch);
      state.observedBranches.add(branch);
    }
    while (state.observedBranches.size > MAX_SCANNED_BRANCHES) {
      state.observedBranches.delete(state.observedBranches.values().next().value);
    }
    return unseen;
  }

  function refreshRepositorySync(info, now) {
    const state = repoScanState(info.identity);
    noteObservationTimes(state, info);
    const signature = repoStateSignature(info.identity);
    const changed = state.signature !== undefined && signature !== state.signature;
    if (changed) {
      _perf.headInvalidations++;
      state.containment.clear();
    }
    const unseenBranch = rememberObservedBranches(state, info.branches);
    const stale = !state.snapshot
      || state.forceRescan
      || changed
      || unseenBranch
      || now - state.snapshot.at >= GIT_STATUS_CACHE_TTL_MS;
    const cwd = scanCwd(info.identity);
    if (stale) {
      const result = runStepsSync(cwd, scanRepositorySteps(state, { observedBranches: state.observedBranches, now }));
      state.lastScanFailed = !result?.ok;
      if (result?.ok) {
        adoptScan(state, result.unpushed, { at: now, generation: 0 });
        state.signature = signature;
        state.forceRescan = false;
      }
    } else {
      _perf.cacheHits++;
    }
    if (!state.snapshot) return state;
    const pending = pendingContainmentShas(state, info);
    if (pending.length) runStepsSync(cwd, containmentSteps(state, pending, now));
    return state;
  }

  function refreshRepositoryAsync(info, now) {
    const state = repoScanState(info.identity);
    noteObservationTimes(state, info);
    const worker = gitWorkerState(state.repoRoot);
    const signature = repoStateSignature(info.identity);
    if (state.signature !== undefined && signature !== state.signature && worker.lastSignatureSeen !== signature) {
      worker.lastSignatureSeen = signature;
      _perf.headInvalidations++;
      noteGitWorkerInvalidation(state.repoRoot);
    }
    for (const sha of state.snapshot ? pendingContainmentShas(state, info) : []) state.pendingShas.add(sha);
    const unseenBranch = [...info.branches].some((branch) => !state.seenBranches.has(branch));
    const needsRefresh = !state.snapshot
      || state.snapshot.generation !== worker.generation
      || now - state.snapshot.at >= GIT_STATUS_CACHE_TTL_MS
      || state.pendingShas.size > 0
      || unseenBranch;
    // Until the refresh lands, the snapshot cannot prove anything is gone.
    state.refreshPending = needsRefresh;
    if (needsRefresh) {
      requestGitWorkerRefresh(state.repoRoot, {
        reason: state.snapshot ? 'stale' : 'initial',
        observedEvents: info.observedCommits,
        force: state.pendingShas.size > 0,
      });
    } else {
      _perf.cacheHits++;
    }
    return state;
  }

  function pushLaneMatches(push, synthetic) {
    const branch = eventBranch(push);
    if (branch && synthetic.branch === branch) return true;
    const remote = push.remote || 'origin';
    return (push.refs || []).some((ref) => ref?.dst && (
      synthetic.targetRef === `${remote}/${ref.dst}` || synthetic.refs?.[0]?.dst === ref.dst
    ));
  }

  function sameList(left, right) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((value, index) => value === right[index]);
  }

  // Everything one repository contributes to its sessions this poll.
  function repositoryContribution(state, info, now) {
    expireRecentRepositoryEvents(state, now);
    const unpushed = state.snapshot?.unpushed || NO_EVENTS;
    const unpushedIndex = unpushedShaIndex(unpushed);
    // Evidence is dated by the published scan, not by a later one that only
    // confirmed it, so the events stay identical between publications.
    const stamp = { scanSeq: state.snapshot?.scanSeq, scannedAt: state.snapshot?.scannedAt || 0 };
    const recent = [...state.recent.values()].sort((left, right) => eventTime(left) - eventTime(right));
    const absorbed = new Set();
    const pushLanded = new Map();

    // An observed successful push takes the landed shas of the matching
    // transition; the duplicate synthetic departure is dropped.
    for (const push of info.observedPushes) {
      if (push.success !== true || push.tagsOnly || push.deleted || push.upToDate) continue;
      const frozen = frozenFields(push.id);
      const previous = frozen?.landedShas ?? push.landedShas;
      const landed = new Set((previous || []).filter(sha => !listedSha(unpushedIndex, sha)));
      // The push output names the pushed tip (`old..new main -> main`); without
      // it, only the transition nearest in time on the same lane matches.
      const pushedTips = (push.refs || []).map((ref) => ref?.sha).filter(Boolean);
      const candidates = recent.filter((synthetic) => synthetic.type === 'push'
        && synthetic.synthetic === 'transition'
        && Math.abs(eventTime(synthetic) - eventTime(push)) <= OBSERVED_PUSH_MATCH_WINDOW_MS
        && pushLaneMatches(push, synthetic));
      const matches = pushedTips.length
        ? candidates.filter((synthetic) => pushedTips.some((tip) => (synthetic.landedShas || []).some((sha) => shasMatch(sha, tip))))
        : candidates.sort((left, right) => Math.abs(eventTime(left) - eventTime(push)) - Math.abs(eventTime(right) - eventTime(push))).slice(0, 1);
      for (const synthetic of matches) {
        absorbed.add(synthetic.id);
        for (const sha of synthetic.landedShas || []) landed.add(sha);
      }
      // An empty verified set after a rewind is distinct from no evidence.
      if (!landed.size && !Array.isArray(previous)) continue;
      const list = [...landed].slice(-GIT_LANDED_SHAS_MAX);
      pushLanded.set(push.id, { landedShas: list, ...stamp });
      if (!sameList(frozen?.landedShas, list)) freezeFields(push.id, { landedShas: list });
    }

    // Observed commits a remote already contains but no departure covers
    // (pushed while the server was down, or before the scan saw them).
    const covered = new Set();
    for (const event of recent) for (const sha of event.landedShas || []) covered.add(sha);
    for (const { landedShas } of pushLanded.values()) for (const sha of landedShas) covered.add(sha);
    const coveredIndex = shaIndex(covered);
    const inferredByBranch = new Map();
    for (const commit of info.observedCommits) {
      const sha = eventSha(commit);
      if (!sha || commit.success === false || listedSha(unpushedIndex, sha)) continue;
      const entry = containmentFor(state, sha);
      if (!entry?.contained && !state.equivalentShas?.has(entry?.full)) continue;
      const full = entry.full || sha;
      if (listedSha(coveredIndex, full)) continue;
      const branch = eventBranch(commit);
      if (!inferredByBranch.has(branch)) inferredByBranch.set(branch, []);
      inferredByBranch.get(branch).push({ commit, full });
    }
    const inferred = [];
    for (const [branch, entries] of inferredByBranch) {
      const shas = [...new Set(entries.map((entry) => entry.full))];
      const ts = Math.max(...entries.map((entry) => eventTime(entry.commit) || 0)) || now;
      const id = `git-push-inferred-${stableHash([state.repoRoot, branch || 'HEAD', ...[...shas].sort()].join('|'))}`;
      inferred.push({ commitIds: entries.map((entry) => entry.commit.id), event: {
        id,
        type: 'push',
        command: `git push (a remote already contains ${shas.length} commit${shas.length === 1 ? '' : 's'})`,
        project: state.repoRoot,
        repoRoot: state.repoRoot,
        provider: entries[0].commit.provider,
        sessionId: entries[0].commit.sessionId,
        sourceId: 'git-upstream-status',
        source: 'git-upstream-status',
        confidence: 0.76,
        ts,
        commandHash: stableHash(id),
        dryRun: false,
        success: true,
        exitCode: 0,
        completedAt: ts,
        status: 'success',
        branch: branch || null,
        targetRef: branch || null,
        label: 'Pushed',
        inferred: true,
        observed: false,
        synthetic: 'inferred',
        landedShas: shas.slice(-GIT_LANDED_SHAS_MAX),
      } });
    }

    // Observed commits that are not real cargo retire as rewritten and leave
    // the session: shas no ref reaches any more (amended or reset away before
    // any scan listed them), shas the repository does not have at all, and
    // sha-less observations that a later scan of the repository cannot match.
    // A later commit with the same subject on the branch replaces them.
    const ghostIds = new Set();
    const ghostsByBranch = new Map();
    let findUnpushed;
    state.evidenceWithheld = false;
    for (const commit of info.observedCommits) {
      if (commit.success === false) continue;
      const sha = eventSha(commit);
      let ghostSha = null;
      if (sha) {
        const entry = containmentFor(state, sha);
        if (!entry?.orphaned && !entry?.missing) continue;
        ghostSha = entry.full || sha;
      } else {
        // Only positive evidence retires a sha-less observation: its branch
        // is gone, or a complete (unsaturated) listing of that branch, taken
        // after the commit, has nothing matching it. In doubt it stays.
        // Both rules need a successful listing newer than the observation;
        // a failed or pending refresh proves nothing.
        if (state.lastScanFailed) continue;
        const observedAt = eventTime(commit);
        if (!observedAt || !stamp.scannedAt || observedAt + SHA_LESS_SCAN_GRACE_MS > stamp.scannedAt) continue;
        const branch = eventBranch(commit);
        const branchGone = Boolean(branch && state.headNames && !state.headNames.has(branch));
        if (!branchGone) {
          if (state.scanSaturated || !branch || !state.scannedBranches?.has(branch)) continue;
          findUnpushed ??= commitIndex(unpushed, info.observedCommits);
          if (findUnpushed(commit) !== -1) continue;
        }
        if (state.refreshPending) {
          state.evidenceWithheld = true;
          continue;
        }
      }
      ghostIds.add(commit.id);
      const branch = eventBranch(commit);
      if (!ghostsByBranch.has(branch)) ghostsByBranch.set(branch, []);
      ghostsByBranch.get(branch).push({ commit, sha: ghostSha, label: commit.label || commitText(commit) });
    }
    for (const [branch, ghosts] of ghostsByBranch) {
      const ghostShas = new Set(ghosts.map((ghost) => ghost.sha).filter(Boolean));
      const successors = [
        ...unpushed.filter((event) => eventBranch(event) === branch),
        ...info.observedCommits
          .filter((commit) => eventBranch(commit) === branch && eventSha(commit) && !ghostIds.has(commit.id))
          .map((commit) => ({ sha: eventSha(commit), label: commit.label || commitText(commit) })),
      ].filter((event) => !ghostShas.has(event.sha));
      const withSha = ghosts.filter((ghost) => ghost.sha);
      const ts = Math.max(...ghosts.map((ghost) => eventTime(ghost.commit) || 0)) || now;
      const event = rewrittenEvent(state, branch, withSha, successors, ts, stamp);
      event.oldIds = ghosts.map((ghost) => ghost.commit.id);
      if (withSha.length !== ghosts.length) {
        event.id = `git-rewritten-${stableHash([state.repoRoot, branch || 'HEAD', ...withSha.map((ghost) => ghost.sha), ...event.oldIds].join('|'))}`;
      }
      inferred.push({ commitIds: event.oldIds, event });
    }
    // An event derived again with the same content stays the same object.
    const previousInferred = state.inferredEvents;
    state.inferredEvents = new Map();
    for (const entry of inferred) {
      const previous = previousInferred.get(entry.event.id);
      entry.event = isDeepStrictEqual(previous, entry.event) ? previous : deepFreeze(entry.event);
      state.inferredEvents.set(entry.event.id, entry.event);
    }

    const contribution = {
      unpushed,
      unpushedIndex,
      recent: recent.filter((event) => !absorbed.has(event.id)),
      pushLanded,
      inferred,
      ghostIds,
    };
    if (state.group?.unpushed !== unpushed || !sameList(state.group.recent, contribution.recent)) {
      state.group = repositoryGroup([contribution]);
    }
    contribution.group = state.group;
    return contribution;
  }

  // The events a set of repositories gives to each of its sessions: every
  // unpushed list, then every recent departure. Sessions with no git events of
  // their own share the frozen `events` list itself.
  function repositoryGroup(contributions) {
    const unpushed = contributions.length === 1
      ? contributions[0].unpushed
      : Object.freeze(contributions.flatMap((contribution) => contribution.unpushed));
    const recent = contributions.flatMap((contribution) => contribution.recent);
    return {
      unpushed,
      recent,
      events: Object.freeze(dedupeGitEvents([...unpushed, ...recent], { scrubbed: true })),
      commitIndexes: new Map(),
    };
  }

  // A session's observed event enriched with repository evidence is rebuilt on
  // every poll; unchanged content keeps the earlier frozen object, so the wire
  // codec recognizes it.
  const _enrichedEvents = new WeakMap();

  function stableEnrichedEvent(source, enriched) {
    const previous = _enrichedEvents.get(source);
    if (previous && isDeepStrictEqual(previous, enriched)) return previous;
    _enrichedEvents.set(source, Object.freeze(enriched));
    return enriched;
  }

  // One session's list: its observed events first, then the repository events
  // they did not absorb, the first of each id winning.
  function mergeSessionEvents(own, group, contributions, inferredFor) {
    const { events, used } = mergeObservedCommits(own.map(({ event }) => event), group.unpushed, group.commitIndexes);
    const sources = new Map();
    events.forEach((event, index) => {
      if (event !== own[index].source) sources.set(event, own[index].source);
    });
    // Deduplication also scrubs the events, so it comes before the freeze.
    const merged = dedupeGitEvents(events)
      .map((event) => (sources.has(event) ? stableEnrichedEvent(sources.get(event), event) : event));
    const seen = new Set(merged.map((event) => event.id));
    const add = (event) => {
      if (seen.has(event.id) || used.has(event)) return;
      seen.add(event.id);
      merged.push(event);
    };
    if (!inferredFor.size) {
      group.events.forEach(add);
      return merged;
    }
    group.unpushed.forEach(add);
    for (const contribution of contributions) {
      contribution.recent.forEach(add);
      inferredFor.get(contribution)?.forEach(add);
    }
    return merged;
  }

  function enrichSessionsWithRepositories(sessions, extraProjects, label, refresh) {
    const now = Date.now();
    const { repos, sessionRepos } = collectRepositories(sessions, extraProjects);
    return recordGitEnrichment(label, repos.size, () => {
      pruneGitTrackingState([...repos.keys()], now);
      const contributions = new Map();
      for (const [repoRoot, info] of repos) {
        const state = refresh(info, now);
        contributions.set(repoRoot, repositoryContribution(state, info, now));
      }

      // Observed git events whose repository is unknown, gone, or which a scan
      // proved to be ghosts are not cargo: they never reach the harbor, and in
      // particular never fall back to the session's repository.
      const ghostIds = new Set([...contributions.values()].flatMap((contribution) => [...contribution.ghostIds]));
      const liveRepo = new Map();
      const isLiveRepo = (repoRoot) => {
        if (!liveRepo.has(repoRoot)) liveRepo.set(repoRoot, resolveRepoIdentity(repoRoot)?.repoRoot === repoRoot);
        return liveRepo.get(repoRoot);
      };
      const isHarborEvent = (event) => {
        if (!event || !GIT_EVENT_TYPES.has(event.type) || event.observed === false) return true;
        if (event.unresolved) return false;
        if (event.repoRoot && !isLiveRepo(event.repoRoot)) return false;
        return !ghostIds.has(event.id);
      };

      // Sessions touching the same repositories share one group.
      const groups = new Map();
      const groupFor = (roots) => {
        const key = [...roots].join('\0');
        let entry = groups.get(key);
        if (!entry) {
          const members = [...roots].map((root) => contributions.get(root)).filter(Boolean);
          entry = { members, group: members.length === 1 ? members[0].group : repositoryGroup(members) };
          groups.set(key, entry);
        }
        return entry;
      };

      const enrichedSessions = sessions.map((session, index) => {
        const { identity, roots } = sessionRepos[index];
        const sourceEvents = Array.isArray(session?.gitEvents) ? session.gitEvents : [];
        const kept = sourceEvents.filter(isHarborEvent);
        const pruned = kept.length !== sourceEvents.length;
        if (!identity && !roots.size) return pruned ? { ...session, gitEvents: kept } : session;
        const next = identity
          ? { ...session, repoRoot: identity.repoRoot, worktree: { ...identity.worktree } }
          : { ...session };
        if (pruned) next.gitEvents = kept;
        if (!roots.size) return next;
        let patched = pruned;
        const own = kept.map((event) => {
          if (event?.type !== 'push') return { source: event, event };
          const contribution = contributions.get(event.repoRoot || identity?.repoRoot);
          const verified = contribution?.pushLanded.get(event.id);
          if (verified) {
            patched = true;
            return { source: event, event: { ...event, ...verified } };
          }
          if (contribution && Array.isArray(event.landedShas)) {
            const landedShas = event.landedShas.filter(sha => !listedSha(contribution.unpushedIndex, sha));
            if (landedShas.length === event.landedShas.length) return { source: event, event };
            patched = true;
            return { source: event, event: { ...event, landedShas } };
          }
          return { source: event, event };
        });
        const { group, members } = groupFor(roots);
        const inferredFor = new Map();
        if (sourceEvents.length) {
          const ownIds = new Set(sourceEvents.map((event) => event?.id));
          for (const contribution of members) {
            const matching = contribution.inferred.filter(({ commitIds }) => commitIds.some((id) => ownIds.has(id)));
            if (matching.length) inferredFor.set(contribution, matching.map(({ event }) => event));
          }
        }
        if (!group.events.length && !inferredFor.size && !patched) return next;
        next.gitEvents = own.length || inferredFor.size
          ? mergeSessionEvents(own, group, members, inferredFor)
          : group.events;
        return next;
      });

      const covered = new Set(sessionRepos.flatMap(({ roots }) => [...roots]));
      for (const [repoRoot, info] of repos) {
        if (!info.watch || covered.has(repoRoot)) continue;
        const contribution = contributions.get(repoRoot);
        const unpushed = recentRepositoryUnpushedEvents(contribution.unpushed, now);
        const events = unpushed.length === contribution.unpushed.length
          ? contribution.group.events
          : dedupeGitEvents([...unpushed, ...contribution.recent], { scrubbed: true });
        if (!events.length) continue;
        enrichedSessions.push(createRepositoryGitSession(repoRoot, events));
      }
      return enrichedSessions;
    });
  }

  function createRepositoryGitSession(project, gitEvents) {
    const events = Array.isArray(gitEvents) ? gitEvents : [];
    const latestActivity = events.reduce((latest, event) => {
      const eventTime = event?.completedAt || event?.ts || 0;
      return Math.max(latest, Number(eventTime) || 0);
    }, Date.now());
    const count = events.length;
    const pushCount = events.filter((event) => event?.type === 'push').length;
    const commitCount = events.filter((event) => event?.type === 'commit').length;
    const lastMessage = pushCount && !commitCount
      ? (pushCount === 1 ? '1 pushed batch' : `${pushCount} pushed batches`)
      : (commitCount === 1 ? '1 unpushed commit' : `${commitCount || count} unpushed commits`);
    const identity = resolveRepoIdentity(project);

    const session = {
      sessionId: `git-repo-${stableHash(project)}`,
      provider: 'git',
      agentId: null,
      agentType: 'repository',
      name: 'Repo Watch',
      agentName: 'Repo Watch',
      model: 'git',
      status: 'active',
      lastActivity: latestActivity || Date.now(),
      project,
      lastMessage,
      lastTool: 'git status',
      lastToolInput: 'Scan unpushed commits',
      tokenUsage: null,
      gitEvents: events,
      parentSessionId: null,
    };
    if (identity) {
      session.repoRoot = identity.repoRoot;
      session.worktree = { ...identity.worktree };
    }
    return session;
  }

  function recentRepositoryUnpushedEvents(events = [], now = Date.now()) {
    const cutoff = now - REPOSITORY_UNPUSHED_EVENT_TTL_MS;
    return (Array.isArray(events) ? events : []).filter((event) => {
      if (event?.type !== 'commit') return true;
      const eventTime = Number(event.completedAt || event.ts || 0);
      return Number.isFinite(eventTime) && eventTime >= cutoff;
    });
  }

  function inferUnpushedGitEventsForSessions(sessions, options = {}) {
    if (!Array.isArray(sessions)) return sessions;
    const extraProjects = Array.isArray(options.projects)
      ? options.projects.filter(Boolean)
      : [];
    if (sessions.length === 0 && extraProjects.length === 0) {
      pruneGitTrackingState([], Date.now());
      return sessions;
    }
    const worker = _gitWorker.enabled;
    if (isGitEnrichmentDisabled()) {
      recordGitEnrichment(worker ? 'unpushed-async' : 'unpushed', 0, () => sessions);
      return sessions;
    }
    return enrichSessionsWithRepositories(
      sessions,
      extraProjects,
      worker ? 'unpushed-async' : 'unpushed',
      worker ? refreshRepositoryAsync : refreshRepositorySync,
    );
  }

  return {
    configureGitEnrichmentWorker,
    containmentSteps,
    getGitEnrichmentPerfStats,
    getGitWorkerPerfStats,
    inferUnpushedGitEventsForSessions,
    invalidateGitStatusCaches,
    isGitEnrichmentDisabled,
    mergeUnpushedGitEvents,
    requestGitWorkerRefresh,
    shutdownGitEnrichmentWorker,
  };
}

module.exports = { createGitWorker };
