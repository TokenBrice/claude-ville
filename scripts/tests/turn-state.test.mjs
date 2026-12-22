// Turn-state derivation and pending-tool classification.
//
// This is the layer everything downstream trusts: get it wrong and the village
// tells the user a confident lie about what their agents are doing. It is also
// pure, so it is cheap to pin.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './support/tmp.mjs';
import './support/adapter-fixture-env.cjs';

const require = createRequire(import.meta.url);
const {
    TurnState,
    WaitReason,
    classifyPendingTool,
    deriveTurnState,
    toEpochMs,
} = require('../../claudeville/adapters/turnState.js');
const { normalizeSession } = require('../../claudeville/adapters/index.js');

const NOW = 1_700_000_000_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CODEX_FIXTURES = path.join(REPO_ROOT, 'scripts', 'adapters', 'fixtures', 'codex');

test('Claude REPL and Poll keep the turn clock and inner tool through a long burst', (t) => {
    const { claudeTranscript: transcript } = require('../../claudeville/adapters/claude.js');
    const root = makeTempDir('claudeville-repl-turn-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'turn.jsonl');
    const fixture = fs.readFileSync(path.join(CODEX_FIXTURES, '../claude/repl-mode.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const append = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
    const turn = () => transcript.turnState(file);
    const pad = () => { for (let i = 0; i < 70; i++) append({ type: 'system', subtype: 'progress' }); };
    const description = 'Check fixture results for [redacted]';
    for (const row of fixture) {
        append(row);
        const id = row.message?.content?.[0]?.id;
        if (id === 'script' || id === 'poll') {
            pad();
            const tool = id === 'poll' ? 'Poll' : 'REPL';
            assert.deepEqual(turn().script, { tool, description, since: Date.parse(row.timestamp) });
            assert.equal(turn().pendingTool, tool);
            assert.equal(turn().turnStartedAt, Date.parse(fixture[0].timestamp));
            const summary = transcript.summary(file);
            assert.deepEqual([summary.lastTool, summary.lastToolInput], ['Read', 'fixture.md']);
        }
        if (row.isVirtual && row.message.role === 'user') {
            assert.equal(turn().script, null);
            assert.equal(turn().turnStartedAt, Date.parse(fixture[0].timestamp));
        }
        if (row.isMeta) {
            const stale = Date.parse(row.timestamp) < Date.parse(fixture[3].timestamp);
            assert.equal(turn().turnState, stale ? 'awaiting_input' : 'working');
            assert.equal(turn().turnStartedAt, Date.parse(stale ? fixture[0].timestamp : row.timestamp));
            assert.equal(transcript.projection(file).lastTurnDurationMs, stale ? 8000 : null);
        }
    }
    assert.deepEqual(turn().script, { tool: 'Poll', description: null, since: Date.parse(fixture.at(-1).timestamp) });
    assert.equal(transcript.summary(file).lastToolInput, 'node fixture.js 8');
});

function materializeCodexFixtures(root, now) {
    const project = path.join(root, 'work', 'codex-fixture');
    const rolloutDir = path.join(root, '.codex', 'sessions', '2026', '09', '01');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.mkdirSync(rolloutDir, { recursive: true });

    const replacements = new Map([
        ['__PROJECT__', project],
        ['__FIVE_MINUTES_AGO__', new Date(now - 5 * 60_000).toISOString()],
        ['__FOUR_MINUTES_AGO__', new Date(now - 4 * 60_000).toISOString()],
        ['__THREE_MINUTES_AGO__', new Date(now - 3 * 60_000).toISOString()],
        ['__NOW__', new Date(now).toISOString()],
        ['__FOUR_MINUTES_AGO_MS__', String(now - 4 * 60_000)],
        ['__THREE_MINUTES_AGO_MS__', String(now - 3 * 60_000)],
        ['__COMMAND_STARTED_MS__', String(now - 1500)],
        ['__NOW_MS__', String(now)],
    ]);

    for (const fixtureName of fs.readdirSync(CODEX_FIXTURES)) {
        let content = fs.readFileSync(path.join(CODEX_FIXTURES, fixtureName), 'utf8');
        for (const [placeholder, value] of replacements) {
            content = content.replaceAll(placeholder, value);
        }
        const target = path.join(rolloutDir, `rollout-${fixtureName}`);
        fs.writeFileSync(target, content);
        fs.utimesSync(target, now / 1000, now / 1000);
    }

    return project;
}

function readCodexFixtureProjection(root) {
    const script = `
        const fs = require('fs');
        const path = require('path');
        const { CodexAdapter } = require('./claudeville/adapters/codex');
        const longRollout = path.join(
            process.env.HOME,
            '.codex', 'sessions', '2026', '09', '01', 'rollout-long-running-turn.jsonl',
        );
        const fullLongRollout = fs.readFileSync(longRollout, 'utf8');
        fs.writeFileSync(longRollout, fullLongRollout.split('\\n').slice(0, 3).join('\\n') + '\\n');
        fs.utimesSync(longRollout, Date.now() / 1000, Date.now() / 1000);
        const adapter = new CodexAdapter();
        adapter.getActiveSessions(60 * 60 * 1000, { force: true });
        fs.writeFileSync(longRollout, fullLongRollout);
        fs.utimesSync(longRollout, Date.now() / 1000, Date.now() / 1000);
        adapter.invalidateCachesForDirty({ path: longRollout, kind: 'transcript' });
        const sessions = adapter.getActiveSessions(60 * 60 * 1000, { force: true });
        const details = Object.fromEntries(sessions.map((session) => [
            session.sessionId,
            adapter.getSessionDetail(session.sessionId, session.project),
        ]));
        const astraRollout = path.join(path.dirname(longRollout), 'rollout-astra.jsonl');
        const metadata = (model, effort) => JSON.stringify({ type: 'turn_context', payload: {
            collaboration_mode: { settings: { model, reasoning_effort: effort } },
        } }) + '\\n';
        const padding = (JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', padding: 'x'.repeat(2048) } }) + '\\n').repeat(60);
        const currentModel = () => {
            const session = adapter.getActiveSessions(60 * 60 * 1000, { force: true }).find(s => s.sessionId === 'codex-astra');
            return [session.model, session.reasoningEffort];
        };
        const transitions = [currentModel()];
        fs.appendFileSync(astraRollout, metadata('gpt-6-astra', 'ultra') + padding);
        transitions.push(currentModel());
        fs.appendFileSync(astraRollout, padding);
        transitions.push(currentModel());
        fs.writeFileSync(astraRollout, metadata('gpt-5.6-luna', 'low'));
        transitions.push(currentModel());
        require('node:assert/strict').deepEqual(transitions, [
            ['gpt-6-astra', 'max'], ['gpt-6-astra', 'ultra'],
            ['gpt-6-astra', 'ultra'], ['gpt-5.6-luna', 'low'],
        ]);
        process.stdout.write(JSON.stringify({ sessions, details }));
    `;
    const output = execFileSync(process.execPath, ['-e', script], {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: root, USERPROFILE: root },
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(output);
}

test('a closed turn hands control back to the user', () => {
    const state = deriveTurnState({ turnEnded: true, turnEndedAt: NOW - 5000 }, NOW);
    assert.equal(state.turnState, TurnState.AWAITING_INPUT);
    assert.equal(state.awaitingSince, NOW - 5000);
    assert.equal(state.pendingTool, null);
});

test('no pending tool and no closed turn means the model is working', () => {
    const state = deriveTurnState({ turnEnded: false }, NOW);
    assert.equal(state.turnState, TurnState.WORKING);
    assert.equal(state.awaitingSince, null);
});

test('an unknown transcript stays unknown rather than guessing', () => {
    const state = deriveTurnState({ known: false, turnEnded: true }, NOW);
    assert.equal(state.turnState, TurnState.UNKNOWN);
    assert.equal(state.awaitingSince, null);
});

test('a pending tool outranks a previously closed turn', () => {
    const state = deriveTurnState(
        { turnEnded: true, turnEndedAt: NOW - 60_000, pendingTool: 'Bash', pendingSince: NOW - 1000 },
        NOW,
    );
    assert.equal(state.turnState, TurnState.TOOL_PENDING);
    assert.equal(state.pendingTool, 'Bash');
});

test('ask tools are blocked the instant they are pending', () => {
    const result = classifyPendingTool({ tool: 'AskUserQuestion', pendingForMs: 0 });
    assert.equal(result.blocked, true);
    assert.equal(result.reason, WaitReason.QUESTION);
});

test('plan tools read as a review request, not an approval', () => {
    const result = classifyPendingTool({ tool: 'ExitPlanMode', pendingForMs: 0 });
    assert.equal(result.blocked, true);
    assert.equal(result.reason, WaitReason.PLAN_REVIEW);
});

test('elapsed time is not evidence of a permission prompt', () => {
    const before = classifyPendingTool({ tool: 'Edit', pendingForMs: 15_000 - 1 });
    const after = classifyPendingTool({ tool: 'Edit', pendingForMs: 15_000 + 1 });
    assert.equal(before.blocked, false);
    assert.equal(after.blocked, false);
    assert.equal(after.reason, null);
});

test('a long-running Bash is not mistaken for a permission prompt', () => {
    // The false-alarm case that matters: builds and test suites run for
    // minutes, and calling that "waiting for you" would train the user to
    // ignore the badge.
    const running = classifyPendingTool({ tool: 'Bash', pendingForMs: 3 * 60_000 });
    assert.equal(running.blocked, false);
    const stuck = classifyPendingTool({ tool: 'Bash', pendingForMs: 240_000 + 1 });
    assert.equal(stuck.blocked, false);
});

test('bypassPermissions means a pending tool is always executing', () => {
    const result = classifyPendingTool({
        tool: 'Edit',
        permissionMode: 'bypassPermissions',
        pendingForMs: 10 * 60_000,
    });
    assert.equal(result.blocked, false);
});

test('acceptEdits silences edit prompts but not Bash', () => {
    const edit = classifyPendingTool({
        tool: 'Write', permissionMode: 'acceptEdits', pendingForMs: 60_000,
    });
    assert.equal(edit.blocked, false);
    const bash = classifyPendingTool({
        tool: 'Bash', permissionMode: 'acceptEdits', pendingForMs: 240_000 + 1,
    });
    assert.equal(bash.blocked, false);
});

test('bypassPermissions never suppresses an explicit question', () => {
    const result = classifyPendingTool({
        tool: 'AskUserQuestion', permissionMode: 'bypassPermissions', pendingForMs: 0,
    });
    assert.equal(result.blocked, true);
});

test('derived state carries the wait reason only when blocked', () => {
    const running = deriveTurnState(
        { pendingTool: 'Bash', pendingSince: NOW - 1000 }, NOW,
    );
    assert.equal(running.waitReason, null);
    assert.equal(running.awaitingSince, null);

    const blocked = deriveTurnState(
        { pendingTool: 'AskUserQuestion', pendingSince: NOW - 60_000 }, NOW,
    );
    assert.equal(blocked.waitReason, WaitReason.QUESTION);
    assert.equal(blocked.awaitingSince, NOW - 60_000);
});

test('Codex turn duration prefers the provider duration_ms and belongs to its own turn', () => {
    const { _test: codex } = require('../../claudeville/adapters/codex.js');
    const at = (offsetMs) => new Date(NOW + offsetMs).toISOString();
    const event = (offsetMs, payload) => ({ timestamp: at(offsetMs), type: 'event_msg', payload });
    const finished = codex.deriveCodexTurnState([
        event(0, { type: 'task_started' }),
        event(200_000, { type: 'task_complete', duration_ms: 200_996 }),
    ], NOW + 201_000);
    assert.equal(finished.lastTurnDurationMs, 200_996);
    // RG-4: a later turn never re-reports it, in the window or from the
    // carried boundary: no false long-turn knock on an abort or a question.
    const prior = { type: 'task_complete', at: NOW + 200_000, turnStartedAt: NOW, lastTurnDurationMs: 200_996 };
    const next = codex.deriveCodexTurnState([event(210_000, { type: 'task_started' })], NOW + 220_000, prior);
    assert.equal(next.lastTurnDurationMs, null);
    const abortedNext = codex.deriveCodexTurnState([
        event(210_000, { type: 'task_started' }),
        event(215_000, { type: 'turn_aborted' }),
    ], NOW + 216_000, prior);
    assert.equal(abortedNext.lastTurnDurationMs, null);
    assert.equal(abortedNext.turnStartedAt, NOW + 210_000);
    const aborted = codex.deriveCodexTurnState([
        event(0, { type: 'task_started' }),
        event(5_000, { type: 'turn_aborted', duration_ms: 5_000 }),
    ], NOW + 6_000);
    assert.equal(aborted.lastTurnDurationMs, null);
    // A completion whose start is outside the window and unreported has none.
    const orphan = codex.deriveCodexTurnState([event(5_000, { type: 'task_complete' })], NOW + 6_000);
    assert.equal(orphan.lastTurnDurationMs, null);
});

test('a Codex turn that ends on a provider error is errored until the next turn', () => {
    const { _test: codex } = require('../../claudeville/adapters/codex.js');
    const event = (offsetMs, payload) => ({ timestamp: new Date(NOW + offsetMs).toISOString(), type: 'event_msg', payload });
    const errored = info => codex.deriveCodexTurnState([
        event(0, { type: 'task_started' }),
        event(1_000, { type: 'task_complete', last_agent_message: null, error: { message: 'x', codex_error_info: info } }),
    ]);
    assert.equal(errored('cyber_policy').turnState, TurnState.AWAITING_INPUT);
    assert.deepEqual(errored('cyber_policy').apiError, { kind: 'cyber_policy', status: null, at: NOW + 1_000 });
    assert.deepEqual(errored({ http_connection_failed: { http_status_code: 502 } }).apiError,
        { kind: 'http_connection_failed', status: 502, at: NOW + 1_000 });
    assert.equal(errored(null).apiError.kind, 'api_error');

    // Out of the tail window, the carried boundary still says so.
    const { boundary } = codex.foldTurnTracker({ boundary: null, question: null },
        event(1_000, { type: 'task_complete', error: { codex_error_info: 'server_overloaded' } }));
    assert.equal(codex.deriveCodexTurnState([], NOW, boundary).apiError.kind, 'server_overloaded');
    const next = [event(2_000, { type: 'task_started' })];
    assert.equal(codex.deriveCodexTurnState(next, NOW, boundary).apiError, null);
    next.push(event(3_000, { type: 'task_complete', error: null }));
    assert.equal(codex.deriveCodexTurnState(next, NOW, boundary).apiError, null);
});

test('timestamps parse from ISO strings and numbers alike', () => {
    assert.equal(toEpochMs('2026-07-25T07:39:20.959Z'), Date.parse('2026-07-25T07:39:20.959Z'));
    assert.equal(toEpochMs(NOW), NOW);
    assert.equal(toEpochMs(null), null);
    assert.equal(toEpochMs('not a date'), null);
});

test('Codex transcript fixtures preserve turn truth and project item_completed fields', (t) => {
    const root = makeTempDir('claudeville-codex-turn-state-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const now = Date.now();
    const project = materializeCodexFixtures(root, now);
    const { sessions, details } = readCodexFixtureProjection(root);
    const byId = new Map(sessions.map((session) => [session.sessionId, session]));

    const astra = byId.get('codex-astra');
    assert.ok(astra);
    assert.equal(astra.model, 'gpt-6-astra');
    assert.equal(astra.reasoningEffort, 'max');

    const astra63 = byId.get('codex-astra-6-3');
    assert.ok(astra63);
    assert.equal(astra63.model, 'gpt-6.3-astra');
    assert.equal(astra63.reasoningEffort, 'high');

    const aborted = byId.get('codex-abort-after-pending');
    assert.ok(aborted);
    assert.equal(aborted.turnState, TurnState.AWAITING_INPUT);
    assert.equal(aborted.pendingTool, null);
    assert.equal(aborted.waitReason, null);
    assert.equal(aborted.signalSource, 'transcript');
    assert.ok(Number.isFinite(aborted.turnStartedAt));
    // SND-5: an aborted turn never has a duration.
    assert.equal(aborted.lastTurnDurationMs, null);

    // SND-5: a completed Codex turn's duration is the provider's `duration_ms`,
    // else the span from its own `task_started`; an abort has none (RG-4).
    const durations = byId.get('codex-turn-durations');
    assert.ok(durations);
    assert.equal(durations.turnState, TurnState.AWAITING_INPUT);
    assert.equal(durations.lastTurnDurationMs, 3 * 60_000);

    // PV-10: a second turn whose start is past the head seed and the tail
    // window still reads working on a cold scan.
    const cold = byId.get('codex-cold-long-turn');
    assert.ok(cold);
    assert.equal(cold.turnState, TurnState.WORKING);
    assert.equal(cold.turnStartedAt, now - 4 * 60_000);
    assert.equal(cold.lastTurnDurationMs, null);

    // PV-6: a question asked without blocking waits on you while the model
    // works on, far past the tail window, until a reply answers it.
    const asking = byId.get('codex-async-question');
    assert.ok(asking);
    assert.equal(asking.turnState, TurnState.WORKING);
    assert.deepEqual(asking.openQuestion, { since: now - 4 * 60_000, count: 1 });
    assert.equal(asking.waitReason, 'question');
    assert.equal(asking.awaitingSince, now - 4 * 60_000);
    const answered = byId.get('codex-async-question-answered');
    assert.ok(answered);
    assert.equal(answered.turnState, TurnState.WORKING);
    assert.equal(answered.openQuestion, null);
    assert.equal(answered.waitReason, null);
    // A headless `codex exec` run (how MCP servers launch Codex) asks its
    // launcher, not you: normalization drops the wait and it reads working.
    assert.equal(asking.headless, false);
    const execAsking = byId.get('codex-exec-question');
    assert.ok(execAsking);
    assert.equal(execAsking.headless, true);
    assert.equal(execAsking.waitReason, 'question');
    const execNormalized = normalizeSession(execAsking);
    assert.equal(execNormalized.turnState, TurnState.WORKING);
    assert.equal(execNormalized.waitReason, null);
    assert.equal(execNormalized.openQuestion, null);
    assert.equal(execNormalized.awaitingSince, null);
    assert.equal(normalizeSession(asking).waitReason, 'question');

    const errored = byId.get('codex-turn-error');
    assert.equal(errored.turnState, TurnState.AWAITING_INPUT);
    assert.deepEqual(errored.apiError, { kind: 'cyber_policy', status: null, at: now - 3 * 60_000 });
    assert.equal(durations.apiError, null);

    // The detail carries the last finished turn's whole message, not the
    // running turn's text nor an older turn's when the last one failed.
    const { finalMessage, resumeCommand } = details['codex-final-message'];
    assert.deepEqual(finalMessage, { text: '## Done\n\n- wrote `$PROJECT/src/a.js`\n- told [redacted]', truncated: false });
    assert.equal(resumeCommand, `cd '${project}' && codex resume final-message`);
    assert.equal(details['codex-turn-error'].finalMessage, null);
    assert.equal(details['codex-exec-question'].resumeCommand, null);

    const longRunning = byId.get('codex-long-running-turn');
    assert.ok(longRunning);
    assert.equal(longRunning.turnState, TurnState.WORKING);
    assert.notEqual(longRunning.turnState, TurnState.UNKNOWN);
    assert.equal(longRunning.pendingTool, null);
    assert.equal(longRunning.turnStartedAt, now - 5 * 60_000);
    assert.equal(longRunning.signalSource, 'transcript');

    const fullAuto = byId.get('codex-full-auto-pending');
    assert.ok(fullAuto);
    assert.equal(fullAuto.permissionMode, 'bypassPermissions');
    assert.equal(fullAuto.turnState, TurnState.TOOL_PENDING);
    assert.equal(fullAuto.pendingTool, 'Bash');
    assert.equal(fullAuto.waitReason, null);
    assert.equal(fullAuto.awaitingSince, null);

    const completed = byId.get('codex-item-completed');
    assert.ok(completed);
    assert.equal(completed.permissionMode, 'bypassPermissions');
    assert.deepEqual(completed.workingSet, [
        { path: path.join('src', 'newer.js'), op: 'write', at: now - 3 * 60_000, source: 'transcript' },
        { path: path.join('src', 'older.js'), op: 'write', at: now - 3 * 60_000, source: 'transcript' },
    ]);
    assert.ok(completed.workingSet.length <= 16);
    assert.ok(completed.workingSet.every((entry) => !entry.path.startsWith(project)));
    // PV-3: real CommandExecution items carry argv; every summary is the
    // script past its `cd` hop, never the shell wrapper or nothing.
    assert.equal(completed.lastTool, 'Bash');
    assert.equal(completed.lastToolInput, 'npm test');
    assert.deepEqual(completed.lastResults.map((result) => result.detail), ['npm test']);

    const failedCommand = details['codex-item-completed'].toolHistory.find(
        (item) => item.toolExitCode === 1,
    );
    assert.ok(failedCommand);
    assert.equal(failedCommand.tool, 'Bash');
    assert.equal(failedCommand.detail, 'npm test');
    assert.equal(failedCommand.durationMs, 1500);
});

test('only a session you talk to directly can wait on you with a question', () => {
    const asked = {
        sessionId: 'codex-child',
        provider: 'codex',
        turnState: TurnState.TOOL_PENDING,
        pendingTool: 'request_user_input',
        pendingSince: NOW - 60_000,
        awaitingSince: NOW - 60_000,
        waitReason: WaitReason.QUESTION,
    };
    const main = normalizeSession(asked);
    assert.equal(main.waitReason, WaitReason.QUESTION);
    assert.equal(main.awaitingSince, NOW - 60_000);

    // A subagent's question and plan review go to its parent.
    const child = normalizeSession({ ...asked, parentSessionId: 'codex-parent' });
    assert.equal(child.waitReason, null);
    assert.equal(child.awaitingSince, null);
    assert.equal(child.turnState, TurnState.TOOL_PENDING);
    assert.equal(child.pendingTool, 'request_user_input');
    const plan = normalizeSession({ ...asked, parentSessionId: 'codex-parent', waitReason: WaitReason.PLAN_REVIEW });
    assert.equal(plan.waitReason, null);

    // A permission prompt reaches a person whichever agent raised it.
    const approval = normalizeSession({ ...asked, headless: true, waitReason: WaitReason.APPROVAL });
    assert.equal(approval.waitReason, WaitReason.APPROVAL);
    assert.equal(approval.awaitingSince, NOW - 60_000);
});
