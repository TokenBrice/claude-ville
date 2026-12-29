import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { makeOwnedTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const {
  HOOK_PROVIDERS,
  PROVIDER_IDENTITY,
  PUSH_DISK_PROVIDERS,
  PUSH_SUPPORTED_PROVIDERS,
  PUSH_SYNTHETIC_DEFAULT_MODEL,
  PUSH_SYNTHETIC_PROVIDERS,
  RESUME_COMMANDS,
  SESSION_ID_PREFIXES,
  T3_PARENT_PREFIXES,
  T3_STATE_PROVIDERS,
  T3_THREAD_PROVIDERS,
  prefixSessionId,
  t3ProviderAliases,
} = require('../../claudeville/adapters/lib/providerIdentity.js');
const { adapters, orchestratedThreadState } = require('../../claudeville/adapters/index.js');
const shared = require('../../claudeville/adapters/shared.js');
const { selectPendingTool, classifyPendingTool } = require('../../claudeville/adapters/turnState.js');
const { resumeCommand } = require('../../claudeville/adapters/lib/resumeCommand.js');
const { parentSessionIdFor } = require('../../claudeville/adapters/lib/t3Lineage.js');
const t3 = require('../../claudeville/adapters/t3code.js');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite unavailable
}

test('conformance: every registered adapter has a canonical PROVIDER_IDENTITY row and derived tables agree', () => {
  for (const adapter of adapters) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(PROVIDER_IDENTITY, adapter.provider),
      `missing PROVIDER_IDENTITY row for registered adapter "${adapter.provider}"`,
    );
  }
  assert.strictEqual(shared.T3_PARENT_PREFIXES, T3_PARENT_PREFIXES);
  assert.strictEqual(shared.SESSION_ID_PREFIXES, SESSION_ID_PREFIXES);
  assert.equal(T3_PARENT_PREFIXES.grok, 'grok-');
  assert.equal(T3_PARENT_PREFIXES['glm-acp'], 'zai-');
  assert.equal(T3_PARENT_PREFIXES.acpRegistry_glm_agent, 'zai-');
  assert.deepEqual([...T3_THREAD_PROVIDERS.zai], ['glm-acp', 'acpRegistry_glm_agent']);
  assert.deepEqual([...T3_THREAD_PROVIDERS.grok], ['grok']);
  assert.equal(SESSION_ID_PREFIXES.gemini, 'gemini-');
  assert.equal(SESSION_ID_PREFIXES.opencode, 'opencode-');
  assert.ok(T3_STATE_PROVIDERS.includes('grok'));
  assert.ok(T3_STATE_PROVIDERS.includes('zai'));
  assert.ok(HOOK_PROVIDERS.has('claude') && !HOOK_PROVIDERS.has('zai') && !HOOK_PROVIDERS.has('deepseek'));
  assert.deepEqual([...PUSH_DISK_PROVIDERS].sort(), ['antigravity', 'claude', 'codex']);
  assert.deepEqual([...PUSH_SYNTHETIC_PROVIDERS].sort(), ['deepseek', 'zai']);
  assert.deepEqual([...PUSH_SUPPORTED_PROVIDERS].sort(), ['antigravity', 'claude', 'codex', 'deepseek', 'zai']);
  assert.equal(PUSH_SYNTHETIC_DEFAULT_MODEL.zai, 'glm-5.4');
  assert.equal(PUSH_SYNTHETIC_DEFAULT_MODEL.deepseek, 'deepseek-flash');
  assert.equal(RESUME_COMMANDS.grok('abc'), 'grok --resume abc');
  assert.equal(resumeCommand('grok', 'abc', null), 'grok --resume abc');
});

test('prefixSessionId enforces DeepSeek dsth_ rule and prefixes every canonical provider', () => {
  assert.equal(prefixSessionId('claude', 'uuid-1'), 'uuid-1');
  assert.equal(prefixSessionId('codex', 'abc'), 'codex-abc');
  assert.equal(prefixSessionId('codex', 'codex-abc'), 'codex-abc');
  assert.equal(prefixSessionId('antigravity', 'conv-1'), 'antigravity-conv-1');
  assert.equal(prefixSessionId('zai', 'glm-1'), 'zai-glm-1');
  assert.equal(prefixSessionId('grok', 'g-1'), 'grok-g-1');
  assert.equal(prefixSessionId('gemini', 'gem-1'), 'gemini-gem-1');
  assert.equal(prefixSessionId('opencode', 'oc-1'), 'opencode-oc-1');
  assert.equal(prefixSessionId('deepseek', 'dsth_abc123'), 'deepseek-dsth_abc123');
  assert.equal(prefixSessionId('deepseek', 'deepseek-dsth_abc123'), 'deepseek-dsth_abc123');
  assert.equal(prefixSessionId('deepseek', 'dsh-private-uuid'), null);
  assert.equal(prefixSessionId('deepseek', 'ds_job_1'), null);
  assert.equal(prefixSessionId('unknown', 'abc'), null);
  assert.equal(prefixSessionId('codex', ''), null);
  assert.deepEqual(t3ProviderAliases('zai'), ['glm-acp', 'acpRegistry_glm_agent']);
  assert.deepEqual(t3ProviderAliases(['glm-acp', 'glm-acp', 'acpRegistry_glm_agent']), ['glm-acp', 'acpRegistry_glm_agent']);
});

test('Grok parent lineage resolves grok-<nativeId> and T3 GLM root threads settle across both aliases', {
  skip: !DatabaseSync && 'node:sqlite unavailable',
}, (t) => {
  const home = makeOwnedTempDir(t, 'cv-provider-id-');
  const prevHome = process.env.HOME;
  const prevHbt = process.env.HOBOTNICA_HOME;
  process.env.HOME = home;
  process.env.HOBOTNICA_HOME = home;
  t.after(() => {
    t3.clearT3Cache();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevHbt === undefined) delete process.env.HOBOTNICA_HOME;
    else process.env.HOBOTNICA_HOME = prevHbt;
  });

  const dbPath = t3.t3StateDbPath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const settledIso = '2026-12-29T10:00:00.000Z';
  try {
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY, title TEXT, default_provider TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_run_attempts (
        attempt_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, attempt_ordinal INTEGER, provider TEXT, payload_json TEXT
      );
    `);
    const insThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, NULL, ?)');
    const insRun = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, ?, ?)');
    const insAtt = db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, 1, ?, ?)');

    // Grok parent with Claude delegate child
    insThread.run('th-grok-parent', 'Grok Lead', 'grok', settledIso, JSON.stringify({}));
    insRun.run('run-gp', 'th-grok-parent', 'grok', 'running', settledIso, null, '{}');
    insAtt.run('att-gp', 'th-grok-parent', 'run-gp', 'grok', JSON.stringify({ nativeThreadId: 'grok-native-lead' }));

    insThread.run('th-claude-child', 'Claude Delegate', 'claudeAgent', settledIso, JSON.stringify({
      lineage: { parentThreadId: 'th-grok-parent', relationshipToParent: 'subagent' },
    }));
    insRun.run('run-cc', 'th-claude-child', 'claudeAgent', 'running', settledIso, null, '{}');
    insAtt.run('att-cc', 'th-claude-child', 'run-cc', 'claudeAgent', JSON.stringify({ nativeThreadId: 'claude-native-child' }));

    // T3 GLM settled thread using legacy `acpRegistry_glm_agent` alias
    insThread.run('th-glm-t3', 'T3 GLM Settled', 'acpRegistry_glm_agent', settledIso, JSON.stringify({ settledAt: settledIso }));
    insRun.run('run-gt', 'th-glm-t3', 'acpRegistry_glm_agent', 'completed', settledIso, settledIso, '{}');
    insAtt.run('att-gt', 'th-glm-t3', 'run-gt', 'acpRegistry_glm_agent', JSON.stringify({ nativeThreadId: 'glm-t3-native' }));

    // Hobotnica GLM settled thread using `glm-acp` alias
    insThread.run('th-glm-hbt', 'Hbt GLM Settled', 'glm-acp', settledIso, JSON.stringify({ settledAt: settledIso }));
    insRun.run('run-gh', 'th-glm-hbt', 'glm-acp', 'completed', settledIso, settledIso, '{}');
    insAtt.run('att-gh', 'th-glm-hbt', 'run-gh', 'glm-acp', JSON.stringify({ nativeThreadId: 'glm-hbt-native' }));
  } finally {
    db.close();
  }

  // Grok delegate parent resolves without loss
  assert.equal(parentSessionIdFor('grok', 'grok-native-lead'), 'grok-grok-native-lead');
  const lineage = t3.readT3Lineage('claudeAgent', ['claude-native-child']);
  assert.equal(lineage.get('claude-native-child')?.parentSessionId, 'grok-grok-native-lead');
  const delegates = t3.readT3ActiveDelegates();
  assert.equal(delegates.get('grok-grok-native-lead')?.count, 1);

  // Both T3 (`acpRegistry_glm_agent`) and Hobotnica (`glm-acp`) GLM threads settle via orchestratedThreadState
  const t3Session = { provider: 'zai', sessionId: 'zai-glm-t3-native', agentId: 'glm-t3-native' };
  const hbtSession = { provider: 'zai', sessionId: 'zai-glm-hbt-native', agentId: 'glm-hbt-native' };
  const batch = { sessions: [t3Session, hbtSession] };
  assert.equal(orchestratedThreadState(t3Session, batch)?.settledAt, Date.parse(settledIso));
  assert.equal(orchestratedThreadState(hbtSession, batch)?.settledAt, Date.parse(settledIso));
});

test('selectPendingTool prioritizes blocked tools regardless of arrival order and uses deterministic fallback', () => {
  const run = { tool: 'run_command', since: 100 };
  const read = { tool: 'read_file', since: 200 };
  const ask = { tool: 'AskUserQuestion', since: 150 };
  const plan = { tool: 'ExitPlanMode', since: 180 };

  // Both orders pick the blocked question over non-blocking tools
  assert.deepEqual(selectPendingTool([run, ask, read], 'zai'), ask);
  assert.deepEqual(selectPendingTool([ask, run, read], 'zai'), ask);
  assert.deepEqual(selectPendingTool([run, read, ask], 'zai', { fallback: 'last' }), ask);

  // First blocked wins when multiple are blocked
  assert.deepEqual(selectPendingTool([run, ask, plan], 'claude'), ask);
  assert.deepEqual(selectPendingTool([run, plan, ask], 'claude'), plan);

  // Provider-specific blocked tools
  assert.deepEqual(selectPendingTool([{ name: 'shell' }, { name: 'ask_user' }], 'gemini'), { name: 'ask_user' });
  assert.deepEqual(selectPendingTool([{ name: 'shell' }, { name: 'exit_plan_mode' }], 'gemini'), { name: 'exit_plan_mode' });
  assert.deepEqual(selectPendingTool([{ name: 'shell' }, { name: 'ask_user_question' }], 'grok'), { name: 'ask_user_question' });
  assert.deepEqual(selectPendingTool([{ name: 'shell' }, { name: 'ask' }], 'omp'), { name: 'ask' });
  assert.deepEqual(selectPendingTool([{ name: 'shell' }, { name: 'question' }], 'opencode'), { name: 'question' });
  assert.equal(classifyPendingTool({ tool: 'ask', provider: 'claude' }).blocked, false);

  // Deterministic fallback when no tool is blocked
  assert.deepEqual(selectPendingTool([run, read], 'zai'), run);
  assert.deepEqual(selectPendingTool([run, read], 'zai', { fallback: 'last' }), read);
  assert.equal(selectPendingTool([], 'zai'), null);
  assert.equal(selectPendingTool(null, 'zai'), null);
});
