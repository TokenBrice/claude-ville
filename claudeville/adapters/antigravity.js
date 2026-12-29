/**
 * Google Antigravity (`agy` CLI / Antigravity 2.0 / Antigravity IDE) adapter.
 *
 * Antigravity persists per-conversation step transcripts under:
 *   ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
 * alongside workspace history in `history.jsonl`, active workspace pointers in
 * `cache/last_conversations.json`, conversation summaries/timestamps in
 * `cache/conversation_metadata.json`, and user defaults in `settings.json`.
 *
 * T3 Code runs each Antigravity thread as `agy acp` with a private data
 * directory, `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/`,
 * which keeps the same layout and is discovered as one more surface.
 *
 * Subagents (`invoke_subagent`), workflows (`run_workflow`), and native swarms
 * (`swarm` / `send_message` / `post_message`) write their own conversation
 * transcripts under `brain/<child-id>/` and link back to their parent via the
 * parent transcript's tool-call / tool-result steps.
 */
const fs = require('fs');
const { stateDbWatchPaths } = require('./lib/t3StateDb');
const os = require('os');
const path = require('path');
const {
  createDetailResponse,
  fileSignature,
  noteReadFailure,
  sessionFileReadFailed,
  sessionFromFiles,
  clearTailCache,
  readHeadText,
  readJsonLines,
  safeJsonParse,
  stripShellLocationPrefix,
  summarizeToolInput,
  trimCache,
  hobotnicaHomeDir,
  parseEpochMsScalingSeconds,
  SESSION_ID_PREFIXES,
  stripSessionIdPrefix,
  buildWorkingSet,
} = require('./shared');
const { boundFinalText, finalMessage, makeDialogue, pickDialogue } = require('./dialogue');
const { resumeCommand } = require('./lib/resumeCommand');
const { readTranscriptUsage, scanReverseLines } = require('./lib/fileCursor');
const { deriveTurnState, selectPendingTool } = require('./turnState');
const { normalizeToolResults, toolResultId, toolResultLocation } = require('./toolResults');
const {
  readT3ActiveDelegates,
  readT3ActiveRunNativeIds,
  readT3Lineage,
  readT3RenamedTitles,
  readT3RootThreadState,
  t3UserDataDir,
} = require('./t3code');
const {
  dedupeGitEvents,
  extractGitEventsFromCommandSource,
  normalizeProjectPath,
  stableHash,
} = require('./gitEvents');
const { contextWindowForModel } = require('../src/config/models.generated.js');

const SESSION_PREFIX = SESSION_ID_PREFIXES.antigravity;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// Orchestrator mode alternates planner steps (`gemini-pro-orchestrator-neon`)
// with executor steps (`gemini-flash-worker-agy`) inside one conversation.
const ORCHESTRATOR_MODEL_RE = /(?:^|-)orchestrator-/;
const ORCHESTRATOR_WORKER_RE = /flash-worker/;

const HEAD_LINES = 32;
const TAIL_LINES = 2000;
const DETAIL_TAIL_LINES = 4000;
// gitShellParser.extractToolOutput consumes at most this many characters.
const GIT_OUTPUT_CHARS = 64 * 1024;
const HISTORY_TAIL_LINES = 1500;
const MAX_BRAIN_CONVERSATIONS = 2048;
const MAX_STEP_CORRECTIONS = 512;
const PARSED_CACHE_MAX = 1024;
const REPO_ROOT_CACHE_MAX = 512;
const ANNOTATION_MAX_BYTES = 4 * 1024;
// Backstop for a background task whose end notice never arrived (a resumed
// conversation, a missed tail): count it no longer than the discovery grace.
const BACKGROUND_TASK_MAX_MS = 60 * 60 * 1000;
const BACKGROUND_TASK_START_RE = /Tool is running as a background task with task id: (\S+)/;
const BACKGROUND_TASK_END_RE = /Task id "([^"]+)" (?:finished|was canceled) with result/g;

const TOOL_SUMMARY_FIELDS = Object.freeze([
  'CommandLine',
  'command',
  'cmd',
  'Path',
  'ScriptPath',
  'file_path',
  'path',
  'query',
  'Role',
  'name',
  'title',
  'Recipient',
  'recipient',
  'Description',
  'description',
  'Prompt',
  'prompt',
  'brief',
  'Message',
  'Content',
]);

const EFFORT_SUFFIX_RE = /-(ultra|max|xhigh|extra-high|extra|high|medium|med|low|minimal|none)$/i;

// agy holds a lock on `presence/<conversation-id>.lock` while the conversation
// is open in a live process; the file itself outlives the process. Linux lists
// held locks in /proc/locks; elsewhere no conversation reads as held.
function readProcLocks() {
  if (process.platform !== 'linux') return '';
  try {
    return fs.readFileSync('/proc/locks', 'utf8');
  } catch {
    return '';
  }
}

function sessionIdFor(convId) {
  return convId ? `${SESSION_PREFIX}${convId}` : '';
}

function rawConvId(sessionId) {
  return stripSessionIdPrefix(String(sessionId || '').trim(), 'antigravity');
}

function normalizeEffortToken(raw) {
  if (!raw) return null;
  const lower = String(raw).trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'min') return 'minimal';
  if (lower === 'extra-high' || lower === 'extra') return 'xhigh';
  if (lower === 'med') return 'medium';
  if (['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(lower)) return lower;
  return null;
}

/**
 * Extract model id and reasoning effort from either a raw API model slug
 * (e.g. `gemini-4-carbon-high`) or an Antigravity display label
 * (e.g. `Gemini 4 Carbon (High)`).
 */
function parseAntigravityModel(rawModel, fallbackEffort = null) {
  let effort = normalizeEffortToken(fallbackEffort);
  if (!rawModel || typeof rawModel !== 'string') {
    return { model: null, effort };
  }
  let cleaned = rawModel.trim();
  if (!cleaned || cleaned.toLowerCase() === 'none') {
    return { model: null, effort };
  }

  // Display format in settings.json / <USER_SETTINGS_CHANGE>: "Gemini 4 Carbon (High)"
  const parenMatch = cleaned.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (parenMatch) {
    const parsedEffort = normalizeEffortToken(parenMatch[2]);
    if (parsedEffort) {
      effort = parsedEffort;
      cleaned = parenMatch[1].trim();
    }
  }

  const slug = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return { model: null, effort };

  const suffixMatch = slug.match(EFFORT_SUFFIX_RE);
  if (suffixMatch) {
    const suffixEffort = normalizeEffortToken(suffixMatch[1]);
    if (suffixEffort) effort = suffixEffort;
    const baseModel = slug.slice(0, slug.length - suffixMatch[0].length);
    return { model: baseModel || slug, effort };
  }

  return { model: slug, effort };
}

function inferUnderlyingProvider(model) {
  const lower = String(model || '').toLowerCase();
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('gpt') || lower.includes('codex')) return 'codex';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('glm')) return 'zai';
  if (lower.includes('kimi')) return 'kimi';
  if (lower.includes('grok')) return 'grok';
  return 'gemini';
}

/**
 * Compact `transcript.jsonl` serializes `tool_calls[].args` leaf values as JSON
 * strings (e.g. `"\"git status\""` or `"5000"`), whereas `transcript_full.jsonl`
 * stores native JSON values. Handle both transparently.
 */
function unwrapCompactArg(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'))
    || trimmed === 'true'
    || trimmed === 'false'
    || trimmed === 'null'
    || /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeToolArgs(rawArgs) {
  if (!rawArgs) return {};
  let source = rawArgs;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      return { raw: source };
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    out[key] = unwrapCompactArg(value);
  }
  return out;
}

function extractUserSettingsModel(content) {
  if (typeof content !== 'string' || !content.includes('<USER_SETTINGS_CHANGE>')) return null;
  const blockMatch = content.match(/<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/i);
  if (!blockMatch) return null;
  const modelMatch = blockMatch[1].match(/`Model Selection`\s+from\s+.*?\s+to\s+([^\n]+?)(?:\.\s*$|\n|$)/i);
  if (!modelMatch) return null;
  return parseAntigravityModel(modelMatch[1].trim().replace(/\.$/, ''));
}

function cleanUserPrompt(content) {
  if (typeof content !== 'string' || !content.trim()) return null;
  const reqMatches = [...content.matchAll(/<USER_REQUEST>((?:(?!<USER_REQUEST\b)[\s\S])*?)<\/USER_REQUEST>/gi)];
  let text = reqMatches.length > 0
    ? reqMatches[reqMatches.length - 1][1]
    : content;
  text = text
    .replace(/<(?:hobotnica_instructions|t3_code_instructions|runtime_info|CONTEXT_SUMMARY|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b[^>]*>[\s\S]*?<\/(?:hobotnica_instructions|t3_code_instructions|runtime_info|CONTEXT_SUMMARY|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/gi, '')
    .replace(/<(?:hobotnica_instructions|t3_code_instructions)\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<\/?USER_REQUEST\b[^>]*>/gi, '')
    .replace(/^Error:\s*The stream was interrupted\.\s*Please continue the task you were working on\.\s*/i, '');
  text = text.replace(/\s+/g, ' ').trim();
  return text || null;
}

function projectAntigravityTodos(steps) {
  if (!Array.isArray(steps)) return null;
  return steps.slice(0, 64).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const rawTitle = typeof item.title === 'string' && item.title.trim()
      ? item.title
      : (typeof item.text === 'string' ? item.text : '');
    const subject = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!subject) return [];
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    let status = 'pending';
    if (rawStatus === 'done' || rawStatus === 'completed' || rawStatus === 'skipped') {
      status = 'completed';
    } else if (rawStatus === 'in_progress' || rawStatus === 'running') {
      status = 'in_progress';
    }
    return [{ subject, status, phase: null }];
  });
}

function summarizeAntigravityTool(toolName, args) {
  if (!args || typeof args !== 'object') return '';
  if (toolName === 'run_command' && typeof args.CommandLine === 'string') {
    return stripShellLocationPrefix(args.CommandLine).slice(0, 200);
  }
  if (toolName === 'ask_question' && Array.isArray(args.questions) && args.questions[0]?.question) {
    return String(args.questions[0].question).replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  if (toolName === 'update_steps' && Array.isArray(args.steps)) {
    const projected = projectAntigravityTodos(args.steps) || [];
    const active = projected.find(step => step.status === 'in_progress');
    const done = projected.filter(step => step.status === 'completed').length;
    if (active) return `${active.subject} (${done}/${projected.length})`.slice(0, 160);
    if (projected.length) return `${done}/${projected.length} steps`.slice(0, 160);
  }
  if (toolName === 'swarm') {
    const parts = [args.action, args.name || args.title, args.brief].filter(Boolean);
    if (parts.length) return parts.join(' · ').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  return summarizeToolInput(args, {
    fields: TOOL_SUMMARY_FIELDS,
    basenameFields: ['Path', 'ScriptPath', 'file_path', 'path'],
    maxLength: 160,
  }) || '';
}

const _repoRootCache = new Map();
function inferProjectRootFromPath(filePath, geminiRoot) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null;
  const normalized = path.normalize(filePath);
  if (geminiRoot && (normalized === geminiRoot || normalized.startsWith(`${geminiRoot}${path.sep}`))) {
    return null;
  }
  if (normalized.startsWith('/tmp/') || normalized.startsWith('/proc/') || normalized.startsWith('/sys/')) {
    return null;
  }
  const startDir = path.extname(normalized) ? path.dirname(normalized) : normalized;
  if (_repoRootCache.has(startDir)) return _repoRootCache.get(startDir);

  let current = startDir;
  let found = null;
  for (let depth = 0; depth < 12; depth++) {
    const parent = path.dirname(current);
    if (parent === current) break;
    try {
      if (fs.existsSync(path.join(current, '.git'))) {
        found = current;
        break;
      }
    } catch {
      break;
    }
    current = parent;
  }
  trimCache(_repoRootCache, REPO_ROOT_CACHE_MAX);
  _repoRootCache.set(startDir, found);
  return found;
}

function mergeStepWindows(windows) {
  const combined = [...(windows?.head || []), ...(windows?.tail || [])];
  const seen = new Set();
  const ordered = [];
  for (const { value: record, byteOffset } of combined) {
    if (!record || typeof record !== 'object') continue;
    const key = Number.isInteger(record.step_index)
      ? `idx:${record.step_index}`
      : `byte:${byteOffset}`;
    if (seen.has(key)) {
      // Tail carries the newer state of a step (e.g. RUNNING -> DONE).
      const existingPos = ordered.findIndex(item => item._dedupeKey === key);
      if (existingPos >= 0) ordered[existingPos] = { ...record, _dedupeKey: key, _byteOffset: byteOffset };
      continue;
    }
    seen.add(key);
    ordered.push({ ...record, _dedupeKey: key, _byteOffset: byteOffset });
  }
  const order = ordered.every(step => Number.isInteger(step.step_index)) ? 'step_index' : '_byteOffset';
  ordered.sort((a, b) => a[order] - b[order]);
  return ordered;
}

function readAnnotationTitle(rootDir, convId) {
  if (!rootDir || !convId) return null;
  const pbtxtPath = path.join(rootDir, 'annotations', `${convId}.pbtxt`);
  const raw = readHeadText(pbtxtPath, ANNOTATION_MAX_BYTES);
  if (!raw) return null;
  const match = raw.match(/title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!match) return null;
  const unescaped = match[1]
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return unescaped || null;
}

function emptyUsage() {
  return {
    input: 0, output: 0, cacheRead: 0, cacheCreate: 0,
    turnCount: 0, incomplete: 0, latestContextTokens: 0, steps: new Map(),
  };
}

function tokenNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  return Number.isFinite(+value) && +value >= 0 ? +value : null;
}

function plannerContribution(step) {
  const input = tokenNumber(step.input_tokens);
  const output = tokenNumber(step.output_tokens);
  const cacheRead = tokenNumber(step.cache_read_tokens);
  const cacheCreate = tokenNumber(step.cache_creation_tokens) ?? tokenNumber(step.cache_write_tokens);
  const observed = [input, output, cacheRead, cacheCreate].some(value => value !== null);
  return {
    input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheCreate: cacheCreate ?? 0,
    turnCount: Number(observed), incomplete: Number(input === null || output === null),
  };
}

// For a late correction outside the window, recover only the last contribution
// to that step. Stop before the current row, even during a cold replay.
function priorPlannerContribution(file, endOffset, index) {
  let prior = null;
  const scan = scanReverseLines(file, { endOffset, maxBytes: endOffset }, line => {
    if (!line.includes('PLANNER_RESPONSE')) return false;
    const step = safeJsonParse(line.toString('utf8'));
    if (step?.type !== 'PLANNER_RESPONSE' || step.step_index !== index) return false;
    prior = plannerContribution(step);
    return true;
  });
  if (!scan.complete) throw new Error('Could not replay planner step');
  return prior;
}

function addUsageLine(usage, line, byteStart, file) {
  if (!line.includes('PLANNER_RESPONSE')) return;
  const step = safeJsonParse(line);
  if (step?.type !== 'PLANNER_RESPONSE') return;
  const part = plannerContribution(step);
  const index = step.step_index;
  const indexed = Number.isInteger(index);
  let prior = indexed && usage.steps.get(index);
  if (indexed && !prior && index <= usage.evictedThrough) {
    prior = priorPlannerContribution(file, byteStart, index);
  }
  for (const field of Object.keys(part)) usage[field] += part[field] - (prior?.[field] ?? 0);
  if (indexed && !usage.view) {
    usage.steps.delete(index);
    usage.steps.set(index, part);
    if (usage.steps.size > MAX_STEP_CORRECTIONS) {
      const oldest = usage.steps.keys().next().value;
      usage.steps.delete(oldest);
      usage.evictedThrough = Math.max(usage.evictedThrough ?? oldest, oldest);
    }
  }
  if (part.turnCount && (!indexed || index >= (usage.latestIndex ?? -1))) {
    usage.latestContextTokens = part.input + part.cacheRead + part.cacheCreate;
    usage.latestIndex = index;
  }
}

function explicitConversationId(content) {
  const match = content.match(/\bconversation_?id["']?\s*[:=]\s*["']?([a-f0-9-]+)/i);
  return match?.[1].match(UUID_RE)?.[0] || null;
}

function commandHasNoOutput(content) {
  return !content
    .replace(/^Created At:.*\r?\n?/gm, '')
    .replace(/^Completed At:.*\r?\n?/gm, '')
    .replace(/^Command exited with code \d+\.?\s*\r?\n?/gm, '')
    .replace(/^Command output:\s*\r?\n?/gm, '')
    .replace(/^No output from the command\.?\s*$/gim, '')
    .trim();
}

function swarmResult(content) {
  return {
    childId: content.match(/"conversation_id"\s*:\s*"([0-9a-f-]{36})"/i)?.[1]?.toLowerCase(),
    memberName: content.match(/"name"\s*:\s*"([^"\\]{1,80})"/)?.[1],
    killed: /"status"\s*:\s*"killed"/.test(content),
  };
}

// The shared JSONL tail retains projected records across appends. A GENERIC
// result can be megabytes long and its matching call may be in another window.
// Extract evidence from the entire result before bounding the Git parser input.
function projectTranscriptStep(step) {
  if (!step || typeof step !== 'object') return null;
  const { step_index, created_at, type, status, content } = step;
  const record = { type };
  if (step_index !== undefined) record.step_index = step_index;
  if (created_at !== undefined) record.created_at = created_at;
  if (status !== undefined) record.status = status;
  if (type === 'PLANNER_RESPONSE') {
    if (typeof step.model === 'string') record.model = step.model;
    if (typeof step.thinking === 'string') record.thinking = step.thinking;
    if (typeof content === 'string') record.content = content;
    if (Array.isArray(step.tool_calls)) {
      record.tool_calls = step.tool_calls.map(call => call && { name: call.name, args: call.args });
    }
  } else if (type === 'GENERIC' && typeof content === 'string' && content.length > GIT_OUTPUT_CHARS) {
    // Detach slices and regex captures so they cannot pin the original string.
    return structuredClone({
      ...record,
      content: status === 'DONE' || status === 'ERROR' ? content.slice(0, GIT_OUTPUT_CHARS) : '',
      _result: {
        taskId: status === 'RUNNING' ? content.match(BACKGROUND_TASK_START_RE)?.[1] : null,
        childId: explicitConversationId(content),
        uuids: [...new Set(content.match(UUID_RE) || [])],
        swarm: swarmResult(content),
        exit: content.match(/Command exited with code (\d+)/)?.[1],
        noOutput: commandHasNoOutput(content),
      },
    });
  } else if (type === 'GENERIC' || type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT' || type === 'ERROR_MESSAGE') {
    if (typeof content === 'string') record.content = content;
    if (type === 'ERROR_MESSAGE') record.error = step.error;
  }
  return record;
}

function reduceAntigravityTranscript(steps, {
  convId,
  fallbackProject = null,
  fallbackModel = null,
  fallbackEffort = null,
  fallbackPrompt = null,
  fallbackAgentName = null,
  fallbackUserNamed = false,
  exitedAt = 0,
  fileMtimeMs = 0,
  geminiRoot = null,
  // Summed over the whole transcript; `steps` are only its head and tail.
  usage = null,
} = {}) {
  const sessionId = sessionIdFor(convId);
  const dialogueRaw = [];
  const messages = [];
  const toolHistory = [];
  const workingSetRaw = [];
  const observedPaths = [];
  const lastResults = [];
  const commandRecords = [];
  const childLinks = [];
  const sendMessages = [];

  let model = fallbackModel || null;
  let reasoningEffort = normalizeEffortToken(fallbackEffort);
  let lastPrompt = fallbackPrompt ? String(fallbackPrompt).slice(0, 200) : null;
  let lastMessage = null;
  let lastTool = null;
  let lastToolInput = null;
  let promptDetail = null;
  let teamName = null;
  let todos = [];
  let latestActivity = Number(fileMtimeMs) || 0;
  let latestTranscriptStepTs = 0;
  let turnStartedAt = null;
  let turnEnded = false;
  let turnEndedAt = null;
  let lastTurnDurationMs = null;
  let apiError = null;
  let resultSeq = 0;

  // The running turn's newest message, and the one the last closed turn ended on.
  let turnText = null;
  let finalText = null;

  let pendingQueue = [];
  // The newest step is a swarm_wait result: a crew member that reported and now idles.
  let parked = false;
  // Background run_command tasks (task id → start), open until a system message reports their end.
  const openTasks = new Map();

  for (const step of steps) {
    if (turnEnded) finalText = turnText;
    parked = false;
    const stepTs = parseEpochMsScalingSeconds(step.created_at);
    if (stepTs > latestActivity) latestActivity = stepTs;
    if (stepTs > latestTranscriptStepTs) latestTranscriptStepTs = stepTs;

    if (step.type === 'USER_INPUT') {
      const settingsModel = extractUserSettingsModel(step.content);
      if (settingsModel?.model) {
        model = settingsModel.model;
        reasoningEffort = settingsModel.effort;
      }

      const cleanedPrompt = cleanUserPrompt(step.content);
      if (cleanedPrompt) {
        lastPrompt = cleanedPrompt.slice(0, 200);
        messages.push({
          role: 'user',
          text: cleanedPrompt.slice(0, 1200),
          timestamp: stepTs || null,
        });
      }
      turnStartedAt = stepTs || turnStartedAt;
      lastTurnDurationMs = null;
      turnEnded = false;
      turnEndedAt = null;
      turnText = null;
      apiError = null;
      promptDetail = null;
      pendingQueue = [];
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      apiError = null;
      if (step.status === 'RUNNING') {
        turnEnded = false;
        turnEndedAt = null;
        lastTurnDurationMs = null;
      }
      if (step.model) {
        const parsedModel = parseAntigravityModel(step.model);
        // An executor step keeps the Orchestrator's planner identity, so the
        // villager's sprite and price do not flip every few steps.
        const executorUnderPlanner = ORCHESTRATOR_WORKER_RE.test(parsedModel.model || '')
          && ORCHESTRATOR_MODEL_RE.test(model || '');
        if (parsedModel.model && !executorUnderPlanner) {
          // A different model never inherits the previous model's effort.
          if (parsedModel.model !== model) reasoningEffort = parsedModel.effort;
          else if (parsedModel.effort) reasoningEffort = parsedModel.effort;
          model = parsedModel.model;
        }
      }

      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        dialogueRaw.push({
          kind: 'thinking',
          source: 'antigravity.thinking',
          text: step.thinking,
          observedAt: stepTs,
          actionId: `step-${step.step_index}`,
        });
      }

      if (typeof step.content === 'string' && step.content.trim()) {
        lastMessage = step.content.trim().slice(0, 400);
        turnText = boundFinalText(step.content);
        messages.push({
          role: 'assistant',
          text: step.content.trim().slice(0, 1600),
          timestamp: stepTs || null,
        });
        dialogueRaw.push({
          kind: 'assistant',
          source: 'antigravity.content',
          text: step.content,
          observedAt: stepTs,
          actionId: `step-${step.step_index}`,
        });
      }

      pendingQueue = [];
      promptDetail = null;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        turnEnded = false;
        turnEndedAt = null;
        for (let idx = 0; idx < calls.length; idx++) {
          const tc = calls[idx];
          if (!tc || typeof tc.name !== 'string') continue;
          const args = normalizeToolArgs(tc.args);
          const summary = summarizeAntigravityTool(tc.name, args);
          lastTool = tc.name;
          lastToolInput = summary || null;
          toolHistory.push({
            tool: tc.name,
            detail: summary || '',
            input: summary || '',
            ts: stepTs || null,
            timestamp: stepTs || null,
          });

          if (typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
            dialogueRaw.push({
              kind: 'intent',
              source: 'antigravity.toolSummary',
              text: args.toolSummary.trim(),
              observedAt: stepTs,
              actionId: `step-${step.step_index}-${idx}`,
            });
          }

          if (tc.name === 'read_file' && typeof args.Path === 'string') {
            observedPaths.push(args.Path);
            workingSetRaw.push({
              path: args.Path,
              op: 'read',
              at: stepTs || null,
              readSelector: args.StartLine != null || args.EndLine != null,
            });
          } else if ((tc.name === 'edit_file' || tc.name === 'write_file') && typeof args.Path === 'string') {
            observedPaths.push(args.Path);
            workingSetRaw.push({
              path: args.Path,
              op: 'write',
              at: stepTs || null,
              readSelector: false,
            });
          } else if (tc.name === 'ask_question') {
            promptDetail = summary || null;
          } else if (tc.name === 'update_steps') {
            const projected = projectAntigravityTodos(args.steps);
            if (projected) {
              todos = projected;
              const activeStep = projected.find(item => item.status === 'in_progress');
              if (activeStep) {
                dialogueRaw.push({
                  kind: 'plan',
                  source: 'antigravity.update_steps',
                  text: activeStep.subject,
                  observedAt: stepTs,
                  actionId: `step-${step.step_index}-${idx}`,
                });
              }
            }
          } else if (tc.name === 'send_message' && args.Recipient) {
            const target = rawConvId(String(args.Recipient)).trim();
            if (target) {
              sendMessages.push({
                recipient: target,
                messageType: 'message',
                summary: typeof args.Message === 'string' ? args.Message.replace(/\s+/g, ' ').trim().slice(0, 80) : null,
                ts: stepTs || latestActivity,
              });
            }
          } else if (tc.name === 'post_message') {
            const msgText = String(args.message || args.content || args.Message || '');
            const mentions = [...msgText.matchAll(/@([a-z0-9][a-z0-9_-]{0,23})\b/gi)].map(m => m[1]);
            for (const target of mentions) {
              sendMessages.push({
                recipient: target.toLowerCase(),
                messageType: 'message',
                summary: msgText.replace(/\s+/g, ' ').trim().slice(0, 80) || null,
                ts: stepTs || latestActivity,
              });
            }
          } else if (tc.name === 'swarm') {
            if (args.action === 'title' && typeof args.title === 'string' && args.title.trim()) {
              teamName = args.title.trim().slice(0, 80);
            }
          }

          pendingQueue.push({
            name: tc.name,
            args,
            summary,
            ts: stepTs || latestActivity,
            identityTs: stepTs,
            stepIndex: step.step_index,
            callIndex: idx,
            sourceId: Number.isInteger(step.step_index)
              ? `step-${step.step_index}-${idx}`
              : `entry-${step._dedupeKey ?? stableHash(JSON.stringify([step.created_at, tc]))}-${idx}`,
          });
        }
      } else if (step.status === 'DONE') {
        turnEnded = true;
        turnEndedAt = stepTs || latestActivity;
        if (turnStartedAt && turnEndedAt >= turnStartedAt) {
          lastTurnDurationMs = turnEndedAt - turnStartedAt;
        }
      } else if (step.status === 'ERROR' || step.status === 'CANCELED') {
        turnEnded = true;
        turnEndedAt = stepTs || latestActivity;
      }
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE') {
      for (const match of String(step.content || '').matchAll(BACKGROUND_TASK_END_RE)) openTasks.delete(match[1]);
      continue;
    }

    if (step.type === 'GENERIC') {
      const result = step._result;
      const taskId = result ? result.taskId
        : step.status === 'RUNNING' ? String(step.content || '').match(BACKGROUND_TASK_START_RE)?.[1] : null;
      if (taskId) openTasks.set(taskId, stepTs || latestActivity);
      // Only a completed step or a handoff to a named background task
      // releases the foreground call. Progress records can repeat.
      const call = step.status === 'RUNNING' && !taskId ? pendingQueue[0] : pendingQueue.shift();
      if (!call) continue;
      const content = typeof step.content === 'string' ? step.content : '';

      if (call.name === 'invoke_subagent') {
        const uuids = result?.uuids || content.match(UUID_RE) || [];
        const childId = result?.childId || explicitConversationId(content)
          || uuids.find(id => id.toLowerCase() !== String(convId).toLowerCase());
        if (childId && childId.toLowerCase() !== String(convId).toLowerCase()) {
          childLinks.push({
            childConvId: childId.toLowerCase(),
            parentConvId: String(convId).toLowerCase(),
            agentType: 'sub-agent',
            subagentKind: typeof call.args?.TypeName === 'string' ? call.args.TypeName : 'subagent',
            agentName: typeof call.args?.Role === 'string' && call.args.Role.trim()
              ? call.args.Role.trim().slice(0, 80)
              : null,
          });
        }
      } else if (call.name === 'run_workflow') {
        const uuids = [...new Set((result?.uuids || content.match(UUID_RE) || []).map(id => id.toLowerCase()))]
          .filter(id => id !== String(convId).toLowerCase());
        const wfName = typeof call.args?.Description === 'string' && call.args.Description.trim()
          ? call.args.Description.trim().slice(0, 80)
          : (typeof call.args?.ScriptPath === 'string' ? path.basename(call.args.ScriptPath, path.extname(call.args.ScriptPath)) : 'workflow');
        for (const childId of uuids) {
          childLinks.push({
            childConvId: childId,
            parentConvId: String(convId).toLowerCase(),
            agentType: 'workflow-subagent',
            workflowName: wfName,
          });
        }
      } else if (call.name === 'swarm' && call.args?.action === 'add') {
        // `{"status":"added","name":"neon-gpu-core",...,"conversation_id":"<uuid>"}`:
        // the worker's name is the alias `post_message` @mentions address.
        const { childId, memberName: alias } = result?.swarm || swarmResult(content);
        const memberName = alias
          || (typeof call.args?.name === 'string' ? call.args.name.trim().slice(0, 80) : null);
        if (childId && childId !== String(convId).toLowerCase()) {
          childLinks.push({
            childConvId: childId,
            parentConvId: String(convId).toLowerCase(),
            agentType: 'sub-agent',
            subagentKind: 'swarm',
            agentName: memberName || null,
          });
        }
      } else if (call.name === 'swarm' && call.args?.action === 'kill') {
        const swarm = result?.swarm || swarmResult(content);
        if (swarm.killed) {
          const memberName = swarm.memberName || call.args?.name;
          const link = childLinks.findLast(item => item.subagentKind === 'swarm' && item.agentName === memberName);
          if (link) link.killed = true;
        }
      } else if (call.name === 'swarm_wait') {
        parked = true;
      }

      if (step.status === 'DONE' || step.status === 'ERROR') {
        const exit = result ? result.exit : content.match(/Command exited with code (\d+)/)?.[1];
        const exitCode = exit ? Number(exit) : (step.status === 'ERROR' ? 1 : null);
        const exitCodeSource = exit ? 'exit' : (step.status === 'ERROR' ? 'flag' : null);
        const ok = exitCode !== null ? exitCode === 0 : step.status !== 'ERROR';
        const completedAt = stepTs || call.ts || latestActivity;
        if (exitCode !== null && completedAt) {
          lastResults.push({
            id: toolResultId({
              provider: 'antigravity',
              sessionId,
              callId: call.stepIndex != null ? `step-${call.stepIndex}-${call.callIndex}` : `${resultSeq++}`,
              tool: call.name,
              detail: call.summary || '',
              completedAt,
            }),
            tool: call.name,
            detail: call.summary || '',
            exitCode,
            exitCodeSource,
            durationMs: call.ts && completedAt >= call.ts ? completedAt - call.ts : null,
            completedAt,
            source: 'transcript',
            location: call.name === 'run_command'
              ? toolResultLocation({
                cwd: typeof call.args?.Cwd === 'string' ? call.args.Cwd : fallbackProject,
                command: call.args?.CommandLine || null,
              })
              : null,
            noOutput: call.name === 'run_command' ? result?.noOutput ?? commandHasNoOutput(content) : null,
          });
        }

        if (call.name === 'run_command' && typeof call.args?.CommandLine === 'string') {
          commandRecords.push({
            command: call.args.CommandLine,
            cwd: typeof call.args.Cwd === 'string' ? call.args.Cwd : null,
            ts: call.ts || completedAt,
            identityTs: call.identityTs,
            completedAt,
            sourceId: call.sourceId,
            exitCode,
            isError: !ok,
            output: content,
          });
        }
      }
      if (pendingQueue.length === 0 && promptDetail) {
        promptDetail = null;
      }
      continue;
    }

    if (step.type === 'ERROR_MESSAGE') {
      const errorText = (typeof step.error === 'string' && step.error.trim())
        ? step.error.trim()
        : (typeof step.content === 'string' ? step.content.trim() : '');
      const statusMatch = errorText.match(/\b(429|5\d\d|4\d\d)\b/);
      const status = statusMatch ? Number(statusMatch[1]) : null;
      const kind = status === 429 || /rate.?limit|quota/i.test(errorText)
        ? 'rate_limit'
        : /interrupt|stream/i.test(errorText)
          ? 'stream_error'
          : 'api_error';
      if (pendingQueue.length === 0) {
        turnEnded = true;
        turnEndedAt = stepTs || latestActivity;
        apiError = { kind, status, at: stepTs || latestActivity };
        if (errorText) lastMessage = errorText.slice(0, 400);
      }
      continue;
    }
  }

  if (turnEnded) finalText = turnText;

  let project = normalizeProjectPath(fallbackProject) || null;
  if (!project) {
    for (let i = observedPaths.length - 1; i >= 0; i--) {
      const inferred = inferProjectRootFromPath(observedPaths[i], geminiRoot);
      if (inferred) {
        project = inferred;
        break;
      }
    }
  }

  const resolvedModel = model || 'gemini';
  const underlyingProvider = inferUnderlyingProvider(resolvedModel);

  const workingSet = buildWorkingSet(workingSetRaw, {
    project,
    relativeWithoutProject: false,
    allowProjectRoot: true,
  });

  const gitEvents = [];
  for (const cmd of commandRecords) {
    const extracted = extractGitEventsFromCommandSource(
      { command: cmd.command, cwd: cmd.cwd || project },
      {
        sessionId,
        provider: 'antigravity',
        project: project || '',
        cwd: cmd.cwd || project || '',
        ts: cmd.ts,
        identityTs: cmd.identityTs,
        completedAt: cmd.completedAt,
        sourceId: cmd.sourceId,
        exitCode: cmd.exitCode,
        isError: cmd.isError,
        output: cmd.output,
      },
    );
    if (Array.isArray(extracted) && extracted.length) gitEvents.push(...extracted);
  }
  const dedupedGitEvents = gitEvents.length ? dedupeGitEvents(gitEvents) : [];

  const dialogueCandidates = [];
  for (const raw of dialogueRaw.slice(-24)) {
    const candidate = makeDialogue({
      text: raw.text,
      kind: raw.kind,
      source: raw.source,
      observedAt: raw.observedAt,
      actionId: raw.actionId,
      project,
    });
    if (candidate) dialogueCandidates.push(candidate);
  }

  const tokenUsage = usage?.turnCount > 0 ? {
    availability: usage.incomplete ? 'partial' : 'observed',
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheCreate: usage.cacheCreate,
    cacheWrite: usage.cacheCreate,
    totalInput: usage.input,
    totalOutput: usage.output,
    reasoningTokens: 0,
    reasoningInOutput: underlyingProvider === 'gemini',
    turnCount: usage.turnCount,
    contextWindow: usage.latestContextTokens ?? (usage.input + usage.cacheRead + usage.cacheCreate),
    contextWindowMax: contextWindowForModel(resolvedModel, 'antigravity') ?? null,
  } : null;

  const pending = selectPendingTool(pendingQueue, 'antigravity');
  const resolvedApiError = pending ? null : apiError;
  const turnDescriptor = {
    known: steps.length > 0,
    pendingTool: pending?.name || null,
    pendingSince: pending?.ts || null,
    turnEnded,
    turnEndedAt,
  };
  const sessionEndedAt = exitedAt > 0 && exitedAt >= latestTranscriptStepTs ? exitedAt : null;

  return {
    convId: String(convId).toLowerCase(),
    childLinks,
    dialogueCandidates,
    turnDescriptor,
    parked,
    backgroundTasks: [...openTasks.values()],
    session: {
      sessionId,
      sourceSessionId: String(convId),
      provider: 'antigravity',
      underlyingProvider,
      agentId: String(convId),
      agentType: 'main',
      agentName: fallbackAgentName || null,
      userNamed: Boolean(fallbackUserNamed && fallbackAgentName),
      teamName,
      project: project || '',
      model: resolvedModel,
      reasoningEffort: reasoningEffort || null,
      status: 'active',
      lastActivity: latestActivity,
      lastTool,
      lastToolInput,
      lastMessage,
      lastPrompt,
      promptDetail: pending?.name === 'ask_question' ? promptDetail : null,
      dialogue: null,
      tokenUsage,
      parentSessionId: null,
      rootSessionId: null,
      subagentKind: null,
      signalSource: 'transcript',
      turnStartedAt,
      sessionEndedAt,
      apiError: resolvedApiError,
      lastTurnDurationMs,
      workingSet,
      lastResults: normalizeToolResults(lastResults),
      gitEvents: dedupedGitEvents,
      sendMessages,
      todos,
    },
    detail: createDetailResponse({
      provider: 'antigravity',
      sessionId,
      project: project || '',
      toolHistory: toolHistory.slice(-120),
      messages: messages.slice(-50),
      tokenUsage,
      gitEvents: dedupedGitEvents,
      underlyingProvider,
      finalMessage: finalMessage(finalText, { project }),
    }),
  };
}

function presentReducedEntry(reduced, { now = Date.now(), lineage = null, backgroundPending = null, crewProgress = null, t3Title = null } = {}) {
  const tokenUsage = reduced.session.tokenUsage ? { ...reduced.session.tokenUsage } : null;
  const dialogue = pickDialogue(reduced.dialogueCandidates, { now });
  const parentConvId = lineage?.parentConvId || null;
  const parentSessionId = lineage?.parentSessionId || (parentConvId ? sessionIdFor(parentConvId) : null);
  const rootSessionId = lineage?.rootConvId ? sessionIdFor(lineage.rootConvId) : parentSessionId;
  // A T3 Code thread the operator renamed is named as T3 Code shows it.
  const agentName = t3Title || reduced.session.agentName || lineage?.agentName || null;
  const project = reduced.session.project || lineage?.parentProject || '';

  return {
    session: {
      ...reduced.session,
      project,
      agentType: lineage?.agentType || reduced.session.agentType,
      agentName,
      userNamed: Boolean(t3Title || reduced.session.userNamed),
      subagentKind: lineage?.subagentKind || null,
      workflowName: lineage?.workflowName || undefined,
      teamName: reduced.session.teamName || lineage?.teamName || null,
      parentSessionId,
      rootSessionId,
      backgroundPending: backgroundPending || reduced.session.backgroundPending || null,
      crewProgress,
      tokenUsage,
      workingSet: reduced.session.workingSet.map(item => ({ ...item })),
      lastResults: reduced.session.lastResults.map(item => ({ ...item })),
      gitEvents: reduced.session.gitEvents.slice(),
      sendMessages: reduced.session.sendMessages.slice(-10).map(msg => ({ ...msg })),
      todos: Array.isArray(reduced.session.todos) ? reduced.session.todos.map(item => ({ ...item })) : [],
      dialogue: dialogue ? { ...dialogue } : null,
      ...deriveTurnState(reduced.turnDescriptor),
    },
    detail: {
      ...reduced.detail,
      project,
      agentName: agentName || undefined,
      tokenUsage,
      toolHistory: reduced.detail.toolHistory.map(item => ({ ...item })),
      messages: reduced.detail.messages.map(item => ({ ...item })),
      gitEvents: reduced.detail.gitEvents.slice(),
    },
  };
}

function t3InstancesDir() {
  return path.join(t3UserDataDir(), 'providers', 'antigravity');
}

function hobotnicaInstancesDirs() {
  const home = hobotnicaHomeDir();
  return [
    path.join(home, 'userdata', 'providers', 'antigravity'),
    path.join(home, 'providers', 'antigravity'),
  ];
}

// T3 Code starts agy as `agy acp --gemini-dir ~/.t3/userdata/providers/antigravity/<instance>
// --app-data-dir antigravity-acp`, one directory per provider instance.
function t3AcpDirs() {
  const instancesDir = t3InstancesDir();
  let entries;
  try {
    entries = fs.readdirSync(instancesDir, { withFileTypes: true });
  } catch (error) {
    noteReadFailure(error, instancesDir);
    return [];
  }
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(instancesDir, entry.name, 'antigravity-acp'));
}

// Hobotnica starts agy acp under `$HOBOTNICA_HOME/userdata/providers/antigravity/<instance>/antigravity-acp`
// (or directly under `$HOBOTNICA_HOME/providers/antigravity/<instance>/antigravity-acp`), without sharing stock T3's SQLite DB.
function hobotnicaAcpDirs() {
  const dirs = [];
  for (const instancesDir of hobotnicaInstancesDirs()) {
    let entries;
    try {
      entries = fs.readdirSync(instancesDir, { withFileTypes: true });
    } catch (error) {
      noteReadFailure(error, instancesDir);
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        dirs.push(path.join(instancesDir, entry.name, 'antigravity-acp'));
      }
    }
  }
  return dirs;
}

function isHobotnicaAcpRoot(rootDir) {
  if (!rootDir) return false;
  const resolved = path.resolve(rootDir);
  return hobotnicaInstancesDirs().some(dir => resolved.startsWith(`${path.resolve(dir)}${path.sep}`));
}

function isT3AcpRoot(rootDir) {
  if (!rootDir || isHobotnicaAcpRoot(rootDir)) return false;
  const t3Instances = `${path.resolve(t3InstancesDir())}${path.sep}`;
  return path.resolve(rootDir).startsWith(t3Instances) || path.basename(rootDir) === 'antigravity-acp';
}

class AntigravityAdapter {
  constructor(options = {}) {
    this.name = 'Antigravity';
    this.provider = 'antigravity';
    this._explicitRoot = Boolean(options.rootDir || process.env.CLAUDEVILLE_ANTIGRAVITY_DIR);
    this.homeDir = path.resolve(
      options.rootDir
      || process.env.CLAUDEVILLE_ANTIGRAVITY_DIR
      || path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    );
    this._geminiRoot = path.dirname(this.homeDir);
    this.now = options.now || (() => Date.now());
    this.readLocks = options.readLocks || readProcLocks;
    this._parsedCache = new Map();
    this._usageTotals = new Map();
    this._convFileIndex = new Map();
    this._transcriptPaths = new Map();
    this._metadataCache = new Map();
    this._lockFiles = new Map();
    this._coldConversations = new Map();
    this._t3Links = new Map();
    this._perf = {
      scans: 0,
      cacheHits: 0,
      cacheMisses: 0,
      detailLookups: 0,
    };
  }

  _surfaceDirs() {
    if (this._explicitRoot) return [this.homeDir];
    const geminiDir = path.join(os.homedir(), '.gemini');
    return [...new Set([
      this.homeDir,
      path.join(geminiDir, 'antigravity'),
      path.join(geminiDir, 'antigravity-ide'),
      ...t3AcpDirs(),
      ...hobotnicaAcpDirs(),
    ])];
  }

  isAvailable() {
    return this._surfaceDirs().some((dir) => {
      try {
        return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
      } catch (error) {
        noteReadFailure(error, dir);
        return false;
      }
    });
  }

  _readSurfaceMetadata(rootDir) {
    const historyPath = path.join(rootDir, 'history.jsonl');
    const lastConvPath = path.join(rootDir, 'cache', 'last_conversations.json');
    const convMetaPath = path.join(rootDir, 'cache', 'conversation_metadata.json');
    const settingsPath = path.join(rootDir, 'settings.json');
    const annotationsDir = path.join(rootDir, 'annotations');

    const sig = [
      fileSignature(historyPath),
      fileSignature(lastConvPath),
      fileSignature(convMetaPath),
      fileSignature(settingsPath),
      fileSignature(annotationsDir),
    ].join('|');

    const cached = this._metadataCache.get(rootDir);
    if (
      cached
      && cached.sig === sig
      && (!cached.watchedFiles || cached.watchedFiles.every(([filePath, prevSig]) => fileSignature(filePath) === prevSig))
    ) {
      return cached.data;
    }

    const byConvId = new Map();
    const ensure = (id) => {
      const originalId = String(id || '').trim();
      const key = originalId.toLowerCase();
      if (!key) return null;
      if (!byConvId.has(key)) {
        byConvId.set(key, {
          originalId,
          workspace: null,
          display: null,
          displayTs: 0,
          metaModifiedMs: 0,
          hasExplicitRename: false,
          renameFallback: null,
          renameTs: 0,
          agentName: null,
          exitedAt: 0,
          internal: false,
        });
      }
      return byConvId.get(key);
    };

    // 1. settings.json default model/effort
    let defaultModel = null;
    let defaultEffort = null;
    const settingsText = readHeadText(settingsPath, 64 * 1024);
    if (settingsText) {
      try {
        const parsed = JSON.parse(settingsText);
        const res = parseAntigravityModel(parsed?.model, parsed?.effort);
        defaultModel = res.model;
        defaultEffort = res.effort;
      } catch {
        // Ignore malformed settings.json
      }
    }

    // 2. cache/last_conversations.json: { "<workspace>": "<convId>" }
    const lastConvText = readHeadText(lastConvPath, 256 * 1024);
    if (lastConvText) {
      try {
        const parsed = JSON.parse(lastConvText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [workspace, convId] of Object.entries(parsed)) {
            if (typeof convId !== 'string') continue;
            const rec = ensure(convId);
            if (rec && workspace) rec.workspace = workspace;
          }
        }
      } catch {
        // Ignore malformed cache file
      }
    }

    // 3. history.jsonl: { timestamp, workspace, conversationId, type, display }
    // Slash commands never advance activity timestamps; `/rename` opts the
    // conversation into reading its annotation title and `/exit` records end.
    // `/clear` keeps the same conversation id, so it is not an end.
    if (fs.existsSync(historyPath)) {
      const entries = readJsonLines(historyPath, { count: HISTORY_TAIL_LINES, source: 'antigravity' });
      for (const entry of entries) {
        if (!entry || typeof entry.conversationId !== 'string') continue;
        const rec = ensure(entry.conversationId);
        if (!rec) continue;
        const ts = parseEpochMsScalingSeconds(entry.timestamp);
        const workspace = typeof entry.workspace === 'string' && entry.workspace.trim()
          ? entry.workspace.trim()
          : '';
        const display = typeof entry.display === 'string' ? entry.display.trim() : '';
        const isSlash = entry.type === 'slash_command' || display.startsWith('/');

        if (isSlash) {
          if (!rec.workspace && workspace) rec.workspace = workspace;
          const renameMatch = display.match(/^\/rename(?:\s+(.*))?$/i);
          if (renameMatch && ts >= rec.renameTs) {
            rec.hasExplicitRename = true;
            rec.renameTs = ts;
            rec.renameFallback = (renameMatch[1] || '').trim().slice(0, 80) || null;
          } else if (/^\/(?:exit|quit)(?:\s|$)/i.test(display) && ts > rec.exitedAt) {
            rec.exitedAt = ts;
          }
          continue;
        }

        if (ts >= rec.displayTs) {
          rec.displayTs = ts;
          if (workspace) rec.workspace = workspace;
          if (display) rec.display = display;
        } else if (!rec.workspace && workspace) {
          rec.workspace = workspace;
        }
      }
    }

    // 4. cache/conversation_metadata.json
    const convMetaText = readHeadText(convMetaPath, 512 * 1024);
    if (convMetaText) {
      try {
        const parsed = JSON.parse(convMetaText);
        const convs = parsed?.conversations;
        if (convs && typeof convs === 'object') {
          for (const [convId, meta] of Object.entries(convs)) {
            const rec = ensure(convId);
            if (!rec || !meta || typeof meta !== 'object') continue;
            const modTs = parseEpochMsScalingSeconds(meta.last_modified_time);
            if (modTs > rec.metaModifiedMs) rec.metaModifiedMs = modTs;
            rec.internal = meta.is_internal === true;
          }
        }
      } catch {
        // Ignore malformed metadata cache
      }
    }

    // 5. Explicit `/rename` annotation titles (ignore auto-generated titles).
    const watchedFiles = [];
    for (const rec of byConvId.values()) {
      if (!rec.hasExplicitRename) continue;
      const pbtxtPath = path.join(annotationsDir, `${rec.originalId}.pbtxt`);
      watchedFiles.push([pbtxtPath, fileSignature(pbtxtPath)]);
      const title = readAnnotationTitle(rootDir, rec.originalId);
      rec.agentName = title || rec.renameFallback || null;
    }

    const data = { byConvId, defaultModel, defaultEffort };
    this._metadataCache.set(rootDir, { sig, watchedFiles, data });
    return data;
  }

  _lockInodes(dir, suffix) {
    const key = fileSignature(dir);
    const cached = this._lockFiles.get(dir);
    if (cached?.key === key) return cached.files;
    const files = [];
    if (key === 'missing') return files;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(suffix)) continue;
        const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
        if (stat) files.push([String(stat.ino), name.slice(0, -suffix.length).toLowerCase()]);
      }
      this._lockFiles.set(dir, { key, files });
      trimCache(this._lockFiles, 128);
    } catch (error) { noteReadFailure(error, dir); }
    return files;
  }

  _heldConversations() {
    // Holders only (a `->` waiter line has no pid in that column), matched by
    // inode alone: a btrfs subvolume stats to another device than /proc/locks prints.
    const locksText = this.readLocks();
    const lockedInodes = new Set(
      [...locksText.matchAll(/^\d+:\s+\S+\s+\S+\s+\S+\s+-?\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/gm)].map(m => m[1]),
    );
    const posixLockInodes = new Set(
      [...locksText.matchAll(/^\d+:\s+POSIX\s+\S+\s+(?:READ|WRITE)\s+-?\d+\s+[0-9a-f]+:[0-9a-f]+:(\d+)\s/gm)].map(m => m[1]),
    );
    const presenceHeld = new Set();
    const dbLocked = new Set();
    if (lockedInodes.size === 0) return { presenceHeld, dbLocked };
    for (const rootDir of this._surfaceDirs()) {
      const presenceDir = path.join(rootDir, 'presence');
      for (const [ino, id] of this._lockInodes(presenceDir, '.lock')) {
        if (lockedInodes.has(ino)) presenceHeld.add(id);
      }
      // T3 Code and Hobotnica run `agy acp` without presence/*.lock files; open conversations
      // hold SQLite POSIX READ locks on `<rootDir>/conversations/<convId>.db`.
      // Note: `agy acp` never closes `.db` handles of finished native subagents,
      // so callers must restrict `dbLocked` to unsettled non-archived root threads.
      if (posixLockInodes.size > 0 && (isT3AcpRoot(rootDir) || isHobotnicaAcpRoot(rootDir))) {
        const convDir = path.join(rootDir, 'conversations');
        for (const [ino, id] of this._lockInodes(convDir, '.db')) {
          if (posixLockInodes.has(ino)) dbLocked.add(id);
        }
      }
    }
    return { presenceHeld, dbLocked };
  }

  _resolveTranscriptPath(brainDir, convId) {
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    try {
      const dir = fs.statSync(logsDir, { throwIfNoEntry: false });
      if (!dir?.isDirectory()) return null;
      const key = [dir.dev, dir.ino, dir.mtimeMs, dir.ctimeMs].join(':');
      const cached = this._transcriptPaths.get(logsDir);
      if (cached?.key === key) return cached.path;
      const names = fs.readdirSync(logsDir);
      const name = ['transcript.jsonl', 'transcript_full.jsonl'].find(candidate => names.includes(candidate));
      const file = name ? path.join(logsDir, name) : null;
      this._transcriptPaths.set(logsDir, { key, path: file });
      trimCache(this._transcriptPaths, MAX_BRAIN_CONVERSATIONS);
      return file;
    } catch (error) {
      noteReadFailure(error, logsDir);
    }
    return null;
  }

  _readConversation(convId, transcriptPath, meta, { detail = false, stat = null, deferTrim = false } = {}) {
    try {
      stat ||= fs.statSync(transcriptPath);
    } catch (error) {
      noteReadFailure(error, transcriptPath);
      return null;
    }
    const cacheKey = `${transcriptPath}::${detail ? 'detail' : 'summary'}`;
    const sig = [
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
      meta?.workspace || '',
      meta?.display || '',
      meta?.agentName || '',
      meta?.userNamed ? 1 : 0,
      meta?.exitedAt || 0,
      meta?.metaModifiedMs || 0,
      meta?.defaultModel || '',
      meta?.defaultEffort || '',
    ].join(':');

    const cached = this._parsedCache.get(cacheKey);
    if (cached && cached.sig === sig) {
      this._perf.cacheHits += 1;
      if (detail) {
        this._parsedCache.delete(cacheKey);
        this._parsedCache.set(cacheKey, cached);
      }
      return cached.reduced;
    }
    this._perf.cacheMisses += 1;

    const head = readJsonLines(transcriptPath, {
      from: 'start',
      count: HEAD_LINES,
      source: 'antigravity',
      withByteOffsets: true,
    });
    const tail = readJsonLines(transcriptPath, {
      from: 'end',
      count: detail ? DETAIL_TAIL_LINES : TAIL_LINES,
      source: 'antigravity',
      withByteOffsets: true,
      project: projectTranscriptStep,
      projectionKey: 'antigravity-steps-v1',
    });
    const addLine = (sum, line, start) => addUsageLine(sum, line, start, transcriptPath);
    const { usage, complete, incomplete } = readTranscriptUsage(this._usageTotals, transcriptPath, stat, emptyUsage, addLine, MAX_BRAIN_CONVERSATIONS, {
      // The optional final line can adjust totals, never the committed step map.
      clone: sum => ({ ...sum, view: true }),
    });
    if (sessionFileReadFailed(transcriptPath)) return null;
    const steps = mergeStepWindows({ head, tail });
    const reduced = reduceAntigravityTranscript(steps, {
      convId,
      fallbackProject: meta?.workspace || null,
      fallbackModel: meta?.defaultModel || null,
      fallbackEffort: meta?.defaultEffort || null,
      fallbackPrompt: meta?.display || null,
      fallbackAgentName: meta?.agentName || null,
      fallbackUserNamed: Boolean(meta?.userNamed),
      exitedAt: meta?.exitedAt || 0,
      fileMtimeMs: Math.max(stat.mtimeMs, meta?.metaModifiedMs || 0),
      geminiRoot: this._geminiRoot,
      usage: incomplete && usage ? { ...usage, incomplete: true } : usage,
    });

    if (complete) {
      this._parsedCache.delete(cacheKey);
      this._parsedCache.set(cacheKey, { sig, reduced });
      if (!deferTrim) trimCache(this._parsedCache, PARSED_CACHE_MAX);
    }
    return reduced;
  }

  _collectReducedConversations(activeThresholdMs = null) {
    const now = this.now();
    const reducedByConvId = new Map();
    const staleIndexIds = new Set(this._convFileIndex.keys());
    const parentGraceMs = activeThresholdMs != null
      ? Math.max(Number(activeThresholdMs) * 4, 60 * 60 * 1000)
      : null;
    const { presenceHeld, dbLocked } = activeThresholdMs != null
      ? this._heldConversations()
      : { presenceHeld: new Set(), dbLocked: new Set() };
    const t3ActiveDelegates = readT3ActiveDelegates({ source: 't3' });
    const hobotnicaActiveDelegates = readT3ActiveDelegates({ source: 'hobotnica' });
    const t3ActiveDelegateParents = new Set();
    for (const entry of t3ActiveDelegates.values()) {
      if (entry.parentProvider === 'antigravity' && typeof entry.parentNative === 'string' && entry.parentNative) {
        t3ActiveDelegateParents.add(entry.parentNative.toLowerCase());
      }
    }
    const hobotnicaActiveDelegateParents = new Set();
    for (const entry of hobotnicaActiveDelegates.values()) {
      if (entry.parentProvider === 'antigravity' && typeof entry.parentNative === 'string' && entry.parentNative) {
        hobotnicaActiveDelegateParents.add(entry.parentNative.toLowerCase());
      }
    }
    const t3ActiveRunIds = readT3ActiveRunNativeIds('antigravity', { source: 't3' });
    const hobotnicaActiveRunIds = readT3ActiveRunNativeIds('antigravity', { source: 'hobotnica' });
    const candidates = [];

    for (const rootDir of this._surfaceDirs()) {
      if (!fs.existsSync(rootDir)) continue;
      const surfaceMeta = this._readSurfaceMetadata(rootDir);
      const brainDir = path.join(rootDir, 'brain');
      if (!fs.existsSync(brainDir)) continue;

      let entries;
      try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch (error) {
        noteReadFailure(error, brainDir);
        continue;
      }

      const rootActiveRunIds = isHobotnicaAcpRoot(rootDir)
        ? hobotnicaActiveRunIds
        : (isT3AcpRoot(rootDir) ? t3ActiveRunIds : null);
      const rootDelegateParents = isHobotnicaAcpRoot(rootDir)
        ? hobotnicaActiveDelegateParents
        : (isT3AcpRoot(rootDir) ? t3ActiveDelegateParents : null);

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const convId = entry.name;
        const lowerId = convId.toLowerCase();
        // Subagent and swarm conversations are `is_internal` in agy's metadata
        // cache; they are real agents, so they stay visible.
        const convMeta = surfaceMeta.byConvId.get(lowerId) || null;
        const eligibleForCold = parentGraceMs != null && !presenceHeld.has(lowerId)
          && !dbLocked.has(lowerId) && !rootActiveRunIds?.has(lowerId) && !rootDelegateParents?.has(lowerId);
        const dir = path.join(brainDir, convId);
        const cold = this._coldConversations.get(dir);
        // Sleeping histories are not watched. Periodically retry even when
        // the provider hasn't updated metadata or acquired a lock.
        if (eligibleForCold && cold && now >= cold.at && now - cold.at < 30_000
          && now - Math.max(cold.mtime, convMeta?.metaModifiedMs || 0) > parentGraceMs) continue;
        this._coldConversations.delete(dir);

        const transcriptPath = this._resolveTranscriptPath(brainDir, convId);
        if (!transcriptPath) continue;
        if (this._convFileIndex.get(lowerId)?.transcriptPath === transcriptPath) {
          staleIndexIds.delete(lowerId);
        }

        let stat;
        try {
          stat = fs.statSync(transcriptPath);
        } catch (error) {
          noteReadFailure(error, transcriptPath);
          continue;
        }

        const effectiveMtime = Math.max(stat.mtimeMs, convMeta?.metaModifiedMs || 0);
        if (eligibleForCold && now - effectiveMtime > parentGraceMs) {
          this._coldConversations.set(dir, { at: now, mtime: stat.mtimeMs });
          trimCache(this._coldConversations, MAX_BRAIN_CONVERSATIONS * 4);
          continue;
        }
        candidates.push({
          rootDir,
          surfaceMeta,
          convId,
          lowerId,
          convMeta,
          transcriptPath,
          stat,
          effectiveMtime,
        });
      }
    }
    for (const id of staleIndexIds) this._convFileIndex.delete(id);

    candidates.sort((a, b) => b.effectiveMtime - a.effectiveMtime);
    const sourceByConvId = new Map();
    const transcriptByConvId = new Map();
    for (const candidate of candidates.slice(0, MAX_BRAIN_CONVERSATIONS)) {
      const {
        rootDir,
        surfaceMeta,
        convId,
        lowerId,
        convMeta,
        transcriptPath,
      } = candidate;
      const reduced = this._readConversation(convId, transcriptPath, {
        workspace: convMeta?.workspace || null,
        display: convMeta?.display || null,
        agentName: convMeta?.agentName || null,
        userNamed: Boolean(convMeta?.hasExplicitRename && convMeta?.agentName),
        exitedAt: convMeta?.exitedAt || 0,
        metaModifiedMs: convMeta?.metaModifiedMs || 0,
        defaultModel: surfaceMeta.defaultModel,
        defaultEffort: surfaceMeta.defaultEffort,
      }, { stat: candidate.stat, deferTrim: true });
      if (reduced && reduced.session.lastActivity > 0) {
        const prev = reducedByConvId.get(lowerId);
        if (!prev || reduced.session.lastActivity >= prev.session.lastActivity) {
          reducedByConvId.set(lowerId, reduced);
          transcriptByConvId.set(lowerId, transcriptPath);
          this._convFileIndex.set(lowerId, { transcriptPath, rootDir });
          sourceByConvId.set(
            lowerId,
            isHobotnicaAcpRoot(rootDir) ? 'hobotnica' : (isT3AcpRoot(rootDir) ? 't3' : null),
          );
        }
      }
    }

    // Build parent -> child lineage map across discovered conversations.
    const lineageByChild = new Map();
    for (const reduced of reducedByConvId.values()) {
      for (const link of reduced.childLinks) {
        lineageByChild.set(link.childConvId, {
          ...link,
          parentProject: reduced.session.project || '',
          teamName: reduced.session.teamName || null,
        });
      }
    }

    // A T3 Code or Hobotnica delegate's parent is the thread that started it,
    // often on another provider. Each root strictly queries its own state DB so
    // Hobotnica conversations never read stock `~/.t3/userdata/statev2.sqlite`.
    const idsBySource = { t3: [], hobotnica: [] };
    for (const [id, source] of sourceByConvId) {
      if (source === 't3' || source === 'hobotnica') idsBySource[source].push(id);
    }
    for (const source of ['t3', 'hobotnica']) {
      const sourceConvIds = idsBySource[source].filter(id => !lineageByChild.has(id));
      const missingIds = sourceConvIds.filter(id => !this._t3Links.has(`${source}:${id}`));
      for (const [id, link] of readT3Lineage('antigravity', missingIds, { source })) {
        this._t3Links.set(`${source}:${id}`, link);
      }
      for (const id of sourceConvIds) {
        const link = this._t3Links.get(`${source}:${id}`);
        if (!link) continue;
        const parentConvId = link.parentProvider === 'antigravity' && typeof link.parentNative === 'string' && link.parentNative
          ? link.parentNative.toLowerCase()
          : null;
        const parentReduced = parentConvId ? reducedByConvId.get(parentConvId) : null;
        lineageByChild.set(id, {
          parentSessionId: link.parentSessionId,
          ...(parentConvId ? { parentConvId } : {}),
          ...(parentReduced?.session?.project ? { parentProject: parentReduced.session.project } : {}),
          agentName: link.title,
          agentType: 'sub-agent',
          subagentKind: 'delegate',
        });
      }
    }
    trimCache(this._t3Links, 4096);

    // Drop the edge that closes a cycle before deriving roots or liveness.
    const checked = new Set();
    for (const child of lineageByChild.keys()) {
      const chain = new Set();
      let id = child;
      while (id && !checked.has(id) && lineageByChild.has(id)) {
        chain.add(id);
        const parent = lineageByChild.get(id).parentConvId;
        if (chain.has(parent)) {
          lineageByChild.delete(id);
          break;
        }
        id = parent;
      }
      for (const seen of chain) checked.add(seen);
    }

    // Compute transitive rootConvId (bounded depth) for both native children
    // and T3/Hobotnica delegates whose parent is another Antigravity conversation.
    for (const [childId, info] of lineageByChild) {
      let root = info.parentConvId || null;
      const visited = new Set([childId]);
      for (let d = 0; d < 8 && root && lineageByChild.has(root) && !visited.has(root); d++) {
        visited.add(root);
        root = lineageByChild.get(root).parentConvId || null;
      }
      if (root) info.rootConvId = root;
      const rootEntry = root ? reducedByConvId.get(root) : null;
      if (!info.parentProject && rootEntry?.session?.project) {
        info.parentProject = rootEntry.session.project;
      }
    }

    // Renames and root thread lifecycle state can change at any time; both are
    // cached by statev2.sqlite + -wal signature inside t3code.js. Active run
    // native IDs come strictly from `readT3ActiveRunNativeIds` above so a retry
    // on a new native conversation ID never revives an earlier completed attempt.
    const t3Titles = new Map([
      ...readT3RenamedTitles('antigravity', idsBySource.t3, { source: 't3' }),
      ...readT3RenamedTitles('antigravity', idsBySource.hobotnica, { source: 'hobotnica' }),
    ]);
    const t3RootStates = new Map([
      ...readT3RootThreadState('antigravity', idsBySource.t3, { source: 't3' }),
      ...readT3RootThreadState('antigravity', idsBySource.hobotnica, { source: 'hobotnica' }),
    ]);
    const isActiveOrchestratorRun = (id) => {
      const source = sourceByConvId.get(id);
      if (source === 'hobotnica') return hobotnicaActiveRunIds.has(id);
      if (source === 't3') return t3ActiveRunIds.has(id);
      return false;
    };
    const delegateGroupFor = (id) => {
      const source = sourceByConvId.get(id);
      if (source === 'hobotnica') return hobotnicaActiveDelegates.get(sessionIdFor(id)) || null;
      if (source === 't3') return t3ActiveDelegates.get(sessionIdFor(id)) || null;
      return null;
    };

    // CRITICAL: `agy acp` never closes `.db` handles of finished native subagents,
    // so a `.db` POSIX lock counts as `held` ONLY for unsettled, non-archived,
    // non-deleted ROOT threads (never native children and never delegates).
    const dbRootHeld = new Set();
    for (const id of dbLocked) {
      if (lineageByChild.has(id)) continue;
      const t3State = t3RootStates.get(id);
      if (!t3State || t3State.isSubagent || t3State.settledAt || t3State.archivedAt || t3State.deletedAt) continue;
      dbRootHeld.add(id);
    }

    const activeIds = new Set();
    const taskStartsById = new Map();
    for (const [id, reduced] of reducedByConvId) {
      // A long think, a long command or a swarm_wait writes no step. A
      // conversation its live agy process holds stays, idle at the prompt too. A
      // crew member of one that is neither killed nor parked stays while its turn
      // is open or a background task it started still runs; active T3/Hobotnica runs
      // keep silent `xhigh` thinkers alive even without `/proc/locks`.
      const lineage = lineageByChild.get(id);
      const isHeld = presenceHeld.has(id) || dbRootHeld.has(id);
      const rootHeld = Boolean(lineage?.rootConvId && (
        presenceHeld.has(lineage.rootConvId)
        || dbRootHeld.has(lineage.rootConvId)
        || isActiveOrchestratorRun(lineage.rootConvId)
      ));
      const isActiveT3Run = isActiveOrchestratorRun(id);
      const hasT3Delegates = Boolean(delegateGroupFor(id));
      const live = isHeld || isActiveT3Run || (rootHeld && !lineage.killed && !reduced.parked);
      const taskStarts = live ? reduced.backgroundTasks.filter(at => now - at < BACKGROUND_TASK_MAX_MS) : [];
      if (taskStarts.length > 0) taskStartsById.set(id, taskStarts);
      if (activeThresholdMs == null || now - reduced.session.lastActivity <= Number(activeThresholdMs)) {
        activeIds.add(id);
        continue;
      }
      const { turnState } = live ? deriveTurnState(reduced.turnDescriptor) : {};
      if (isHeld || isActiveT3Run || hasT3Delegates || turnState === 'working' || turnState === 'tool_pending' || taskStarts.length > 0) {
        activeIds.add(id);
      }
    }
    // Keep parent/ancestor conversations visible while any descendant is active.
    for (const id of [...activeIds]) {
      let cur = lineageByChild.get(id)?.parentConvId || null;
      for (let d = 0; d < 8 && cur; d++) {
        if (reducedByConvId.has(cur)) activeIds.add(cur);
        cur = lineageByChild.get(cur)?.parentConvId || null;
      }
    }

    // An early miss must not evict a later hit in this same pass. Once we know
    // which conversations are active, keep their summaries ahead of cold history
    // and detail entries. Candidates were visited newest first.
    if (this._parsedCache.size >= PARSED_CACHE_MAX) {
      for (const id of [...activeIds].reverse()) {
        const key = `${transcriptByConvId.get(id)}::summary`;
        const entry = this._parsedCache.get(key);
        if (!entry) continue;
        this._parsedCache.delete(key);
        this._parsedCache.set(key, entry);
      }
      trimCache(this._parsedCache, PARSED_CACHE_MAX);
    }

    const activeChildrenByParent = new Map();
    const idleWorkers = new Set();
    for (const childId of activeIds) {
      const lineage = lineageByChild.get(childId);
      const childReduced = reducedByConvId.get(childId);
      if (!lineage?.parentConvId || !childReduced || childReduced.session.sessionEndedAt) continue;
      if (lineage.killed || childReduced.parked) {
        idleWorkers.add(childReduced.session.sessionId);
        continue;
      }
      const childTurnState = deriveTurnState(childReduced.turnDescriptor).turnState;
      if (childTurnState === 'awaiting_input' && !isActiveOrchestratorRun(childId)) continue;
      if (!activeChildrenByParent.has(lineage.parentConvId)) {
        activeChildrenByParent.set(lineage.parentConvId, []);
      }
      activeChildrenByParent.get(lineage.parentConvId).push(childReduced);
    }

    const sessions = [];
    for (const id of activeIds) {
      const reduced = reducedByConvId.get(id);
      if (!reduced) continue;
      const liveChildren = activeChildrenByParent.get(id) || [];
      const localChildSessionIds = new Set(liveChildren.map(c => c.session.sessionId));
      const t3DelegateGroup = delegateGroupFor(id);
      const extraT3Delegates = (t3DelegateGroup?.children || []).filter(
        child => !child.childSessionId || (!localChildSessionIds.has(child.childSessionId) && !idleWorkers.has(child.childSessionId)),
      );
      const taskStarts = taskStartsById.get(id) || [];
      const agentStarts = [
        ...liveChildren.map(c => c.session.turnStartedAt || c.session.lastActivity),
        ...extraT3Delegates.map(c => c.startedAt || now),
      ];
      const starts = [...agentStarts, ...taskStarts];
      const backgroundPending = starts.length > 0
        ? {
          count: starts.length,
          kinds: [...(agentStarts.length > 0 ? ['agent'] : []), ...(taskStarts.length > 0 ? ['bash'] : [])],
          since: Math.min(...starts),
        }
        : null;
      const presented = presentReducedEntry(reduced, {
        now,
        lineage: lineageByChild.get(id) || null,
        backgroundPending,
        crewProgress: t3DelegateGroup?.crewProgress || null,
        t3Title: t3Titles.get(id) || null,
      });
      sessions.push(sessionFromFiles(presented.session, transcriptByConvId.get(id)));
    }

    sessions.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
    return { sessions, reducedByConvId, lineageByChild };
  }

  getActiveSessions(activeThresholdMs = 2 * 60 * 1000) {
    this._perf.scans += 1;
    return this._collectReducedConversations(activeThresholdMs).sessions;
  }

  getAllSessions() {
    this._perf.scans += 1;
    return this._collectReducedConversations(null).sessions;
  }

  getSessionDetail(sessionId, project) {
    this._perf.detailLookups += 1;
    const convId = rawConvId(sessionId);
    const lowerId = convId.toLowerCase();
    const empty = () => createDetailResponse({
      provider: this.provider,
      sessionId,
      project: project || '',
    });
    if (!convId) return empty();

    let indexed = this._convFileIndex.get(lowerId) || null;
    if (!indexed || !fs.existsSync(indexed.transcriptPath)) {
      this._convFileIndex.delete(lowerId);
      indexed = null;
      for (const rootDir of this._surfaceDirs()) {
        const brainDir = path.join(rootDir, 'brain');
        const transcriptPath = this._resolveTranscriptPath(brainDir, convId);
        if (transcriptPath) {
          indexed = { transcriptPath, rootDir };
          this._convFileIndex.set(lowerId, indexed);
          break;
        }
      }
    }
    if (!indexed) return empty();

    const surfaceMeta = this._readSurfaceMetadata(indexed.rootDir);
    const convMeta = surfaceMeta.byConvId.get(lowerId) || null;
    const reduced = this._readConversation(convId, indexed.transcriptPath, {
      workspace: convMeta?.workspace || project || null,
      display: convMeta?.display || null,
      agentName: convMeta?.agentName || null,
      userNamed: Boolean(convMeta?.hasExplicitRename && convMeta?.agentName),
      exitedAt: convMeta?.exitedAt || 0,
      metaModifiedMs: convMeta?.metaModifiedMs || 0,
      defaultModel: surfaceMeta.defaultModel,
      defaultEffort: surfaceMeta.defaultEffort,
    }, { detail: true });

    if (!reduced) return empty();
    const detailSource = isHobotnicaAcpRoot(indexed.rootDir)
      ? 'hobotnica'
      : (isT3AcpRoot(indexed.rootDir) ? 't3' : null);
    const t3Title = detailSource
      ? (readT3RenamedTitles('antigravity', [lowerId], { source: detailSource }).get(lowerId) || null)
      : null;
    const presented = presentReducedEntry(reduced, { now: this.now(), t3Title });
    if (project && !presented.detail.project) presented.detail.project = project;
    // `agy --conversation` opens only the CLI's own conversations, and those it
    // marks internal belong to a subagent.
    presented.detail.resumeCommand = !detailSource && indexed.rootDir === this.homeDir && convMeta && !convMeta.internal
      ? resumeCommand('antigravity', convId, presented.detail.project)
      : null;
    return presented.detail;
  }

  getWatchPaths({ sessions = [] } = {}) {
    const paths = stateDbWatchPaths();
    for (const rootDir of this._surfaceDirs()) {
      if (!fs.existsSync(rootDir)) continue;
      paths.push({
        type: 'directory',
        path: rootDir,
        filters: ['history.jsonl', 'settings.json'],
        scope: 'discovery',
        kind: 'discovery',
      });
      const brainDir = path.join(rootDir, 'brain');
      if (fs.existsSync(brainDir)) {
        paths.push({
          type: 'directory',
          path: brainDir,
          scope: 'discovery',
          kind: 'discovery',
        });
      }
      const cacheDir = path.join(rootDir, 'cache');
      if (fs.existsSync(cacheDir)) {
        paths.push({
          type: 'directory',
          path: cacheDir,
          filters: ['.json'],
          scope: 'discovery',
          kind: 'metadata',
        });
      }
      const annotationsDir = path.join(rootDir, 'annotations');
      if (fs.existsSync(annotationsDir)) {
        paths.push({
          type: 'directory',
          path: annotationsDir,
          filters: ['.pbtxt'],
          scope: 'discovery',
          kind: 'metadata',
        });
      }
    }

    for (const session of sessions) {
      if (session?.provider && session.provider !== this.provider) continue;
      const lowerId = rawConvId(session.sessionId).toLowerCase();
      const indexed = this._convFileIndex.get(lowerId);
      if (!indexed?.transcriptPath || !fs.existsSync(indexed.transcriptPath)) continue;
      const logsDir = path.dirname(indexed.transcriptPath);
      const dirtyTarget = { sessionId: session.sessionId, project: session.project };
      if (fs.existsSync(logsDir)) {
        paths.push({
          type: 'directory',
          path: logsDir,
          filters: ['.jsonl'],
          scope: 'active',
          kind: 'transcript',
          probe: true,
          activity: session.lastActivity,
          ...dirtyTarget,
        });
      }
      paths.push({
        type: 'file',
        path: indexed.transcriptPath,
        scope: 'active',
        kind: 'transcript',
        probe: true,
        activity: session.lastActivity,
        ...dirtyTarget,
      });
    }

    return paths;
  }

  invalidateCaches() {
    clearTailCache('antigravity');
    _repoRootCache.clear();
    this._lockFiles.clear();
    this._coldConversations.clear();
    this._parsedCache.clear();
    this._usageTotals.clear();
    this._metadataCache.clear();
    this._transcriptPaths.clear();
  }

  invalidateCachesForDirty(dirty = {}) {
    if (dirty?.kind === 'reconcile') {
      this._coldConversations.clear();
      return;
    }
    if (!dirty?.path) {
      this.invalidateCaches();
      return;
    }
    const target = path.resolve(dirty.path);
    if (dirty.kind === 'discovery') this._coldConversations.clear();
    if (dirty.kind === 'transcript') {
      const marker = path.sep + '.system_generated' + path.sep;
      const index = target.lastIndexOf(marker);
      if (index > 0) this._coldConversations.delete(target.slice(0, index));
    }
    if (target.endsWith('.json') || target.endsWith('history.jsonl') || target.endsWith('.pbtxt')) {
      this._metadataCache.clear();
    }
    for (const key of [...this._parsedCache.keys()]) {
      const filePath = key.split('::')[0];
      if (filePath === target || filePath.startsWith(`${target}${path.sep}`)) {
        this._parsedCache.delete(key);
      }
    }
  }

  getPerfStats() {
    return {
      ...this._perf,
      parsedEntries: this._parsedCache.size,
      indexedConversations: this._convFileIndex.size,
      metadataRoots: this._metadataCache.size,
    };
  }
}

module.exports = {
  AntigravityAdapter,
  cleanUserPrompt,
  parseAntigravityModel,
  reduceAntigravityTranscript,
};
