import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import {
    AgentAction,
    resolveAgentAction,
    VERIFIED_CELEBRATION_MS,
} from '../../claudeville/src/presentation/character-mode/ActionVocabulary.js';
import {
    createVerifiedOutcome,
    verifiedOutcomeFromGitEvent,
} from '../../claudeville/src/domain/services/VerifiedOutcome.js';

function agent(overrides = {}) {
    return {
        id: 'agent-1',
        agentId: 'agent-1',
        status: AgentStatus.IDLE,
        currentTool: null,
        departedAt: null,
        ...overrides,
    };
}

test('only a live verified C7 outcome celebrates', () => {
    const now = 100_000;
    const outcome = createVerifiedOutcome('commit', 'claude-ville', 'agent-1', now);

    assert.deepEqual(outcome, {
        kind: 'commit',
        project: 'claude-ville',
        agentId: 'agent-1',
        at: now,
    });
    assert.equal(resolveAgentAction(agent({ status: AgentStatus.COMPLETED }), {
        verifiedOutcome: outcome,
        now,
    }), AgentAction.CELEBRATE);

    const departed = agent({ status: AgentStatus.COMPLETED, departedAt: now - 1 });
    assert.equal(resolveAgentAction(departed, { now }), AgentAction.SETTLED);
    assert.notEqual(resolveAgentAction(departed, {
        verifiedOutcome: outcome,
        now,
    }), AgentAction.CELEBRATE);
    assert.equal(resolveAgentAction(agent({ status: AgentStatus.COMPLETED }), { now }), null);
});

test('failed pushes do not create a verified outcome or celebration', () => {
    const now = 200_000;
    const outcome = verifiedOutcomeFromGitEvent({
        id: 'push-failed',
        type: 'push',
        project: 'claude-ville',
        success: false,
        exitCode: 1,
        completedAt: now,
    }, { agentId: 'agent-1', at: now });

    assert.equal(outcome, null);
    assert.notEqual(resolveAgentAction(agent({ status: AgentStatus.COMPLETED }), {
        verifiedOutcome: outcome,
        now,
    }), AgentAction.CELEBRATE);
});

test('celebration expires after its one-shot window', () => {
    const at = 300_000;
    const outcome = createVerifiedOutcome('release', 'claude-ville', 'agent-1', at);
    const completed = agent({ status: AgentStatus.COMPLETED });

    assert.equal(resolveAgentAction(completed, { verifiedOutcome: outcome, now: at }), AgentAction.CELEBRATE);
    assert.equal(resolveAgentAction(completed, {
        verifiedOutcome: outcome,
        now: at + VERIFIED_CELEBRATION_MS,
    }), null);
});

test('read, work, think and real talk resolution remains unchanged', () => {
    assert.equal(resolveAgentAction(agent({
        status: AgentStatus.WORKING,
        currentTool: 'Read',
    })), AgentAction.READ);
    assert.equal(resolveAgentAction(agent({
        status: AgentStatus.WORKING,
        currentTool: 'Bash',
    })), AgentAction.WORK);
    assert.equal(resolveAgentAction(agent({
        status: AgentStatus.WAITING,
    })), AgentAction.THINK);
    assert.equal(resolveAgentAction(agent({
        status: AgentStatus.WORKING,
    }), { chatting: true }), AgentAction.TALK);
});

test('no-op pushes, deletions and blank exit codes cannot verify a delivery', () => {
    for (const fields of [{ upToDate: true, success: true }, { deleted: true, exitCode: 0 }, { exitCode: '' }, { exit_code: '  ', success: true }]) {
        assert.equal(verifiedOutcomeFromGitEvent({ type: 'push', ...fields }), null);
    }
    assert.equal(verifiedOutcomeFromGitEvent({ type: 'push', exitCode: '0' }).kind, 'push');
});
