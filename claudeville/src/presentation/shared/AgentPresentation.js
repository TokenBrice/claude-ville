import { i18n } from '../../config/i18n.js';
import { BUILDING_ACCENTS, BUILDING_ACCENTS_RGB, PROVIDER_HUES, STATUS_VISUALS } from '../../config/theme.js';
import { buildingForTool, placedBuildingForTool, toolCategory } from '../../domain/services/ToolIdentity.js';
import { shortToolName, toolActionLabel, toolIcon } from '../../domain/services/ToolCatalog.js';
import { isWaitingOnCrew, isWatchingOnPoll, normalizeSignalSource, TurnState } from '../../domain/services/StatusResolver.js';
import { chiefOfStaffRepoKey, formatModelLabel, getModelVisualIdentity, normalizeChiefOfStaffScope } from './ModelVisualIdentity.js';
import { repoProfile } from './RepoColor.js';
import { el } from './DomSafe.js';
import { formatToolDetail, hashRows, formatRelative, formatElapsed, formatWaitAge, normalizeStatus } from './Formatters.js';
import { bucketForAgent, isYourMove } from '../../domain/services/SignalLedger.js';
import { EVENT_SHAPES, eventShapeSvgPath, eventShapeSvgViewBox } from './EventShapes.js';

const UNKNOWN_PROJECT_KEY = '_unknown';

const UNKNOWN_PROJECT_PROFILE = Object.freeze({
    accent: '#8b8b9e',
    labelText: '#d7d7e8',
    glow: 'rgba(139, 139, 158, 0.3)',
    panel: 'rgba(28, 28, 36, 0.72)',
    panelBorder: 'rgba(139, 139, 158, 0.9)',
});
const UNKNOWN_PROJECT_SIDEBAR_PROFILE = Object.freeze({
    accent: '#8b8b9e',
    labelText: '#d7d7e8',
    glow: 'rgba(139, 139, 158, 0.3)',
    panel: 'rgba(28, 28, 36, 0.68)',
    panelBorder: 'rgba(139, 139, 158, 0.86)',
});

const PROVIDER_ICONS = Object.freeze({ antigravity: 'A', claude: 'C', codex: 'X', gemini: 'G', git: '#', grok: 'R', kimi: 'K', omp: 'M', opencode: 'O', deepseek: 'D', zai: 'Z' });
// Provider hues come from the theme.js House Palette (#1); only icons/labels
// are presentation-local.
const PROVIDER_COLORS = Object.freeze(Object.fromEntries(
    Object.entries(PROVIDER_HUES)
        .filter(([key]) => key !== 'default')
        .map(([key, hue]) => [key, hue.badge]),
));
const PROVIDER_LABELS = Object.freeze({
    antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex', gemini: 'Gemini', git: 'Git', grok: 'Grok', kimi: 'Kimi', omp: 'OMP', opencode: 'OpenCode', deepseek: 'DeepSeek', zai: 'z.AI',
});
const PROVIDER_BADGES = Object.freeze(Object.fromEntries(
    Object.keys(PROVIDER_LABELS).map(key => [key, {
        label: PROVIDER_LABELS[key],
        color: PROVIDER_HUES[key].badge,
        bg: PROVIDER_HUES[key].badgeBg,
    }]),
));

// D1 / U-P2 — agents group by repo: a linked worktree or subdirectory
// session reports its repo's main worktree as `repoRoot` (harbor wire
// contract v1), so it joins its repo's group; older servers without
// `repoRoot` fall back to the checkout path.
export function projectKeyForAgent(agent) {
    return agent?.repoRoot || agent?.projectPath || UNKNOWN_PROJECT_KEY;
}

// The worktree sub-label of an agent working in a linked worktree
// (`wt agent-a1b2c3`), or '' for a main checkout or an old server.
export function worktreeLabel(agent) {
    const worktree = agent?.worktree;
    if (!worktree || worktree.isMain !== false) return '';
    const name = String(worktree.name || '').trim();
    return name ? `wt ${name}` : '';
}

export function projectProfile(projectPath, { surface = 'dashboard' } = {}) {
    if (!projectPath || projectPath === UNKNOWN_PROJECT_KEY) {
        return surface === 'sidebar' ? UNKNOWN_PROJECT_SIDEBAR_PROFILE : UNKNOWN_PROJECT_PROFILE;
    }
    return repoProfile(projectPath);
}

export function providerPresentation(provider, identity = null) {
    const key = String(provider || 'unknown').toLowerCase();
    const badge = PROVIDER_BADGES[key] || { label: String(provider || 'Unknown'), color: '#c6c6d2', bg: 'rgba(139,139,158,0.14)' };
    return {
        key,
        icon: PROVIDER_ICONS[key] || '?',
        // 1.5 — one provider hue across badge / trim / glyph: the shared
        // `color` (sidebar + dashboard glyph) follows the provider badge hue;
        // per-model minimap colors only survive for unlisted providers.
        color: PROVIDER_COLORS[key] || identity?.minimapColor || '#8b8b9e',
        badge,
    };
}

// Why an agent is waiting, when the adapter could tell. "Waiting for you" is
// true but unhelpful; "Waiting for approval — Bash" is what makes a person act.
const WAIT_REASON_LABELS = {
    question: 'Asked you a question',
    approval: 'Waiting for approval',
    plan_review: 'Plan needs review',
};

export function waitReasonLabel(agent) {
    const label = WAIT_REASON_LABELS[agent?.waitReason];
    if (!label) return null;
    return agent.pendingTool && agent.waitReason === 'approval'
        ? `${label} — ${agent.pendingTool}`
        : label;
}

/** Why an agent needs you, in one phrase: the wait reason, else its status word. */
export function attentionReason(agent) {
    return (bucketForAgent(agent) === 'needsYou' && waitReasonLabel(agent)) || agentStatusWord(agent);
}

// UI-1 (Q4) — one word per status on every surface; a surface picks only the
// case (`NEEDS YOU` on a plate, `Needs you` on a chip, `needs you` on a
// sub-line). COMPLETED alone reads IDLE; a finished lead reads YOUR MOVE
// (`agentStatusWord`, SignalLedger's `isYourMove`). Its ✓ and stone hue stay
// the second cue. Rate-limited is LIMIT everywhere.
export const STATUS_WORDS = Object.freeze({
    working: 'Working',
    waiting: 'Waiting',
    idle: 'Idle',
    completed: 'Idle',
    waiting_on_user: 'Needs you',
    errored: 'Error',
    rate_limited: 'Limit',
});

const YOUR_MOVE_WORD = 'Your move';

// The status whose word names each SignalLedger bucket (`bucketForStatus`).
const BUCKET_STATUS = Object.freeze({
    needsYou: 'waiting_on_user',
    errors: 'errored',
    quota: 'rate_limited',
    working: 'working',
    watchlist: 'waiting',
    quiet: 'idle',
});

// UI-13 — a departed villager, during the grace before its row leaves.
export const DEPARTED_WORD = 'Left the village';

const WORD_FORMS = Object.freeze({
    upper: word => word.toUpperCase(),
    lower: word => word.toLowerCase(),
    title: word => word,
});

export function statusWord(status, form = 'title') {
    const normalized = normalizeStatus(status);
    const word = STATUS_WORDS[normalized] || normalized.charAt(0).toUpperCase() + normalized.slice(1);
    return (WORD_FORMS[form] || WORD_FORMS.title)(word);
}

/** The word for an agent, which knows whose turn it is; a bare status does not. */
export function agentStatusWord(agent, form = 'title') {
    return isYourMove(agent) ? bucketWord('yourMove', form) : statusWord(agent?.status, form);
}

export function bucketWord(bucket, form = 'title') {
    if (bucket === 'yourMove') return (WORD_FORMS[form] || WORD_FORMS.title)(YOUR_MOVE_WORD);
    return statusWord(BUCKET_STATUS[bucket] || bucket, form);
}

// UI-5 (= SM-8) — a working or tool-pending agent whose session has gone
// quiet. The rungs are the hourglass ladder's (2 / 5 / 15 min), and the mark
// is an elapsed word in ink, never an alarm hue: a long build is still work.
const SILENT_TIER_MS = Object.freeze([2 * 60_000, 5 * 60_000, 15 * 60_000]);
const AGED_QUIET_MS = 15 * 60_000;

export function silentSignal(agent, now = Date.now()) {
    if (!agent || agent.isDeparted || normalizeStatus(agent.status) !== 'working') return null;
    const last = Number(agent.lastSessionActivity);
    if (!Number.isFinite(last) || last <= 0) return null;
    const ms = Math.max(0, now - last);
    const tier = SILENT_TIER_MS.filter(threshold => ms >= threshold).length;
    return tier ? { tier, ms, text: `silent ${formatWaitAge(ms)}` } : null;
}

// Only a quiet row (idle, completed, unknown) dims with age: a working agent
// gone silent is raised by its silent mark, and a lead awaiting your prompt
// matters more the longer it waits.
export function isAgedQuietRow(agent) {
    const ageMs = Number(agent?.activityAgeMs);
    return bucketForAgent(agent) === 'quiet' && Number.isFinite(ageMs) && ageMs > AGED_QUIET_MS;
}

export function statusPresentation(status) {
    const normalized = normalizeStatus(status);
    return {
        status: normalized,
        label: statusWord(normalized),
        color: STATUS_VISUALS[normalized]?.color || '#8b8b9e',
    };
}

// A Chief of Staff's rank as each surface prints it: the pixel badge on a row
// or card, the short tag on a hover line, the full title in the inspector.
const CHIEF_OF_STAFF_WORDS = Object.freeze({
    project: Object.freeze({ scope: 'project', badge: 'PROJECT CoS', tag: 'Project CoS', title: 'Project Chief of Staff' }),
    global: Object.freeze({ scope: 'global', badge: 'GLOBAL CoS', tag: 'Global CoS', title: 'Global Chief of Staff' }),
});

/** The rank words for a Chief of Staff agent, or null for every other villager. */
export function chiefOfStaffPresentation(agent) {
    return CHIEF_OF_STAFF_WORDS[normalizeChiefOfStaffScope(agent?.chiefOfStaffScope)] || null;
}

export function modelPresentation(agent) {
    const identity = getModelVisualIdentity(agent?.model, agent?.effort, agent?.provider, null, agent);
    return {
        identity,
        label: agent?.model ? formatModelLabel(agent.model, agent.effort, agent.provider) : '',
        color: identity.accent?.[0] || '',
        title: identity.label || agent?.model || '',
    };
}

export function mcpJobLabel(agent) {
    return agent?.subagentKind === 'mcp' ? 'MCP job' : '';
}

/** How far a lead's helpers are, as its backend counted them: `57/71 done · 2 failed`; '' without a count. */
export function crewProgressText(progress) {
    if (!progress || !(progress.started > 0)) return '';
    return `${progress.done}/${progress.started} done${progress.failed ? ` · ${progress.failed} failed` : ''}`;
}

export function currentToolPresentation(agent, translator = i18n) {
    const statusInfo = statusPresentation(agent?.status);
    const working = statusInfo.status === 'working';
    if (working && isWaitingOnCrew(agent)) {
        const count = Number(agent.backgroundPending?.count);
        return {
            isIdle: agent.turnState === TurnState.AWAITING_INPUT,
            icon: '\u23F3',
            name: 'Waiting on crew',
            detail: count > 0 ? `${count} background ${count === 1 ? 'task' : 'tasks'}` : '',
        };
    }
    if (working && isWatchingOnPoll(agent)) {
        return {
            isIdle: false,
            icon: toolIcon('Monitor'),
            name: toolActionLabel('Monitor'),
            detail: agent.script?.description || '',
        };
    }
    if (agent?.script && (working || agent.script.tool !== 'Poll')) {
        return {
            isIdle: false,
            icon: toolIcon(agent.script.tool),
            name: toolActionLabel(agent.script.tool, { translator }),
            detail: agent.script.description || '',
        };
    }
    if (agent?.currentTool && (working || agent.currentTool !== 'Poll')) {
        return {
            isIdle: false,
            icon: toolIcon(agent.currentTool),
            name: agent.currentTool,
            detail: agent.currentToolInput || '',
        };
    }
    // Tool-less fallback: terminal statuses read as their word (a completed
    // agent that is not your move reads "Idle", told apart by the glyph); only genuinely
    // in-flight tool-less statuses read as waiting.
    const readsAsSelf = statusInfo.status === 'idle' || statusInfo.status === 'completed';
    return {
        isIdle: true,
        icon: statusInfo.status === 'idle' ? '\u{1F4A4}' : (statusInfo.status === 'completed' ? '✓' : '\u23F3'),
        name: readsAsSelf
            ? agentStatusWord(agent)
            : `${translator?.t?.('statusWaiting') || 'Waiting'}...`,
        detail: '',
    };
}

// #30 — Dashboard cards carry their World building identity.
// Each building's emblem glyph + accent so a card visually echoes the village
// district its agent works in (Archive = cool blue, Forge = ember, ...).
const BUILDING_EMBLEMS = Object.freeze({
    command: '⚑',     // pennant — orchestration
    taskboard: '\u{1F4CB}', // clipboard — planning
    archive: '\u{1F4D6}',  // open book — reading
    mine: '⛏',        // pick — extraction
    forge: '\u{1F528}',    // hammer — editing
    harbor: '⚓',      // anchor — git flow
    watchtower: '\u{1F3F0}', // tower — watch
    portal: '\u{1F310}',   // globe — preview
});

// Derive an agent's World building from its live tool (via RitualConductor's
// tool->building map in ToolIdentity), falling back to the most recent tool
// in history. Returns null when no district can be inferred.
export function buildingClassForAgent(agent) {
    if (!agent) return null;
    if (agent.currentTool) {
        const fromCurrent = buildingForTool(agent.currentTool, agent.currentToolInput, agent);
        if (fromCurrent && BUILDING_EMBLEMS[fromCurrent]) return fromCurrent;
    }
    if (agent.script) {
        const fromLast = placedBuildingForTool(agent.lastTool, agent.lastToolInput);
        if (fromLast && BUILDING_EMBLEMS[fromLast]) return fromLast;
    }
    const history = agent.toolHistory;
    if (Array.isArray(history)) {
        for (let i = history.length - 1; i >= 0; i--) {
            const entry = history[i];
            const building = buildingForTool(entry?.tool, entry?.detail ?? entry?.input);
            if (building && BUILDING_EMBLEMS[building]) return building;
        }
    }
    return null;
}

export function buildingPresentation(building) {
    if (!building || !BUILDING_EMBLEMS[building]) return null;
    return {
        building,
        emblem: BUILDING_EMBLEMS[building],
        accent: BUILDING_ACCENTS[building] || '#8b8b9e',
        accentRgb: BUILDING_ACCENTS_RGB[building] || '139, 139, 158',
    };
}

export function agentPortraitSignature(agent, { trimAccent = '', expression = '' } = {}) {
    return [
        agent?.id,
        agent?.name,
        agent?.agentName,
        agent?.model,
        agent?.effort,
        agent?.provider,
        agent?.teamName,
        normalizeChiefOfStaffScope(agent?.chiefOfStaffScope),
        chiefOfStaffRepoKey(agent) || '',
        trimAccent,
        expression,
    ]
        .map(value => value ?? '')
        .join('\u0001');
}

export function toolHistorySignature(tools, { limit, detailLength } = {}) {
    const list = Array.isArray(tools) ? tools : [];
    const limited = Number.isFinite(limit) && limit > 0 ? list.slice(-limit) : list;
    return `${limited.length}|${hashRows(limited, [
        row => row?.ts || 0,
        row => row?.tool || '',
        row => row?.detail || '',
        row => (row?.toolExitCode ?? row?.exitCode ?? ''),
        row => row?.exitCodeSource || '',
        row => row?.location ?? '',
        row => (row?.truncated === true || row?.detailTruncated === true ? '1' : '0'),
    ])}`;
}

export function messageHistorySignature(messages, { limit } = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const limited = Number.isFinite(limit) && limit > 0 ? list.slice(-limit) : list;
    return `${limited.length}|${hashRows(limited, [
        row => row?.ts || 0,
        row => row?.role || '',
        row => row?.text || '',
        row => (row?.truncated === true || row?.textTruncated === true ? '1' : '0'),
    ])}`;
}

const PIXEL_ICON_SHAPES = Object.freeze({
    read: 'read-page', search: 'search-lens', write: 'edit-strike',
    exec: 'shell-slate', task: 'task-slip', other: 'tool-unknown',
    // 4.5 — the working-set bench tile silhouette (one generic sheet, never a
    // language logo).
    file: 'file-tile',
});

export function pixelIcon(kind = 'other') {
    const shape = PIXEL_ICON_SHAPES[kind] || (EVENT_SHAPES[`district-${kind}`] ? `district-${kind}` : 'tool-unknown');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', eventShapeSvgViewBox(shape));
    svg.setAttribute('class', 'cv-pixel-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('d', eventShapeSvgPath(shape) || eventShapeSvgPath('tool-unknown'));
    svg.appendChild(path);
    return svg;
}

export function inspectableText(text, { summary = 'Inspect available text', key = '', truncated = false } = {}) {
    const value = String(text ?? '');
    const node = el('details', {
        className: 'cv-inspection',
        dataset: { detailKey: key, detailSignature: JSON.stringify([summary, value, truncated]) },
    }, [
        el('summary', { text: summary }),
        el('pre', { className: 'cv-inspection__text', text: value }),
        truncated ? el('div', { className: 'cv-inspection__note', text: 'The provider supplied a truncated excerpt.' }) : null,
    ]);
    return node;
}

// Reuse unchanged disclosures so polling preserves expansion, focus and selected text.
export function replaceDetailRows(container, nodes) {
    // Index nested rows too. An item can cross the "earlier" boundary on
    // any poll without changing its own identity.
    const previous = new Map();
    for (const node of container.querySelectorAll?.('[data-detail-key]') || container.children) {
        if (node.dataset?.detailKey) previous.set(node.dataset.detailKey, node);
    }
    const active = document.activeElement;
    const focused = container.contains(active) ? active?.closest?.('[data-detail-key]') : null;
    let restore = null;
    const reconcile = node => {
        const key = node.dataset?.detailKey;
        const old = previous.get(key);
        if (old) {
            previous.delete(key);
            if (old.dataset.detailSignature === node.dataset.detailSignature) return old;
            node.open = old.open;
            if (old === focused) restore = node.querySelector('summary');
        }
        if (!previous.size) return node;
        for (const child of [...(node.children || [])]) {
            const retained = reconcile(child);
            if (retained !== child) {
                node.insertBefore(retained, child);
                child.remove();
            }
        }
        return node;
    };
    const desired = nodes.map(reconcile);
    const keep = new Set(desired);
    for (const child of [...container.children]) if (!keep.has(child)) child.remove();
    desired.forEach((node, index) => {
        if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    });
    const target = restore || active;
    if (!target || !container.contains(target)) return;
    for (let parent = target.parentElement; parent && parent !== container; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS' && parent !== target.parentElement) parent.open = true;
    }
    if (document.activeElement !== target) target.focus?.({ preventScroll: true });
}

export function detailFreshnessLabel(agent, cacheState, now = Date.now()) {
    const server = cacheState?.value?.freshness || agent?.freshness;
    const stale = server?.state === 'stale'
        || Boolean(cacheState?.stampMoved)
        || cacheState?.matchesSnapshot === false
        || (cacheState?.hasEntry && !cacheState.isFresh);
    if (!stale) return '';
    const observedAt = Number(server?.observedAt) || Number(cacheState?.entry?.at);
    const age = observedAt ? Math.max(0, now - observedAt) : Number(server?.ageMs ?? cacheState?.age);
    return Number.isFinite(age) ? `Cached · updated ${formatElapsed(age)} ago` : 'Cached · update unavailable';
}

export function signalProvenance(agent) {
    const source = normalizeSignalSource(agent?.signalSource) || 'transcript';
    const certainty = agent?.signalCertainty || (source === 'transcript' ? 'inferred' : 'observed');
    return `${source.toUpperCase()} · ${certainty}${agent?.signalStale ? ' · stale' : ''}`;
}

export function toolHistoryNodes(tools, options = {}) {
    const {
        limit,
        detailLength = 60,
        emptyText = 'No tool usage',
        emptyClass = '',
        emptyStyle = null,
        itemClass,
        iconClass,
        nameClass,
        detailClass,
        formatDetail = null,
        // 4.4 — opt-in relative-timestamp span per row (dashboard only);
        // callers that omit timeClass render exactly as before.
        timeClass = '',
        includeCategoryClasses = false,
    } = options;
    const limited = (tools || []).slice(-(limit || tools?.length || 0));
    if (!limited.length) {
        return [
            el('div', {
                className: emptyClass,
                text: emptyText,
                style: emptyStyle || undefined,
            }),
        ];
    }
    return [...limited].reverse().map((entry, index) => {
        const cat = includeCategoryClasses ? toolCategory(entry.tool) : '';
        const categoryClass = cat ? `tool-cat--${cat}` : '';
        const rawDetail = entry.detail == null ? '' : String(entry.detail);
        const formattedDetail = typeof formatDetail === 'function'
            ? formatDetail(rawDetail, entry)
            : formatToolDetail(rawDetail, { max: detailLength });
        const children = [
            el('span', {
                className: [iconClass, categoryClass],
            }, [pixelIcon(toolCategory(entry.tool))]),
            el('span', {
                className: [nameClass, categoryClass],
                text: shortToolName(entry.tool),
            }),
            el('span', {
                className: detailClass,
                text: formattedDetail,
                title: rawDetail,
            }),
        ];
        if (timeClass) {
            children.push(el('span', {
                className: timeClass,
                text: formatRelative(Number(entry.ts) || 0),
            }));
        }
        const key = String(entry.id || `${entry.ts || index}:${entry.tool || ''}`);
        const node = inspectableText(rawDetail, { key, truncated: entry.truncated === true || entry.detailTruncated === true });
        node.classList.add(itemClass);
        node.dataset.detailSignature = JSON.stringify(entry);
        node.querySelector('summary').replaceChildren(...children);
        return node;
    });
}
