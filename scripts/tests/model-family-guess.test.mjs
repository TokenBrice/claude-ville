import assert from 'node:assert/strict';
import test from 'node:test';
import { ratesForModel } from '../../claudeville/src/config/models.generated.js';

const priced = (model, provider) => {
    const { match, isGuess = false } = ratesForModel(model, provider);
    return [match, isGuess];
};

test('an unregistered model is priced from the newest row of its family, as a guess', () => {
    assert.deepEqual(priced('claude-opus-6', 'claude'), ['opus-5-6', true]);
    assert.deepEqual(priced('claude-opus-5-7', 'claude'), ['opus-5-6', true]);
    assert.deepEqual(priced('anthropic/claude-sonnet-6-20270101', 'omp'), ['sonnet-5-6', true]);
    assert.deepEqual(priced('claude-haiku-6', 'claude'), ['haiku-5-5', true]);
    assert.deepEqual(priced('gpt-6.3-sol', 'codex'), ['gpt-6-2-sol', true]);
    assert.deepEqual(priced('grok-5', 'grok'), ['grok-4-7', true]);
    assert.deepEqual(priced('glm-6', 'zai'), ['glm-5-4', true]);
});

test('registered and older models keep their own rates, and unknown families the default', () => {
    assert.deepEqual(priced('claude-opus-5-5', 'claude'), ['opus-5-5', false]);
    assert.deepEqual(priced('claude-opus-4-1-20250805', 'claude'), ['opus', false]);
    assert.deepEqual(priced('claude-3-5-sonnet-20241022', 'claude'), ['sonnet', false]);
    assert.deepEqual(priced('gpt-4o', 'codex'), ['default:openai', false]);
    assert.deepEqual(priced('qwen3-coder', 'opencode'), ['default:claude', false]);
});
