#!/usr/bin/env node

if (require.main === module && process.env.CLAUDEVILLE_DISABLE_HOOKS === '1') {
  process.stdout.write('{}\n');
  return;
}

// Optional read-only observability forwarder for Google Antigravity (`hooks.json`).
// Maps Antigravity camelCase stdin payloads into ClaudeVille's POST /api/ingest/hook
// schema and prints `{}` on stdout. `{}` is a valid answer only for SessionStart,
// PostToolUse, PreInvocation and PostInvocation. Never register this helper on
// PreToolUse or Stop: both require a `decision`, and every PreToolUse decision
// changes permissions.

const { readInput, pickIngestInput, postIngestEvent, redactToolName } = require('./ingest-client.cjs');

const ANTIGRAVITY_HOOK_EVENTS = new Set([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]);

const ALLOWLISTED_INPUT_KEYS = Object.freeze([
  'CommandLine',
  'command',
  'file_path',
  'Path',
  'path',
  'query',
  'pattern',
  'description',
]);

function mapAntigravityHookEvent(input, now = Date.now()) {
  const kind = typeof input?.hookEventName === 'string' ? input.hookEventName.trim() : '';
  if (!ANTIGRAVITY_HOOK_EVENTS.has(kind)) return null;
  const sessionId = typeof input?.conversationId === 'string' ? input.conversationId.trim() : '';
  if (!sessionId) return null;

  const toolCall = input.toolCall && typeof input.toolCall === 'object' && !Array.isArray(input.toolCall)
    ? input.toolCall
    : null;
  return {
    provider: 'antigravity',
    sessionId,
    kind,
    tool: redactToolName(toolCall?.name),
    input: pickIngestInput(toolCall?.args, ALLOWLISTED_INPUT_KEYS),
    cwd: typeof input.cwd === 'string' ? input.cwd.slice(0, 4096) : '',
    ts: now,
  };
}

function runIngest({
  env = process.env,
  read = readInput,
  request,
  now = Date.now,
  write = (chunk) => process.stdout.write(chunk),
} = {}) {
  if (env.CLAUDEVILLE_DISABLE_HOOKS === '1') {
    write('{}\n');
    return 0;
  }
  const event = mapAntigravityHookEvent(read(), now());
  if (event) postIngestEvent(event, { request, token: env.CLAUDEVILLE_INGEST_TOKEN });
  // Antigravity hooks must print JSON on stdout; `{}` suits only the events named above.
  write('{}\n');
  return 0;
}

if (require.main === module) process.exitCode = runIngest();

module.exports = {
  ANTIGRAVITY_HOOK_EVENTS,
  mapAntigravityHookEvent,
  runIngest,
};
