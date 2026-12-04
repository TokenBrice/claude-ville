import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const root = makeTempDir('cv-adapter-working-set-');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = path.join(root, 'acp');
const { claudeTranscript } = require('../../claudeville/adapters/claude');
const { parseOmpTranscript } = require('../../claudeville/adapters/omp');
const { reduceAntigravityTranscript } = require('../../claudeville/adapters/antigravity');
const { CodexAdapter } = require('../../claudeville/adapters/codex');
const { GlmAdapter } = require('../../claudeville/adapters/glm');
const { readT3AcpGlmSessions } = require('../../claudeville/adapters/t3code');
const { HobotnicaPushStore } = require('../../claudeville/adapters/hobotnicaPush');

const project = path.join(root, 'project');
const cwd = path.join(project, 'nested');
const now = Date.now();
fs.mkdirSync(cwd, { recursive: true });
fs.symlinkSync(cwd, path.join(project, 'alias'), 'dir');
fs.symlinkSync(cwd, path.join(root, 'home-link'), 'dir');

function write(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
}

const cases = [
  ['Claude', items => {
    const file = path.join(root, 'claude.jsonl');
    write(file, items.map(({ path: file_path, op, at }, i) => ({
      type: 'assistant', timestamp: new Date(at).toISOString(), uuid: String(i),
      message: { id: String(i), role: 'assistant', content: [
        { type: 'tool_use', id: String(i), name: op === 'read' ? 'Read' : 'Write', input: { file_path } },
      ] },
    })));
    return claudeTranscript.projection(file, project, 'claude').workingSet;
  }, ['file:/uri.js', '~/home-link/home.js', 'project', 'ctrl\n.js', 'nested/linked.js', 'same.native', 'relative.js']],
  ['OMP', items => parseOmpTranscript([
    { type: 'session', id: 'omp', cwd: project },
    ...items.map(({ path: filePath, op, at }, i) => ({
      type: 'message', message: { role: 'assistant', timestamp: at, content: [
        { type: 'toolCall', id: String(i), name: op, arguments: { path: filePath } },
      ] },
    })),
  ]).session.workingSet, ['nested/home.js', null, 'ctrl\n.js', 'nested/linked.js', 'same.native', 'relative.js']],
  ['Codex', (items, id) => {
    const file = path.join(root, '.codex', 'sessions', '2026', '01', '01', `rollout-${id}.jsonl`);
    write(file, [
      { type: 'session_meta', payload: { id, cwd: project } },
      ...items.map(({ path: filePath, at }) => ({
        type: 'event_msg', timestamp: new Date(at).toISOString(),
        payload: { type: 'item_completed', item: { type: 'FileChange', cwd, changes: [filePath] } },
      })),
    ]);
    const sessions = new CodexAdapter().getActiveSessions(60_000, { force: true });
    return sessions.find(session => session.sessionId === `codex-${id}`).workingSet;
  }, ['nested/file:/uri.js', 'nested/~/home-link/home.js', '.', 'nested/ctrl\n.js', 'nested/linked.js', 'nested/same.native', 'nested/relative.js']],
  ['Antigravity', items => reduceAntigravityTranscript(items.map(({ path: filePath, op, at }, i) => ({
    step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at,
    tool_calls: [{ name: op === 'read' ? 'read_file' : 'write_file', args: {
      Path: JSON.stringify(filePath), ...(op === 'read' ? { StartLine: '1' } : {}),
    } }],
  })), { convId: 'agy', fallbackProject: project }).session.workingSet,
  ['uri.js', '~/home-link/home.js', '.', 'ctrl\n.js', 'alias/linked.js', 'same.native', 'relative.js']],
  ['T3 Code', (items, id) => {
    const { DatabaseSync } = require('node:sqlite');
    const file = path.join(root, '.t3', 'userdata', 'statev2.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads
          (thread_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, payload_json TEXT);
        CREATE TABLE IF NOT EXISTS orchestration_v2_projection_turn_items
          (thread_id TEXT, ordinal INTEGER, type TEXT, updated_at TEXT, payload_json TEXT);
      `);
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, '', 'acpRegistry_glm_agent', ?, ?)")
        .run(id, new Date(now).toISOString(), JSON.stringify({ worktreePath: project }));
      const insert = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, 'dynamic_tool', ?, ?)");
      items.forEach(({ path: filePath, op, at }, i) => insert.run(id, i, new Date(at).toISOString(),
        JSON.stringify({ toolName: op, input: { path: filePath } })));
    } finally {
      db.close();
    }
    return readT3AcpGlmSessions(null, { source: 't3' }).find(session => session.sessionId === `zai-${id}`).workingSet;
  }, ['uri.js', '~/home-link/home.js', null, 'ctrl\n.js', 'alias/linked.js', 'same.native', 'relative.js']],
  ['GLM', (items, id) => {
    const file = path.join(process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR, `${id}.json`);
    write(file, [{
      sessionId: id, cwd: project,
      messages: items.map(({ path: filePath, op, at }, i) => ({
        role: 'assistant', timestamp: at,
        tool_calls: [{ id: String(i), name: op, input: { path: filePath } }],
      })),
    }]);
    return new GlmAdapter().getActiveSessions(60_000).find(session => session.sessionId === `zai-${id}`).workingSet;
  }, ['uri.js', '~/home-link/home.js', null, 'ctrl\n.js', 'alias/linked.js', 'same.native', 'relative.js']],
  ['Hobotnica push', items => {
    const store = new HobotnicaPushStore({ now: () => now });
    store.ingest({
      protocol: 'hobotnica-telemetry.v1', type: 'snapshot', snapshotId: 'snapshot', chunkIndex: 0, totalChunks: 1, instanceId: 'fixture', bootId: 'boot', seq: 1,
      agents: [{ key: 'agent', owningThreadId: 'thread', provider: 'zai', cwd: project, updatedAtMs: now, workingSet: items }],
    });
    return store.fold([], now)[0].workingSet;
  }, ['uri.js', '~/home-link/home.js', null, null, 'alias/linked.js', 'same.native', 'relative.js']],
];

for (const [name, projectItems, expected] of cases) {
  test(`${name} preserves working-set paths, deduplication and the recency cap`, t => {
    if (name === 'T3 Code') {
      try { require('node:sqlite'); } catch { return t.skip('node:sqlite unavailable'); }
    }
    const paths = ['relative.js', 'same.native', path.join(project, 'alias', 'linked.js'), 'ctrl\n.js', project, '~/home-link/home.js', 'file://uri.js'];
    const items = paths.map((filePath, i) => ({ path: filePath, op: 'read', at: now - 100 + i }));
    items.unshift({ ...items[1], op: 'write', at: now - 101 });
    const result = projectItems(items, `${name}-paths`);
    assert.deepEqual(result.map(item => item.path), expected.filter(item => item !== null));
    assert.equal(result.find(item => item.path.endsWith('same.native')).op,
      ['Codex', 'Hobotnica push'].includes(name) ? 'write' : 'read');
    const recent = Array.from({ length: 21 }, (_, i) => ({ path: path.join(project, `file-${i}.js`), op: 'write', at: now - 100 + i }));
    assert.deepEqual(projectItems(recent, `${name}-cap`).map(item => item.path),
      Array.from({ length: 16 }, (_, i) => `file-${20 - i}.js`));
  });
}
