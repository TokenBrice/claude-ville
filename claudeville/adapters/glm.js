/**
 * GLM agent adapter (glm-cc-mcp)
 * Data source: ~/.local/state/glm-cc-mcp/ (GLM_CC_STATE_DIR)
 *
 * The glm-cc-mcp server runs every GLM agent as a headless Claude Code
 * (`claude -p` against z.AI's Anthropic-compatible endpoint) in a jail whose
 * CLAUDE_CONFIG_DIR is private to the thread, so no transcript reaches
 * ~/.claude. Its state directory is the only record:
 *
 *   journal.jsonl                    job events (queued / started / finished /
 *                                    cancelled), framed `\n{…}\n`, shared by
 *                                    every server
 *   jobs/<job_id>/mission.txt        the prompt the caller sent
 *   threads/<thread_id>.json         the thread: Claude Code's session id and
 *                                    the cwd it runs in
 *   threads/<thread_id>/home/projects/<cwd slug>/<session>.jsonl
 *                                    Claude Code's own transcript, appended live
 *
 * One thread is one villager: `continue` resumes the same Claude Code session.
 * The journal says whether a job runs, ended or failed; the transcript is read
 * with the Claude adapter's own path-based readers, by its pathname — but the
 * pathname is validated on every use (the exact expected path under the
 * resolved state root, a regular file, no symlink anywhere on the chain) and
 * every single read is bracketed by a dev/ino check that fails closed and
 * purges the shared caches. Nothing a jailed agent plants in the thread home
 * — the one directory it may write — can steer a read anywhere else, except
 * by winning a double swap around one read: a known, accepted risk (display
 * only, local, and it must beat both checks of that one bracket).
 */
const fs = require('fs');
const { cachedStateQuery, resolveSourceDbPaths, stateDbWatchPaths } = require('./lib/t3StateDb');
const { normalizedIdsKey } = require('./lib/t3Lineage');
const { createClaudeMcpRecordApplier, createMcpJournal, groupStartedJobs } = require('./lib/mcpJournal');
const { t3ProviderAliases } = require('./lib/providerIdentity');
const path = require('path');
const os = require('os');
const { claudeTranscript } = require('./claude');
const { deriveTurnState } = require('./turnState');
const { pickDialogue } = require('./dialogue');
const { createGlmTranscriptReader } = require('./lib/glmTranscript');
const { reduceStandaloneAcpJson } = require('./lib/glmProjection');
const {
  readT3AcpGlmSessionDetail,
  readT3AcpGlmSessions,
  readT3ActiveDelegates,
  readT3Lineage,
  readT3RenamedTitles,
  t3StateDbExists,
} = require('./t3code');
const {
  createDetailResponse,
  recentMcpJobs,
  mcpJobOwnerAlive,
  noteReadFailure,
  TORN_JSON,
  sessionFileReadFailed,
  sessionFromFiles,
  statCacheKey,
  sameStateVersion,
  trimCache,
  mtimeOf,
  stripSessionIdPrefix,
} = require('./shared');

const STATE_DIR = process.env.CLAUDEVILLE_GLM_STATE_DIR
  || process.env.GLM_CC_STATE_DIR
  || path.join(os.homedir(), '.local', 'state', 'glm-cc-mcp');
const JOURNAL_FILE = path.join(STATE_DIR, 'journal.jsonl');
const JOBS_DIR = path.join(STATE_DIR, 'jobs');
const THREADS_DIR = path.join(STATE_DIR, 'threads');
// What Hobotnica calls the GLM agent whose session files are read below.
const HOBOTNICA_GLM_PROVIDERS = t3ProviderAliases('zai');
const ACP_JSON_MAX_BYTES = 16 * 1024 * 1024;

function acpGlmSessionDir() {
  return process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR
    || path.join(os.homedir(), '.local', 'state', 'glm-acp-agent', 'sessions');
}

// Ids the server mints (`<prefix>_<base36 ms>_<8 hex>`); anything else in the
// journal never becomes a path.
const JOB_ID = /^glm_[a-z0-9]+_[0-9a-f]{8}$/;
const THREAD_ID = /^glmth_[a-z0-9]+_[0-9a-f]{8}$/;
const CACHE_MAX = 256;
const FAILED_STATUSES = new Set(['failed', 'timeout', 'crashed']);

// ─── Journal ────────────────────────────────────────────

const journal = createMcpJournal(JOURNAL_FILE, {
  source: 'glm',
  project: groupStartedJobs,
  applyRecord: createClaudeMcpRecordApplier({
    jobIdPattern: JOB_ID,
    threadIdPattern: THREAD_ID,
    endEvents: new Set(['finished', 'cancelled']),
    applyEnd(job, record) {
      job.status = String(record.status || record.event);
    },
  }),
});

const { transcriptLookup, readTranscript, readMission, readGlmTokenUsage } = createGlmTranscriptReader({
  stateDir: STATE_DIR,
  threadsDir: THREADS_DIR,
  jobsDir: JOBS_DIR,
  cacheMax: CACHE_MAX,
  claudeTranscript,
});

// ─── Session assembly ───────────────────────────────────

function buildSession(threadId, jobs, { now, activeThresholdMs }) {
  const job = jobs[jobs.length - 1];
  // A completed job's last activity is its end record, so its expiry is
  // decided before the thread's metadata or transcript is ever read.
  if (job.endedAt != null && now - job.endedAt > activeThresholdMs) return null;
  const live = !job.endedAt && mcpJobOwnerAlive(job);
  const { file, target } = transcriptLookup(threadId);
  const threadFile = path.join(THREADS_DIR, `${threadId}.json`);
  const lastActivity = job.endedAt || Math.max(job.startedAt, target ? mtimeOf(file) : 0);
  // A live job stays however quiet it is: a long model call or build writes
  // nothing until it ends.
  if (!live && now - lastActivity > activeThresholdMs) return null;

  const sessionId = `zai-${threadId}`;
  const project = job.workspace || null;
  const summary = readTranscript(target, f => claudeTranscript.summary(f, project));
  const model = summary.model || job.model || 'glm';
  const projection = readTranscript(target, f => claudeTranscript.projection(f, project, model, 'zai'));
  // Claude Code prices a GLM model it does not know; the registry's z.AI rate
  // estimates the cost instead.
  delete projection.cost;
  delete projection.estimatedCost;
  let turn;
  if (job.endedAt) {
    turn = { ...deriveTurnState({ turnEnded: true, turnEndedAt: job.endedAt }), turnStartedAt: job.startedAt };
  } else if (!live) {
    // No end record and no server: it stopped, and nothing says how.
    turn = { ...deriveTurnState({ known: false }), turnStartedAt: job.startedAt };
  } else {
    turn = readTranscript(target, f => claudeTranscript.turnState(f, null, now));
    // The server says the job runs; before Claude Code's first answer the
    // transcript cannot, and a continued thread still carries the previous
    // job's closed turn until the new job writes.
    if (turn.turnState === 'unknown'
      || (turn.turnState === 'awaiting_input' && turn.awaitingSince != null && turn.awaitingSince < job.startedAt)) {
      turn = { ...deriveTurnState({}), turnStartedAt: job.startedAt };
    }
  }
  const failed = FAILED_STATUSES.has(job.status);

  return sessionFromFiles({
    ...projection,
    ...turn,
    sessionId,
    provider: 'zai',
    agentId: threadId,
    agentType: 'main',
    agentName: [...jobs].reverse().find(item => item.label)?.label || null,
    headless: true,
    model,
    reasoningEffort: job.effort,
    status: 'active',
    lastActivity,
    project,
    lastTool: summary.lastTool,
    lastToolInput: summary.lastToolInput,
    lastMessage: summary.lastMessage,
    lastPrompt: projection.lastPrompt || readMission(job.jobId),
    turnStartedAt: turn.turnStartedAt || job.startedAt,
    lastTurnDurationMs: job.durationMs ?? projection.lastTurnDurationMs ?? null,
    // The server's own failure record closes the turn in error.
    apiError: failed
      ? { kind: job.errorKind || job.status, status: null, at: job.endedAt }
      : (job.endedAt ? null : turn.apiError || null),
    dialogue: summary.dialogue,
    tokenUsage: readGlmTokenUsage(target, model),
    lastResults: readTranscript(target, f => claudeTranscript.toolResults(f, sessionId)),
    gitEvents: target ? readTranscript(target, f => claudeTranscript.gitEvents(f, { provider: 'zai', sessionId, project })) : [],
    subagentKind: 'mcp',
    parentSessionId: null,
  }, JOURNAL_FILE, file, sessionFileReadFailed(threadFile, TORN_JSON) ? null : threadFile, path.join(JOBS_DIR, job.jobId, 'mission.txt'));
}

// ─── Standalone ACP GLM JSON sessions ──────────────────

const _acpJsonCache = new Map();

function readStandaloneAcpJsonFile(filePath, lstat, detail = false) {
  if (!lstat?.isFile() || lstat.size > ACP_JSON_MAX_BYTES) return null;
  const key = statCacheKey(filePath, lstat);
  const cached = _acpJsonCache.get(filePath);
  if (cached?.key === key && (!detail || cached.parsed?.detail)) {
    _acpJsonCache.delete(filePath);
    _acpJsonCache.set(filePath, cached);
    return cached.parsed;
  }

  let data = null;
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !sameStateVersion(lstat, stat)) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== stat.size || !sameStateVersion(stat, fs.fstatSync(fd))) return null;
    data = JSON.parse(buffer.toString('utf8', 0, offset));
  } catch (error) {
    noteReadFailure(error, filePath);
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  // Standalone ACP persists a single JSON object, not an append-only
  // journal. Keep timing hints only across growth of the same snapshot.
  const prior = cached?.stat;
  const continued = prior && prior.dev === lstat.dev && prior.ino === lstat.ino
    && prior.size <= lstat.size && prior.mtimeMs <= lstat.mtimeMs;
  const parsed = reduceStandaloneAcpJson(filePath, data, lstat.mtimeMs, continued ? cached.parsed : null, detail);
  _acpJsonCache.delete(filePath);
  _acpJsonCache.set(filePath, { key, stat: lstat, parsed });
  trimCache(_acpJsonCache, CACHE_MAX);
  return parsed;
}

function readStandaloneAcpGlmSessions(activeThresholdMs, { now = Date.now(), excludeNativeIds = new Set() } = {}) {
  const dir = acpGlmSessionDir();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    noteReadFailure(error, dir);
    return [];
  }

  const threshold = activeThresholdMs == null ? null : Math.max(0, Number(activeThresholdMs) || 0);
  const sessions = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const baseId = entry.name.slice(0, -'.json'.length).toLowerCase();
    if (excludeNativeIds.has(baseId)) continue;
    const filePath = path.join(dir, entry.name);
    let lstat;
    try {
      lstat = fs.lstatSync(filePath);
    } catch (error) {
      noteReadFailure(error, filePath);
      continue;
    }
    if (!lstat.isFile()) continue;
    if (threshold != null && now - lstat.mtimeMs > threshold) continue;
    const record = readStandaloneAcpJsonFile(filePath, lstat);
    if (!record) continue;
    if (excludeNativeIds.has(record.nativeId.toLowerCase())) continue;
    if (threshold != null && now - record.lastActivity > threshold) continue;
    const dialogue = pickDialogue(record.dialogueCandidates, { now });
    sessions.push(sessionFromFiles({
      ...record.session,
      dialogue: dialogue ? { ...dialogue } : null,
      workingSet: record.session.workingSet.map(item => ({ ...item })),
      lastResults: record.session.lastResults.map(item => ({ ...item })),
      gitEvents: record.session.gitEvents.slice(),
      todos: record.session.todos.map(item => ({ ...item })),
    }, filePath));
  }
  // The files name no parent. Hobotnica knows which lead started each one.
  const ids = sessions.map(session => session.agentId);
  const lineage = readT3Lineage(HOBOTNICA_GLM_PROVIDERS, ids);
  const titles = readT3RenamedTitles(HOBOTNICA_GLM_PROVIDERS, ids);
  for (const session of sessions) {
    const id = session.agentId.toLowerCase();
    const link = lineage.get(id);
    if (titles.has(id)) {
      session.agentName = titles.get(id);
      session.userNamed = true;
    }
    if (!link) continue;
    session.parentSessionId = link.parentSessionId;
    session.agentType = 'sub-agent';
    session.subagentKind = 'delegate';
    session.headless = true;
    if (!session.userNamed) session.agentName = link.title || session.agentName;
  }
  return sessions;
}

function readStandaloneAcpGlmDetail(nativeId, project = null) {
  const cleanId = String(nativeId || '').trim();
  if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('\0') || cleanId === '.' || cleanId === '..') {
    return null;
  }
  const dir = acpGlmSessionDir();
  const filePath = path.join(dir, `${cleanId}.json`);
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  const record = readStandaloneAcpJsonFile(filePath, lstat, true);
  if (!record) return null;
  return {
    ...record.detail,
    project: record.detail.project || project || '',
    toolHistory: record.detail.toolHistory.map(item => ({ ...item })),
    messages: record.detail.messages.map(item => ({ ...item })),
    gitEvents: record.detail.gitEvents.slice(),
  };
}

// A bulk thread metadata refresh can make every finished job look recent.
// Scope the shared projection reader's dirty thread set before it ranks
// turn items. Schemas without run clocks use the reader's own
// thread/provider cutoff. Both paths leave detail queries unrestricted.
function scopeGlmDiscovery(dbPath, cutoffMs, key, children) {
  return cachedStateQuery(dbPath, `glmDiscoveryScope:${key}`, (db, schema) => {
    const discovery = db.glmDiscovery;
    const runs = schema.columns.get('orchestration_v2_projection_runs');
    const threads = schema.columns.get('orchestration_v2_projection_threads');
    const provider = ['default_provider', 'provider_instance_id'].find(name => threads?.has(name));
    if (!provider || !runs?.has('completed_at') || !runs.has('status')) return discovery;
    const cached = discovery.get(key);
    const reuse = cached && (cached.cutoffMs === null || cutoffMs >= cached.cutoffMs);
    const dirty = reuse ? cached.dirty : null;
    if (dirty && !dirty.size) return discovery;
    if (dirty) {
      // Refresh child links even when the parent itself just expired.
      for (const record of cached.records) if (dirty.has(record.parentThreadId)) dirty.add(record.threadId);
    }

    // Exclude a thread only if every run is terminal and expired. A quiet
    // live run or a missing completion stamp must still reach discovery.
    // A delegate can also hold a finished parent open.
    const params = dirty ? [JSON.stringify([...dirty])] : [];
    params.push(cutoffMs - 1);
    if (children.length) params.push(JSON.stringify(children));
    const candidates = db.prepare(`
      WITH candidates AS (
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE ${dirty ? 'thread_id IN (SELECT value FROM json_each(?)) AND' : ''}
          (${provider} LIKE '%glm%' OR (json_valid(payload_json) AND json_extract(payload_json, '$.modelSelection.model') LIKE '%glm%'))
      )
      SELECT thread_id FROM candidates
      EXCEPT
      SELECT thread_id FROM orchestration_v2_projection_runs
      WHERE thread_id IN (SELECT thread_id FROM candidates)
      GROUP BY thread_id
      HAVING MIN(CASE WHEN status IN ('completed','failed','cancelled','interrupted','rolled_back')
        AND (CASE WHEN typeof(completed_at) IN ('integer','real')
          THEN CASE WHEN completed_at > 1e12 THEN completed_at ELSE completed_at * 1000 END
          ELSE (julianday(completed_at) - 2440587.5) * 86400000 END) < ?
        THEN 1 ELSE 0 END) = 1
      ${children.length ? `UNION
        SELECT json_extract(payload_json, '$.lineage.parentThreadId') FROM orchestration_v2_projection_threads
        WHERE thread_id IN (SELECT value FROM json_each(?))
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.lineage.parentThreadId') IN (SELECT thread_id FROM candidates)` : ''}
    `).all(...params);
    const records = dirty ? cached.records.filter(record => !dirty.has(record.threadId)) : [];
    discovery.set(key, { cutoffMs, records, dirty: new Set(candidates.map(row => row.thread_id)) });
    return discovery;
  }, null);
}

function activeGlmProjections(threshold, now, delegates) {
  const keepSessionIds = new Set([...delegates.keys()].filter(id => id.startsWith('zai-')));
  const key = JSON.stringify(normalizedIdsKey([...keepSessionIds].map(id => stripSessionIdPrefix(id, 'zai'))));
  const children = [...keepSessionIds].flatMap(id => delegates.get(id).children.map(child => child.childThreadId));
  const cutoffMs = now - threshold;
  const caches = resolveSourceDbPaths().map(file => scopeGlmDiscovery(file, cutoffMs, key, children));
  const sessions = readT3AcpGlmSessions(threshold, { now, keepSessionIds });
  if (!sessions.length) {
    // Release only GLM records. Keep the empty watermark so an idle poll
    // doesn't restart discovery or reset another provider's SQLite reader.
    for (const cache of caches) {
      if (!cache) continue;
      for (const other of cache.keys()) if (other !== key) cache.delete(other);
      const entry = cache.get(key);
      if (entry?.records.length && !entry.dirty.size && entry.records.every(record => !record.isLive && record.lastActivity < cutoffMs)) {
        cache.set(key, { cutoffMs, records: [], dirty: new Set() });
      }
    }
  }
  return sessions;
}

// ─── Adapter class ──────────────────────────────────────

class GlmAdapter {
  get name() { return 'GLM MCP'; }
  get provider() { return 'zai'; }
  get homeDir() { return STATE_DIR; }

  isAvailable() {
    return [STATE_DIR, acpGlmSessionDir()].some(dir => {
      try {
        return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
      } catch (error) {
        noteReadFailure(error, dir);
        return false;
      }
    }) || t3StateDbExists('all', { reportFailure: true });
  }

  getActiveSessions(activeThresholdMs) {
    const now = Date.now();
    const sessions = [];
    for (const [threadId, jobs] of journal.read()) {
      const session = buildSession(threadId, jobs, { now, activeThresholdMs });
      if (session) sessions.push(session);
    }

    const t3ActiveDelegates = readT3ActiveDelegates();
    const t3Sessions = activeGlmProjections(activeThresholdMs ?? 120_000, now, t3ActiveDelegates);
    const seenNativeIds = new Set(t3Sessions.map(s => String(s.agentId || '').toLowerCase()).filter(Boolean));

    // Backfill todos from standalone ACP JSON if T3 turn_items lacked them.
    const acpDir = acpGlmSessionDir();
    for (const session of t3Sessions) {
      if (Array.isArray(session.todos) && session.todos.length > 0) continue;
      const cleanId = typeof session.agentId === 'string' ? session.agentId.trim() : '';
      if (!cleanId || cleanId.includes('/') || cleanId.includes('\\') || cleanId.includes('\0') || cleanId === '.' || cleanId === '..') continue;
      const candidatePath = path.join(acpDir, `${cleanId}.json`);
      try {
        const lstat = fs.lstatSync(candidatePath);
        const standalone = readStandaloneAcpJsonFile(candidatePath, lstat);
        if (standalone?.session?.todos?.length) {
          session.todos = standalone.session.todos.map(item => ({ ...item }));
        }
      } catch { /* optional standalone mirror */ }
    }

    const standaloneSessions = readStandaloneAcpGlmSessions(activeThresholdMs, {
      now,
      excludeNativeIds: seenNativeIds,
    });

    for (const session of [...t3Sessions, ...standaloneSessions]) {
      const delegates = t3ActiveDelegates.get(session.sessionId);
      if (delegates && delegates.count > 0) {
        session.backgroundPending = {
          count: delegates.count,
          kinds: ['agent'],
          since: delegates.since,
        };
        session.crewProgress = delegates.crewProgress;
      }
      sessions.push(session);
    }

    if (!t3Sessions.length && !standaloneSessions.length) {
      // Keep negative entries so idle capability probes are not parsed again.
      for (const [file, cached] of _acpJsonCache) if (cached.parsed) _acpJsonCache.delete(file);
    }
    return sessions.sort((a, b) => b.lastActivity - a.lastActivity);
  }

  getMcpJobs(threadId) { return journal.current.get(threadId); }

  getSessionDetail(sessionId, project) {
    const threadId = stripSessionIdPrefix(sessionId, 'zai');
    const jobs = journal.read().get(threadId);
    if (jobs) {
      const { target } = transcriptLookup(threadId);
      const latestJob = jobs[jobs.length - 1];
      return createDetailResponse({
        sessionId,
        project,
        jobs: recentMcpJobs(jobs),
        toolHistory: readTranscript(target, claudeTranscript.toolHistory),
        messages: readTranscript(target, claudeTranscript.recentMessages),
        finalMessage: readTranscript(target, f => claudeTranscript.finalMessage(f, project)),
        tokenUsage: readGlmTokenUsage(target, latestJob?.model || null),
      });
    }
    const t3Detail = readT3AcpGlmSessionDetail(threadId, project);
    if (t3Detail) return t3Detail;
    const standaloneDetail = readStandaloneAcpGlmDetail(threadId, project);
    if (standaloneDetail) return standaloneDetail;
    return createDetailResponse({ sessionId, project, jobs: [] });
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = stateDbWatchPaths();
    if (fs.existsSync(STATE_DIR)) {
      paths.push({ type: 'directory', path: STATE_DIR, filters: ['journal.jsonl'], scope: 'discovery', kind: 'discovery' });
    }
    if (fs.existsSync(JOURNAL_FILE)) {
      paths.push({ type: 'file', path: JOURNAL_FILE, scope: 'discovery', kind: 'discovery', probe: true });
    }
    const acpDir = acpGlmSessionDir();
    if (fs.existsSync(acpDir)) {
      paths.push({ type: 'directory', path: acpDir, filters: ['.json'], scope: 'discovery', kind: 'discovery' });
    }
    const threads = journal.current;
    for (const session of sessions) {
      const threadId = stripSessionIdPrefix(session.sessionId, 'zai');
      const jobs = threads.get(threadId);
      if (jobs) {
        const job = jobs[jobs.length - 1];
        if (!job || job.endedAt) continue;
        const { target } = transcriptLookup(threadId);
        if (!target) continue;
        paths.push({
          type: 'file',
          path: target.file,
          scope: 'active',
          kind: 'transcript',
          probe: true,
          activity: session.lastActivity,
          sessionId: session.sessionId,
          project: session.project,
        });
        continue;
      }
      if (threadId && !threadId.includes('/') && !threadId.includes('\\') && fs.existsSync(acpDir)) {
        const acpFile = path.join(acpDir, `${threadId}.json`);
        if (fs.existsSync(acpFile)) {
          paths.push({
            type: 'file',
            path: acpFile,
            scope: 'active',
            kind: 'transcript',
            probe: true,
            activity: session.lastActivity,
            sessionId: session.sessionId,
            project: session.project,
          });
        }
      }
    }
    return paths;
  }
}

module.exports = { GlmAdapter };
