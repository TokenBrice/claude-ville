const path = require('path');

const GIT_TRACKING_MAX_PROJECTS = 512;

function createGitWorkerState() {
  const _gitWorker = {
    enabled: false,
    stopping: false,
    queue: [],
    activeJobs: 0,
    activeChildren: new Set(),
    states: new Map(),
    onDataReady: null,
    requests: 0,
    refreshes: 0,
    refreshTimeMs: 0,
    failures: 0,
    retries: 0,
    sheds: 0,
    coalesced: 0,
    deferredRescans: 0,
    staleCompletions: 0,
    droppedOnShutdown: 0,
    callbackErrors: 0,
    maxQueueDepthObserved: 0,
    lastError: null,
    lastErrorAt: null,
    lastRefreshAt: null,
    lastRefreshProject: null,
    lastRefreshReason: null,
  };

  function gitWorkerState(project) {
    const normalizedProject = path.resolve(String(project));
    let state = _gitWorker.states.get(normalizedProject);
    if (state) {
      // Most recently used last, so trimming drops idle repositories first.
      _gitWorker.states.delete(normalizedProject);
      _gitWorker.states.set(normalizedProject, state);
      return state;
    }

    state = {
      project: normalizedProject,
      generation: 0,
      queued: false,
      running: false,
      rerunRequested: false,
      retryAttempt: 0,
      nextRetryAt: 0,
      retryTimer: null,
      lastRescanAt: 0,
      rescanTimer: null,
      observedBranches: new Set(),
      jobObservedBranches: new Set(),
      lastRequestedAt: null,
      lastCompletedAt: null,
      lastGoodAt: null,
      lastReason: null,
    };
    _gitWorker.states.set(normalizedProject, state);
    trimGitWorkerStates(normalizedProject);
    return state;
  }

  function trimGitWorkerStates(protectedProject = null) {
    if (_gitWorker.states.size <= GIT_TRACKING_MAX_PROJECTS) return;
    for (const [project, state] of _gitWorker.states) {
      if (_gitWorker.states.size <= GIT_TRACKING_MAX_PROJECTS) break;
      if (project === protectedProject) continue;
      if (state.running || state.queued) continue;
      if (state.retryTimer) clearTimeout(state.retryTimer);
      if (state.rescanTimer) clearTimeout(state.rescanTimer);
      _gitWorker.states.delete(project);
    }
  }

  function noteGitWorkerInvalidation(project = null) {
    const states = project
      ? [gitWorkerState(project)]
      : [..._gitWorker.states.values()];
    for (const state of states) {
      state.generation++;
      if (state.running || state.queued) state.rerunRequested = true;
    }
  }

  return {
    _gitWorker,
    gitWorkerState,
    noteGitWorkerInvalidation,
    trimGitWorkerStates,
  };
}

module.exports = { createGitWorkerState, GIT_TRACKING_MAX_PROJECTS };
