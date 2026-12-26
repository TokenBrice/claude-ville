import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCausalWaterfall } from '../../claudeville/src/presentation/shared/WorkWaterfallModel.js';

const MINUTE = 60_000;
const NOW = 20 * MINUTE;

function build(session, options = {}) {
  return buildCausalWaterfall(session, { now: NOW, ...options });
}

test('orders turn, permission, tool, retry, and child rows chronologically', () => {
  const rows = build({
    turnStartedAt: NOW - 10 * MINUTE,
    lastTurnDurationMs: 30_000,
    awaitingSince: NOW - 8 * MINUTE,
    waitReason: 'approval',
    pendingTool: 'Bash',
    toolHistory: [
      { ts: NOW - 7 * MINUTE, tool: 'Bash', detail: 'build', exitCode: 1, durationMs: 4_000 },
      { ts: NOW - 6 * MINUTE, tool: 'Bash', detail: 'build', durationMs: 2_000, retry: true },
    ],
    children: [{ id: 'child-1', name: 'worker', turnStartedAt: NOW - 5 * MINUTE, lastTurnDurationMs: 20_000 }],
  });

  assert.ok(rows.some(row => row.kind === 'turn'));
  assert.ok(rows.some(row => row.kind === 'permission'));
  assert.ok(rows.some(row => row.kind === 'tool'));
  assert.ok(rows.some(row => row.kind === 'retry'));
  assert.ok(rows.some(row => row.kind === 'child'));
  assert.deepEqual(rows.map(row => row.at), [...rows].sort((a, b) => a.at - b.at).map(row => row.at));
});

test('drops events older than the twenty-minute window', () => {
  const rows = build({
    toolHistory: [
      { ts: NOW - 21 * MINUTE, tool: 'old-tool', durationMs: 1_000 },
      { ts: NOW - 19 * MINUTE, tool: 'recent-tool', durationMs: 1_000 },
    ],
  });

  assert.equal(rows.some(row => row.detail.includes('old-tool')), false);
  assert.equal(rows.some(row => row.detail.includes('recent-tool')), true);
  assert.ok(rows.every(row => row.at >= NOW - 20 * MINUTE));
});

test('normalizes row widths proportionally to elapsed duration', () => {
  const rows = build({
    toolHistory: [
      { ts: NOW - 30_000, tool: 'short', durationMs: 10_000 },
      { ts: NOW - 20_000, tool: 'long', durationMs: 20_000 },
    ],
  });
  const short = rows.find(row => row.detail.includes('short'));
  const long = rows.find(row => row.detail.includes('long'));

  assert.equal(short.durationMs, 10_000);
  assert.equal(long.durationMs, 20_000);
  assert.equal(short.width, 0.5);
  assert.equal(long.width, 1);
});

test('represents a long stall as the dominant waterfall row', () => {
  const rows = build({
    toolHistory: [
      { ts: NOW - 200_000, tool: 'before', durationMs: 1_000 },
      { ts: NOW - 109_000, tool: 'after', durationMs: 1_000 },
    ],
  });
  const stall = rows.find(row => row.kind === 'stall');
  const tool = rows.find(row => row.detail.includes('before'));

  assert.ok(stall);
  assert.ok(stall.durationMs >= 89_000);
  assert.ok(stall.width > tool.width);
});

test('passes through reported tool duration and exit code', () => {
  const rows = build({
    toolHistory: [{ ts: NOW - 5_000, tool: 'shell', detail: 'pwd', durationMs: 2_400, toolExitCode: 7 }],
  });
  const row = rows.find(candidate => candidate.kind === 'tool');

  assert.equal(row.durationMs, 2_400);
  assert.equal(row.toolExitCode, 7);
  assert.equal(row.provenance, 'exact');
  assert.equal(row.derived, false);
});

test('marks inferred elapsed timing separately from provider-reported timing', () => {
  const rows = build({
    turnStartedAt: NOW - 30_000,
    lastTurnDurationMs: 12_000,
    awaitingSince: NOW - 5_000,
    waitReason: 'question',
  });
  const turn = rows.find(row => row.kind === 'turn');
  const permission = rows.find(row => row.kind === 'permission');

  assert.equal(turn.provenance, 'exact');
  assert.equal(turn.derived, false);
  assert.equal(permission.provenance, 'inferred');
  assert.equal(permission.derived, true);
});

test('a closed turn keeps its end time and has no ongoing permission row', () => {
  const session = {
    turnState: 'awaiting_input',
    waitReason: null,
    awaitingSince: NOW - MINUTE,
    turnStartedAt: NOW - 3 * MINUTE,
    lastTurnDurationMs: 2 * MINUTE,
  };
  const rows = build(session);
  assert.deepEqual(rows.map(row => row.kind), ['turn']);
  assert.equal(rows[0].endAt, session.awaitingSince);
  assert.deepEqual(build(session, { now: NOW + MINUTE }), rows);
});

test('a permission wait can use the pending tool timestamp', () => {
  const [row] = build({ waitReason: 'permission', pendingTool: 'Bash', pendingSince: NOW - MINUTE });
  assert.equal(row.kind, 'permission');
  assert.equal(row.durationMs, MINUTE);
  assert.equal(row.ongoing, true);
});

test('returns no rows when no usable timeline timestamp exists', () => {
  assert.deepEqual(build({ status: 'working', lastTurnDurationMs: 5_000 }), []);
  assert.deepEqual(build({ toolHistory: [{ tool: 'missing-ts', durationMs: 5_000 }] }), []);
  assert.deepEqual(build(null), []);
});

test('secrets in a tool command never reach a waterfall row', () => {
  const rows = build({
    turnStartedAt: NOW - 60_000,
    toolHistory: [
      {
        tool: 'Bash',
        ts: NOW - 30_000,
        durationMs: 1_200,
        command: 'deploy --env prod TOKEN=abcdefghijklmnopqrstuvwxyz012345 --key=s3cr3tvalue',
      },
    ],
  });
  const toolRow = rows.find(row => row.kind === 'tool');
  assert.ok(toolRow, 'the tool row must still render');
  assert.doesNotMatch(toolRow.detail, /abcdefghijklmnopqrstuvwxyz012345/);
  assert.doesNotMatch(toolRow.detail, /s3cr3tvalue/);
  assert.match(toolRow.detail, /\[REDACTED\]/);
});

test('timestamp-only history gives neither measured durations nor evidence of a stall', () => {
  const rows = build({
    turnState: 'awaiting_input',
    toolHistory: [
      { tool: 'Read', ts: NOW - 18 * MINUTE },
      { tool: 'Edit', ts: NOW - 2 * MINUTE },
    ],
  });
  assert.deepEqual(rows.map(row => row.kind), ['tool', 'tool']);
  assert.ok(rows.every(row => row.durationMs === null && !row.ongoing));
});

test('retry evidence requires a failed matching target and ends on success', () => {
  const long = 'a'.repeat(120);
  const toolHistory = [
    { tool: 'Read', detail: 'one' },
    { tool: 'Read', detail: 'two', retry: true },
    { tool: 'Read', detail: 'three' },
    { tool: 'Read', detail: 'three' },
    { tool: 'Bash', command: long + 'x', exitCode: 2, durationMs: 123 },
    { tool: 'Bash', command: long + 'y' },
    { tool: 'Edit', command: long + 'x' },
    { tool: 'Bash', command: long + 'x', exitCode: 0 },
    { tool: 'Bash', command: long + 'x', attempt: 2 },
    { tool: 'Read', detail: 'f', error: true },
    { tool: 'Read', detail: 'f' },
  ].map((item, i) => ({ ...item, ts: NOW - 15_000 + i * 1000 }));
  const rows = build({ toolHistory });
  assert.deepEqual(rows.filter(row => row.kind === 'retry').map(row => row.at), [toolHistory[7].ts, toolHistory[10].ts]);
  const failure = rows.find(row => row.toolExitCode === 2);
  assert.equal(failure.durationMs, 123);
  assert.equal(failure.source, 'reported');
});

test('a potentially clipped display detail cannot establish a retry', () => {
  const retries = entry => build({ toolHistory: [
    { tool: 'Bash', ts: NOW - 2000, ...entry, exitCode: 1 },
    { tool: 'Bash', ts: NOW - 1000, ...entry },
  ] }).filter(row => row.kind === 'retry').length;
  const detail = 'x'.repeat(80);
  assert.equal(retries({ detail }), 0);
  assert.equal(retries({ detail: detail + 'y' }), 0);
  assert.equal(retries({ detail: 'short', detailTruncated: true }), 0);
  assert.equal(retries({ detail: detail.slice(1) }), 1);
  assert.equal(retries({ detail, command: detail + 'full' }), 1);
});

test('a remembered tool during thinking cannot extend a completed call to now', () => {
  const session = { status: 'working', turnState: 'working', currentTool: 'Read',
    toolHistory: [{ tool: 'Read', ts: NOW - 41_000 }] };
  const [read] = build(session);
  assert.equal(read.ongoing, false);
  assert.equal(read.durationMs, null);
  const pending = { ...session, turnState: 'tool_pending', pendingTool: 'Read' };
  assert.equal(build({ ...pending, pendingSince: NOW - 1000 })[0].ongoing, false);
  assert.equal(build({ ...pending, pendingSince: NOW - 41_000 })[0].ongoing, true);
});

test('timestamp-only events and shorter nested calls cannot erase a measured interval', () => {
  const start = NOW - 15_000;
  const rows = build({ toolHistory: [
    { tool: 'Bash', ts: start, durationMs: 10_000 },
    { tool: 'Read', ts: start + 1000 },
    { tool: 'Edit', ts: start + 2000, durationMs: 500 },
    { tool: 'Read', ts: start + 8000, durationMs: 500 },
    { tool: 'Edit', ts: start + 12_000 },
  ] });
  assert.deepEqual(rows.filter(row => row.kind === 'stall').map(row => [row.at, row.durationMs]),
    [[start + 10_000, 2000]]);
});

test('only a live turn or its pending call can run up to the present', () => {
  const live = { status: 'working', turnState: 'tool_pending', pendingTool: 'Read',
    toolHistory: [{ ts: NOW - 1000, tool: 'Read' }] };
  assert.equal(build(live)[0].ongoing, true);
  for (const change of [{ turnState: 'awaiting_input' }, { isDeparted: true }, { signalStale: true },
    { isRecorded: true }, { status: 'completed' }, { pendingTool: 'Edit' }, { turnStartedAt: NOW - 500 },
    { toolHistory: [{ ...live.toolHistory[0], exitCode: 0 }] }]) {
    assert.equal(build({ ...live, ...change })[0].ongoing, false);
  }
});
