const path = require('node:path');
const {
  deleteTailState,
  finiteOrNull,
  mcpJobOwnerAlive,
  readJsonLines,
  readStateRange,
  sameStateVersion,
  safeJsonParse,
  sessionFileReadFailed,
  stateFileStat,
  statCacheKey,
  tailGuard,
} = require('../shared');

const TAIL_LINES = 8000;
const WINDOW_BYTES = 4 * 1024 * 1024;
const CURSOR_SEEK_BYTES = 64 * 1024;
const RETAINED_COMPLETED_MS = 10 * 60 * 1000;

function cursorAt(file, stat) {
  const start = Math.max(0, stat.size - CURSOR_SEEK_BYTES);
  const bytes = readStateRange(file, stat, start, stat.size - start);
  if (!bytes) return null;
  const end = bytes.lastIndexOf(10) + 1;
  return { dev: stat.dev, ino: stat.ino, size: start + end, guard: tailGuard(bytes.subarray(0, end)) };
}

// Rotation, truncation, or a rewritten prefix invalidates the byte offset.
function consumeAppends(file, stat, cursor) {
  const valid = stat.dev === cursor.dev && stat.ino === cursor.ino && stat.size >= cursor.size;
  const start = valid ? cursor.size : 0;
  let guard = valid ? cursor.guard : Buffer.alloc(0);
  let offset = start - guard.length;
  let limit = Math.min(stat.size, start + WINDOW_BYTES);
  let bytes = readStateRange(file, stat, offset, limit - offset);
  if (!bytes) return null;
  if (!bytes.subarray(0, guard.length).equals(guard)) {
    offset = 0;
    guard = Buffer.alloc(0);
    limit = Math.min(stat.size, WINDOW_BYTES);
    bytes = readStateRange(file, stat, offset, limit);
    if (!bytes) return null;
  }

  const end = bytes.subarray(guard.length).lastIndexOf(10) + 1 + guard.length;
  return {
    text: bytes.toString('utf8', guard.length, end),
    cursor: { dev: stat.dev, ino: stat.ino, size: offset + end, guard: tailGuard(bytes.subarray(0, end)) },
    // A partial line at EOF can wait for a change. A burst spanning several
    // windows must be consumed even when the file has stopped changing.
    behind: end > guard.length && limit < stat.size,
  };
}

// Each provider applies records idempotently, since the tail can overlap
// the cursor. Retain live jobs and recent completions when their start
// records roll out of the tail.
function createMcpJournal(journalPath, { source, applyRecord, project = jobs => jobs, readTail = null }) {
  const file = path.resolve(journalPath);
  const empty = project(new Map());
  let state = { jobs: new Map(), value: empty, cursor: null, key: null, behind: false };

  function read() {
    const stat = stateFileStat(file);
    if (!stat) return empty;
    const key = statCacheKey(file, stat);
    if (state.key === key && !state.behind) return state.value;

    const appended = state.cursor ? consumeAppends(file, stat, state.cursor) : null;
    const cursor = appended?.cursor ?? (state.cursor ? null : cursorAt(file, stat));
    if (!cursor) return state.value;
    const tail = readTail
      ? readTail(file, stat, WINDOW_BYTES, TAIL_LINES)
      : readJsonLines(file, { count: TAIL_LINES, tailMaxBytes: WINDOW_BYTES, source });
    if (!tail || sessionFileReadFailed(file)) return state.value;
    if (!sameStateVersion(stat, stateFileStat(file))) {
      deleteTailState(file);
      return state.value;
    }

    const jobs = new Map();
    const now = Date.now();
    for (const job of state.jobs.values()) {
      const keep = job.endedAt != null ? now - job.endedAt <= RETAINED_COMPLETED_MS : mcpJobOwnerAlive(job);
      if (keep) jobs.set(job.jobId, { ...job });
    }
    if (appended?.text) {
      for (const line of appended.text.split('\n')) {
        if (!line) continue;
        const record = safeJsonParse(line);
        if (record) applyRecord(jobs, record);
      }
    }
    for (const record of tail) applyRecord(jobs, record);
    state = { jobs, value: project(jobs), cursor, key, behind: appended?.behind ?? false };
    return state.value;
  }

  return { read, get current() { return state.value; } };
}

function groupStartedJobs(jobs) {
  const threads = new Map();
  for (const job of jobs.values()) {
    if (!job.threadId || !job.startedAt) continue;
    if (!threads.has(job.threadId)) threads.set(job.threadId, []);
    threads.get(job.threadId).push(job);
  }
  for (const threadJobs of threads.values()) threadJobs.sort((a, b) => a.startedAt - b.startedAt);
  return threads;
}

function createClaudeMcpRecordApplier({ jobIdPattern, threadIdPattern, endEvents, applyEnd }) {
  return (jobs, record) => {
    const jobId = record?.job_id;
    if (typeof jobId !== 'string' || !jobIdPattern.test(jobId)) return;
    let job = jobs.get(jobId);
    if (!job) {
      job = { jobId, threadId: null, model: null, effort: null, cwd: null, workspace: null, label: null };
      jobs.set(jobId, job);
    }
    const threadId = record.session_id || record.thread_id;
    if (typeof threadId === 'string' && threadIdPattern.test(threadId)) job.threadId = threadId;
    if (record.kind === 'ask' || record.kind === 'continue') job.kind = record.kind;
    if (record.model) job.model = String(record.model);
    if (record.effort) job.effort = String(record.effort);
    if (record.cwd) job.cwd = String(record.cwd);
    if (record.label) job.label = String(record.label);
    if (record.event === 'started') {
      job.startedAt = finiteOrNull(record.ts);
      job.ownerPid = finiteOrNull(record.owner_pid);
      job.ownerStart = typeof record.owner_start === 'string' ? record.owner_start : null;
      job.workspace = record.worktree ? String(record.worktree) : job.cwd;
    } else if (endEvents.has(record.event)) {
      job.endedAt = finiteOrNull(record.ts);
      job.errorKind = record.error_kind ? String(record.error_kind) : null;
      job.durationMs = record.duration_s == null ? null : finiteOrNull(record.duration_s * 1000);
      applyEnd(job, record);
    }
  };
}

module.exports = { createClaudeMcpRecordApplier, createMcpJournal, groupStartedJobs };
