import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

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

function fixture() {
  let now = 1_800_000_000_000;
  return {
    overlay: new HookOverlay({ now: () => now }),
    now: () => now,
    advance: ms => { now += ms; },
  };
}

test('maintenance returns both deadlines and prunes expired hooks in the same pass', () => {
  const { overlay, advance } = fixture();
  overlay.ingest({ provider: 'claude', sessionId: 'tool', kind: 'PreToolUse' });
  advance(1000);
  overlay.ingest({ provider: 'claude', sessionId: 'wait', kind: 'PermissionRequest' });
  for (const [elapsed, size] of [[0, 2], [HOOK_MERGE_WINDOW_MS, 2], [HOOK_EXPIRY_MS, 1], [HOOK_WAIT_RETENTION_MS, 0]]) {
    advance(elapsed);
    const nextMergeAt = overlay.nextMergeExpiryAt();
    const nextExpiryAt = overlay.nextExpiryAt();
    assert.deepEqual(overlay.maintain(), { nextMergeAt, nextExpiryAt });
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
