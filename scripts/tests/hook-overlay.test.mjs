import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createRequire } from 'node:module';
import { makeOwnedTempDir } from './support/tmp.mjs';

const require = createRequire(import.meta.url);
const {
  HOOK_WAIT_RETENTION_MS,
  HOOK_EXPIRY_MS,
  HOOK_MERGE_WINDOW_MS,
  HookOverlay,
  MAX_HOOK_SESSIONS,
  mergeOverlay,
  promptDetailFrom,
} = require('../../claudeville/adapters/hooks.js');
const { normalizeSession } = require('../../claudeville/adapters/index.js');
const {
  HobotnicaPushStore, MAX_ENTRIES_PER_INSTANCE, PUSH_STALE_TTL_MS, hobotnicaPush,
} = require('../../claudeville/adapters/hobotnicaPush.js');
const { createHobotnicaBridge } = require('../../claudeville/server/hobotnicaBridge.js');

function fixture() {
  let now = 1_800_000_000_000;
  return {
    overlay: new HookOverlay({ now: () => now }),
    now: () => now,
    advance: ms => { now += ms; },
  };
}

test('maintenance returns both deadlines and prunes expired hooks in the same pass', () => {
  const { overlay, now, advance } = fixture();
  const t0 = now();
  overlay.ingest({ provider: 'claude', sessionId: 'tool', kind: 'PreToolUse' });
  advance(1000);
  const t1 = now();
  overlay.ingest({ provider: 'claude', sessionId: 'wait', kind: 'PermissionRequest' });
  const cases = [
    [0, 2, { nextMergeAt: t0 + HOOK_MERGE_WINDOW_MS, nextExpiryAt: t0 + HOOK_EXPIRY_MS }],
    [HOOK_MERGE_WINDOW_MS, 2, { nextMergeAt: null, nextExpiryAt: t0 + HOOK_EXPIRY_MS }],
    [HOOK_EXPIRY_MS, 1, { nextMergeAt: null, nextExpiryAt: t1 + HOOK_WAIT_RETENTION_MS }],
    [HOOK_WAIT_RETENTION_MS, 0, { nextMergeAt: null, nextExpiryAt: null }],
  ];
  for (const [elapsed, size, expected] of cases) {
    advance(elapsed);
    assert.deepEqual(overlay.maintain(), expected);
    assert.equal(overlay.size, size);
  }
});

test('permission hooks expose exact approval state and sanitized bounded detail', () => {
  const clock = fixture();
  const secret = 'abcdefghijklmnopqrstuvwxyzABCDEF1234567890';
  clock.overlay.ingest({
    provider: 'codex',
    sessionId: 'thread-1',
    cwd: '/workspace',
    kind: 'PermissionRequest',
    tool: 'Bash',
    input: { command: `npm test token=small ${secret} ${'x'.repeat(240)}` },
  });

  const value = clock.overlay.overlayFor('thread-1');
  assert.equal(value.turnState, 'tool_pending');
  assert.equal(value.pendingTool, 'Bash');
  assert.equal(value.waitReason, 'approval');
  assert.equal(value.signalSource, 'hook');
  assert.ok(value.promptDetail.length <= 200);
  assert.match(value.promptDetail, /token=\[REDACTED\]/);
  assert.doesNotMatch(value.promptDetail, new RegExp(secret));
});

test('prompt extraction displays commands or paths but never file contents', () => {
  assert.equal(promptDetailFrom({ file_path: '/tmp/example.js', content: 'private source' }), '/tmp/example.js');
  assert.equal(promptDetailFrom({ content: 'private source' }), null);
});

test('a scoped Claude notification retains preceding tool detail', () => {
  const clock = fixture();
  clock.overlay.ingest({
    provider: 'claude',
    sessionId: 'claude-1',
    kind: 'PreToolUse',
    tool: 'Edit',
    input: { file_path: '/workspace/app.js' },
  });
  clock.advance(20);
  clock.overlay.ingest({
    provider: 'claude',
    sessionId: 'claude-1',
    kind: 'Notification',
  });

  const value = clock.overlay.overlayFor('claude-1');
  assert.equal(value.waitReason, 'approval');
  assert.equal(value.pendingTool, 'Edit');
  assert.equal(value.promptDetail, '/workspace/app.js');
});

test("a Claude subagent stop leaves its lead's turn as it was", () => {
  const { overlay, advance } = fixture();
  const event = { provider: 'claude', sessionId: 'lead' };
  assert.deepEqual(overlay.ingest({ ...event, kind: 'SubagentStop' }), event);
  assert.equal(overlay.overlayFor('lead'), null);

  overlay.ingest({ ...event, kind: 'PreToolUse', tool: 'Agent' });
  const before = overlay.overlayFor('lead');
  advance(10);
  assert.deepEqual(overlay.ingest({ ...event, kind: 'SubagentStop' }), before);
  assert.deepEqual(overlay.overlayFor('lead'), before);
  overlay.ingest({ ...event, kind: 'Stop' });
  assert.equal(overlay.overlayFor('lead').turnState, 'awaiting_input');
});

test('Gemini BeforeTool starts a pending tool and AfterTool clears it', () => {
  const clock = fixture();
  clock.overlay.ingest({
    provider: 'gemini',
    sessionId: 'gemini-1',
    cwd: '/workspace',
    kind: 'BeforeTool',
    tool: 'run_shell_command',
    input: { command: 'npm test' },
  });

  const pending = clock.overlay.overlayFor('gemini-1');
  assert.equal(pending.turnState, 'tool_pending');
  assert.equal(pending.pendingTool, 'run_shell_command');
  assert.equal(pending.promptDetail, 'npm test');

  clock.overlay.ingest({
    provider: 'gemini',
    sessionId: 'gemini-1',
    cwd: '/workspace',
    kind: 'AfterTool',
    tool: 'run_shell_command',
    input: { command: 'npm test' },
  });

  const cleared = clock.overlay.overlayFor('gemini-1');
  assert.equal(cleared.turnState, 'working');
  assert.equal(cleared.pendingTool, null);
  assert.equal(cleared.promptDetail, null);
});

test('an out-of-order asynchronous hook cannot suppress a newer approval', () => {
  const clock = fixture();
  const older = clock.now() - 100;
  clock.overlay.ingest({
    provider: 'codex',
    sessionId: 'codex-race',
    ts: clock.now(),
    kind: 'PermissionRequest',
    tool: 'Bash',
    input: { command: 'npm test' },
  });
  clock.advance(10);
  clock.overlay.ingest({
    provider: 'codex',
    sessionId: 'codex-race',
    ts: older,
    kind: 'PreToolUse',
    tool: 'Bash',
  });
  assert.equal(clock.overlay.overlayFor('codex-race').waitReason, 'approval');
});

test('fresh overlays escalate old state but never suppress a newer transcript resolution', () => {
  const clock = fixture();
  clock.overlay.ingest({
    provider: 'claude',
    sessionId: 'session-1',
    kind: 'PermissionRequest',
    tool: 'Bash',
    input: { command: 'npm test' },
  });
  const hook = clock.overlay.overlayFor('session-1');
  const working = {
    provider: 'claude',
    sessionId: 'session-1',
    turnState: 'working',
    signalSource: 'transcript',
    lastActivity: clock.now() - 1000,
  };
  const escalated = mergeOverlay(working, hook, clock.now());
  assert.equal(escalated.waitReason, 'approval');
  assert.equal(escalated.signalSource, 'hook');
  assert.equal(escalated.promptDetail, 'npm test');

  const awaiting = {
    ...working,
    turnState: 'awaiting_input',
    awaitingSince: clock.now() + 500,
  };
  assert.strictEqual(mergeOverlay(awaiting, hook, clock.now()), awaiting);
});

test('unanswered approval remains last observed waiting until bounded expiry', () => {
  const clock = fixture();
  clock.overlay.ingest({
    provider: 'codex',
    sessionId: 'session-2',
    kind: 'PermissionRequest',
    tool: 'Bash',
  });
  const transcript = {
    provider: 'codex',
    sessionId: 'session-2',
    turnState: 'working',
    signalSource: 'transcript',
  };
  const hook = clock.overlay.overlayFor('session-2');
  clock.advance(HOOK_MERGE_WINDOW_MS);
  assert.equal(mergeOverlay(transcript, hook, clock.now()).signalStale, true);
  clock.advance(HOOK_WAIT_RETENTION_MS - HOOK_MERGE_WINDOW_MS);
  assert.equal(clock.overlay.overlayFor('session-2'), null);
});

test('overlay evicts oldest sessions at its cap', () => {
  const clock = fixture();
  for (let index = 0; index <= MAX_HOOK_SESSIONS; index++) {
    clock.overlay.ingest({
      provider: 'claude',
      sessionId: `session-${index}`,
      kind: 'SessionStart',
    });
    clock.advance(1);
  }
  assert.equal(clock.overlay.size, MAX_HOOK_SESSIONS);
  assert.equal(clock.overlay.overlayFor('session-0'), null);
  assert.ok(clock.overlay.overlayFor(`session-${MAX_HOOK_SESSIONS}`));
});

test('unknown providers are rejected without retaining an entry', () => {
  const clock = fixture();
  assert.throws(
    () => clock.overlay.ingest({ provider: 'unknown', sessionId: 'x', kind: 'SessionStart' }),
    error => error?.code === 'UNKNOWN_PROVIDER',
  );
  assert.equal(clock.overlay.size, 0);
});

test('sessions without hooks add transcript provenance but no prompt payload', () => {
  const normalized = normalizeSession({
    provider: 'claude',
    sessionId: 'transcript-only',
    turnState: 'working',
    promptDetail: 'must not pass through',
  });
  assert.equal(normalized.signalSource, 'transcript');
  assert.equal(JSON.parse(JSON.stringify(normalized)).promptDetail, undefined);
});

test('only the matching approval can inherit tool detail, never the next invocation', () => {
  const { overlay, now } = fixture();
  const lead = { provider: 'claude', sessionId: 'lead' };
  overlay.ingest({ ...lead, kind: 'PreToolUse', tool: 'Edit', input: { path: 'one.js' } });
  assert.equal(overlay.ingest({ ...lead, kind: 'PermissionRequest', tool: 'Edit' }).promptDetail, 'one.js');
  const other = overlay.ingest({ ...lead, kind: 'PermissionRequest', tool: 'Bash' });
  assert.equal(other.promptDetail, null);
  assert.equal(mergeOverlay({ ...lead, lastTool: 'Edit', lastToolInput: 'one.js' }, other, now()).lastToolInput, null);
  overlay.ingest({ ...lead, kind: 'PreToolUse', tool: 'Bash', input: { command: 'npm test' } });
  assert.equal(overlay.ingest({ ...lead, kind: 'PreToolUse', tool: 'Bash' }).promptDetail, null);
});

test('Claude child tool events leave the lead approval and expiry untouched', () => {
  const { overlay, advance } = fixture();
  const lead = { provider: 'claude', sessionId: 'lead' };
  const approval = overlay.ingest({ ...lead, kind: 'PermissionRequest', tool: 'Edit', input: { path: 'main.js' } });
  for (const child of [{ fromSubagent: true }, { agent_id: 'child' }]) {
    for (const kind of ['SubagentStart', 'PreToolUse', 'PostToolUse', 'Stop']) {
      advance(20);
      overlay.ingest({ ...lead, ...child, kind, tool: 'Read' });
      assert.deepEqual(overlay.overlayFor('lead'), approval);
    }
  }
});

test('permission request and notification share an approval anchor until another invocation', () => {
  const { overlay, advance } = fixture();
  const lead = { provider: 'claude', sessionId: 'lead' };
  const request = { ...lead, kind: 'PermissionRequest', tool: 'Bash', input: { command: 'npm test' } };
  const first = overlay.ingest(request);
  advance(1000);
  const repeat = overlay.ingest({ ...lead, kind: 'Notification' });
  assert.equal(repeat.pendingSince, first.pendingSince);
  assert.equal(repeat.awaitingSince, first.awaitingSince);
  assert.equal(repeat.promptDetail, first.promptDetail);
  assert.ok(repeat.eventAt > first.eventAt);
  advance(1000);
  overlay.ingest({ ...lead, kind: 'PreToolUse', tool: 'Bash' });
  assert.ok(overlay.ingest(request).awaitingSince > first.awaitingSince);
});

test('only the approving child can resolve its wait without completing the lead', () => {
  for (const kind of ['PostToolUse', 'Stop', 'SubagentStop']) {
    const { overlay, advance } = fixture();
    const lead = { provider: 'claude', sessionId: 'lead' };
    const child = { ...lead, agent_id: 'worker' };
    const request = overlay.ingest({ ...child, kind: 'PermissionRequest', tool: 'Bash', input: 'npm test' });
    advance(50);
    const approval = overlay.ingest({ ...lead, kind: 'Notification' });
    assert.equal(approval.fromSubagent, true);
    assert.equal(approval.awaitingSince, request.awaitingSince);
    for (const event of [
      { ...child, kind, agent_id: 'sibling' },
      { ...child, kind: 'PostToolUse', tool: 'Read' },
      { ...child, kind: 'PostToolUse', tool: 'Bash', input: 'other' },
      { ...lead, kind: 'PostToolUse', tool: 'Bash' },
    ]) {
      advance(50);
      assert.deepEqual(overlay.ingest(event), approval);
    }
    const done = overlay.ingest({ ...child, kind, tool: kind === 'PostToolUse' ? 'Bash' : null });
    assert.equal(done.waitReason, null);
    assert.equal(done.turnState, 'working');
    assert.equal(done.awaitingSince, null);
    assert.equal(done.promptDetail, null);
  }
});

test('marker-only child approval is cleared by its matching child tool event', () => {
  const { overlay } = fixture();
  const child = { provider: 'claude', sessionId: 'lead', fromSubagent: true, tool: 'Edit' };
  overlay.ingest({ ...child, kind: 'PermissionRequest' });
  assert.equal(overlay.ingest({ ...child, kind: 'PostToolUse' }).waitReason, null);
});

test('repeated tool name alone cannot attach a previous command to an inputless call', () => {
  const { overlay, now, advance } = fixture();
  const lead = { provider: 'codex', sessionId: 'lead', tool: 'Bash' };
  const session = { ...lead, turnState: 'tool_pending', lastTool: 'Bash', pendingTool: 'Bash',
    lastToolInput: 'old command', pendingSince: now(), openQuestion: { since: now() - 1000 } };
  const first = overlay.ingest({ ...lead, kind: 'PreToolUse' });
  assert.equal(mergeOverlay(session, first, now()).lastToolInput, 'old command');
  advance(500);
  const next = overlay.ingest({ ...lead, kind: 'PreToolUse' });
  const merged = mergeOverlay(session, next, now());
  assert.equal(merged.lastToolInput, null);
  assert.equal(merged.awaitingSince, session.openQuestion.since);
});

const approvalHook = index => ({
  provider: 'claude', sessionId: `wait-${index}`, kind: 'PermissionRequest', tool: 'Bash', input: { command: 'npm test' },
});
const heldApprovals = overlay => Array.from({ length: 20 }, (_, index) => overlay.overlayFor(`wait-${index}`, undefined, 'claude'))
  .filter(entry => entry?.waitReason === 'approval').length;

for (const later of [320, MAX_HOOK_SESSIONS + 50]) {
  test(`20 approvals survive ${later} later hook sessions`, () => {
    const { overlay } = fixture();
    for (let index = 0; index < 20; index++) overlay.ingest(approvalHook(index));
    for (let index = 0; index < later; index++) {
      overlay.ingest({ provider: 'codex', sessionId: `busy-${index}`, kind: 'PreToolUse', tool: 'Read' });
    }
    assert.equal(heldApprovals(overlay), 20);
    assert.equal(overlay.size, Math.min(MAX_HOOK_SESSIONS, later + 20));
    assert.ok(overlay.overlayFor(`busy-${later - 1}`), 'the newest ordinary session is kept');
  });
}

test('a full hook registry drops ended sessions first and waits only for waits', () => {
  const { overlay } = fixture();
  overlay.ingest({ provider: 'claude', sessionId: 'oldest', kind: 'SessionStart' });
  overlay.ingest({ provider: 'claude', sessionId: 'ended', kind: 'SessionEnd' });
  for (let index = 0; index < MAX_HOOK_SESSIONS - 2; index++) overlay.ingest(approvalHook(index));
  overlay.ingest(approvalHook('a'));
  assert.equal(overlay.overlayFor('ended'), null);
  assert.ok(overlay.overlayFor('oldest'));
  overlay.ingest(approvalHook('b'));
  assert.equal(overlay.overlayFor('oldest'), null);

  const late = { provider: 'claude', sessionId: 'late' };
  assert.deepEqual(overlay.ingest({ ...late, kind: 'SessionStart' }), late);
  assert.equal(overlay.overlayFor('late'), null);
  assert.ok(overlay.overlayFor('wait-0'));
  overlay.ingest(approvalHook('c'));
  assert.equal(overlay.overlayFor('wait-0'), null, 'the oldest wait yields to a newer one');
  assert.ok(overlay.overlayFor('wait-c'));
  assert.equal(overlay.size, MAX_HOOK_SESSIONS);
});

const PUSH_NOW = 1_800_000_000_000;
const pushAgent = (key, overrides = {}) => ({
  key, owningThreadId: key, origin: 'root', provider: 'zai', phase: 'working', updatedAtMs: PUSH_NOW, ...overrides,
});
const pushWait = (key, kind = 'approval', overrides = {}) => pushAgent(key, {
  phase: 'awaiting_approval',
  waitAudience: 'operator',
  pendingActions: [{ kind, audience: 'operator', summary: 'npm test', awaitingSinceMs: PUSH_NOW - 1000 }],
  // Older than every ordinary row, so recency alone would evict it.
  updatedAtMs: PUSH_NOW - 1000,
  ...overrides,
});
const pushFrame = (type, fields = {}) => ({
  protocol: 'hobotnica-telemetry.v1', instanceId: 'instance', bootId: 'boot', type, ...fields,
});
const pushedWaits = store => store.fold([]).filter(row => row.waitReason === 'approval').length;

test('20 pushed approvals survive later sessions in deltas and truncated snapshots', () => {
  const waits = Array.from({ length: 20 }, (_, index) => pushWait(`wait-${index}`));
  const busy = Array.from({ length: MAX_ENTRIES_PER_INSTANCE + 50 }, (_, index) => pushAgent(`busy-${index}`));

  const store = new HobotnicaPushStore({ now: () => PUSH_NOW });
  store.ingest(pushFrame('delta', { upserts: waits }));
  store.ingest(pushFrame('delta', { upserts: busy.slice(0, 320) }));
  assert.equal(store.fold([]).length, 340);
  assert.equal(pushedWaits(store), 20);
  store.ingest(pushFrame('delta', { upserts: busy }));
  assert.equal(store.fold([]).length, MAX_ENTRIES_PER_INSTANCE);
  assert.equal(pushedWaits(store), 20);

  store.ingest(pushFrame('snapshot', { agents: [...busy, ...waits] }));
  assert.equal(store.fold([]).length, MAX_ENTRIES_PER_INSTANCE);
  assert.equal(pushedWaits(store), 20, 'waits at the end of an oversized snapshot are kept');
});

test('a full push instance drops ended entries before older ordinary ones', () => {
  const store = new HobotnicaPushStore({ now: () => PUSH_NOW });
  const agents = Array.from({ length: MAX_ENTRIES_PER_INSTANCE - 1 }, (_, index) => pushAgent(`busy-${index}`, { updatedAtMs: PUSH_NOW - 5000 }));
  store.ingest(pushFrame('snapshot', { agents: [...agents, pushAgent('ended', { phase: 'stopped' })] }));
  store.ingest(pushFrame('delta', { upserts: [pushAgent('new')] }));
  const ids = new Set(store.fold([]).map(row => row.sessionId));
  assert.equal(ids.size, MAX_ENTRIES_PER_INSTANCE);
  assert.equal(ids.has('zai-hbt-ended'), false);
  assert.ok(ids.has('zai-hbt-busy-0') && ids.has('zai-hbt-new'));
});

test('a new push instance never displaces one holding a live approval', () => {
  let now = PUSH_NOW;
  const store = new HobotnicaPushStore({ now: () => now });
  store.ingest(pushFrame('snapshot', { instanceId: 'waiting', agents: [pushWait('wait')] }));
  for (let index = 0; index < 10; index++) {
    now += 1;
    store.ingest(pushFrame('snapshot', { instanceId: `other-${index}`, agents: [pushAgent(`busy-${index}`)] }));
  }
  assert.equal(store.instanceCount, 8);
  assert.equal(pushedWaits(store), 1);
});

test('push marks entering, replacing and clearing an alert urgent, but not its repeats', () => {
  for (const alert of [pushWait('a'), pushWait('a', 'question'), pushWait('a', 'plan_review'), pushAgent('a', { phase: 'failed' })]) {
    let now = PUSH_NOW;
    const store = new HobotnicaPushStore({ now: () => now });
    const send = (type, fields) => store.ingest(pushFrame(type, fields)).urgent === true;
    assert.equal(send('snapshot', { agents: [pushAgent('a')] }), false);
    assert.equal(send('delta', { upserts: [alert] }), true, 'entering');
    assert.equal(send('delta', { upserts: [{ ...alert, updatedAtMs: PUSH_NOW + 10 }] }), false, 'repeat');
    assert.equal(send('snapshot', { agents: [alert, pushAgent('b')] }), false, 'unrelated change');
    assert.equal(send('heartbeat'), false);
    now += PUSH_STALE_TTL_MS;
    assert.equal(send('heartbeat'), true, 'revival presents the alert again');
    assert.equal(send('delta', { upserts: [pushAgent('a')] }), true, 'clearing');
    assert.equal(send('delta', { upserts: [alert] }), true);
    assert.equal(send('delta', { removes: ['a'] }), true, 'removal');
  }
  const store = new HobotnicaPushStore({ now: () => PUSH_NOW });
  const request = summary => pushFrame('delta', {
    upserts: [pushWait('a', 'approval', { pendingActions: [{ kind: 'approval', audience: 'operator', summary }] })],
  });
  assert.equal(store.ingest(request('npm test')).urgent, true);
  assert.equal(store.ingest(request('npm publish')).urgent, true, 'the next approval');
  const parent = pushWait('p', 'approval', { waitAudience: 'parent', pendingActions: [] });
  assert.equal(store.ingest(pushFrame('delta', { upserts: [parent] })).urgent, undefined, 'a parent-facing wait');
});

test('push detail is redacted and bounded when read', () => {
  const store = new HobotnicaPushStore({ now: () => PUSH_NOW });
  const secret = 'abcdefghijklmnopqrstuvwxyzABCDEF1234567890';
  store.ingest(pushFrame('snapshot', { agents: [pushAgent('a', {
    recentTools: [{ tool: 'Bash', detail: `run token=small ${'x '.repeat(400)}`, stderr: secret, exitCode: 1 }, { tool: 'Read' }],
    recentMessages: [{ role: 'user', content: `use ${secret}` }, { content: '   ' }],
  })] }));
  const read = () => store.getDetail('zai', 'zai-hbt-a');
  const detail = read();
  assert.match(detail.toolHistory[0].detail, /^run token=\[REDACTED\] x/);
  assert.ok(detail.toolHistory[0].detail.length <= 200);
  assert.equal(detail.toolHistory[0].toolStderr, '[REDACTED]');
  assert.deepEqual(detail.toolHistory[1], { tool: 'Read', detail: '', ts: PUSH_NOW });
  assert.deepEqual(detail.messages, [{ role: 'user', content: 'use [REDACTED]', ts: PUSH_NOW }]);
  assert.deepEqual(read(), detail);
  assert.doesNotMatch(JSON.stringify([detail, store.fold([])]), new RegExp(secret));
});

test('the bridge forwards push alert transitions as urgent dirty marks', async (t) => {
  const tokenFile = path.join(fs.realpathSync(makeOwnedTempDir(t, 'claudeville-push-urgent-')), 'token');
  fs.writeFileSync(tokenFile, 'test-token', { mode: 0o600 });
  const previous = process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE;
  process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE = tokenFile;
  // The bridge's store reads the real clock and clamps timestamps ahead of it.
  t.mock.method(Date, 'now', () => PUSH_NOW);
  const marks = [];
  const bridge = createHobotnicaBridge({
    bootId: 'test', loopbackHost: '127.0.0.1', getClientCount: () => 0, sendFocus() {}, wsSend() {},
    markProviderDataDirty: (dirty, provider, options) => marks.push([dirty.kind, dirty.urgent, options.coalesce]),
    isShuttingDown: () => false, sanitizeErrorCode: code => code,
  });
  t.after(() => {
    bridge.stopBridgeTimers();
    hobotnicaPush.clear();
    if (previous === undefined) delete process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE;
    else process.env.CLAUDEVILLE_HOBOTNICA_TOKEN_FILE = previous;
  });
  for (const agent of [pushAgent('a'), pushWait('a'), pushWait('a'), pushAgent('a')]) {
    const req = Readable.from([Buffer.from(JSON.stringify(pushFrame('snapshot', { agents: [agent] })))]);
    req.headers = { authorization: 'Bearer test-token' };
    let status = null;
    const res = { req, setHeader() {}, writeHead(code) { status = code; }, end() {} };
    await bridge.handlePostIngestHobotnica(req, res);
    assert.equal(status, 200);
  }
  assert.deepEqual(marks, [false, true, false, true].map(urgent => ['overlay', urgent, false]));
});

test('W2A-04-11: unified redaction scrubs URL userinfo, short Bearer tokens, provider tokens, and CLI flags while preserving git SHAs', () => {
  const { redactSecrets, scrubCredentials } = require('../../claudeville/adapters/lib/hookRedaction.js');
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const ghTok = `ghp_${'A'.repeat(36)}`;

  // scrubCredentials (git wire path) preserves 40-char git SHAs while scrubbing credentials
  const scrubbed = scrubCredentials(
    `commit ${sha} https://alice:s3cr3t@git.example.com/repo.git Authorization: Bearer shortTok ${ghTok} --password mypass --token=tok123`,
  );
  assert.ok(scrubbed.includes(sha), 'scrubCredentials preserves 40-char git SHA');
  assert.match(scrubbed, /https:\/\/\[redacted\]@git\.example\.com\/repo\.git/);
  assert.match(scrubbed, /Authorization: Bearer \[redacted\]/);
  assert.doesNotMatch(scrubbed, /s3cr3t|shortTok|mypass|tok123|ghp_/);

  // redactSecrets (hooks/push path) scrubs URL userinfo, short Bearer, CLI flags, key=val, and long tokens
  const redacted = redactSecrets(
    `curl https://bob:pw@api.example.com -H "Authorization: Bearer tiny" --token mytok --password pw2 key=small`,
  );
  assert.match(redacted, /https:\/\/\[REDACTED\]@api\.example\.com/);
  assert.match(redacted, /Authorization: Bearer \[REDACTED\]/);
  assert.match(redacted, /--token \[REDACTED\]/);
  assert.match(redacted, /--password \[REDACTED\]/);
  assert.match(redacted, /key=\[REDACTED\]/);
  assert.doesNotMatch(redacted, /bob:pw|tiny|mytok|pw2|small/);
});

test('W2A-04-11: approval hook clears prior sessionEndedAt', () => {
  const clock = fixture();
  clock.overlay.ingest({ provider: 'claude', sessionId: 'revived', kind: 'SessionEnd' });
  assert.ok(clock.overlay.overlayFor('revived').sessionEndedAt);
  clock.advance(50);
  clock.overlay.ingest({ provider: 'claude', sessionId: 'revived', kind: 'PermissionRequest', tool: 'Bash' });
  const after = clock.overlay.overlayFor('revived');
  assert.equal(after.sessionEndedAt, null);
  assert.equal(after.waitReason, 'approval');
});
