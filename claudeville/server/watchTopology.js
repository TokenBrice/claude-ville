const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { projectGitStateSignature } = require('../adapters/gitEvents');
const { isContainedPath } = require('./httpStatic');

const realpathSync = fs.realpathSync.native || fs.realpathSync;
const WATCH_FALLBACK_SCAN_INTERVAL_MS = 2000;
const WATCH_FALLBACK_MAX_ENTRIES = 2000;
const WATCH_FALLBACK_MAX_AGE_MS = 60_000;
const WATCH_DYNAMIC_CAP = Math.max(1, Math.min(2048, Number(process.env.CLAUDEVILLE_WATCH_DYNAMIC_CAP || 512) || 512));
const WATCH_ACTIVE_PROBE_CAP = Math.max(1, Math.min(4096, Number(process.env.CLAUDEVILLE_WATCH_PROBE_CAP || 1024) || 1024));
const WATCH_ZERO_CLIENT_GRACE_MS = Math.max(50, Number(process.env.CLAUDEVILLE_WATCH_ZERO_CLIENT_GRACE_MS || 15_000) || 15_000);
const GIT_STATE_SCAN_INTERVAL_MS = 5000;
const GIT_STATE_MAX_PROJECTS = 40;

// Own the filesystem targets and their lifetimes. The manager supplies the
// active roster and schedules collection and broadcasts for reported changes.
function createWatchTopology({
  getClientCount, isShuttingDown, serverPerf, recordWatchFailureDetail, sampleLinuxWatcherCount,
  markProviderDataDirty, debouncedBroadcast, debouncedWatchRefresh,
}) {
  let dynamicWatchRetireTimer = null;
  const watchRetryTimers = new Map();
  const activeProjectGitState = new Map();
  const lastCanonicalActiveProjects = new Set();
  const activeWatchers = new Map();
  const recursiveWatchFallbacks = new Map();
  const watchProbeSignatures = new Map();
  let latestWatchDescriptors = [];
  let selectedWatchDescriptors = new Map();
  let activeProbeDescriptors = new Map();
  let dynamicWatchersEnabled = false;
  let lastGitStateScanAt = 0;

  function scheduleWatchRetry(key, attempt = 0) {
    if (attempt >= 8 || watchRetryTimers.has(key) || !selectedWatchDescriptors.has(key)) return;
    const delay = Math.min(5000, 200 * Math.pow(2, attempt));
    const timer = setTimeout(() => {
      watchRetryTimers.delete(key);
      const wp = selectedWatchDescriptors.get(key);
      if (!wp || activeWatchers.has(key) || isShuttingDown()) return;
      // Under ENOSPC each timer retries only its own path. Rebuilding the
      // topology here used to retry every failed path and reset its backoff.
      if (!installWatcher(wp, key)) scheduleWatchRetry(key, attempt + 1);
    }, delay);
    watchRetryTimers.set(key, timer);
  }

  function recordWatchFailure(wp, key, err, phase = 'setup') {
    serverPerf.watchFailures++;
    const detail = {
      phase,
      type: wp.type,
      path: wp.path,
      provider: wp.provider || wp.providers?.[0] || null,
      message: err?.message || 'watch failed',
      ts: Date.now(),
    };
    recordWatchFailureDetail(detail);
    if (process.env.DEBUG_WATCH) {
      console.log(`[Watch] ${phase} failed for ${key}: ${detail.message}`);
    }
  }

  function descriptorProviders(wp) {
    if (Array.isArray(wp.providers) && wp.providers.length > 0) return wp.providers;
    return wp.provider ? [wp.provider] : [];
  }

  function descriptorEventPath(wp, filename = null) {
    if (wp.type !== 'directory' || !filename) return wp.path;
    const candidate = path.resolve(wp.path, String(filename));
    return isContainedPath(wp.path, candidate) ? candidate : wp.path;
  }

  function descriptorDirtyKind(wp, eventPath) {
    const normalizedPath = String(eventPath || wp.path).toLowerCase();
    const kinds = Array.isArray(wp.kinds) ? wp.kinds : (wp.kind ? [wp.kind] : []);
    if (normalizedPath.includes(`${path.sep}teams${path.sep}`) || normalizedPath.endsWith(`${path.sep}teams`)) return 'teams';
    if (kinds.length === 1) return kinds[0];
    if (normalizedPath.endsWith('.jsonl') && (wp.scopes?.includes('active') || wp.scopes?.includes('recent'))) {
      return 'transcript';
    }
    if (kinds.includes('transcript') && wp.scopes?.includes('active')) return 'transcript';
    if (kinds.includes('metadata')) return 'metadata';
    return kinds[0] || 'discovery';
  }

  function dirtyDescriptorForWatch(wp, reason, filename = null, provider = descriptorProviders(wp)[0] || null) {
    const sessionIds = Array.isArray(wp.sessionIds) ? wp.sessionIds : (wp.sessionId ? [wp.sessionId] : []);
    const projects = Array.isArray(wp.projects) ? wp.projects : (wp.project ? [wp.project] : []);
    const eventPath = descriptorEventPath(wp, filename);
    return {
      provider,
      path: eventPath,
      kind: descriptorDirtyKind(wp, eventPath),
      reason,
      sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
      project: projects.length === 1 ? projects[0] : null,
    };
  }

  function markWatchDescriptorDirty(wp, reason, filename = null) {
    const providers = descriptorProviders(wp);
    for (const provider of providers.length ? providers : [null]) {
      markProviderDataDirty(dirtyDescriptorForWatch(wp, reason, filename, provider));
    }
  }

  function addWatchFallback(wp, key, err) {
    const now = Date.now();
    if (!recursiveWatchFallbacks.has(key)) {
      const fallback = {
        wp,
        key,
        signature: null,
        lastScanAt: 0,
        lastSignatureAt: null,
        lastForcedAt: now,
        entriesScanned: 0,
        baselinePending: true,
        lastError: err?.message || null,
      };
      try {
        if (fs.existsSync(wp.path)) {
          const sample = getWatchFallbackSignature(wp, WATCH_FALLBACK_MAX_ENTRIES);
          fallback.signature = sample.signature;
          fallback.entriesScanned = sample.entriesScanned;
          fallback.lastSignatureAt = now;
          fallback.baselinePending = false;
          fallback.lastError = err?.message || null;
        }
      } catch (baselineErr) {
        fallback.lastError = baselineErr.message;
      }
      recursiveWatchFallbacks.set(key, fallback);
    } else {
      const fallback = recursiveWatchFallbacks.get(key);
      fallback.wp = wp;
      fallback.lastError = err?.message || fallback.lastError;
    }
    serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
  }

  function descriptorMatchesFilename(wp, filename) {
    const filters = Array.isArray(wp.filters) ? wp.filters : (wp.filter ? [wp.filter] : []);
    if (filters.length === 0 || !filename) return true;
    const name = String(filename);
    return filters.some((filter) => name.endsWith(filter));
  }

  function _walkDirForSignature(root, wp, budget) {
    const hash = crypto.createHash('sha1');
    let entriesScanned = 0;
    let files = 0;
    let totalSize = 0;
    let errors = 0;
    const dirents = fs.readdirSync(root, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (entriesScanned >= budget) break;
      entriesScanned++;
      let stat;
      try {
        stat = fs.statSync(path.join(root, dirent.name));
      } catch {
        errors++;
      }
      if (dirent.isDirectory()) {
        hash.update(`d:${dirent.name}:${Math.round(stat?.mtimeMs || 0)}\n`);
      } else if (dirent.isFile() && descriptorMatchesFilename(wp, dirent.name)) {
        files++;
        totalSize += stat?.size || 0;
        hash.update(`f:${dirent.name}:${Math.round(stat?.mtimeMs || 0)}:${stat?.size || 0}\n`);
      }
    }
    const truncated = entriesScanned < dirents.length;
    return {
      signature: hash.digest('hex'),
      entriesScanned,
      files,
      totalSize,
      truncated,
      errors,
    };
  }

  function getWatchFallbackSignature(wp, budget = WATCH_FALLBACK_MAX_ENTRIES) {
    if (wp.type === 'file') {
      let signature = 'missing';
      let errors = 0;
      let entriesScanned = 0;
      try {
        const stat = fs.statSync(wp.path);
        entriesScanned = 1;
        signature = `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}`;
      } catch {
        errors = 1;
      }
      return { signature, entriesScanned, files: signature === 'missing' ? 0 : 1, totalSize: 0, truncated: false, errors };
    }

    try {
      const rootStat = fs.statSync(wp.path);
      const walk = _walkDirForSignature(wp.path, wp, budget);
      return {
        ...walk,
        signature: `${Math.round(rootStat.mtimeMs)}:${walk.signature}:${walk.files}:${walk.totalSize}:${walk.truncated ? 1 : 0}:${walk.errors}`,
      };
    } catch {
      return { signature: 'missing', entriesScanned: 0, files: 0, totalSize: 0, truncated: false, errors: 1 };
    }
  }

  function runRecursiveWatchFallbackChecks() {
    const now = Date.now();
    let budgetLeft = WATCH_FALLBACK_MAX_ENTRIES;
    const oldestFirst = [...recursiveWatchFallbacks.values()].sort((a, b) => a.lastScanAt - b.lastScanAt);
    for (const fallback of oldestFirst) {
      if (activeWatchers.has(fallback.key)) {
        recursiveWatchFallbacks.delete(fallback.key);
        continue;
      }
      if (!selectedWatchDescriptors.has(fallback.key)) {
        recursiveWatchFallbacks.delete(fallback.key);
        continue;
      }
      if (now - fallback.lastScanAt < WATCH_FALLBACK_SCAN_INTERVAL_MS) continue;
      if (budgetLeft <= 0) break;
      // Only compare full samples or prefixes taken with the full per-tick
      // budget. A partial prefix stays oldest and gets the next tick first.
      if (fallback.entriesScanned > budgetLeft) break;
      try {
        const sample = getWatchFallbackSignature(fallback.wp, budgetLeft);
        budgetLeft -= sample.entriesScanned;
        serverPerf.fallbackScans++;
        serverPerf.fallbackEntriesScanned += sample.entriesScanned;
        if (sample.truncated && sample.entriesScanned < WATCH_FALLBACK_MAX_ENTRIES) break;
        fallback.lastScanAt = now;
        const maxAgeDue = now - fallback.lastForcedAt >= WATCH_FALLBACK_MAX_AGE_MS;
        const shouldMarkDirty = fallback.baselinePending
          || (fallback.signature && sample.signature !== fallback.signature)
          || maxAgeDue;
        if (shouldMarkDirty) {
          serverPerf.fallbackChanges++;
          markWatchDescriptorDirty(fallback.wp, maxAgeDue
            ? `stat-fallback-max-age:${path.basename(fallback.wp.path)}`
            : `stat-fallback:${path.basename(fallback.wp.path)}`);
          debouncedBroadcast();
        }
        if (maxAgeDue) fallback.lastForcedAt = now;
        fallback.signature = sample.signature;
        fallback.entriesScanned = sample.entriesScanned;
        fallback.lastSignatureAt = now;
        fallback.baselinePending = false;
        fallback.lastError = null;
      } catch (err) {
        fallback.lastScanAt = now;
        fallback.lastError = err.message;
        if (process.env.DEBUG_WATCH) {
          console.log(`[Watch] fallback scan failed for ${fallback.key}: ${err.message}`);
        }
      }
    }
    serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
  }

  // ─── File watching (multi-provider) ────────────────────────

  function watchKey(wp) {
    return `${wp.type}:${wp.path}`;
  }

  function canonicalWatchPath(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }

  function canonicalizeWatchDescriptors(watchPaths = []) {
    const merged = new Map();
    for (const raw of watchPaths) {
      if (!raw || !['file', 'directory'].includes(raw.type) || !raw.path) continue;
      const canonicalPath = canonicalWatchPath(raw.path);
      const key = `${raw.type}:${canonicalPath}`;
      const rawFilters = [raw.filter, ...(Array.isArray(raw.filters) ? raw.filters : [])]
        .map((filter) => String(filter || ''))
        .filter(Boolean);
      const rawScopes = Array.isArray(raw.scopes) && raw.scopes.length > 0 ? raw.scopes : [raw.scope];
      const scopes = rawScopes.filter((scope) => ['active', 'recent', 'discovery', 'static'].includes(scope));
      if (scopes.length === 0) scopes.push('discovery');
      const scope = scopes.includes('active') ? 'active' : (scopes.includes('recent') ? 'recent' : scopes[0]);
      const dynamic = typeof raw.dynamic === 'boolean'
        ? raw.dynamic
        : scope === 'active' || scope === 'recent';
      const defaultPriority = scope === 'active'
        ? (raw.type === 'file' ? 0 : 1)
        : (scope === 'recent' ? (raw.type === 'file' ? 2 : 3) : 4);
      const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : defaultPriority;
      const providers = Array.isArray(raw.providers) ? raw.providers : [raw.provider];
      const rawKinds = Array.isArray(raw.kinds) ? raw.kinds : [raw.kind];
      const rawSessionIds = Array.isArray(raw.sessionIds) ? raw.sessionIds : [raw.sessionId];
      const rawProjects = Array.isArray(raw.projects) ? raw.projects : [raw.project];
      let descriptor = merged.get(key);
      if (!descriptor) {
        descriptor = {
          type: raw.type,
          path: canonicalPath,
          filters: new Set(),
          matchAll: rawFilters.length === 0,
          providers: new Set(),
          scopes: new Set(),
          kinds: new Set(),
          sessionIds: new Set(),
          projects: new Set(),
          dynamic,
          probe: Boolean(raw.probe),
          priority,
          activity: Number(raw.activity) || 0,
        };
        merged.set(key, descriptor);
      } else {
        descriptor.dynamic = descriptor.dynamic && dynamic;
        descriptor.probe = descriptor.probe || Boolean(raw.probe);
        descriptor.priority = Math.min(descriptor.priority, priority);
        descriptor.activity = Math.max(descriptor.activity, Number(raw.activity) || 0);
        if (rawFilters.length === 0) descriptor.matchAll = true;
      }
      if (!descriptor.matchAll) rawFilters.forEach((filter) => descriptor.filters.add(filter));
      providers.filter(Boolean).forEach((provider) => descriptor.providers.add(String(provider)));
      scopes.forEach((value) => descriptor.scopes.add(value));
      rawKinds.filter(Boolean).forEach((kind) => descriptor.kinds.add(String(kind)));
      rawSessionIds.filter(Boolean).forEach((sessionId) => descriptor.sessionIds.add(String(sessionId)));
      rawProjects.filter(Boolean).forEach((project) => descriptor.projects.add(String(project)));
    }

    return Array.from(merged.values()).map((descriptor) => {
      const providers = Array.from(descriptor.providers).sort();
      const scopes = Array.from(descriptor.scopes).sort();
      const kinds = Array.from(descriptor.kinds).sort();
      const sessionIds = Array.from(descriptor.sessionIds).sort();
      const projects = Array.from(descriptor.projects).sort();
      return {
        type: descriptor.type,
        path: descriptor.path,
        filters: descriptor.matchAll ? [] : Array.from(descriptor.filters).sort(),
        providers,
        provider: providers[0] || null,
        scopes,
        scope: scopes.includes('active') ? 'active' : (scopes.includes('recent') ? 'recent' : 'discovery'),
        kinds,
        kind: kinds.length === 1 ? kinds[0] : null,
        sessionIds,
        sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
        projects,
        project: projects.length === 1 ? projects[0] : null,
        dynamic: descriptor.dynamic,
        probe: descriptor.probe,
        priority: descriptor.priority,
        activity: descriptor.activity,
      };
    });
  }

  function selectWatchDescriptors(descriptors, { includeDynamic = dynamicWatchersEnabled } = {}) {
    const stable = descriptors.filter((descriptor) => !descriptor.dynamic);
    const requestedDynamic = descriptors.filter((descriptor) => descriptor.dynamic)
      .sort((a, b) => a.priority - b.priority || b.activity - a.activity || a.path.localeCompare(b.path));
    const dynamic = includeDynamic ? requestedDynamic.slice(0, WATCH_DYNAMIC_CAP) : [];
    return {
      selected: [...stable, ...dynamic],
      stable,
      requestedDynamic,
      dynamic,
    };
  }

  function selectProbeDescriptors(descriptors, { includeDynamic = dynamicWatchersEnabled } = {}) {
    return descriptors
      .filter((descriptor) => descriptor.probe && (!descriptor.dynamic || includeDynamic))
      .sort((a, b) => a.priority - b.priority || b.activity - a.activity || a.path.localeCompare(b.path))
      .slice(0, WATCH_ACTIVE_PROBE_CAP);
  }

  function installWatcher(wp, key) {
    if (!fs.existsSync(wp.path)) return false;
    try {
      const watcher = fs.watch(wp.path, (eventType, filename) => handleWatchEvent(key, eventType, filename));
      watcher.on?.('error', (watchError) => {
        const entry = activeWatchers.get(key);
        if (entry?.watcher !== watcher) return;
        closeWatcherEntry(key);
        const err = watchError instanceof Error ? watchError : new Error('watcher emitted error');
        recordWatchFailure(entry.descriptor, key, err, 'runtime');
        addWatchFallback(entry.descriptor, key, err);
        scheduleWatchRetry(key);
      });
      activeWatchers.set(key, { watcher, descriptor: wp });
      recursiveWatchFallbacks.delete(key);
      serverPerf.activeWatchPaths = activeWatchers.size;
      serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
      serverPerf[wp.dynamic ? 'dynamicWatchPaths' : 'stableWatchPaths']++;
      return true;
    } catch (err) {
      recordWatchFailure(wp, key, err, 'setup');
      addWatchFallback(wp, key, err);
      return false;
    }
  }

  function closeWatcherEntry(key) {
    const entry = activeWatchers.get(key);
    if (!entry) return;
    try { entry.watcher.close(); } catch { /* ignore */ }
    activeWatchers.delete(key);
    serverPerf.activeWatchPaths = activeWatchers.size;
    serverPerf[entry.descriptor.dynamic ? 'dynamicWatchPaths' : 'stableWatchPaths']--;
  }

  function handleWatchEvent(key, eventType, filename) {
    const wp = activeWatchers.get(key)?.descriptor || selectedWatchDescriptors.get(key);
    if (!wp) return;
    const isRelevant = wp.type === 'directory' || eventType === 'change' || eventType === 'rename';
    if (!isRelevant) return;
    if (wp.type === 'directory' && !descriptorMatchesFilename(wp, filename)) return;

    if (wp.type === 'file' && eventType === 'rename') {
      closeWatcherEntry(key);
      scheduleWatchRetry(key);
    }

    if (eventType === 'rename' || (wp.type === 'directory' && !filename)) debouncedWatchRefresh();
    markWatchDescriptorDirty(wp, `${wp.type}:${path.basename(wp.path)}`, filename);
    debouncedBroadcast();
  }

  function applyWatchPaths(watchPaths = latestWatchDescriptors) {
    const canonical = canonicalizeWatchDescriptors(watchPaths);
    const selection = selectWatchDescriptors(canonical);
    latestWatchDescriptors = canonical;
    selectedWatchDescriptors = new Map(selection.selected.map((descriptor) => [watchKey(descriptor), descriptor]));
    const probes = selectProbeDescriptors(canonical);
    activeProbeDescriptors = new Map(probes.map((descriptor) => [watchKey(descriptor), descriptor]));
    const nextKeys = new Set(selectedWatchDescriptors.keys());
    let added = 0;

    for (const wp of selection.selected) {
      const key = watchKey(wp);
      const existing = activeWatchers.get(key);
      if (existing) {
        existing.descriptor = wp;
        continue;
      }
      if (watchRetryTimers.has(key)) continue;
      if (installWatcher(wp, key)) added++;
      else scheduleWatchRetry(key);
    }

    let removed = 0;
    for (const key of activeWatchers.keys()) {
      if (nextKeys.has(key)) continue;
      closeWatcherEntry(key);
      removed++;
    }

    for (const key of recursiveWatchFallbacks.keys()) {
      if (nextKeys.has(key)) continue;
      recursiveWatchFallbacks.delete(key);
    }
    for (const [key, timer] of watchRetryTimers) {
      if (nextKeys.has(key)) continue;
      clearTimeout(timer);
      watchRetryTimers.delete(key);
    }
    for (const key of watchProbeSignatures.keys()) {
      if (!activeProbeDescriptors.has(key)) watchProbeSignatures.delete(key);
    }

    if (added > 0 || removed > 0) {
      console.log(`[Watch] ${activeWatchers.size} paths are now being watched`);
    }
    serverPerf.configuredWatchPaths = watchPaths.length;
    serverPerf.canonicalWatchPaths = canonical.length;
    serverPerf.activeWatchPaths = activeWatchers.size;
    serverPerf.stableWatchPaths = selection.stable.filter((descriptor) => activeWatchers.has(watchKey(descriptor))).length;
    serverPerf.dynamicWatchPathsRequested = selection.requestedDynamic.length;
    serverPerf.dynamicWatchPaths = selection.dynamic.filter((descriptor) => activeWatchers.has(watchKey(descriptor))).length;
    serverPerf.dynamicWatchPathsDropped = Math.max(0, selection.requestedDynamic.length - selection.dynamic.length);
    serverPerf.probeWatchPaths = probes.length;
    serverPerf.recursiveWatchFallbacks = recursiveWatchFallbacks.size;
    // Even a changing topology must respect the /proc diagnostic TTL.
    sampleLinuxWatcherCount();
    return true;
  }

  function watchProbeStat(wp) {
    try {
      return fs.statSync(wp.path);
    } catch {
      return null;
    }
  }

  function watchProbeSignature(stat) {
    return stat ? `${stat.dev}:${stat.ino}:${Math.round(stat.mtimeMs)}:${stat.size}` : 'missing';
  }

  function runActiveWatchProbes() {
    if (getClientCount() === 0) return false;
    let changed = false;
    for (const [key, wp] of activeProbeDescriptors) {
      const signature = watchProbeSignature(watchProbeStat(wp));
      const previous = watchProbeSignatures.get(key);
      watchProbeSignatures.set(key, signature);
      serverPerf.probeScans++;
      if (previous === undefined || previous === signature) continue;
      serverPerf.probeChanges++;
      changed = true;
      markWatchDescriptorDirty(wp, `active-probe:${path.basename(wp.path)}`);
      if (wp.type === 'directory' || signature === 'missing' || previous === 'missing') debouncedWatchRefresh();
    }
    serverPerf.probeWatchPaths = activeProbeDescriptors.size;
    return changed;
  }

  // Close the gap between reading each transcript and installing its watcher.
  // Seed probes now so their first tick also catches later writes.
  function closeInitialWatchGap(startedAt) {
    for (const wp of latestWatchDescriptors) {
      if (!wp.dynamic || wp.type !== 'file') continue;
      const key = watchKey(wp);
      const stat = watchProbeStat(wp);
      if (activeProbeDescriptors.has(key)) watchProbeSignatures.set(key, watchProbeSignature(stat));
      if (stat && Math.round(stat.mtimeMs) >= startedAt) {
        markWatchDescriptorDirty(wp, 'initial-scan-write');
        debouncedBroadcast();
      }
    }
  }

  function cancelDynamicWatchRetirement() {
    if (dynamicWatchRetireTimer) clearTimeout(dynamicWatchRetireTimer);
    dynamicWatchRetireTimer = null;
  }

  function enableDynamicWatchers() {
    cancelDynamicWatchRetirement();
    dynamicWatchersEnabled = true;
  }

  function onLastWebSocketClient() {
    if (isShuttingDown()) return;
    if (dynamicWatchRetireTimer || !dynamicWatchersEnabled) return;
    dynamicWatchRetireTimer = setTimeout(() => {
      dynamicWatchRetireTimer = null;
      if (getClientCount() > 0) return;
      dynamicWatchersEnabled = false;
      applyWatchPaths();
    }, WATCH_ZERO_CLIENT_GRACE_MS);
  }

  function watcherTopologySnapshot() {
    return {
      installed: activeWatchers.size,
      stableInstalled: serverPerf.stableWatchPaths,
      dynamicInstalled: serverPerf.dynamicWatchPaths,
      dynamicEnabled: dynamicWatchersEnabled,
      probes: activeProbeDescriptors.size,
      fallbacks: recursiveWatchFallbacks.size,
      recentFailures: serverPerf.watchFailureDetails.slice(),
    };
  }

  function updateCanonicalActiveProjects(sessions = []) {
    const projects = [];
    const seen = new Set();
    for (const session of sessions) {
      const project = session?.project;
      if (!project || seen.has(project)) continue;
      seen.add(project);
      projects.push(project);
      if (projects.length >= GIT_STATE_MAX_PROJECTS) break;
    }
    lastCanonicalActiveProjects.clear();
    projects.forEach((project) => lastCanonicalActiveProjects.add(project));
  }

  function activeGitProjects() {
    return Array.from(lastCanonicalActiveProjects).slice(0, GIT_STATE_MAX_PROJECTS);
  }

  // Share bounded ref metadata with enrichment without adding watchers.
  function scanActiveProjectGitState() {
    if (getClientCount() === 0) return;
    const now = Date.now();
    if (now - lastGitStateScanAt < GIT_STATE_SCAN_INTERVAL_MS) return;
    lastGitStateScanAt = now;

    const projects = activeGitProjects();
    serverPerf.gitStateScans++;
    serverPerf.gitStateProjects += projects.length;
    const activeProjects = new Set(projects);
    for (const project of activeProjectGitState.keys()) {
      if (!activeProjects.has(project)) activeProjectGitState.delete(project);
    }

    const changedProjects = [];
    for (const project of projects) {
      const signature = projectGitStateSignature(project);
      if (!signature) continue;
      const previous = activeProjectGitState.get(project);
      activeProjectGitState.set(project, signature);
      if (previous && previous !== signature) changedProjects.push(project);
    }

    for (const project of changedProjects) {
      markProviderDataDirty({
        provider: null,
        path: project,
        kind: 'git',
        reason: 'git-state',
        project,
      });
    }
    serverPerf.gitStateChanges += changedProjects.length;
  }

  function getWatchPerf() {
    return {
      recursiveWatchFallbackDetails: Array.from(recursiveWatchFallbacks.values()).map((fallback) => ({
        path: fallback.wp.path,
        provider: fallback.wp.provider || null,
        filters: fallback.wp.filters || (fallback.wp.filter ? [fallback.wp.filter] : []),
        baselinePending: Boolean(fallback.baselinePending),
        lastScanAt: fallback.lastScanAt || null,
        lastSignatureAt: fallback.lastSignatureAt || null,
        lastForcedAt: fallback.lastForcedAt || null,
        entriesScanned: fallback.entriesScanned || 0,
        lastError: fallback.lastError || null,
      })),
      cacheSizes: {
        activeProjectGitState: { entries: activeProjectGitState.size },
        watchFallbacks: { entries: recursiveWatchFallbacks.size },
        watchProbeSignatures: { entries: watchProbeSignatures.size },
        activeProbeDescriptors: { entries: activeProbeDescriptors.size },
        watchRetries: { entries: watchRetryTimers.size },
      },
    };
  }

  function clearWatchers() {
    for (const timer of watchRetryTimers.values()) clearTimeout(timer);
    watchRetryTimers.clear();
    for (const key of Array.from(activeWatchers.keys())) closeWatcherEntry(key);
    recursiveWatchFallbacks.clear();
    watchProbeSignatures.clear();
    selectedWatchDescriptors.clear();
    activeProbeDescriptors.clear();
  }

  return {
    applyWatchPaths,
    cancelDynamicWatchRetirement,
    canonicalizeWatchDescriptors,
    clearWatchers,
    closeInitialWatchGap,
    dirtyDescriptorForWatch,
    get dynamicWatchersEnabled() { return dynamicWatchersEnabled; },
    enableDynamicWatchers,
    getWatchFallbackSignature,
    getWatchPerf,
    onLastWebSocketClient,
    runActiveWatchProbes,
    runRecursiveWatchFallbackChecks,
    scanActiveProjectGitState,
    selectProbeDescriptors,
    selectWatchDescriptors,
    updateCanonicalActiveProjects,
    watcherTopologySnapshot,
  };
}

module.exports = {
  createWatchTopology,
  WATCH_ACTIVE_PROBE_CAP,
  WATCH_DYNAMIC_CAP,
  WATCH_FALLBACK_MAX_AGE_MS,
  WATCH_FALLBACK_MAX_ENTRIES,
};
