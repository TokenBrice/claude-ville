const fs = require('node:fs');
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
  return { dev: stat.dev, ino: stat.ino, size: start + end, guard: tailGuard(bytes.subarray(0, end)),
    skipping: start > 0 && !end };
}

// Rotation, truncation, or a rewritten prefix invalidates the byte offset.
function consumeAppends(file, stat, cursor) {
  const valid = cursor && stat.dev === cursor.dev && stat.ino === cursor.ino && stat.size >= cursor.size;
  let reset = !valid;
  const start = valid ? cursor.size : 0;
  let guard = valid ? cursor.guard : Buffer.alloc(0);
  let offset = start - guard.length;
  let limit = Math.min(stat.size, start + WINDOW_BYTES);
  let bytes = readStateRange(file, stat, offset, limit - offset);
  if (!bytes) return null;
  if (!bytes.subarray(0, guard.length).equals(guard)) {
    reset = true;
    offset = 0;
    guard = Buffer.alloc(0);
    limit = Math.min(stat.size, WINDOW_BYTES);
    bytes = readStateRange(file, stat, offset, limit);
    if (!bytes) return null;
  }

  // A single row can exceed the entire window. Advance through it one
  // window per poll, ignoring fragments until the next record boundary.
  const first = !reset && cursor.skipping ? bytes.indexOf(10, guard.length) + 1 : guard.length;
  let end = bytes.lastIndexOf(10) + 1;
  const skipping = end <= guard.length && (limit < stat.size || (!reset && cursor.skipping));
  if (skipping) end = bytes.length;
  else end = Math.max(end, guard.length);
  return {
    reset,
    text: skipping ? '' : bytes.toString('utf8', first, end),
    cursor: { dev: stat.dev, ino: stat.ino, size: offset + end, guard: tailGuard(bytes.subarray(0, end)), skipping },
    behind: limit < stat.size,
  };
}

function resolveJournalFile(journalPath) {
  const resolved = path.resolve(journalPath);
  const dir = path.dirname(resolved);
  try {
    return path.join(fs.realpathSync(dir), path.basename(resolved));
  } catch {
    return resolved;
  }
}

// Each provider applies records idempotently, since the tail can overlap
// the cursor. Retain live jobs and recent completions when their start
// records roll out of the tail.
function createMcpJournal(journalPath, { source, applyRecord, project = jobs => jobs, readTail = null }) {
  const empty = project(new Map());
  let state = { jobs: new Map(), value: empty, cursor: null, key: null, behind: false };

  // Preserve queued metadata and older jobs still in the journal window
  // without replaying their records. Starts may arrive on a later poll.
  const recent = new Map();
  let sequence = 0;

  function read() {
    const file = resolveJournalFile(journalPath);
    const stat = stateFileStat(file);
    if (!stat) return empty;
    const key = `${stat.dev}:${statCacheKey(file, stat)}`;
    if (state.key === key && !state.behind) return state.value;

    const rewrite = state.key !== key && stat.size <= state.observedSize;
    const appended = state.cursor ? consumeAppends(file, stat, rewrite ? null : state.cursor) : null;
    const cursor = appended?.cursor ?? (state.cursor ? null : cursorAt(file, stat));
    if (!cursor) return state.value;
    // A reset also consumes from the beginning: an end record for a
    // retained live job may already have rolled out of the bounded tail.
    let tail = [];
    if (!appended || appended.reset) {
      deleteTailState(file);
      tail = readTail
        ? readTail(file, stat, WINDOW_BYTES, TAIL_LINES)
        : readJsonLines(file, { count: TAIL_LINES, tailMaxBytes: WINDOW_BYTES, source });
    }
    if (!tail || sessionFileReadFailed(file)) return state.value;
    if (!sameStateVersion(stat, stateFileStat(file))) {
      deleteTailState(file);
      return state.value;
    }

    if (appended?.reset) recent.clear();
    const jobs = new Map();
    const now = Date.now();
    for (const job of state.jobs.values()) {
      const keep = recent.has(job.jobId) || (job.endedAt != null
        ? now - job.endedAt <= RETAINED_COMPLETED_MS : mcpJobOwnerAlive(job));
      if (keep) jobs.set(job.jobId, job);
    }
    const apply = record => {
      sequence++;
      if (!record) return;
      // Record appliers mutate the named job. Clone only changed jobs so
      // readers holding the previous verified view never see a partial update.
      const job = jobs.get(record.job_id);
      if (job && job === state.jobs.get(record.job_id)) jobs.set(record.job_id, { ...job });
      applyRecord(jobs, record);
      if (jobs.has(record.job_id)) {
        recent.delete(record.job_id);
        recent.set(record.job_id, sequence);
      }
    };
    if (appended?.text) {
      for (const line of appended.text.slice(0, -1).split('\n')) apply(line && safeJsonParse(line));
    }
    for (const record of tail) apply(record);
    for (const [id, seen] of recent) {
      if (sequence - seen < TAIL_LINES) break;
      recent.delete(id);
    }
    state = { jobs, value: project(jobs), cursor, key, observedSize: stat.size, behind: appended?.behind ?? false };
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
