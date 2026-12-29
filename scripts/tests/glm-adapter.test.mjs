// GLM agents run as headless Claude Code inside the glm-cc-mcp server's
// jails, each thread with its own CLAUDE_CONFIG_DIR, so the server's state
// directory (journal, thread files, the per-thread Claude Code transcript) is
// their only record. These cases replay the synthetic state under
// scripts/adapters/fixtures/glm through the adapter and the registry's
// normalization gate.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';
import { resolveAgentStatus } from '../../claudeville/src/domain/services/StatusResolver.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES = path.join(REPO_ROOT, 'scripts', 'adapters', 'fixtures', 'glm');
const THRESHOLD_MS = 2 * 60_000;
// No such pid: the kernel caps pids far below this.
const DEAD_PID = 2147483646;

function liveStartTime() {
    try {
        const stat = fs.readFileSync('/proc/self/stat', 'utf8');
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
    } catch {
        return null;
    }
}

// Claude Code's project directory name for a cwd.
const slug = dir => dir.replace(/[^a-zA-Z0-9]/g, '-');

function materialize(root, now) {
    const state = path.join(root, 'state');
    const project = path.join(root, 'project');
    const worktree = path.join(root, 'worktree');
    const fill = text => text
        .replaceAll('__PROJECT_SLUG__', slug(project))
        .replaceAll('__WORKTREE_SLUG__', slug(worktree))
        .replaceAll('__PROJECT__', project)
        .replaceAll('__WORKTREE__', worktree)
        .replaceAll('__LIVE_PID__', String(process.pid))
        .replaceAll('__LIVE_START__', JSON.stringify(liveStartTime()))
        .replaceAll('__DEAD_PID__', String(DEAD_PID))
        .replace(/__T-(\d+)__/g, (_, seconds) => String(now - Number(seconds) * 1000))
        .replace(/__ISO-(\d+)__/g, (_, seconds) => new Date(now - Number(seconds) * 1000).toISOString());
    const copy = (from, to) => {
        for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
            const source = path.join(from, entry.name);
            const target = path.join(to, fill(entry.name));
            if (entry.isDirectory()) {
                fs.mkdirSync(target, { recursive: true });
                copy(source, target);
                continue;
            }
            fs.writeFileSync(target, fill(fs.readFileSync(source, 'utf8')));
        }
    };
    fs.mkdirSync(state, { recursive: true });
    copy(FIXTURES, state);
    for (const dir of [project, path.join(worktree, 'src')]) fs.mkdirSync(dir, { recursive: true });
    // lane-link's thread home holds a planted link where its transcript goes.
    const linkDir = path.join(state, 'threads', 'glmth_mvt0ffff_00000010', 'home', 'projects', slug(project));
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(
        path.join(state, 'threads', 'glmth_mvt0aaaa_0000000a', 'home', 'projects', slug(project), '11111111-1111-4111-8111-111111111111.jsonl'),
        path.join(linkDir, '66666666-6666-4666-8666-666666666666.jsonl'),
    );
    return { state, project, worktree };
}

const NOW = Date.now();
const ROOT = makeTempDir('claudeville-glm-');
const { state: STATE, project: PROJECT, worktree: WORKTREE } = materialize(ROOT, NOW);
process.env.CLAUDEVILLE_GLM_STATE_DIR = STATE;
process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
process.env.HOME = ROOT;
delete process.env.GLM_CC_STATE_DIR;
delete process.env.USERPROFILE;

const { GlmAdapter } = require('../../claudeville/adapters/glm.js');
const { getAllSessions, getProviderHealth, normalizeSession } = require('../../claudeville/adapters/index.js');
const { dedupeGitEvents } = require('../../claudeville/adapters/gitEvents.js');

const adapter = new GlmAdapter();
const sessions = adapter.getActiveSessions(THRESHOLD_MS);
const byName = name => sessions.find(session => session.agentName === name);

test('standalone GLM commits survive dedupe and transcript appends, including undated tool messages', () => {
    const dir = path.join(ROOT, 'standalone-glm');
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const file = path.join(dir, `${id}.json`);
    const previous = process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
    const iso = (at) => new Date(at).toISOString();
    const transcript = {
        sessionId: id, model: 'glm-5.4', cwd: PROJECT, updatedAt: iso(NOW),
        messages: ['first', 'second', 'undated'].flatMap((callId, index) => {
            const at = NOW - 65_000 + index * 60_000;
            return [
                {
                    role: 'assistant', ...(index < 2 ? { timestamp: iso(at) } : {}),
                    tool_calls: [{ id: callId, function: { name: 'run_command', arguments: { command: 'git commit -m repeat' } } }],
                },
                {
                    role: 'tool', tool_call_id: callId, ...(index < 2 ? { timestamp: iso(at + 1_000) } : {}),
                    content: 'Exit code: 0\n[main 1234567] repeat',
                },
            ];
        }),
    };
    process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = dir;
    fs.mkdirSync(dir, { recursive: true });
    const commits = () => dedupeGitEvents(adapter.getActiveSessions(THRESHOLD_MS)
        .find(session => session.sessionId === `zai-${id}`).gitEvents);
    try {
        fs.writeFileSync(file, JSON.stringify(transcript));
        fs.utimesSync(file, NOW / 1000, NOW / 1000);
        const first = commits();
        assert.equal(new Set(first.map(event => event.id)).size, 3);
        assert.deepEqual(first.map(event => event.sourceId), ['first', 'second', 'undated']);
        assert.deepEqual(first.map(event => event.ts), [NOW - 65_000, NOW - 5_000, NOW]);
        assert.deepEqual(first.map(event => event.completedAt), [NOW - 64_000, NOW - 4_000, NOW]);

        transcript.messages.push(
            { role: 'assistant', tool_calls: [{ id: 'push', function: { name: 'run_command', arguments: { command: 'git push origin main' } } }] },
            { role: 'tool', tool_call_id: 'push', content: 'Exit code: 1\nerror: failed to push some refs' },
        );
        const writeAt = (at) => {
            transcript.updatedAt = iso(at);
            fs.writeFileSync(file, JSON.stringify(transcript));
            fs.utimesSync(file, at / 1000, at / 1000);
        };
        writeAt(NOW);
        const gitEvents = commits();
        const failedPush = gitEvents.find(event => event.type === 'push');
        const statusAt = (events, at) => resolveAgentStatus({
            status: 'active', lastActivity: at, turnState: 'awaiting_input', gitEvents: events,
        }, { now: at });
        assert.equal(failedPush.success, false);
        assert.equal(statusAt(gitEvents, NOW + 1), AgentStatus.ERRORED);

        transcript.messages.push({ role: 'user', content: 'Unrelated follow-up' });
        writeAt(NOW + 120_000);
        const reparsed = commits();
        assert.deepEqual(reparsed.map(event => [event.id, event.ts, event.completedAt]),
            gitEvents.map(event => [event.id, event.ts, event.completedAt]));
        assert.equal(statusAt(reparsed, NOW + 120_000), AgentStatus.COMPLETED);

        transcript.messages.push(
            { role: 'assistant', tool_calls: [{ id: 'retry', function: { name: 'run_command', arguments: { command: 'git push origin main' } } }] },
            { role: 'tool', tool_call_id: 'retry', content: 'Exit code: 0\nTo origin' },
        );
        writeAt(NOW + 120_000);
        const retry = commits().find(event => event.sourceId === 'retry');
        assert.ok(retry.ts > failedPush.ts);
        assert.ok(retry.completedAt > failedPush.completedAt);
    } finally {
        if (previous === undefined) delete process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
        else process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = previous;
        fs.rmSync(file, { force: true });
    }
});

test('standalone GLM does not backdate a newly appended undated failed push to an older dated prompt', () => {
    const previous = process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
    const dir = path.join(ROOT, 'acp-sessions');
    const id = 'acp-dated-prompt-undated-push';
    const file = path.join(dir, `${id}.json`);
    const iso = ms => new Date(ms).toISOString();
    const transcript = {
        sessionId: id,
        cwd: PROJECT,
        model: 'glm-5.1',
        updatedAt: iso(NOW - 180_000),
        messages: [
            { role: 'user', timestamp: iso(NOW - 180_000), content: 'Check the branch and push when ready.' },
        ],
    };
    process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = dir;
    fs.mkdirSync(dir, { recursive: true });
    const writeAt = (at) => {
        transcript.updatedAt = iso(at);
        fs.writeFileSync(file, JSON.stringify(transcript));
        fs.utimesSync(file, at / 1000, at / 1000);
    };
    const eventsFor = () => dedupeGitEvents(adapter.getActiveSessions(THRESHOLD_MS)
        .find(session => session.sessionId === `zai-${id}`).gitEvents);
    const statusAt = (events, at) => resolveAgentStatus({
        status: 'active', lastActivity: at, turnState: 'awaiting_input', gitEvents: events,
    }, { now: at });
    try {
        writeAt(NOW - 180_000);
        transcript.messages.push(
            { role: 'assistant', tool_calls: [{ id: 'push-1', function: { name: 'run_command', arguments: { command: 'git push origin main' } } }] },
            { role: 'tool', tool_call_id: 'push-1', content: 'Exit code: 1\nerror: failed to push some refs' },
        );
        writeAt(NOW);
        const gitEvents = eventsFor();
        const failedPush = gitEvents.find(event => event.type === 'push');
        assert.ok(failedPush);
        assert.equal(failedPush.success, false);
        assert.equal(failedPush.ts, NOW);
        assert.equal(failedPush.completedAt, NOW);
        assert.equal(statusAt(gitEvents, NOW + 1), AgentStatus.ERRORED);

        transcript.messages.push({ role: 'user', content: 'Later prompt' });
        writeAt(NOW + 120_000);
        const reparsed = eventsFor();
        assert.equal(reparsed.find(event => event.type === 'push').completedAt, NOW);
        assert.equal(statusAt(reparsed, NOW + 120_000), AgentStatus.COMPLETED);
    } finally {
        if (previous === undefined) delete process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
        else process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = previous;
        fs.rmSync(file, { force: true });
    }
});

test('the state directory is the provider home, under the z.AI provider', () => {
    assert.equal(adapter.provider, 'zai');
    assert.equal(adapter.name, 'GLM MCP');
    assert.equal(adapter.homeDir, STATE);
    assert.equal(adapter.isAvailable(), true);
});

test('recent threads are villagers; an old one and a forged journal id are not', () => {
    assert.deepEqual(sessions.map(session => session.agentName).sort(), ['lane-a', 'lane-b', 'lane-c', 'lane-d', 'lane-link']);
    assert.ok(sessions.every(session => session.sessionId.startsWith('zai-glmth_')));
    assert.ok(sessions.every(session => session.headless === true && session.agentType === 'main'));
});

test('a continued thread is one villager, read from its Claude Code transcript', () => {
    const session = byName('lane-a');
    assert.equal(session.sessionId, 'zai-glmth_mvt0aaaa_0000000a');
    assert.equal(session.agentId, 'glmth_mvt0aaaa_0000000a');
    assert.equal(session.project, PROJECT);
    // The continue job's own settings and prompt; the label carries over.
    assert.equal(session.model, 'glm-5.3');
    assert.equal(session.reasoningEffort, 'max');
    assert.equal(session.lastPrompt, 'Now run the fixture tests.');
    assert.equal(session.turnStartedAt, NOW - 30_000);
    assert.equal(session.turnState, 'tool_pending');
    assert.equal(session.pendingTool, 'Bash');
    assert.equal(session.waitReason, null);
    assert.equal(session.lastTool, 'Bash');
    assert.equal(session.lastToolInput, 'npm test');
    assert.equal(session.apiError, null);
    assert.equal(session.dialogue.kind, 'intent');
    assert.equal(session.dialogue.text, 'Run the fixture tests');
});

test('a message split over several records counts its usage once', () => {
    const session = byName('lane-a');
    const usage = session.tokenUsage;
    assert.equal(usage.input, 100 + 50 + 80);
    assert.equal(usage.cacheRead, 0 + 100 + 150);
    assert.equal(usage.output, 20 + 10 + 15);
    assert.equal(usage.turnCount, 3);
    assert.equal(usage.contextWindow, 80 + 150);
    assert.equal(usage.contextWindowMax, 1_000_000);
    assert.equal(session.contextWindowMax, 1_000_000);
});

test('normalization gives the z.AI identity and a per-model registry cost estimate', () => {
    const session = normalizeSession(byName('lane-a'));
    assert.equal(session.provider, 'zai');
    assert.equal(session.spriteId, 'agent.zai.glm');
    assert.equal(session.headless, true);
    // lane-a spans glm-5.3-flash (150 in / 100 cacheRead / 30 out) and glm-5.3 (80 in / 150 cacheRead / 15 out).
    assert.deepEqual(Object.keys(session.tokenUsage.byModel).sort(), ['glm-5.3', 'glm-5.3-flash']);
    assert.equal(session.cost.source, 'estimate');
    assert.equal(session.cost.rateMatch, null);
    assert.equal(session.cost.unknownModel, false);
    const expectedUsd = (150 * 0.15 + 30 * 0.5 + 100 * 0.03 + 80 * 1.4 + 15 * 4.4 + 150 * 0.26) / 1e6;
    assert.ok(Math.abs(session.cost.usd - expectedUsd) < 1e-12, `expected ${expectedUsd}, got ${session.cost.usd}`);
});

test('a failed job in a worktree closes its turn in error', () => {
    const session = byName('lane-b');
    assert.equal(session.project, WORKTREE);
    assert.equal(session.turnState, 'awaiting_input');
    assert.equal(session.awaitingSince, NOW - 60_000);
    assert.deepEqual(session.apiError, { kind: 'quota_exhausted', status: null, at: NOW - 60_000 });
    assert.equal(session.lastTurnDurationMs, 30_000);
    assert.equal(session.lastPrompt, 'Fix the off-by-one in src/a.js.');
    assert.deepEqual(session.workingSet.map(item => [item.path, item.op]), [['src/a.js', 'write']]);
});

test('an unfinished job whose server is gone is unknown, prompted by its mission', () => {
    const session = byName('lane-c');
    assert.equal(session.turnState, 'unknown');
    assert.equal(session.model, 'glm-5.3-flash');
    assert.equal(session.lastPrompt, 'Summarize the open issues in this repository.');
    assert.equal(session.tokenUsage, null);
});

test('a cancelled job ends its turn without an error', () => {
    const session = byName('lane-d');
    assert.equal(session.turnState, 'awaiting_input');
    assert.equal(session.apiError, null);
});

test('a link planted where a transcript belongs is never read', () => {
    const session = byName('lane-link');
    // Live, with nothing readable yet: the server says it works.
    assert.equal(session.turnState, 'working');
    assert.equal(session.tokenUsage, null);
    assert.equal(session.lastTool, null);
    assert.equal(session.lastPrompt, null);
});

test('GLM keeps the last readable transcript through a failed lookup and falls back when metadata stays torn', (t) => {
    const session = byName('lane-a');
    const metadataFile = path.join(STATE, 'threads', `${session.agentId}.json`);
    const original = fs.readFileSync(metadataFile, 'utf8');
    const metadata = JSON.parse(original);
    const transcriptFile = path.join(STATE, 'threads', session.agentId, 'home', 'projects', slug(metadata.cwd), `${metadata.claude_session}.jsonl`);
    let now = NOW;
    t.mock.method(Date, 'now', () => now);
    t.after(() => fs.writeFileSync(metadataFile, original));
    const scan = () => getAllSessions(THRESHOLD_MS, { force: true }).find(row => row.sessionId === session.sessionId);
    const health = () => getProviderHealth().find(row => row.id === 'zai');
    assert.equal(scan()?.lastTool, 'Bash');

    const lstatSync = fs.lstatSync;
    let deny = true;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
        if (deny && file === transcriptFile) throw Object.assign(new Error('fixture denial'), { code: 'EACCES' });
        return lstatSync(file, ...args);
    });
    assert.equal(scan()?.freshness.state, 'stale');
    assert.equal(health().errorCode, 'EACCES');
    deny = false;
    assert.equal(scan()?.freshness.state, 'fresh');

    fs.writeFileSync(metadataFile, '');
    assert.equal(scan()?.freshness.state, 'stale');
    assert.equal(health().health, 'healthy');
    now += 60_000;
    const fallback = scan();
    assert.equal(fallback?.freshness.state, 'fresh');
    assert.equal(fallback?.lastTool, null);
    fs.writeFileSync(metadataFile, original);
    assert.equal(scan()?.lastTool, 'Bash');
});

test('detail reads the thread transcript', () => {
    const detail = adapter.getSessionDetail('zai-glmth_mvt0aaaa_0000000a', PROJECT);
    assert.deepEqual(detail.toolHistory.map(item => item.tool), ['Read', 'Bash']);
    assert.ok(detail.messages.some(item => item.role === 'assistant' && item.text === 'The README describes the fixture.'));
    assert.equal(detail.tokenUsage.input, 230);
    assert.equal(detail.tokenUsage.contextWindowMax, 1_000_000);
    assert.deepEqual(detail.finalMessage, { text: 'The README describes the fixture.', truncated: false });
    const missing = adapter.getSessionDetail('zai-glmth_mvt0zzzz_000000ff', PROJECT);
    assert.deepEqual(missing.toolHistory, []);
});

test('GLM 5.4 and future GLM models keep a 1M context ceiling on session and detail', () => {
    const journalPath = path.join(STATE, 'journal.jsonl');
    const originalJournal = fs.readFileSync(journalPath, 'utf8');
    const created = [];
    try {
        for (const [index, model, threadId, jobId, sessionUuid] of [
            [1, 'glm-5.4', 'glmth_mwt05400_00000054', 'glm_mwt05400_00000054', '54545454-5454-4545-8545-545454545454'],
            [2, 'glm-5.5', 'glmth_mwt05500_00000055', 'glm_mwt05500_00000055', '55555555-5555-4555-8555-555555555555'],
        ]) {
            const threadMeta = path.join(STATE, 'threads', `${threadId}.json`);
            const transcriptDir = path.join(STATE, 'threads', threadId, 'home', 'projects', slug(PROJECT));
            const transcriptPath = path.join(transcriptDir, `${sessionUuid}.jsonl`);
            fs.mkdirSync(transcriptDir, { recursive: true });
            fs.writeFileSync(threadMeta, JSON.stringify({ claude_session: sessionUuid, cwd: PROJECT }));
            fs.writeFileSync(transcriptPath, `${JSON.stringify({
                type: 'assistant',
                timestamp: new Date(NOW - 5_000).toISOString(),
                message: {
                    role: 'assistant',
                    id: `msg_glm_${index}`,
                    model,
                    content: [{ type: 'text', text: 'Verified.' }],
                    usage: { input_tokens: 1200, cache_read_input_tokens: 367_352, output_tokens: 450 },
                },
            })}\n`);
            created.push(threadMeta, path.join(STATE, 'threads', threadId));
            fs.appendFileSync(journalPath, `\n${JSON.stringify({
                ts: NOW - 10_000,
                event: 'started',
                job_id: jobId,
                session_id: threadId,
                kind: 'ask',
                owner_pid: process.pid,
                owner_start: liveStartTime(),
                model,
                effort: 'max',
                cwd: PROJECT,
                worktree: null,
                label: `lane-${model}`,
            })}\n`);
        }

        const refreshed = adapter.getActiveSessions(THRESHOLD_MS);
        for (const model of ['glm-5.4', 'glm-5.5']) {
            const session = refreshed.find(item => item.agentName === `lane-${model}`);
            assert.ok(session, `missing session for ${model}`);
            assert.equal(session.contextWindowMax, 1_000_000, `${model} projection contextWindowMax`);
            assert.equal(session.tokenUsage.contextWindowMax, 1_000_000, `${model} tokenUsage contextWindowMax`);
            const detail = adapter.getSessionDetail(session.sessionId, PROJECT);
            assert.equal(detail.tokenUsage.contextWindowMax, 1_000_000, `${model} detail contextWindowMax`);
            if (model === 'glm-5.4') {
                const normalized = normalizeSession(session);
                assert.equal(normalized.displayModel, 'GLM 5.4 max');
                assert.equal(normalized.cost.rateMatch, 'glm-5-4');
                assert.equal(normalized.cost.unknownModel, false);
            }
        }
    } finally {
        fs.writeFileSync(journalPath, originalJournal);
        for (const p of created) fs.rmSync(p, { recursive: true, force: true });
    }
});

test('watch paths cover the journal and running transcripts only', () => {
    const paths = adapter.getWatchPaths({ sessions });
    assert.deepEqual(paths.filter(item => item.kind === 'discovery').map(item => item.path).sort(), [STATE, path.join(STATE, 'journal.jsonl')].sort());
    assert.deepEqual(paths.filter(item => item.kind === 'transcript').map(item => item.sessionId), ['zai-glmth_mvt0aaaa_0000000a']);
});

test('live continuation job resets preceding closed turn until the new job writes', () => {
    const journalPath = path.join(STATE, 'journal.jsonl');
    const originalJournal = fs.readFileSync(journalPath, 'utf8');
    const threadId = 'glmth_mwt0cont_000000c1';
    const sessionUuid = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
    const threadMeta = path.join(STATE, 'threads', `${threadId}.json`);
    const transcriptDir = path.join(STATE, 'threads', threadId, 'home', 'projects', slug(PROJECT));
    const transcriptPath = path.join(transcriptDir, `${sessionUuid}.jsonl`);
    try {
        fs.mkdirSync(transcriptDir, { recursive: true });
        fs.writeFileSync(threadMeta, JSON.stringify({ claude_session: sessionUuid, cwd: PROJECT }));
        fs.writeFileSync(transcriptPath, `${JSON.stringify({
            type: 'assistant',
            uuid: 'c1-prev',
            timestamp: new Date(NOW - 30_000).toISOString(),
            message: {
                role: 'assistant',
                id: 'msg_prev_end',
                model: 'glm-5.4',
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: 'Previous turn finished.' }],
            },
        })}\n`);
        fs.appendFileSync(journalPath, `\n${JSON.stringify({
            ts: NOW - 5_000,
            event: 'started',
            job_id: 'glm_mwt0cont_000000c2',
            session_id: threadId,
            kind: 'continue',
            owner_pid: process.pid,
            owner_start: liveStartTime(),
            model: 'glm-5.4',
            cwd: PROJECT,
            label: 'lane-continue',
        })}\n`);
        const cont = adapter.getActiveSessions(THRESHOLD_MS).find(s => s.agentName === 'lane-continue');
        assert.ok(cont);
        assert.equal(cont.turnState, 'working');
        assert.equal(cont.turnStartedAt, NOW - 5_000);
    } finally {
        fs.writeFileSync(journalPath, originalJournal);
        fs.rmSync(threadMeta, { force: true });
        fs.rmSync(path.join(STATE, 'threads', threadId), { recursive: true, force: true });
    }
});

test('standalone ACP prioritizes blocked question tools over parallel running tools', () => {
    const previous = process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
    const dir = path.join(ROOT, 'acp-select-pending');
    fs.mkdirSync(dir, { recursive: true });
    process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = dir;
    try {
        for (const [id, calls] of [
            ['order-ab', [
                { id: 'c1', function: { name: 'run_command', arguments: { command: 'sleep 10' } } },
                { id: 'c2', function: { name: 'AskUserQuestion', arguments: { question: 'Proceed?' } } },
            ]],
            ['order-ba', [
                { id: 'c1', function: { name: 'AskUserQuestion', arguments: { question: 'Proceed?' } } },
                { id: 'c2', function: { name: 'run_command', arguments: { command: 'sleep 10' } } },
            ]],
        ]) {
            const file = path.join(dir, `${id}.json`);
            fs.writeFileSync(file, JSON.stringify({
                sessionId: id,
                cwd: PROJECT,
                model: 'glm-5.4',
                updatedAt: new Date(NOW).toISOString(),
                messages: [
                    { role: 'user', timestamp: new Date(NOW - 5000).toISOString(), content: 'Check.' },
                    { role: 'assistant', timestamp: new Date(NOW - 1000).toISOString(), tool_calls: calls },
                ],
            }));
            fs.utimesSync(file, NOW / 1000, NOW / 1000);
        }
        const active = adapter.getActiveSessions(THRESHOLD_MS);
        for (const id of ['order-ab', 'order-ba']) {
            const found = active.find(s => s.sessionId === `zai-${id}`);
            assert.equal(found?.turnState, 'tool_pending');
            assert.equal(found?.pendingTool, 'AskUserQuestion');
            assert.equal(found?.waitReason, 'question');
        }
    } finally {
        if (previous === undefined) delete process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
        else process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR = previous;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('GLM fallback moves repeated messages and long cache writes between bounded model buckets', t => {
    const { claudeTranscript } = require('../../claudeville/adapters/claude.js');
    t.mock.method(claudeTranscript, 'tokenUsage', () => ({ availability: 'observed' }));
    const session = byName('lane-a');
    const file = path.join(STATE, 'threads', session.agentId, 'home', 'projects', slug(PROJECT),
        '11111111-1111-4111-8111-111111111111.jsonl');
    const original = fs.readFileSync(file);
    t.after(() => fs.writeFileSync(file, original));
    const row = (model, id, usage) => JSON.stringify({ type: 'assistant', message: { id, model, usage } });
    fs.writeFileSync(file, [
        row('old', 'move', { input_tokens: 12, cache_creation: { ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 3 } }),
        row('toString', 'keep', { input_tokens: 4 }),
        row('__proto__', 'move', { output_tokens: 5 }),
        ...Array.from({ length: 70 }, (_, i) => row('m' + i, 'id' + i, { input_tokens: 1 })),
    ].join('\n'));
    const { byModel } = adapter.getSessionDetail(session.sessionId, PROJECT).tokenUsage;
    assert.equal(Object.keys(byModel).length, 64);
    assert.equal(Object.hasOwn(byModel, 'old'), false);
    assert.deepEqual(byModel.__proto__, { input: 12, output: 5, cacheRead: 0, cacheCreate: 10, cacheCreate1h: 7 });
    assert.equal(byModel.toString.input, 4);
    assert.equal(Object.hasOwn(Object.prototype, 'input'), false);
});
