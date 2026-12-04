import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WsTestClient } from '../../smoke/support/ws-test-client.mjs';
import { startIsolatedServer } from '../../smoke/support/isolated-server.mjs';
import { assertSessionContract, stableSessionObservation } from '../support/session-contract.mjs';
import { makeTempDir } from '../support/tmp.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');
const CLAUDE_FIXTURE = path.join(REPO_ROOT, 'scripts', 'adapters', 'fixtures', 'claude', 'all-records.jsonl');
const SESSION_ID = 'session-payload-contract';
const REQUEST_TIMEOUT_MS = 3_000;
const FRAME_TIMEOUT_MS = 5_000;

function seedFixtureHome(home) {
  const project = path.join(home, 'workspace');
  const encodedProject = project.replaceAll('/', '-');
  const sessionDirectory = path.join(home, '.claude', 'projects', encodedProject);
  const sessionFile = path.join(sessionDirectory, `${SESSION_ID}.jsonl`);
  const now = Date.now();
  const sourceRecords = fs.readFileSync(CLAUDE_FIXTURE, 'utf8')
    .trim()
    .split('\n')
    .map((line, index) => ({
      ...JSON.parse(line),
      timestamp: new Date(now - 2_000 + index).toISOString(),
    }));

  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(sessionDirectory, { recursive: true });
  fs.writeFileSync(sessionFile, `${sourceRecords.map(record => JSON.stringify(record)).join('\n')}\n`);
  fs.writeFileSync(path.join(home, '.claude', 'history.jsonl'), `${JSON.stringify({
    sessionId: SESSION_ID,
    agentId: null,
    agentType: 'main',
    model: 'claude-fable-5-1',
    project,
    timestamp: now,
    display: 'Session payload contract fixture',
  })}\n`);
}

function requestJson(baseUrl, pathname, headers = {}) {
  const url = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers: { Host: url.host, ...headers } }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.once('end', () => {
        try {
          assert.equal(response.statusCode, 200, `${pathname} returned HTTP ${response.statusCode}`);
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
      response.once('error', reject);
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error(`${pathname} timed out`)));
    request.once('error', reject);
  });
}

async function readInitFrame(port) {
  const client = new WsTestClient(port, FRAME_TIMEOUT_MS);
  const deadline = performance.now() + FRAME_TIMEOUT_MS;
  try {
    await client.connect();
    return await client.waitForMessage(message => message.type === 'init', deadline - performance.now());
  } finally {
    client.close();
  }
}

function sessionsById(sessions, source) {
  assert.ok(Array.isArray(sessions), `${source}.sessions must be an array`);
  const entries = sessions.map(session => {
    const label = `${source}.sessions[${session?.sessionId || '?'}]`;
    assertSessionContract(session, label);
    for (const field of ['observedSources', 'linesAdded', 'linesRemoved', 'hookErrors', 'modelHistory']) {
      assert.equal(Object.hasOwn(session, field), false, `${label} must omit ${field}`);
    }
    return [session.sessionId, session];
  });
  const result = new Map(entries);
  assert.equal(result.size, entries.length, `${source}.sessions must have unique sessionId values`);
  return result;
}

test('HTTP sessions and WebSocket init honor the client session contract', { timeout: 14_000 }, async () => {
  const home = makeTempDir('claudeville-session-contract-');
  let server = null;
  try {
    seedFixtureHome(home);
    server = await startIsolatedServer({ home });
    assert.notEqual(server.port, 4000);

    const websocketInit = await readInitFrame(server.port);
    const httpPayload = await requestJson(server.baseUrl, '/api/sessions?force=1', { 'X-ClaudeVille-Request': '1' });
    const wsSessions = sessionsById(websocketInit.sessions, 'WebSocket init');
    const httpSessions = sessionsById(httpPayload.sessions, 'HTTP');

    assert.ok(httpSessions.size > 0, 'fixture server must expose at least one session');
    assert.deepEqual([...wsSessions.keys()].sort(), [...httpSessions.keys()].sort(), 'HTTP and WebSocket sessionIds must agree');
    for (const [sessionId, httpSession] of httpSessions) {
      assert.deepEqual(stableSessionObservation(wsSessions.get(sessionId)), stableSessionObservation(httpSession), `HTTP and WebSocket session ${sessionId} must agree`);
    }
  } finally {
    await server?.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
