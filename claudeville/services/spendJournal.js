/**
 * Daily spend, kept by the server.
 *
 * The browser's ledger only counts while a page is open. This one runs the same
 * SpendLedger over every session collection, with or without a client, and keeps
 * its days in one small file, so today has a single total and yesterday's jobs
 * can still be read. Served at GET /api/spend.
 *
 * Totals and each session's last counters are written together. A restart on the
 * same day goes on from both, so nothing counts twice and growth in between is
 * not lost. After midnight the counters are dropped: what grew while the server
 * was down may belong to yesterday.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { readHeadText } = require('../adapters/shared');
const { SpendLedger } = require('../src/application/SpendLedger.js');
const { TurnState } = require('../src/domain/services/StatusResolver.js');
const { TokenUsage } = require('../src/domain/value-objects/TokenUsage.js');

const FILE_NAME = 'spend.json';
const FILE_VERSION = 1;
const BASELINE_VERSION = 2; // Separate reasoning now contributes to new tokens.
// As long as the Chronicle keeps its days.
const KEEP_DAYS = 14;
const MAX_BASELINES = 1000;
const WRITE_INTERVAL_MS = 60_000;
// Collections are 30 s apart at most. A longer silence says nothing about
// whether a session is new.
const NEW_SESSION_WINDOW_MS = 75_000;
const TRANSCRIPT_HEAD_BYTES = 512 * 1024;
const LEDGER_KEY_PREFIX = 'usageLedger:';
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

function toAgent(session) {
  return {
    id: session.sessionId,
    name: session.name || session.agentName || null,
    model: session.model,
    provider: session.provider || 'claude',
    repoRoot: session.repoRoot,
    projectPath: session.projectPath || session.project,
    parentSessionId: session.parentSessionId || null,
    rootSessionId: session.rootSessionId || null,
    subagentKind: session.subagentKind || null,
    tokens: session.tokenUsage,
    cost: session.cost,
  };
}

/**
 * When a transcript's first request was made: Infinity before one, null when
 * unknown, -Infinity for inherited history. A queued Claude helper can have
 * a prompt long before it starts. A Codex fork repeats its parent's requests.
 */
function firstRequestAt(file) {
  const head = file ? readHeadText(file, TRANSCRIPT_HEAD_BYTES) : '';
  if (!head) return null;
  if (/"forked_from_id"\s*:\s*"[^"]+"/.test(head)) return -Infinity;
  const request = head.split('\n').find(line => /"usage"\s*:\s*\{|"type"\s*:\s*"token_count"/.test(line));
  if (request) return Date.parse(request.match(/"timestamp"\s*:\s*"([^"]+)"/)?.[1]) || -Infinity;
  return Buffer.byteLength(head) < TRANSCRIPT_HEAD_BYTES ? Infinity : null;
}

function createSpendJournal({ dir = null, adapters = [] } = {}) {
  const world = { agents: new Map() };
  const days = new Map(); // local date → the ledger's stored day
  let file = null;
  let ledger = null;
  let ready = false;
  let startPromise = null;
  let dirty = false;
  let writtenAt = 0;
  let observedAt = 0;
  let unreadable = false;

  const store = {
    async get(_table, key) {
      const value = days.get(key.slice(LEDGER_KEY_PREFIX.length));
      return value ? { value } : null;
    },
    async put(_table, { key, value }) {
      days.set(key.slice(LEDGER_KEY_PREFIX.length), value);
      dirty = true;
    },
  };

  function readFile() {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved?.version !== FILE_VERSION) throw new Error(`version ${saved?.version} is not ${FILE_VERSION}`);
      return saved;
    } catch (err) {
      unreadable = err.code !== 'ENOENT';
      if (unreadable) console.warn('[Spend] Could not read the daily spend file:', err.message);
      return {};
    }
  }

  function save(now = Date.now()) {
    const kept = [...days].sort(([a], [b]) => b.localeCompare(a)).slice(0, KEEP_DAYS);
    days.clear();
    for (const [date, day] of kept.reverse()) {
      // Per-session rows only serve today's Spend Map, and helper ids today's count.
      if (date !== ledger.date) {
        delete day.sessions;
        delete day.helpers;
        delete day.crewBalances;
      }
      days.set(date, day);
    }
    // Dropping a live counter would count the whole session again on the next fold.
    const live = [];
    const historical = [];
    for (const row of ledger.baselines) {
      (world.agents.has(row[0]) ? live : historical).push(row);
    }
    const baselines = historical.slice(-MAX_BASELINES).concat(live);
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, JSON.stringify({
        version: FILE_VERSION, date: ledger.date, days: Object.fromEntries(days), baselineVersion: BASELINE_VERSION, baselines,
      }), { mode: 0o600 });
      // What could not be read may still hold days worth recovering.
      if (unreadable) {
        try { fs.renameSync(file, `${file}.unreadable-${now}`); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
        unreadable = false;
      }
      fs.renameSync(temp, file);
      ledger.baselines = baselines;
      dirty = false;
      writtenAt = now;
    } catch (err) {
      console.warn('[Spend] Could not save the daily spend file:', err.message);
      try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    }
  }

  function start() {
    startPromise ??= load();
    return startPromise;
  }

  async function load() {
    file = path.join(dir || process.env.CLAUDEVILLE_SPEND_DIR || path.join(os.homedir(), '.claudeville'), FILE_NAME);
    const saved = readFile();
    for (const [date, day] of Object.entries(saved.days || {})) {
      if (DATE_KEY.test(date) && day && typeof day === 'object') days.set(date, day);
    }
    ledger = new SpendLedger(world, { store });
    await ledger.start();
    if (saved.date === ledger.date && Array.isArray(saved.baselines)) {
      ledger.baselines = saved.baselines
        .filter(row => Array.isArray(row) && typeof row[0] === 'string' && row[1] && typeof row[1] === 'object')
        .map(([id, seen]) => {
          // Claude's counters are unchanged. Older adapters without a rate
          // revision may omit lifetime reasoning from the saved token count.
          // Keep their ids so even a late reappearance starts at a baseline.
          if (saved.baselineVersion !== BASELINE_VERSION && !seen.rateRevision && seen.provider !== 'claude') {
            return [id, { awaitingUsage: true }];
          }
          return [id, seen];
        });
    }
    ready = true;
  }

  // The file a session writes, as its adapter names it for the watcher.
  function transcriptOf(session) {
    try {
      // A nested helper's file lies under its root session.
      const placed = { ...session, parentSessionId: session.rootSessionId || session.parentSessionId };
      return adapters.find(adapter => adapter.provider === session.provider)?.getWatchPaths({ sessions: [placed] })
        .find(watch => watch.type === 'file' && watch.kind === 'transcript' && watch.sessionId === session.sessionId)?.path;
    } catch {
      return null;
    }
  }

  // An unseen session is new when all its usage came after the last collection.
  function expectNew(session, agent, now) {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const since = Math.max(midnight, observedAt - NEW_SESSION_WINDOW_MS);
    const first = session.forkedFromId || session.forked_from_id ? -Infinity : firstRequestAt(transcriptOf(session));
    // Usage without a request in the file: not a format this reads.
    const usage = first === Infinity ? new TokenUsage(agent.tokens) : null;
    if (first !== null && !(usage && (TokenUsage.newTokens(usage) > 0 || usage.cacheRead > 0))) {
      if (first >= since && (first === Infinity || first <= now)) ledger.expectFromZero(agent, true);
      else ledger.expectBaseline(agent);
      return;
    }
    // Near midnight a small turn count alone cannot date the first request.
    const started = session.startedAt ?? session.createdAt;
    const startedAt = typeof started === 'string' ? Date.parse(started) : started;
    if (now < observedAt || now - observedAt >= NEW_SESSION_WINDOW_MS
      || (Number.isFinite(startedAt) ? startedAt < since : observedAt - NEW_SESSION_WINDOW_MS < midnight)) {
      ledger.expectBaseline(agent);
      return;
    }
    // Hobotnica and T3 Code count a GLM thread's runs, not its requests: only a
    // single run, finished and begun since, is surely all of it.
    if (agent.tokens && session.provider === 'zai' && session.subagentKind !== 'mcp'
      && !(agent.tokens.turnCount === 1 && session.turnState === TurnState.AWAITING_INPUT && session.turnStartedAt > since)) return;
    // Usage without a turn count cannot be told from an old session's.
    if (!agent.tokens || agent.tokens.turnCount > 0) ledger.expectFromZero(agent);
  }

  /** Fold one session collection. Never throws: a collection must not fail on it. */
  function observe(sessions, now = Date.now()) {
    if (!ready) return;
    try {
      // Before the fold, while the last one's totals and counters agree.
      if (dirty && now - writtenAt >= WRITE_INTERVAL_MS) save(now);
      world.agents = new Map();
      for (const session of sessions) {
        if (!session?.sessionId) continue;
        const agent = toAgent(session);
        world.agents.set(agent.id, agent);
        // On the first collection of all, everything is a baseline.
        if (observedAt && !ledger.knows(agent.id)) expectNew(session, agent, now);
      }
      ledger.sample(now);
      observedAt = now;
    } catch (err) {
      console.warn('[Spend] Could not count a collection:', err.message);
    }
  }

  /** One day's record, today without a date. `day` is null when none was kept. */
  function read(date = null) {
    if (!ready) {
      const now = new Date(Date.now());
      const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
      return { date: date || today, day: null, dates: [] };
    }
    ledger.current();
    const key = date || ledger.date;
    const day = days.get(key) || (key !== ledger.date ? null : {
      tokens: 0, cacheRead: 0, cost: 0, coverageSince: ledger.coverageSince,
      projects: [], providers: [], sessions: [], jobs: [],
    });
    // A page can receive this response before the matching session update.
    // Include only live counters, never historical baselines.
    const baselines = key === ledger.date ? ledger.baselines.filter(([id]) => world.agents.has(id)) : [];
    return { date: key, day, dates: [...days.keys()].sort(), ...(baselines.length && { baselines }) };
  }

  async function stop() {
    await startPromise;
    if (!ready) return;
    ready = false;
    await ledger.stop();
    save();
    startPromise = null;
  }

  return { observe, read, start, stop };
}

module.exports = { createSpendJournal, DATE_KEY };
