// Presentation metadata and humanized labels for coding-CLI tools.
// Pure classification rules stay in ToolIdentity.js (zero i18n dependency).

import { i18n } from '../../config/i18n.js';
import { isWaitingOnCrew } from './StatusResolver.js';
import {
    MULTI_TOOL_NAMES,
    canonicalToolName,
    classifyTool,
    compactToolLabel,
    isScriptWrapperTool,
} from './ToolIdentity.js';

export { compactToolLabel };

const SCRIPT_WRAPPER_VERB = 'run a script';

const TOOL_PRESENTATION = Object.freeze({
    Read: { icon: '📖', actionLabel: 'Reading' },
    Grep: { icon: '🔍', actionLabel: 'Searching' },
    Glob: { icon: '📁', actionLabel: 'Finding' },
    LS: { icon: '📁', actionLabel: 'Listing' },

    WebSearch: { icon: '🌐', actionLabel: 'Researching' },
    WebFetch: { icon: '🌐', actionLabel: 'Fetching' },

    Edit: { icon: '✏️', actionLabel: 'Editing' },
    MultiEdit: { actionLabel: 'Editing' },
    Write: { icon: '📝', actionLabel: 'Writing' },
    apply_patch: { actionLabel: 'Patching' },
    'functions.apply_patch': { actionLabel: 'Patching' },
    NotebookEdit: { icon: '📓', actionLabel: 'Editing notebook' },

    Bash: { icon: '⚡', actionLabel: 'Running' },

    Task: { icon: '📋', actionLabel: 'Delegating' },
    Agent: { icon: '📋', actionLabel: 'Delegating' },
    Monitor: { icon: '🔭', actionLabel: 'Watching' },
    sleep: { icon: '🔭', actionLabel: 'Watching' },
    ScheduleWakeup: { icon: '🔭', actionLabel: 'Watching' },
    TeamCreate: { icon: '👥', actionLabel: 'Forming team' },
    SendMessage: { icon: '💬', actionLabel: 'Messaging' },
    send_message: { icon: '💬', actionLabel: 'Messaging' },
    list_agents: { icon: '👥', actionLabel: 'Coordinating' },
    invoke_subagent: { icon: '📋', actionLabel: 'Delegating' },
    define_subagent: { icon: '📋', actionLabel: 'Configuring agent' },
    manage_subagents: { icon: '👥', actionLabel: 'Coordinating' },
    swarm: { icon: '👥', actionLabel: 'Coordinating' },
    post_message: { icon: '💬', actionLabel: 'Messaging' },
    read_board: { icon: '📋', actionLabel: 'Checking board' },
    swarm_wait: { icon: '🔭', actionLabel: 'Watching' },
    run_workflow: { icon: '📋', actionLabel: 'Orchestrating' },
    manage_task: { icon: '🔭', actionLabel: 'Checking tasks' },

    TaskCreate: { icon: '📋', actionLabel: 'Planning' },
    TaskUpdate: { icon: '📋' },
    TaskList: { icon: '📋', actionLabel: 'Reviewing tasks' },
    TodoWrite: { icon: '📋' },
    EnterPlanMode: { icon: '📐' },
    ExitPlanMode: { icon: '📐' },
    update_plan: { icon: '📋' },

    AskUserQuestion: { icon: '❓' },

    ask: { actionLabel: 'Asking' },
    yield: { actionLabel: 'Reporting' },
    browser: { actionLabel: 'Previewing' },
    github: { actionLabel: 'Managing GitHub' },
    debug: { actionLabel: 'Debugging' },
});

function toolPresentation(tool) {
    return TOOL_PRESENTATION[canonicalToolName(tool)] || null;
}

export function toolIcon(tool) {
    if (!tool) return '❓';
    const name = String(tool);
    if (name.startsWith('mcp__playwright__')) return '🎭';
    if (name.startsWith('mcp__')) return '🔌';
    return toolPresentation(name)?.icon || '🔧';
}

export function shortToolName(name) {
    if (!name) return '';
    return String(name).replace('mcp__playwright__', 'pw:').replace('mcp__', '');
}

export function toolActionLabel(tool, options) {
    const name = String(tool || '');
    if (MULTI_TOOL_NAMES.has(name)) {
        const count = Number(options?.count);
        return count >= 2 ? `Coordinating ×${count}` : 'Coordinating';
    }
    if (isScriptWrapperTool(name)) return options?.translator?.t?.('toolRunningScript') || i18n.t('toolRunningScript');
    return toolPresentation(name)?.actionLabel || name || '';
}

// One humanised verb per canonical classifier reason, for world chits and
// ledgers: short, lower-case, never a raw tool id. Unknown reasons fall back
// to the tool's last name segment with camelCase and underscores opened up.
const TOOL_VERBS = Object.freeze({
    'message-agent': 'message',
    'send-agent-input': 'reply',
    'spawn-agent': 'spawn agent',
    'define-agent': 'define agent',
    'read-board': 'read board',
    'wait-agent': 'wait on agent',
    'close-agent': 'close agent',
    'resume-agent': 'resume agent',
    'list-agents': 'list agents',
    'delegate-task': 'delegate',
    'form-team': 'form team',
    'coordinate-team': 'coordinate',
    'agent-orchestration': 'coordinate',
    'ask-decision': 'ask',
    'debug-session': 'debug',
    'edit-file': 'edit',
    'write-file': 'write',
    'patch-file': 'patch',
    'modify-files': 'edit',
    'edit-notebook': 'edit notebook',
    'edit-docs': 'edit docs',
    'generate-asset': 'generate',
    'read-local': 'read',
    'read-docs': 'read',
    'search-local': 'search',
    'find-local': 'find',
    'list-local': 'list',
    'inspect-code': 'inspect',
    'inspect-validation': 'check',
    'web-search': 'search web',
    'web-fetch': 'fetch',
    'web-tool': 'browse',
    'external-research': 'research',
    'browser-preview': 'preview',
    'portal-active': 'browse',
    'portal-preview': 'preview',
    'plan-task': 'plan',
    'update-task': 'update tasks',
    'review-tasks': 'review tasks',
    'plan-work': 'plan',
    'report-work': 'report',
    'plan-mode-enter': 'plan',
    'plan-mode-exit': 'plan',
    verify: 'verify',
    'watch-condition': 'watch',
    'watch-ci': 'watch checks',
    'run-shell': 'run',
    'git-flow': 'git',
    'github-flow': 'github',
});

// Live sessions distinguish a crew wait or a watch from a plain Poll.
// Historical callers without session evidence get the wrapper's script verb.
export function toolVerbLabel(tool, input = '', session = null) {
    const name = String(tool || '').trim();
    if (!name) return '';
    if (name === session?.pendingTool && isWaitingOnCrew(session)) return 'wait on crew';
    const reason = classifyTool(name, input, session)?.reason;
    if (reason && TOOL_VERBS[reason]) return TOOL_VERBS[reason];
    if (isScriptWrapperTool(name)) return SCRIPT_WRAPPER_VERB;
    const segment = name.split(/[.:/]/).filter(Boolean).at(-1) || name;
    return segment
        .replace(/^mcp__\w+?__/, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .toLowerCase();
}
