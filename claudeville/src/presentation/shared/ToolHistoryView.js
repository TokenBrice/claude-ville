import { MendLedger } from '../character-mode/OutcomeMends.js';
import { el } from './DomSafe.js';
import { truncateText } from './Formatters.js';

// W4.4 (§4.9) — Mend brackets: pair a failed shell run with the passing run
// that mended it using OutcomeMends.MendLedger.
function toolEntryTimestamp(entry, index) {
    const raw = entry?.ts ?? entry?.completedAt;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return (index + 1) * 1_000;
}

function toolEntryExitCode(entry) {
    const raw = entry?.toolExitCode ?? entry?.exitCode;
    if (raw === null || raw === undefined || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}

function toolEntryCommandDetail(entry) {
    const raw = typeof entry?.detail === 'string'
        ? entry.detail
        : (typeof entry?.input === 'string' ? entry.input : '');
    return raw.trim().replace(/^(?:command|cmd)=/, '');
}

/**
 * Run `MendLedger` across chronological tool history entries and return
 * display-order (newest-first) mend bracket pairs.
 */
export function findMendPairs(tools, { agentId = 'agent', provider = '' } = {}) {
    if (!Array.isArray(tools) || tools.length < 2) return [];
    const ledger = new MendLedger();
    const pairs = [];
    const count = tools.length;
    for (let chronoIndex = 0; chronoIndex < count; chronoIndex++) {
        const entry = tools[chronoIndex];
        const exitCode = toolEntryExitCode(entry);
        if (exitCode === null) continue;
        const mend = ledger.observe({
            agentId: String(agentId || 'agent'),
            id: chronoIndex,
            tool: entry?.tool,
            detail: toolEntryCommandDetail(entry),
            exitCode,
            exitCodeSource: entry?.exitCodeSource || 'exit',
            provider: provider || '',
            location: entry?.location ?? '',
            completedAt: toolEntryTimestamp(entry, chronoIndex),
        });
        if (!mend || !Number.isInteger(mend.failedId) || !Number.isInteger(mend.resultId)) continue;
        const passDisplayIndex = (count - 1) - mend.resultId;
        const failDisplayIndex = (count - 1) - mend.failedId;
        if (passDisplayIndex < 0 || failDisplayIndex >= count || passDisplayIndex >= failDisplayIndex) continue;
        pairs.push({
            passDisplayIndex,
            failDisplayIndex,
            signature: mend.signature,
            failedExit: mend.failedExit,
            failedAt: mend.failedAt,
            at: mend.at,
        });
    }
    return pairs;
}

/**
 * Annotate newest-first tool history DOM rows with 1 px margin mend brackets
 * for every `MendLedger` pair whose endpoints lie inside `nodes`.
 */
export function annotateMendBrackets(listEl, nodes, chronologicalTools, {
    agentId = 'agent',
    provider = '',
    classPrefix = 'dash-card__tool',
    offset = 0,
} = {}) {
    const pairs = findMendPairs(chronologicalTools, { agentId, provider });
    const hasClass = `${classPrefix}-list--has-mend`;
    const passClass = `${classPrefix}-item--mend-pass`;
    const spanClass = `${classPrefix}-item--mend-span`;
    const failClass = `${classPrefix}-item--mend-fail`;
    for (const node of nodes || []) {
        node?.classList?.remove?.(passClass, spanClass, failClass);
        if (node?.dataset) {
            delete node.dataset.mendRole;
            delete node.dataset.mendPair;
        }
    }
    let activePairs = 0;
    const end = offset + (nodes?.length || 0);
    pairs.forEach((pair, pairIndex) => {
        if (pair.passDisplayIndex < offset || pair.failDisplayIndex >= end) return;
        const localPass = pair.passDisplayIndex - offset;
        const localFail = pair.failDisplayIndex - offset;
        activePairs++;
        for (let i = localPass; i <= localFail; i++) {
            const row = nodes[i];
            if (!row) continue;
            const role = i === localPass ? 'pass' : (i === localFail ? 'fail' : 'span');
            row.classList?.add?.(role === 'pass' ? passClass : (role === 'fail' ? failClass : spanClass));
            if (row.dataset) {
                row.dataset.mendRole = role;
                row.dataset.mendPair = String(pairIndex);
            }
            if (role === 'pass' && !row.title) {
                row.title = `Mended earlier failure of ${pair.signature} (exit ${pair.failedExit})`;
            }
        }
    });
    listEl?.classList?.toggle?.(hasClass, activePairs > 0);
    return pairs;
}

const EXECUTION_TASK_DONE_STATUSES = new Set(['complete', 'completed', 'done', 'success', 'succeeded']);
const EXECUTION_CHILD_STATUSES = new Set([
    'active',
    'completed',
    'complete',
    'done',
    'errored',
    'idle',
    'rate_limited',
    'waiting',
    'waiting_on_user',
    'working',
]);
const EXECUTION_TASK_LIMIT = 12;

function executionStatus(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'unknown';
}

function executionChildId(child, index) {
    return String(child?.id ?? child?.sessionId ?? child?.agentId ?? `child-${index}`);
}

function executionTask(task, index) {
    if (!task || typeof task !== 'object') return null;
    const subject = String(task.subject || '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/(^|[\s"'([{=])((?:\/|[A-Za-z]:[\\/])(?:[^\s"'`<>()[\]{};,]+))/g, '$1[path]');
    if (!subject) return null;
    return {
        kind: 'task',
        type: 'task',
        id: `task:${String(task.id || index)}`,
        subject: subject.length > 120 ? `${subject.slice(0, 119).trimEnd()}…` : subject,
        status: executionStatus(task.status),
        owner: String(task.owner || task.assignee || '').trim(),
    };
}

function executionChildIsDone(child) {
    return !child?.isDeparted && EXECUTION_TASK_DONE_STATUSES.has(executionStatus(child?.status));
}

function executionChildIsUnknown(child) {
    return child?.isDeparted === true
        || !EXECUTION_CHILD_STATUSES.has(executionStatus(child?.status));
}

/**
 * Progress is exact when the backend counted the lead's helpers
 * (`crewProgress`) or a Claude task-store projection supplied it. Otherwise
 * count the children seen: one that has left (`agent.seenChildren`) stays in
 * the total, done if it was finished when last seen, else unknown. A departed
 * child is not a completed child.
 */
export function deriveChildProgress(agent, children = []) {
    const crew = agent?.crewProgress;
    if (crew?.started > 0) {
        return {
            done: crew.done,
            total: crew.started,
            failed: crew.failed,
            phase: crew.phase,
            source: 'exact',
            countedBy: crew.source,
        };
    }
    const provider = String(agent?.provider || 'claude').toLowerCase();
    const supplied = agent?.taskProgress;
    const suppliedDone = Number(supplied?.done);
    const suppliedTotal = Number(supplied?.total);
    const hasExact = provider === 'claude'
        && supplied?.source === 'exact'
        && Number.isFinite(suppliedDone)
        && Number.isFinite(suppliedTotal)
        && suppliedDone >= 0
        && suppliedTotal >= suppliedDone
        && (suppliedTotal > 0 || !Array.isArray(children) || children.length === 0);
    if (hasExact) {
        return {
            done: Math.trunc(suppliedDone),
            total: Math.trunc(suppliedTotal),
            source: 'exact',
        };
    }

    const current = Array.isArray(children) ? children : [];
    const currentIds = new Set(current.map(executionChildId));
    const seen = agent?.seenChildren || new Map();
    const disappeared = [...seen.keys()].filter(id => !currentIds.has(id));
    const finishedThenLeft = [
        ...disappeared,
        ...current.filter(child => child?.isDeparted).map(executionChildId),
    ].filter(id => seen.get(id)).length;
    const hintedTotal = provider === 'claude' && supplied?.source === 'inferred'
        ? Math.max(0, Math.trunc(Number(supplied.total) || 0))
        : 0;
    const total = Math.max(current.length, currentIds.size + disappeared.length, hintedTotal);
    const done = Math.min(total, current.filter(executionChildIsDone).length + finishedThenLeft);
    return {
        done,
        total,
        source: 'inferred',
        unknown: disappeared.length + current.filter(executionChildIsUnknown).length - finishedThenLeft,
    };
}

/** Where a `deriveChildProgress` count comes from, for its tooltip. */
export function childProgressTitle(progress) {
    if (progress.countedBy === 'workflow') return 'Exact count from the workflow run';
    if (progress.countedBy === 'hobotnica') return 'Exact count from Hobotnica';
    if (progress.source === 'exact') return 'Exact progress from the Claude task store';
    const unknown = Number(progress.unknown) || 0;
    return unknown
        ? `Counted from the child sessions seen; ${unknown} left before finishing in view and ${unknown === 1 ? 'is' : 'are'} not counted as done`
        : 'Counted from the child sessions seen';
}

function executionNodeAgent(child) {
    const id = String(child?.id ?? child?.sessionId ?? child?.agentId ?? '');
    return {
        kind: 'subagent',
        type: 'subagent',
        id,
        label: String(child?.name || child?.agentName || child?.agentId || id || 'Subagent'),
        agentType: String(child?.agentType || 'sub-agent'),
        subagentKind: child?.subagentKind || null,
        status: child?.isDeparted ? 'unknown' : executionStatus(child?.status),
        departed: child?.isDeparted === true,
        children: [],
    };
}

function executionOwnerMatches(node, owner) {
    if (!owner) return false;
    if (node.kind === 'subagent') {
        return [node.id, node.label, node.agentType, node.subagentKind]
            .filter(Boolean)
            .some(value => String(value) === owner);
    }
    return node.children.some(child => executionOwnerMatches(child, owner));
}

/**
 * Build the UI-safe hierarchy from the session fields already on Agent.
 * Claude gets subagent/workflow/task nodes; other providers intentionally
 * receive a counts-only shape.
 */
export function buildExecutionTree(agent, agents = []) {
    const provider = String(agent?.provider || 'claude').toLowerCase();
    const rootId = String(agent?.id ?? agent?.sessionId ?? '');
    // A lead's whole crew, nested children included (PV-15 `rootSessionId`).
    const children = (Array.isArray(agents) ? agents : []).filter((candidate) => (
        candidate
        && String(candidate.rootSessionId || candidate.parentSessionId || '') === rootId
        && (candidate.isSubagent === true
            || Boolean(candidate.parentSessionId)
            || (candidate.agentType && candidate.agentType !== 'main'))
    ));
    const progress = deriveChildProgress(agent, children);
    if (provider !== 'claude') {
        return {
            kind: 'counts',
            type: 'counts',
            id: rootId,
            provider,
            progress,
            children: [],
            hasChildren: children.length > 0,
        };
    }

    const workflows = new Map();
    const nodes = [];
    for (const child of children) {
        const workflowKey = child.workflowId
            || (child.agentType === 'workflow-subagent'
                ? child.workflowName || child.subagentKind || 'workflow'
                : null);
        if (!workflowKey) {
            nodes.push(executionNodeAgent(child));
            continue;
        }
        const key = String(workflowKey);
        let workflow = workflows.get(key);
        if (!workflow) {
            workflow = {
                kind: 'workflow',
                type: 'workflow',
                id: `workflow:${key}`,
                label: String(child.workflowName || child.subagentKind || child.workflowId || 'Workflow'),
                children: [],
            };
            workflows.set(key, workflow);
            nodes.push(workflow);
        }
        workflow.children.push(executionNodeAgent(child));
    }

    const taskNodes = (Array.isArray(agent?.tasks) ? agent.tasks : [])
        .slice(0, EXECUTION_TASK_LIMIT)
        .map(executionTask)
        .filter(Boolean);
    for (const task of taskNodes) {
        const owner = task.owner;
        const ownerNode = nodes.find(node => executionOwnerMatches(node, owner));
        if (ownerNode) {
            const target = ownerNode.kind === 'workflow'
                ? ownerNode.children.find(child => executionOwnerMatches(child, owner)) || ownerNode
                : ownerNode;
            target.children.push(task);
        } else {
            nodes.push(task);
        }
        delete task.owner;
    }

    return {
        kind: 'session',
        type: 'session',
        id: rootId,
        provider,
        label: String(agent?.name || agent?.agentName || rootId || 'Session'),
        progress,
        children: nodes,
        hasChildren: nodes.length > 0,
    };
}

export function toolExitChip(entry, classPrefix, style) {
    const exitCode = Number(entry?.toolExitCode);
    if (!Number.isFinite(exitCode) || exitCode === 0) return null;
    return el('span', {
        className: `${classPrefix}-item-exit`,
        text: `exit ${exitCode}`,
        title: entry?.toolStderr ? truncateText(entry.toolStderr, 200) : `Exit code ${exitCode}`,
        style,
    });
}
