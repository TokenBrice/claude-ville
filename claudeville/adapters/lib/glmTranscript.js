const { makeDialogue } = require('../dialogue');
const { dedupeGitEvents, extractGitEventsFromCommandSource } = require('../gitEvents');
const { buildWorkingSet, stripShellLocationPrefix } = require('../shared');
const { normalizeToolResults, toolResultId, toolResultLocation } = require('../toolResults');

const TODO_LIMIT = 64;
const READ_TOOLS = new Set(['read', 'read_file', 'view_file']);
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file']);
const DIALOGUE_SOURCES = {
  thinking: 'glm.reasoning',
  assistant: 'glm.assistant',
  plan: 'glm.todowrite',
};

function summarizeGlmCommand(command) {
  return stripShellLocationPrefix(command).slice(0, 200);
}

function projectT3Todos(rawTodos) {
  if (!Array.isArray(rawTodos)) return null;
  return rawTodos.slice(0, TODO_LIMIT).flatMap((todo) => {
    if (!todo || typeof todo !== 'object') return [];
    const rawSubject = typeof todo.subject === 'string' && todo.subject.trim()
      ? todo.subject
      : (typeof todo.content === 'string' && todo.content.trim()
        ? todo.content
        : (typeof todo.title === 'string' ? todo.title : ''));
    const subject = rawSubject.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!subject) return [];
    const rawStatus = typeof todo.status === 'string' ? todo.status.trim().toLowerCase() : '';
    let status = 'pending';
    if (rawStatus === 'completed' || rawStatus === 'complete' || rawStatus === 'done' || rawStatus === 'skipped') {
      status = 'completed';
    } else if (rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running') {
      status = 'in_progress';
    }
    return [{ subject, status, phase: null }];
  });
}

function createGlmTranscript({ sessionId, project, alternatePathField, multiEdit = false }) {
  const dialogueRaw = [];
  const workingSetRaw = [];
  const lastResults = [];
  const gitEvents = [];
  const toolHistory = [];
  let todos = [];
  let lastMessage = null;
  let lastTool = null;
  let lastToolInput = null;

  function addDialogue(kind, text, observedAt, actionId) {
    if (typeof text !== 'string' || !text.trim()) return;
    if (kind === 'assistant') lastMessage = text.trim().slice(0, 400);
    dialogueRaw.push({ kind, text, observedAt, actionId });
  }

  function addTodos(rawTodos, at, actionId, fallbackSummary = '') {
    const projected = projectT3Todos(rawTodos);
    if (projected) {
      todos = projected;
      const active = rawTodos.find(todo => String(todo?.status || '').toLowerCase() === 'in_progress');
      const planText = active?.activeForm || active?.active_form || active?.content || active?.subject;
      if (typeof planText === 'string') addDialogue('plan', planText.trim(), at, actionId);
    }
    const done = todos.filter(todo => todo.status === 'completed').length;
    const subject = todos.find(todo => todo.status === 'in_progress')?.subject;
    if (subject) return `${subject} (${done}/${todos.length})`.slice(0, 160);
    return todos.length ? `${done}/${todos.length} todos` : fallbackSummary;
  }

  function addPath(filePath, op, at) {
    if (filePath) workingSetRaw.push({ path: filePath, op, at });
  }

  function addToolPath(tool, args, at) {
    const filePath = typeof args?.path === 'string' ? args.path
      : typeof args?.file_path === 'string' ? args.file_path : args?.[alternatePathField];
    if (typeof filePath !== 'string') return;
    if (READ_TOOLS.has(tool)) addPath(filePath, 'read', at);
    else if (WRITE_TOOLS.has(tool) || (multiEdit && tool === 'multiedit')) addPath(filePath, 'write', at);
  }

  function addTool(tool, summary, ts, metadata) {
    lastTool = tool;
    lastToolInput = summary || null;
    toolHistory.push({ tool, detail: summary, input: summary, ts, ...metadata });
  }

  function completeCommand({
    tool, summary, command, callId, startedAt, completedAt, identityTs, exitCode,
    exitCodeSource, durationMs = null, noOutput, output,
  }) {
    const provider = 'zai';
    if (exitCode !== null && completedAt) {
      lastResults.push({
        id: toolResultId({ provider, sessionId, callId, tool, detail: summary, completedAt }),
        tool,
        detail: summary,
        exitCode,
        exitCodeSource,
        durationMs,
        completedAt,
        source: 'transcript',
        location: toolResultLocation({ cwd: project, command }),
        noOutput,
      });
    }
    if (command) {
      gitEvents.push(...extractGitEventsFromCommandSource(
        { command, cwd: project },
        {
          sessionId,
          provider,
          project: project || '',
          cwd: project || '',
          ts: startedAt,
          completedAt,
          identityTs,
          sourceId: callId,
          exitCode: exitCode ?? undefined,
          exitCodeSource,
          isError: exitCode !== null && exitCode !== 0,
          output,
        },
      ));
    }
  }

  function finish() {
    const dialogueCandidates = [];
    for (const raw of dialogueRaw.slice(-24)) {
      const candidate = makeDialogue({ ...raw, source: DIALOGUE_SOURCES[raw.kind], project });
      if (candidate) dialogueCandidates.push(candidate);
    }
    return {
      dialogueCandidates,
      workingSet: buildWorkingSet(workingSetRaw, { project, defaultAt: 0 }),
      lastResults: normalizeToolResults(lastResults),
      gitEvents: gitEvents.length ? dedupeGitEvents(gitEvents) : [],
      toolHistory: toolHistory.slice(-120),
      todos,
      lastTool,
      lastToolInput,
      lastMessage,
    };
  }

  return { addDialogue, addPath, addTodos, addTool, addToolPath, completeCommand, finish };
}

module.exports = { createGlmTranscript, projectT3Todos, summarizeGlmCommand };
