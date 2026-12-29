// Standalone ACP snapshots share the T3 transcript projection, but carry
// their own tool call timing and turn state.
const path = require('path');
const { createDetailResponse, safeJsonParse, summarizeToolInput } = require('../shared');
const { deriveTurnState, selectPendingTool, toEpochMs } = require('../turnState');
const { normalizeProjectPath } = require('../gitEvents');
const { cleanT3UserPrompt } = require('../t3code');
const { contextWindowForModel } = require('../../src/config/models.generated.js');
const { createGlmTranscript, summarizeGlmCommand } = require('./glmTranscript');

const ACP_EXIT_CODE_RE = /(?:^|\n)Exit code:\s*(\d+)\b/i;

function parseAcpToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') return rawArgs;
  if (typeof rawArgs === 'string') {
    const parsed = safeJsonParse(rawArgs);
    return parsed && typeof parsed === 'object' ? parsed : { raw: rawArgs };
  }
  return {};
}

function reduceStandaloneAcpJson(filePath, data, mtimeMs, previous, detail) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.messages)) return null;
  // Filter out empty ~4.9 KB T3 capability probe files that contain only
  // system messages and no user/assistant conversation turns.
  const hasConversation = data.messages.some(m => m && (m.role === 'user' || m.role === 'assistant'));
  if (!hasConversation) return null;

  const fallbackId = path.basename(filePath, '.json');
  const rawNativeId = typeof data.sessionId === 'string' && data.sessionId.trim()
    ? data.sessionId.trim()
    : fallbackId;
  if (!rawNativeId || rawNativeId.includes('/') || rawNativeId.includes('\\') || rawNativeId.includes('\0')) return null;

  const nativeId = rawNativeId;
  const sessionId = `zai-${nativeId}`;
  const model = (typeof data.model === 'string' && data.model.trim()) || 'glm';
  const rawThought = typeof data.thoughtLevel === 'string' ? data.thoughtLevel.trim().toLowerCase() : '';
  const reasoningEffort = rawThought || null;
  const rawCwd = typeof data.cwd === 'string' && data.cwd.trim() ? data.cwd.trim() : null;
  const project = rawCwd ? (normalizeProjectPath(rawCwd) || rawCwd) : null;
  const agentName = typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 128) : null;
  const lastActivity = Math.max(toEpochMs(data.updatedAt) || 0, Number(mtimeMs) || 0);
  const previousTimes = previous?.nativeId === nativeId ? previous.callTimes : null;
  const callTimes = new Map();

  const transcript = createGlmTranscript({ sessionId, project, alternatePathField: 'Path' });
  const detailMessages = detail ? [] : null;
  const callsById = new Map();
  const pendingCalls = new Map();

  let lastPrompt = null;
  let lastNonSystemRole = null;
  let lastAssistantHadTools = false;
  let msgSeq = 0;
  let lastCommandAt = 0;

  for (const msg of data.messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role;
    const messageTs = toEpochMs(msg.timestamp) || toEpochMs(msg.createdAt);
    if (role === 'system') continue;
    lastNonSystemRole = role;
    const ts = messageTs || lastActivity;
    msgSeq += 1;

    if (role === 'user') {
      const content = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content)
          ? msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
          : '');
      const cleaned = cleanT3UserPrompt(content);
      if (cleaned) {
        lastPrompt = cleaned;
        detailMessages?.push({ role: 'user', text: cleaned.slice(0, 1200), ts });
      }
      pendingCalls.clear();
      continue;
    }

    if (role === 'assistant') {
      transcript.addDialogue('thinking', msg.reasoning_content, ts, `msg-${msgSeq}-think`);
      if (typeof msg.content === 'string' && msg.content.trim()) {
        detailMessages?.push({ role: 'assistant', text: msg.content.trim().slice(0, 1600), ts });
        transcript.addDialogue('assistant', msg.content, ts, `msg-${msgSeq}-text`);
      }

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      lastAssistantHadTools = toolCalls.length > 0;
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const toolName = String(tc?.function?.name || tc?.name || '').trim();
        if (!toolName) continue;
        const lowerTool = toolName.toLowerCase();
        const args = parseAcpToolArgs(tc?.function?.arguments ?? tc?.arguments ?? tc?.input);
        const callId = typeof tc.id === 'string' && tc.id ? tc.id : `call-${msgSeq}-${i}`;
        let summary;
        let command = '';

        if (lowerTool === 'todowrite' && Array.isArray(args.todos)) {
          summary = transcript.addTodos(args.todos, ts, callId);
        } else if (lowerTool === 'run_command' || lowerTool === 'bash') {
          command = typeof args.command === 'string'
            ? args.command
            : (typeof args.CommandLine === 'string' ? args.CommandLine : (typeof args.cmd === 'string' ? args.cmd : ''));
          summary = command ? summarizeGlmCommand(command) : '';
          if (command) {
            const previousTime = previousTimes?.get(callId);
            const startedAt = messageTs || previousTime?.startedAt
              || Math.max(lastActivity, lastCommandAt + 1);
            callTimes.set(callId, { startedAt });
            lastCommandAt = Math.max(lastCommandAt, startedAt);
          }
        } else {
          transcript.addToolPath(lowerTool, args, ts);
          summary = summarizeToolInput(args, { maxLength: 160 }) || '';
        }

        transcript.addTool(toolName, summary, ts);
        callsById.set(callId, { toolName, command, summary, messageTs });
        pendingCalls.set(callId, { toolName, ts });
      }
      continue;
    }

    if (role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : null;
      if (callId) pendingCalls.delete(callId);
      const call = callId ? callsById.get(callId) : null;
      const content = typeof msg.content === 'string' ? msg.content : '';
      if (call && ['run_command', 'bash'].includes(call.toolName.toLowerCase())) {
        const exitMatch = content.match(ACP_EXIT_CODE_RE);
        const exitCode = exitMatch ? Number(exitMatch[1]) : null;
        const timing = callTimes.get(callId);
        const previousTime = previousTimes?.get(callId);
        const completedAt = messageTs || timing?.completedAt || previousTime?.completedAt
          || Math.max(timing?.startedAt || 0, lastActivity);
        if (timing) {
          timing.completedAt = completedAt;
          lastCommandAt = Math.max(lastCommandAt, completedAt);
        }
        transcript.completeCommand({
          tool: call.toolName,
          summary: call.summary,
          command: call.command,
          callId,
          startedAt: timing?.startedAt,
          completedAt,
          // Session activity can move on unrelated appends.
          identityTs: call.messageTs || messageTs || 0,
          exitCode,
          exitCodeSource: 'exit',
          noOutput: !content.replace(ACP_EXIT_CODE_RE, '').replace(/^(?:STDOUT|STDERR):\s*/gim, '').trim(),
          output: content,
        });
      }
    }
  }

  const {
    dialogueCandidates, workingSet, lastResults, gitEvents, toolHistory, todos, lastTool, lastToolInput, lastMessage,
  } = transcript.finish();

  let turn;
  const selectedPending = selectPendingTool(
    [...pendingCalls.values()].map(call => ({ tool: call.toolName, ts: call.ts })),
    'zai',
  );
  if (selectedPending) {
    turn = deriveTurnState({ pendingTool: selectedPending.tool, pendingSince: selectedPending.ts, provider: 'zai' });
  } else if (lastNonSystemRole === 'assistant' && !lastAssistantHadTools) {
    turn = deriveTurnState({ turnEnded: true, turnEndedAt: lastActivity });
  } else {
    turn = deriveTurnState({ turnEnded: false });
  }

  return {
    nativeId,
    callTimes,
    filePath,
    lastActivity,
    dialogueCandidates,
    session: {
      sessionId,
      provider: 'zai',
      agentId: nativeId,
      agentType: 'main',
      agentName,
      userNamed: Boolean(agentName && (data.titleRenamed === true || data.userNamed === true)),
      headless: false,
      model,
      reasoningEffort,
      status: 'active',
      lastActivity,
      project,
      ...turn,
      turnStartedAt: null,
      lastTurnDurationMs: null,
      apiError: null,
      lastTool,
      lastToolInput,
      lastMessage,
      lastPrompt,
      dialogue: null,
      workingSet,
      lastResults,
      gitEvents,
      todos,
      tokenUsage: null,
      contextWindowMax: contextWindowForModel(model, 'zai') || 1_000_000,
      parentSessionId: null,
      subagentKind: null,
      signalSource: 'transcript',
    },
    detail: detail ? createDetailResponse({
      provider: 'zai',
      sessionId,
      project: project || '',
      agentName,
      toolHistory,
      messages: detailMessages.slice(-50),
      tokenUsage: null,
      gitEvents,
    }) : null,
  };
}

module.exports = { reduceStandaloneAcpJson };
