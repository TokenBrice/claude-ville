/**
 * PID session registry, teams/inboxes, project directory, task group, and
 * watch-path resolution helpers for the Claude Code adapter.
 */
const fs = require('fs');
const path = require('path');
const {
  noteReadFailure,
  readStateWindow,
  stateFileStat,
  statCacheKey,
  TORN_JSON,
  trimCache,
} = require('../shared');

const TEAM_MEMBERSHIP_WARNED_MAX = 256;

// ─── PID Session Registry Helpers ──────────────────────────

function registryWaitReason(value) {
  if (typeof value !== 'string') return null;
  const reason = value.split(':', 1)[0].trim().toLowerCase();
  if (reason === 'approve plan') return 'plan_review';
  if (/^approve(?:\s|$)/.test(reason) || reason === 'sandbox request') return 'approval';
  if (reason === 'input needed' || reason === 'dialog open') return 'question';
  return null;
}

function readMetadata(file, stat = stateFileStat(file)) {
  const limit = 64 * 1024;
  if (!stat || stat.size > limit) return null;
  try {
    const text = readStateWindow(file, stat, limit);
    if (text === null) noteReadFailure({ code: TORN_JSON }, file);
    return JSON.parse(text);
  } catch (error) {
    noteReadFailure(error, file);
    return null;
  }
}

function readRegistryFile(file, stat, filename, now) {
  const meta = readMetadata(file, stat);
  const sessionId = typeof meta?.sessionId === 'string' ? meta.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 256) return null;
  const name = typeof meta.name === 'string' ? meta.name.trim() : '';
  // `nameSource: 'user'` marks a `/rename`; other names are derived from the project,
  // or, for a session T3 Code / Hobotnica runs, its thread title at launch (`'auto'`).
  const record = {
    sessionId,
    name,
    userNamed: Boolean(name) && meta.nameSource === 'user',
    t3: meta.entrypoint === 't3-code',
    hobotnica: meta.entrypoint === 'hobotnica',
  };
  const { pid, procStart, status, statusUpdatedAt: at } = meta;
  const waitReason = registryWaitReason(meta.waitingFor);
  if (!Number.isSafeInteger(pid) || pid <= 0 || filename !== `${pid}.json`
    || typeof procStart !== 'string' || !/^\d{1,20}$/.test(procStart)
    || !Number.isSafeInteger(at) || at <= 0 || at > now
    || !['busy', 'waiting', 'idle'].includes(status) || (status === 'waiting' && !waitReason)) return record;
  const startedAt = Number.isSafeInteger(meta.startedAt) && meta.startedAt <= now ? meta.startedAt : null;
  return { ...record, pid, procStart, startedAt, status, at, waitReason };
}

// A session T3 Code runs whose thread the operator renamed takes the thread's
// current title and counts as named, like a `/rename`; a `/rename` still wins.
function sessionNaming(record, t3Titles) {
  const t3Title = record?.userNamed ? null : t3Titles.get(record?.sessionId.toLowerCase());
  return { name: t3Title || record?.name || null, userNamed: record?.userNamed === true || Boolean(t3Title) };
}

function readSessionRegistry(sessionsDir, previousFiles, previousSessions, readProcess, now, cutoff) {
  const files = new Map();
  const byId = new Map();
  for (const [id, record] of previousSessions) {
    if (record.endedAt != null && record.endedAt >= cutoff) byId.set(id, record);
  }
  let dir;
  try {
    if (fs.realpathSync(sessionsDir) !== sessionsDir) return { files, byId };
    dir = fs.opendirSync(sessionsDir);
    for (let i = 0, entry; i < 1024 && (entry = dir.readSync()); i++) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const file = path.join(sessionsDir, entry.name);
      const stat = stateFileStat(file);
      if (!stat) continue;
      const key = statCacheKey(file, stat);
      const previous = previousFiles.get(file);
      const record = previous?.key === key ? previous.record : readRegistryFile(file, stat, entry.name, now);
      if (!record) continue;
      const proc = record.status ? readProcess(record.pid) : null;
      const live = Boolean(proc && !proc.dead && proc.start === record.procStart);
      const sameProcess = previous?.record.procStart === record.procStart && previous?.record.sessionId === record.sessionId;
      // A reused pid on first sight is stale metadata. After a confirmed live
      // observation its disappearance (including reuse) is an observed exit.
      const reused = proc?.start && proc.start !== record.procStart;
      const gone = (proc?.dead && !reused) || (sameProcess && previous.live && reused);
      let endedAt = null;
      let endEvidenceAt = null;
      const current = byId.get(record.sessionId);
      if (!live && sameProcess && previous.endedAt) {
        endedAt = previous.endedAt;
        endEvidenceAt = previous.endEvidenceAt;
      } else if (!live && current?.endedAt && current.pid === record.pid && current.procStart === record.procStart) {
        endedAt = current.endedAt;
        endEvidenceAt = current.endEvidenceAt;
      } else if (gone) {
        endedAt = now;
        // Cold discovery of a dead pid cannot date its exit past a later turn.
        endEvidenceAt = sameProcess && previous.live ? now : record.at;
      }
      files.set(file, { key, record, live, endedAt, endEvidenceAt });
      const observed = { ...record, file, status: live ? record.status : null, endedAt, endEvidenceAt };
      // Resuming a session can leave its previous pid file behind.
      if (current?.status && !live) continue;
      if (current?.endedAt && !live && !endedAt) continue;
      if (!current || (live && !current.status) || (record.at || 0) >= (current.at || 0)) {
        byId.set(record.sessionId, observed);
      }
    }
  } catch (error) { noteReadFailure(error, sessionsDir); }
  finally { dir?.closeSync(); }
  // Claude Code removes its file as it quits. A file that is gone, or caught
  // half written, leaves it to the process whether the session still runs.
  for (const [file, { key, record, live }] of previousFiles) {
    if (!live || files.has(file)) continue;
    const proc = readProcess(record.pid);
    const gone = proc ? proc.dead === true || proc.start !== record.procStart : !fs.existsSync(file);
    const endedAt = gone ? now : null;
    files.set(file, { key, record, live: !gone, endedAt, endEvidenceAt: endedAt });
    if (byId.get(record.sessionId)?.status) continue;
    byId.set(record.sessionId, { ...record, file, status: gone ? null : record.status, endedAt, endEvidenceAt: endedAt });
  }
  return { files, byId };
}

// Hobotnica and T3 Code stop an idle provider process between turns. Once the
// turn has closed, that exit ends the process, not the conversation.
function keepsThreadOpen(record, session) {
  return (record.hobotnica || record.t3) && session.turnState === 'awaiting_input';
}

// A live process keeps its session present, idle at the prompt too.
function registryKeepsSession(record, cutoff) {
  if (record?.status) return true;
  return record?.endedAt != null && record.endEvidenceAt >= cutoff;
}

// When the process that runs a session's crew started, or was seen gone.
// Nothing launched or last heard from before then still runs.
function crewProcessFloor(registry, sessionId, turnStartedAt = 0) {
  const record = registry.get(sessionId);
  if (record?.endedAt) return record.endEvidenceAt >= (turnStartedAt || 0) ? record.endedAt : 0;
  return record?.status ? record.startedAt || 0 : 0;
}

function isRegistrySettled(registry, session, crewEnded) {
  if (session.provider !== 'claude') return false;
  if (session.agentType !== 'main') return session.sessionId === `subagent-${session.agentId}` && crewEnded(session);
  const record = registry.get(session.sessionId);
  const since = session.pendingSince || session.turnStartedAt || 0;
  if (record?.endedAt) return !keepsThreadOpen(record, session) && record.endEvidenceAt >= since;
  return record?.status === 'idle' && record.at >= since;
}

function hasRegistryProcessChanged(registryFiles, readProcess) {
  for (const { record, live } of registryFiles.values()) {
    if (!live) continue;
    const proc = readProcess(record.pid);
    if (proc?.dead || proc?.start !== record.procStart) return true;
  }
  return false;
}

// ─── Teams & Inboxes Resolution ────────────────────────────

function createClaudeTeamsStore({ teamsDir }) {
  const directories = new Map();
  const membershipCache = { signature: '', value: new Map(), leads: new Map() };
  const membershipWarned = new Set();
  const teamsCache = { signature: '', value: [] };

  function directorySignature(dirPath, { recursive = false, extension = '' } = {}) {
    try {
      if (!fs.existsSync(dirPath)) return 'missing';
      const parts = [];
      const walk = (current, depth = 0) => {
        const key = statCacheKey(current, fs.statSync(current));
        let cached = directories.get(current);
        if (cached?.key !== key) {
          const entries = fs.readdirSync(current, { withFileTypes: true })
            .filter(entry => !entry.name.startsWith('.'))
            .sort((a, b) => a.name.localeCompare(b.name));
          cached = { key, entries };
          directories.set(current, cached);
          trimCache(directories, 2048);
        }
        parts.push(key);
        if (path.basename(current) === 'inboxes') return;
        const { entries } = cached;
        for (const entry of entries) {
          const fullPath = path.join(current, entry.name);
          if (entry.isDirectory()) {
            if (recursive && depth < 4) walk(fullPath, depth + 1);
            continue;
          }
          if (extension && !entry.name.endsWith(extension)) continue;
          try {
            const stat = fs.statSync(fullPath);
            parts.push(statCacheKey(fullPath, stat));
          } catch { /* ignore */ }
        }
      };
      walk(dirPath);
      return parts.join('|');
    } catch {
      return 'error';
    }
  }

  function readTeamMembership() {
    const signature = directorySignature(teamsDir, { recursive: true, extension: '.json' });
    if (membershipCache.signature === signature) return membershipCache.value;
    const members = new Map();
    membershipCache.leads = new Map();
    if (!fs.existsSync(teamsDir)) return members;
    try {
      const teamDirs = fs.readdirSync(teamsDir, { withFileTypes: true })
        .filter(dir => dir.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      const collisions = new Map();
      for (const teamDir of teamDirs.slice(0, 512)) {
        const config = readMetadata(path.join(teamsDir, teamDir.name, 'config.json'));
        if (Number.isSafeInteger(config?.leadProcess?.pid) && typeof config.leadProcess.procStart === 'string'
          && /^\d{1,20}$/.test(config.leadProcess.procStart)
          && typeof config.leadSessionId === 'string' && config.leadSessionId.length <= 256) {
          membershipCache.leads.set(`${config.leadProcess.pid}:${config.leadProcess.procStart}`, config.leadSessionId);
        }
      }
      for (const teamDir of teamDirs) {
        const inboxDir = path.join(teamsDir, teamDir.name, 'inboxes');
        if (!fs.existsSync(inboxDir)) continue;
        let inboxFiles;
        try {
          inboxFiles = fs.readdirSync(inboxDir)
            .filter(file => file.endsWith('.json') && !file.startsWith('.'))
            .sort();
        } catch {
          continue;
        }
        for (const file of inboxFiles) {
          const agentName = path.basename(file, '.json');
          if (!agentName) continue;
          const previous = members.get(agentName);
          if (previous && previous !== teamDir.name) {
            const list = collisions.get(agentName) || [previous];
            list.push(teamDir.name);
            collisions.set(agentName, list);
          }
          members.set(agentName, teamDir.name);
        }
      }

      for (const [agentName, teams] of collisions.entries()) {
        const winner = members.get(agentName);
        const key = `${agentName}|${teams.slice().sort().join(',')}|${winner}`;
        if (membershipWarned.has(key)) continue;
        membershipWarned.add(key);
        while (membershipWarned.size > TEAM_MEMBERSHIP_WARNED_MAX) {
          membershipWarned.delete(membershipWarned.values().next().value);
        }
        console.warn(`[claude adapter] agentName "${agentName}" appears in multiple teams: ${teams.join(', ')}; using ${winner}`);
      }
    } catch { /* ignore */ }
    membershipCache.signature = signature;
    membershipCache.value = members;
    return members;
  }

  function getTeams() {
    const signature = directorySignature(teamsDir, { recursive: true, extension: '.json' });
    if (teamsCache.signature === signature) return teamsCache.value;
    if (!fs.existsSync(teamsDir)) return [];
    const teams = [];
    try {
      const teamDirs = fs.readdirSync(teamsDir, { withFileTypes: true })
        .filter(d => d.isDirectory());
      for (const dir of teamDirs) {
        const configPath = path.join(teamsDir, dir.name, 'config.json');
        try {
          if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            teams.push({ teamName: dir.name, ...config });
          }
        } catch {
          teams.push({ teamName: dir.name, error: 'parse failed' });
        }
      }
    } catch { /* ignore */ }
    teamsCache.signature = signature;
    teamsCache.value = teams;
    return teams;
  }

  function invalidate() {
    directories.clear();
    membershipCache.signature = '';
    membershipCache.value = new Map();
    teamsCache.signature = '';
    teamsCache.value = [];
  }

  function clear() {
    invalidate();
    membershipWarned.clear();
    membershipCache.leads.clear();
  }

  return {
    readTeamMembership,
    getLeads: () => membershipCache.leads,
    getTeams,
    getWarningsCount: () => membershipWarned.size,
    invalidate,
    clear,
  };
}

// ─── Project Path & Task Group Helpers ─────────────────────

// Claude names a project directory by replacing every non-alphanumeric
// character of its path with '-' (older versions replaced only '/'), so the
// name cannot be decoded: `.worktrees`, dots and hyphens are lost.
function encodeClaudeProjectDir(projectPath) {
  return String(projectPath || '').replace(/[^a-zA-Z0-9]/g, '-');
}

function createProjectDirNameResolver({ projectsDir }) {
  const cache = new Map();
  return {
    resolve(projectPath) {
      const encoded = encodeClaudeProjectDir(projectPath);
      const legacy = String(projectPath || '').replace(/\//g, '-');
      if (encoded === legacy) return encoded;
      const now = Date.now();
      const cached = cache.get(projectPath);
      if (cached && now - cached.at < 30_000) return cached.name;
      let name = encoded;
      if (!fs.existsSync(path.join(projectsDir, encoded)) && fs.existsSync(path.join(projectsDir, legacy))) name = legacy;
      cache.set(projectPath, { at: now, name });
      if (cache.size > 512) cache.delete(cache.keys().next().value);
      return name;
    },
    clear() {
      cache.clear();
    },
  };
}

function resolveProjectPathFromMap(projectPathMap, encodedProject, fallbackCwd = null) {
  const mapped = projectPathMap.get(encodedProject);
  if (mapped) return mapped;
  const cwd = typeof fallbackCwd === 'function' ? fallbackCwd() : fallbackCwd;
  return cwd || `/${encodedProject.replace(/^-/, '').replace(/-/g, '/')}`;
}

function createClaudeTasksStore({ tasksDir }) {
  const taskFiles = new Map();

  function readTaskGroup(groupName) {
    const groupDir = path.join(tasksDir, groupName);
    const tasks = [];
    try {
      const files = fs.readdirSync(groupDir).filter(f => f.endsWith('.json'));
      for (const file of files) {
        try {
          const target = path.join(groupDir, file);
          const stat = stateFileStat(target);
          if (!stat || stat.size > 64 * 1024) continue;
          const key = statCacheKey(target, stat);
          let cached = taskFiles.get(target);
          if (cached?.key !== key) {
            const task = readMetadata(target, stat);
            if (!task || typeof task !== 'object') continue;
            cached = { key, task };
            taskFiles.set(target, cached);
            trimCache(taskFiles, 2048);
          }
          tasks.push(cached.task);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return {
      groupName,
      tasks: tasks.sort((a, b) => Number(a.id || 0) - Number(b.id || 0)),
      count: tasks.length,
    };
  }

  function readTaskGroups() {
    if (!fs.existsSync(tasksDir)) return [];
    const taskGroups = [];
    try {
      const taskDirs = fs.readdirSync(tasksDir, { withFileTypes: true })
        .filter(d => d.isDirectory());
      for (const dir of taskDirs) taskGroups.push(readTaskGroup(dir.name));
    } catch { /* ignore */ }
    return taskGroups;
  }

  // SV-4: a scan projects only groups named after its own sessions, so it
  // reads just those directories. The full sweep (`getTasks`, `/api/tasks`)
  // grows with every session Claude Code ever ran: it never prunes the dir.
  function readActiveTaskGroups(sessions) {
    const taskGroups = [];
    if (!fs.existsSync(tasksDir)) return taskGroups;
    for (const groupName of new Set(sessions.map(session => String(session?.sessionId || '')))) {
      if (!groupName || groupName === '.' || groupName === '..' || path.basename(groupName) !== groupName) continue;
      try {
        if (!fs.lstatSync(path.join(tasksDir, groupName), { throwIfNoEntry: false })?.isDirectory()) continue;
      } catch { continue; }
      taskGroups.push(readTaskGroup(groupName));
    }
    return taskGroups;
  }

  return {
    readTaskGroups,
    readActiveTaskGroups,
    clear: () => taskFiles.clear(),
  };
}

// ─── Watch Path Collection ─────────────────────────────────

function collectClaudeWatchPaths({ claudeDir, historyFile, sessionsDir, teamsDir, sessions = [], projectDirName }) {
  const paths = [];
  const projectsDir = path.join(claudeDir, 'projects');

  // Stable roots only discover immediate children. Exact active files and
  // their shallow parents below provide append and rotation coverage without
  // subscribing to every historical transcript.
  if (fs.existsSync(claudeDir)) {
    paths.push({
      type: 'directory',
      path: claudeDir,
      filters: ['history.jsonl', 'projects', 'sessions', 'teams'],
      scope: 'discovery',
      kind: 'discovery',
    });
  }

  if (fs.existsSync(historyFile)) {
    paths.push({ type: 'file', path: historyFile, scope: 'discovery', kind: 'discovery', probe: true });
  }

  if (fs.existsSync(sessionsDir)) {
    paths.push({ type: 'directory', path: sessionsDir, filters: ['.json'], scope: 'discovery', kind: 'metadata' });
  }

  if (fs.existsSync(projectsDir)) {
    paths.push({ type: 'directory', path: projectsDir, scope: 'discovery', kind: 'discovery' });
  }

  if (fs.existsSync(teamsDir)) {
    paths.push({ type: 'directory', path: teamsDir, scope: 'discovery', kind: 'teams' });
    try {
      const teamDirs = fs.readdirSync(teamsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .slice(0, 64);
      for (const entry of teamDirs) {
        const teamDir = path.join(teamsDir, entry.name);
        paths.push({ type: 'directory', path: teamDir, filters: ['.json'], scope: 'recent', kind: 'teams' });
        const inboxDir = path.join(teamDir, 'inboxes');
        if (fs.existsSync(inboxDir)) {
          paths.push({ type: 'directory', path: inboxDir, filters: ['.json'], scope: 'recent', kind: 'teams' });
        }
      }
    } catch { /* ignore */ }
  }

  for (const session of sessions) {
    if (!session?.project || !session.sessionId) continue;
    const projectDir = path.join(projectsDir, projectDirName(session.project));
    const dirtyTarget = {
      kind: 'transcript',
      sessionId: session.sessionId,
      project: session.project,
    };
    paths.push({
      type: 'directory',
      path: projectDir,
      filters: ['.jsonl'],
      scope: 'recent',
      activity: session.lastActivity,
      ...dirtyTarget,
    });

    let sourcePath;
    const isNativeSubagent = (session.agentType === 'sub-agent' || session.agentType === 'workflow-subagent')
      && session.subagentKind !== 'delegate'
      && Boolean(session.agentId);
    if (isNativeSubagent) {
      const parentDir = path.join(projectDir, session.rootSessionId || session.parentSessionId || session.sessionId);
      const agentFile = `agent-${session.agentId}.jsonl`;
      sourcePath = session.workflowId
        ? path.join(parentDir, 'subagents', 'workflows', session.workflowId, agentFile)
        : path.join(parentDir, 'subagents', agentFile);
      paths.push({
        type: 'directory',
        path: path.dirname(sourcePath),
        filters: ['.jsonl'],
        scope: 'active',
        probe: true,
        activity: session.lastActivity,
        ...dirtyTarget,
      });
    } else {
      sourcePath = path.join(projectDir, `${session.sessionId}.jsonl`);
      paths.push({
        type: 'directory',
        path: path.join(projectDir, session.sessionId),
        scope: 'active',
        probe: true,
        activity: session.lastActivity,
        ...dirtyTarget,
      });
    }
    if (fs.existsSync(sourcePath)) {
      paths.push({
        type: 'file',
        path: sourcePath,
        scope: 'active',
        probe: true,
        activity: session.lastActivity,
        ...dirtyTarget,
      });
    }
  }

  return paths;
}

module.exports = {
  sessionNaming,
  readSessionRegistry,
  keepsThreadOpen,
  registryKeepsSession,
  crewProcessFloor,
  isRegistrySettled,
  hasRegistryProcessChanged,
  createClaudeTeamsStore,
  encodeClaudeProjectDir,
  createProjectDirNameResolver,
  resolveProjectPathFromMap,
  createClaudeTasksStore,
  collectClaudeWatchPaths,
};
