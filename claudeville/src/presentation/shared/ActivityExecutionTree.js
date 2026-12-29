import { el, replaceChildren } from './DomSafe.js';
import {
    collisionsForAgent,
    formatElapsed,
    formatRelative,
    formatToolDetail,
    hashRows,
    subscribeElapsedText,
    truncateText,
    workingSetForAgent,
} from './Formatters.js';
import { toolCategory } from '../../domain/services/ToolIdentity.js';
import {
    currentToolPresentation,
    pixelIcon,
    inspectableText,
    replaceDetailRows,
    mcpJobLabel,
    messageHistorySignature,
    toolHistoryNodes,
    toolHistorySignature,
} from './AgentPresentation.js';
import { annotateMendBrackets, buildExecutionTree, childProgressTitle, toolExitChip } from './ToolHistoryView.js';
import { groupTodosByPhase } from '../../domain/services/TaskboardBoardModel.js';
import { buildCausalWaterfall, causalTimestamp } from './WorkWaterfallModel.js';
import { marginaliaGlyph, emptyState } from './ActivityPanelShared.js';

const TOOL_EXIT_STYLE = {
    color: 'var(--cv-status-errored, #e06c5b)',
    fontSize: 'var(--fs-label)',
    whiteSpace: 'nowrap',
    flexShrink: '0',
    marginLeft: 'auto',
};

const PANEL_TOOL_LIMIT = 30;
export const PANEL_TOOL_VISIBLE = 6;
const PANEL_MESSAGE_LIMIT = 12;
export const PANEL_MESSAGE_VISIBLE = 3;
const PANEL_INTER_AGENT_MESSAGE_LIMIT = 5;
const PROMPT_DETAIL_MAX_LENGTH = 200;
// 4.5 — the bench shows four tiles; the rest of the observed set stays exact
// behind one overflow row.
const WORKING_SET_TILE_LIMIT = 4;

const ROMAN_NUMERALS = Object.freeze([
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
    [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
    [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
]);

function romanNumeral(value) {
    const numerals = ROMAN_NUMERALS;
    let remaining = Math.max(1, Math.trunc(Number(value) || 1));
    let result = '';
    for (const [amount, glyph] of numerals) {
        while (remaining >= amount) {
            result += glyph;
            remaining -= amount;
        }
    }
    return result;
}

function phaseHeading(phase, index) {
    return /^[IVXLCDM]+\.\s/i.test(phase)
        ? phase
        : `${romanNumeral(index)}. ${phase}`;
}

function promptPlanTodoNode(todo) {
    const status = String(todo?.status || 'pending').replace(/[^a-z0-9_-]/g, '-');
    return el('div', {
        className: ['activity-panel__todo', `activity-panel__todo--${status}`],
    }, [
        el('span', { className: 'activity-panel__todo-status', text: String(todo.status || 'pending').replace(/_/g, ' ') }),
        el('span', { className: 'activity-panel__todo-subject', text: todo.subject }),
    ]);
}

export function initializeExecution(panel) {
    panel._executionMemberIds = new Set();
    panel._waterfallChildren = [];
    panel._messageEdgesSectionEl = null;
    panel._hasTranscriptMessages = false;
    panel._hasMessageEdges = false;
    panel._messageEdgesBodyEl = null;
    panel._executionTreeSectionEl = null;
    panel._executionTreeBodyEl = null;
    panel._causalWaterfallSectionEl = null;
    panel._causalWaterfallSummaryEl = null;
    panel._causalWaterfallBodyEl = null;
    panel._causalWaterfallRows = [];
    panel._causalWaterfallToolHistory = [];
    panel._causalWaterfallElapsedUnsubscribers = [];
    panel._promptPlanSectionEl = null;
    panel._promptPlanTitleEl = null;
    panel._promptPlanBodyEl = null;
}

export function mountExecutionSections(panel) {
    ensurePromptPlanSection(panel);
    ensureExecutionTreeSection(panel);
    ensureCausalWaterfallSection(panel);
    ensureWorkingSetSection(panel);
}

export function updateCurrentTool(panel, agent) {
    const container = panel.dom.panelCurrentTool;
    const iconEl = panel._toolEls.icon;
    const nameEl = panel._toolEls.name;
    const inputEl = panel._toolEls.input;
    const tool = currentToolPresentation(agent);

    container.closest('[data-section]')?.style.setProperty('display', tool.isIdle ? 'none' : '');
    container.classList.toggle('activity-panel__current-tool--idle', tool.isIdle);
    iconEl.replaceChildren(pixelIcon(toolCategory(agent.currentTool)));
    nameEl.textContent = tool.name;
    replaceDetailRows(inputEl, tool.detail ? [inspectableText(tool.detail, { summary: formatToolDetail(tool.detail, { max: 45 }), key: 'current-tool' })] : []);
}

function ensureExecutionTreeSection(panel) {
    if (panel._executionTreeSectionEl && panel._executionTreeBodyEl) return;
    const body = el('div', { className: 'activity-panel__execution-tree' });
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [
        el('div', { className: 'activity-panel__section-title', text: 'Execution tree' }),
        body,
    ]);
    panel._mountSection('execution-tree', section);
    panel._executionTreeSectionEl = section;
    panel._executionTreeBodyEl = body;
    panel._registerAgentSection(section);
}

export function executionTreeNode(panel, node) {
    if (!node || typeof node !== 'object') return null;
    const kind = String(node.kind || node.type || 'node')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
    if (kind === 'task') {
        return el('div', {
            className: ['activity-panel__execution-node', 'activity-panel__execution-node--task'],
        }, [
            el('span', {
                className: `activity-panel__execution-status activity-panel__execution-status--${String(node.status || 'unknown')}`,
                text: String(node.status || 'unknown').replace(/_/g, ' ').toUpperCase(),
            }),
            el('span', {
                className: 'activity-panel__execution-label',
                text: String(node.subject || node.label || 'Untitled task'),
            }),
        ]);
    }

    const children = Array.isArray(node.children)
        ? node.children.map(child => panel._executionTreeNode(child)).filter(Boolean)
        : [];
    const label = String(node.label || node.name || node.id || 'Execution node');
    const status = kind === 'subagent' ? String(node.status || 'unknown') : '';
    const heading = kind === 'workflow'
        ? `WORKFLOW · ${label}`
        : [status.replace(/_/g, ' ').toUpperCase(), mcpJobLabel(node), label].filter(Boolean).join(' · ');
    return el('div', {
        className: [
            'activity-panel__execution-node',
            `activity-panel__execution-node--${kind || 'node'}`,
        ],
    }, [
        el('div', { className: 'activity-panel__execution-heading', text: heading }),
        children.length
            ? el('div', { className: 'activity-panel__execution-children' }, children)
            : null,
    ]);
}

export function updateExecutionViews(panel, agent) {
    if (!panel._executionTreeSectionEl && !panel._causalWaterfallSectionEl) return;
    const id = String(agent.id);
    const childrenByParent = new Map();
    const indexChild = (parent, child) => {
        if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
        childrenByParent.get(parent).push(child);
    };
    panel._executionMemberIds.clear();
    for (const child of panel._getWorld()?.agents?.values?.() || []) {
        if (!child || String(child.id) === id) continue;
        const parent = String(child.parentSessionId || '');
        const root = String(child.rootSessionId || parent);
        if (parent !== id && root !== id) continue;
        // Remember membership so reparenting also invalidates the old lead.
        panel._executionMemberIds.add(child.id);
        if (parent) indexChild(parent, child);
        if (root && root !== parent) indexChild(root, child);
    }
    // The tree resolves rootSessionId in roster order. Detail polls can
    // reuse the direct children until a roster or agent event refreshes them.
    const crew = childrenByParent.get(id) || [];
    panel._waterfallChildren = crew.filter(child => String(child.parentSessionId || '') === id);
    panel._updateExecutionTree(agent, crew);
    panel._updateCausalWaterfall(agent);
}

export function updateExecutionTree(panel, agent, crew) {
    if (!panel._executionTreeSectionEl || !panel._executionTreeBodyEl || !agent) return;
    const tree = buildExecutionTree(agent, crew);

    const signature = tree.hasChildren ? JSON.stringify([tree.progress, tree.children]) : '';
    if (signature === panel._renderSignatures.executionTree) return;
    panel._renderSignatures.executionTree = signature;
    if (!tree.hasChildren) {
        panel._executionTreeSectionEl.style.display = 'none';
        if (panel._executionTreeBodyEl.childNodes.length) replaceChildren(panel._executionTreeBodyEl, []);
        return;
    }

    panel._executionTreeSectionEl.style.display = '';
    const progress = tree.progress || { done: 0, total: 0, source: 'inferred', unknown: 0 };
    const source = progress.source === 'exact' ? 'EXACT' : 'INFERRED';
    const summary = el('div', { className: 'activity-panel__execution-summary' }, [
        el('span', {
            className: 'activity-panel__execution-progress',
            text: `${Number(progress.done) || 0}/${Number(progress.total) || 0} children done${progress.failed ? ` · ${progress.failed} failed` : ''}`,
        }),
        el('span', {
            className: [
                'activity-panel__execution-provenance',
                `activity-panel__execution-provenance--${progress.source === 'exact' ? 'exact' : 'inferred'}`,
            ],
            text: source,
            title: childProgressTitle(progress),
        }),
    ]);
    const nodes = tree.kind === 'counts'
        ? []
        : tree.children.map(child => panel._executionTreeNode(child)).filter(Boolean);
    replaceChildren(panel._executionTreeBodyEl, [summary, ...nodes]);
}

function ensureCausalWaterfallSection(panel) {
    if (panel._causalWaterfallSectionEl && panel._causalWaterfallBodyEl) return;
    const summary = el('summary', {
        className: 'activity-panel__waterfall-summary',
        text: 'CAUSAL WATERFALL',
    });
    const body = el('div', { className: 'activity-panel__waterfall-body' });
    const section = el('details', {
        className: [
            'activity-panel__section',
            'activity-panel__waterfall-details',
        ],
        style: { display: 'none' },
    }, [summary, body]);
    section.open = false;
    panel._mountSection('causal-waterfall', section);
    panel._causalWaterfallSectionEl = section;
    panel._causalWaterfallSummaryEl = summary;
    panel._causalWaterfallBodyEl = body;
    panel._registerAgentSection(section);
}

export function clearCausalWaterfallSubscriptions(panel) {
    for (const unsubscribe of panel._causalWaterfallElapsedUnsubscribers) {
        unsubscribe?.();
    }
    panel._causalWaterfallElapsedUnsubscribers = [];
}

function causalWaterfallSignature(rows) {
    return JSON.stringify(rows.map(row => [
        row.id,
        row.kind,
        row.at,
        row.ongoing ? '' : row.endAt,
        row.ongoing ? '' : row.durationMs,
        row.ongoing,
        row.label,
        row.detail,
        row.toolExitCode ?? '',
        row.provenance,
        row.childId || '',
    ]));
}

function causalWaterfallDuration(row, now = Date.now()) {
    const current = causalTimestamp(now) || Date.now();
    return row?.ongoing
        ? Math.max(0, current - Number(row.at || current))
        : Math.max(0, Number(row?.durationMs) || 0);
}

function causalWaterfallRow(panel, row) {
    const provenance = row.provenance === 'exact' ? 'exact' : 'inferred';
    const durationEl = el('span', {
        className: 'activity-panel__waterfall-duration',
        text: row.durationMs === null ? '—' : formatElapsed(causalWaterfallDuration(row)),
    });
    if (row.ongoing) {
        panel._causalWaterfallElapsedUnsubscribers.push(
            subscribeElapsedText(durationEl, now => (
                formatElapsed(causalWaterfallDuration(row, now))
            )),
        );
    }
    const provenanceEl = el('span', {
        className: [
            'activity-panel__execution-provenance',
            `activity-panel__execution-provenance--${provenance}`,
        ],
        text: provenance.toUpperCase(),
        title: row.durationMs === null ? 'Duration unavailable' : row.derived
            ? 'Elapsed time inferred from adjacent session timestamps'
            : 'Timing reported by the provider',
    });
    const bar = el('span', {
        className: [
            'activity-panel__waterfall-bar',
            `activity-panel__waterfall-bar--${row.kind}`,
        ],
        style: { width: `${Math.max(row.widthPercent || 0, 1)}%` },
    });
    const track = el('span', {
        className: 'activity-panel__waterfall-track',
    }, [bar]);
    const exit = Number.isFinite(Number(row.toolExitCode))
        ? el('span', {
            className: 'activity-panel__waterfall-exit',
            text: `exit ${Number(row.toolExitCode)}`,
        })
        : null;
    const heading = el('div', {
        className: 'activity-panel__waterfall-heading',
    }, [
        el('span', {
            className: 'activity-panel__waterfall-label',
            text: row.label,
        }),
        el('span', {
            className: 'activity-panel__waterfall-detail',
            text: row.detail,
        }),
        provenanceEl,
        exit,
        durationEl,
    ]);
    return el('div', {
        className: [
            'activity-panel__waterfall-row',
            `activity-panel__waterfall-row--${row.kind}`,
        ],
        title: `${row.label} · ${formatRelative(row.at) || 'just now'}`,
    }, [heading, track]);
}

export function updateCausalWaterfall(panel, agent, now = Date.now()) {
    if (!panel._causalWaterfallSectionEl || !panel._causalWaterfallBodyEl) return;
    const session = agent && panel._heldDepartedId === agent.id ? { ...agent, isDeparted: true } : agent;
    const rows = panel._mode === 'agent' && session ? buildCausalWaterfall(session, {
        now,
        toolHistory: panel._causalWaterfallToolHistory.length
            ? panel._causalWaterfallToolHistory
            : undefined,
        children: panel._waterfallChildren,
    }) : [];
    const signature = causalWaterfallSignature(rows);
    if (signature === panel._renderSignatures.causalWaterfall) return;
    panel._renderSignatures.causalWaterfall = signature;
    panel._causalWaterfallRows = rows;
    panel._causalWaterfallSectionEl.style.display = rows.length ? '' : 'none';
    clearCausalWaterfallSubscriptions(panel);
    if (!rows.length) {
        if (panel._causalWaterfallBodyEl.childNodes.length) replaceChildren(panel._causalWaterfallBodyEl, []);
        return;
    }
    panel._causalWaterfallSummaryEl.textContent =
        `CAUSAL WATERFALL · ${rows.length} EVENT${rows.length === 1 ? '' : 'S'}`;
    replaceChildren(panel._causalWaterfallBodyEl, rows.map(row => causalWaterfallRow(panel, row)));
}

function ensurePromptPlanSection(panel) {
    if (panel._promptPlanSectionEl && panel._promptPlanBodyEl) return;
    const title = el('div', { className: 'activity-panel__section-title', text: 'Prompt & Plan' });
    const body = el('div', { className: 'activity-panel__prompt-plan' });
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [title, body]);
    panel._mountSection('prompt-plan', section);
    panel._promptPlanSectionEl = section;
    panel._promptPlanTitleEl = title;
    panel._promptPlanBodyEl = body;
    panel._registerAgentSection(section);
}

export function updatePromptPlan(panel, agent) {
    if (!panel._promptPlanSectionEl || !panel._promptPlanTitleEl || !panel._promptPlanBodyEl) return;
    const prompt = truncateText(String(agent?.lastPrompt || '').trim(), PROMPT_DETAIL_MAX_LENGTH);
    const todos = (Array.isArray(agent?.todos) ? agent.todos : [])
        .slice(0, 64)
        .flatMap((todo) => {
            const subject = String(todo?.subject || '').trim();
            if (!subject) return [];
            return [{
                subject: truncateText(subject, 120),
                status: String(todo?.status || 'pending').trim().toLowerCase(),
                phase: typeof todo?.phase === 'string' && todo.phase.trim()
                    ? truncateText(todo.phase.trim(), 80)
                    : null,
            }];
        });
    if (!prompt && !todos.length) {
        panel._promptPlanSectionEl.style.display = 'none';
        panel._promptPlanTitleEl.textContent = 'Prompt & Plan';
        panel._renderSignatures.promptPlan = '';
        replaceChildren(panel._promptPlanBodyEl, []);
        return;
    }

    const done = todos.filter(todo => todo.status === 'completed').length;
    const signature = `${prompt}|${todos.map(todo => `${todo.phase}:${todo.status}:${todo.subject}`).join('|')}`;
    panel._promptPlanSectionEl.style.display = '';
    panel._promptPlanTitleEl.textContent = todos.length
        ? `Prompt & Plan · ${done}/${todos.length}`
        : 'Prompt & Plan';
    if (signature === panel._renderSignatures.promptPlan) return;
    panel._renderSignatures.promptPlan = signature;

    const nodes = [];
    if (prompt) {
        nodes.push(el('div', { className: 'activity-panel__prompt', text: prompt }));
    }
    if (todos.length) {
        const groups = groupTodosByPhase(todos);
        const hasNamedPhase = groups.some(group => group.phase !== null);
        if (!hasNamedPhase) {
            nodes.push(el('div', { className: 'activity-panel__todo-list' }, todos.map(promptPlanTodoNode)));
        } else {
            let activeIndex = groups.findIndex(group => group.done < group.total);
            if (activeIndex < 0) activeIndex = groups.length - 1;
            let phaseNumber = 0;
            const groupNodes = groups.map((group, index) => {
                if (group.phase === null) {
                    return index === activeIndex
                        ? el('div', { className: 'activity-panel__todo-list' }, group.items.map(promptPlanTodoNode))
                        : null;
                }
                phaseNumber += 1;
                const details = el('details', {
                    className: 'activity-panel__todo-phase',
                    dataset: {
                        detailKey: JSON.stringify([agent.id, group.phase, phaseNumber, index === activeIndex]),
                        detailSignature: JSON.stringify(group.items),
                    },
                }, [
                    el('summary', {
                        className: 'activity-panel__todo-phase-summary',
                        text: `${phaseHeading(group.phase, phaseNumber)} · ${group.done}/${group.total}`,
                    }),
                    el('div', {
                        className: ['activity-panel__todo-list', 'activity-panel__todo-phase-items'],
                    }, group.items.map(promptPlanTodoNode)),
                ]);
                details.open = index === activeIndex;
                return details;
            });
            nodes.push(el('div', { className: 'activity-panel__todo-groups' }, groupNodes));
        }
    }
    replaceDetailRows(panel._promptPlanBodyEl, nodes);
}

function ensureWorkingSetSection(panel) {
    if (panel._workingSetSectionEl && panel._workingSetBodyEl) return;
    const body = el('div', { className: 'activity-panel__token-usage' });
    const section = el('div', { className: 'activity-panel__section' }, [
        el('div', { className: 'activity-panel__section-title', text: 'Working set' }),
        body,
    ]);
    panel._mountSection('working-set', section);
    panel._workingSetSectionEl = section;
    panel._workingSetBodyEl = body;
    panel._registerAgentSection(section);
}

// 4.5 — the working-set bench. At most four stepped file tiles, each with
// its operation mark, a relative path, and the full path in a native
// disclosure; every remaining observed path lives behind one `+N files`
// row. An overlap is named on the tile of the path it actually affects and
// is called an overlap, never a conflict: it is observation evidence.
export function updateWorkingSet(panel, agent) {
    if (!panel._workingSetSectionEl || !panel._workingSetBodyEl) return;
    const workingSet = workingSetForAgent(agent);
    const collisions = collisionsForAgent(agent);
    const signature = JSON.stringify([workingSet, collisions]);
    if (signature === panel._renderSignatures.workingSet) return;
    panel._renderSignatures.workingSet = signature;

    if (!workingSet.length) {
        replaceChildren(panel._workingSetBodyEl, [emptyState('no file activity recorded')]);
        return;
    }

    const overlapByPath = new Map();
    for (const collision of collisions) {
        const path = typeof collision?.path === 'string' ? collision.path : '';
        if (path && (!overlapByPath.has(path) || collision.kind === 'write-write')) overlapByPath.set(path, collision);
    }

    const entries = [];
    const byPath = new Map();
    for (const item of workingSet) {
        const path = typeof item?.path === 'string' ? item.path : '';
        if (!path) continue;
        const known = byPath.get(path);
        if (known) {
            if (item.op === 'write') known.op = 'write';
            continue;
        }
        const entry = {
            path,
            op: item.op === 'write' ? 'write' : 'read',
            overlap: overlapByPath.get(path) || null,
        };
        byPath.set(path, entry);
        entries.push(entry);
    }
    // Provider recency order, except that a path someone else is also on is
    // the reason to look at the bench at all, so those tiles come first.
    const ordered = entries
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => (Number(Boolean(b.entry.overlap)) - Number(Boolean(a.entry.overlap)))
            || (a.index - b.index))
        .map(item => item.entry);

    const nodes = ordered.slice(0, WORKING_SET_TILE_LIMIT)
        .map(entry => workingSetTile(panel, entry, agent));
    const rest = ordered.slice(WORKING_SET_TILE_LIMIT);
    if (rest.length) nodes.push(workingSetOverflow(panel, rest, agent));
    replaceDetailRows(panel._workingSetBodyEl, nodes);
}

function workingSetOverlap(panel, collision, agent) {
    const others = (Array.isArray(collision?.agents) ? collision.agents : [])
        .filter(id => String(id) !== String(agent?.id))
        .map(id => panel._getWorld()?.agents?.get?.(String(id))?.name || String(id));
    const observations = Array.isArray(collision?.observations) ? collision.observations : [];
    const writers = observations.length
        ? observations.filter(entry => entry?.op === 'write').length
        : null;
    const atMerge = collision?.kind === 'write-write-worktree';
    const parts = [atMerge ? 'meets at merge' : 'overlap'];
    if (writers === null) parts.push(`${(collision?.agents || []).length} agents`);
    else if (atMerge || collision.kind === 'write-write') parts.push(`${writers} writers`);
    else parts.push(`${writers} writer`);
    if (others.length) {
        parts.push(others.length > 2
            ? `${others.slice(0, 2).join(', ')} +${others.length - 2}`
            : others.join(', '));
    }
    return {
        text: parts.join(' · '),
        // Overlapping working sets prove a shared file, not simultaneous
        // editing. Only matching observation times inside one minute do.
        note: atMerge ? 'same file, different worktrees'
            : collision?.overlapKind === 'concurrent' ? 'both observed within 60s' : 'recent shared file',
        kind: collision?.kind === 'write-write' ? 'write-write' : 'read-write',
    };
}

function workingSetTile(panel, entry, agent) {
    const projectPath = agent?.projectPath || '';
    const overlap = entry.overlap ? workingSetOverlap(panel, entry.overlap, agent) : null;
    const head = el('div', { className: 'activity-panel__bench-head' }, [
        pixelIcon('file'),
        el('span', { className: 'activity-panel__bench-op', text: entry.op.toUpperCase() }),
        el('span', {
            className: 'activity-panel__bench-path',
            text: formatToolDetail(entry.path, { max: 34, projectPath }) || entry.path,
        }),
    ]);
    const overlapRow = overlap
        ? el('div', { className: 'activity-panel__bench-overlap' }, [
            el('span', { className: 'activity-panel__bench-overlap-mark', text: overlap.text }),
            el('span', { className: 'activity-panel__bench-overlap-note', text: overlap.note }),
        ])
        : null;
    return el('details', {
        className: `activity-panel__bench-tile cv-inspection${overlap ? ` activity-panel__bench-tile--${overlap.kind}` : ''}`,
        dataset: {
            detailKey: `bench:${entry.path}`,
            detailSignature: JSON.stringify([entry.op, overlap?.text || '', overlap?.note || '']),
        },
    }, [
        el('summary', {}, [head, overlapRow]),
        el('pre', { className: 'cv-inspection__text', text: entry.path }),
    ]);
}

function workingSetOverflow(panel, rest, agent) {
    const projectPath = agent?.projectPath || '';
    const rows = rest.map(entry => {
        const overlap = entry.overlap ? workingSetOverlap(panel, entry.overlap, agent) : null;
        return el('div', { className: 'activity-panel__tool-item', title: entry.path }, [
            el('span', { className: 'activity-panel__tool-item-name', text: entry.op.toUpperCase() }),
            el('span', {
                className: 'activity-panel__tool-item-detail',
                text: formatToolDetail(entry.path, { max: 44, projectPath }) || entry.path,
            }),
            overlap ? el('span', { className: 'activity-panel__bench-overlap-mark', text: overlap.text }) : null,
        ]);
    });
    return el('details', {
        className: 'activity-panel__bench-more cv-inspection',
        dataset: {
            detailKey: 'bench:overflow',
            detailSignature: JSON.stringify(rest.map(entry => [entry.path, entry.op, Boolean(entry.overlap)])),
        },
    }, [
        el('summary', { text: `+${rest.length} ${rest.length === 1 ? 'file' : 'files'}` }),
        el('div', { className: 'activity-panel__bench-list' }, rows),
    ]);
}

// ─── Rendering ─────────────────────────────────────

export function renderToolHistory(panel, tools) {
    const limited = (tools || []).slice(-PANEL_TOOL_LIMIT);
    const signature = toolHistorySignature(limited, {
        limit: PANEL_TOOL_LIMIT,
        detailLength: 45,
    });
    if (signature === panel._renderSignatures.toolHistory) return;
    panel._renderSignatures.toolHistory = signature;

    const container = panel.dom.panelToolHistory;
    container.closest('[data-section]')?.style.setProperty('display', limited.length ? '' : 'none');
    const nodes = toolHistoryNodes(limited, {
        limit: PANEL_TOOL_LIMIT,
        detailLength: 45,
        emptyText: 'No tool usage',
        emptyClass: 'activity-panel__empty',
        itemClass: 'activity-panel__tool-item',
        iconClass: 'activity-panel__tool-item-icon',
        nameClass: 'activity-panel__tool-item-name',
        detailClass: 'activity-panel__tool-item-detail',
        formatDetail: detail => formatToolDetail(detail, {
            max: 45,
            projectPath: panel.currentAgent?.projectPath || '',
        }),
    });
    if (limited.length) {
        // Nodes mirror `limited` in reverse order (newest first).
        const reversed = [...limited].reverse();
        nodes.forEach((node, index) => {
            const entry = reversed[index];
            const summary = node.querySelector('summary');
            const chip = toolExitChip(entry, 'activity-panel__tool', TOOL_EXIT_STYLE);
            if (chip) summary?.appendChild(chip);
        });
    }
    // W4.4 (§4.8) — no nested scrollbox: show newest N directly and fold
    // earlier calls behind one native disclosure.
    if (nodes.length <= PANEL_TOOL_VISIBLE) {
        replaceDetailRows(container, nodes);
        annotateMendBrackets(container, [...container.children], limited, {
            agentId: panel.currentAgent?.id || 'agent',
            provider: panel.currentAgent?.provider || '',
            classPrefix: 'activity-panel__tool',
        });
        return;
    }
    const visibleNodes = nodes.slice(0, PANEL_TOOL_VISIBLE);
    const earlierNodes = nodes.slice(PANEL_TOOL_VISIBLE);
    const earlierBody = el('div', { className: 'activity-panel__list-more-body' }, earlierNodes);
    const disclosure = el('details', {
        className: 'activity-panel__list-more cv-inspection',
        dataset: {
            detailKey: 'tool-history:more',
            detailSignature: `${earlierNodes.length}:${signature}`,
        },
    }, [
        el('summary', {
            className: 'activity-panel__list-more-summary',
            text: `Show ${earlierNodes.length} earlier ${earlierNodes.length === 1 ? 'call' : 'calls'}`,
        }),
        earlierBody,
    ]);
    replaceDetailRows(container, [...visibleNodes, disclosure]);
    const mountedVisible = [...container.children].slice(0, visibleNodes.length);
    annotateMendBrackets(container, mountedVisible, limited, {
        agentId: panel.currentAgent?.id || 'agent',
        provider: panel.currentAgent?.provider || '',
        classPrefix: 'activity-panel__tool',
        offset: 0,
    });
    const mountedEarlier = container.querySelector('.activity-panel__list-more-body');
    if (mountedEarlier) {
        annotateMendBrackets(mountedEarlier, [...mountedEarlier.children], limited, {
            agentId: panel.currentAgent?.id || 'agent',
            provider: panel.currentAgent?.provider || '',
            classPrefix: 'activity-panel__tool',
            offset: PANEL_TOOL_VISIBLE,
        });
    }
}

export function renderMessages(panel, messages) {
    const limited = (messages || []).slice(-PANEL_MESSAGE_LIMIT);
    const signature = messageHistorySignature(limited, { limit: PANEL_MESSAGE_LIMIT });
    if (signature === panel._renderSignatures.messages) return;
    panel._renderSignatures.messages = signature;

    const container = panel.dom.panelMessages;
    panel._hasTranscriptMessages = limited.length > 0;
    syncMessagesSectionVisibility(panel);
    if (!limited.length) {
        replaceChildren(container, [
            emptyState('No messages'),
        ]);
        return;
    }
    const reversed = [...limited].reverse();
    const nodes = reversed.map((m, index) => {
        const role = String(m.role || 'Message').toLowerCase();
        const shape = role === 'user' ? 'task-slip' : (m.truncated || m.textTruncated ? 'read-page' : 'message-scroll');
        const summaryText = `${m.role || 'Message'} excerpt · ${truncateText(m.text || '', 80)}`;
        const node = inspectableText(m.text || '', {
            summary: summaryText,
            key: String(m.id || `${m.ts || index}:${m.role || ''}`),
            truncated: m.truncated === true || m.textTruncated === true,
        });
        node.classList.add('activity-panel__msg');
        const summary = node.querySelector('summary');
        if (summary) {
            summary.replaceChildren(
                marginaliaGlyph(shape, `${m.role || 'Message'} transcript`),
                el('span', { className: 'activity-panel__msg-summary', text: summaryText }),
            );
        }
        return node;
    });
    if (nodes.length <= PANEL_MESSAGE_VISIBLE) {
        replaceDetailRows(container, nodes);
        return;
    }
    const visibleNodes = nodes.slice(0, PANEL_MESSAGE_VISIBLE);
    const earlierNodes = nodes.slice(PANEL_MESSAGE_VISIBLE);
    const disclosure = el('details', {
        className: 'activity-panel__list-more cv-inspection',
        dataset: {
            detailKey: 'messages:more',
            detailSignature: `${earlierNodes.length}:${signature}`,
        },
    }, [
        el('summary', {
            className: 'activity-panel__list-more-summary',
            text: `Show ${earlierNodes.length} earlier ${earlierNodes.length === 1 ? 'message' : 'messages'}`,
        }),
        el('div', { className: 'activity-panel__list-more-body' }, earlierNodes),
    ]);
    replaceDetailRows(container, [...visibleNodes, disclosure]);
}

export function syncMessagesSectionVisibility(panel) {
    const container = panel.dom?.panelMessages;
    const section = container?.closest?.('[data-section]');
    if (!section) return;
    const isAgent = panel._mode !== 'building';
    const showTranscript = isAgent && panel._hasTranscriptMessages === true;
    const showEdges = isAgent && Boolean(panel._messageEdgesSectionEl) && panel._hasMessageEdges === true;
    if (panel._messageEdgesSectionEl) {
        panel._messageEdgesSectionEl.style.display = showEdges ? '' : 'none';
    }
    const firstChild = section.firstElementChild || section.children?.[0] || null;
    const title = firstChild?.classList?.contains?.('activity-panel__section-title') ? firstChild : null;
    if (title) title.style.display = showTranscript ? '' : 'none';
    container.style.display = showTranscript ? '' : 'none';
    section.style.display = (showTranscript || showEdges) ? '' : 'none';
}

export function ensureMessageEdgesSection(panel) {
    if (panel._messageEdgesSectionEl && panel._messageEdgesBodyEl) return;
    const body = el('div', { className: 'activity-panel__messages' });
    const details = el('details', { className: 'activity-panel__journey-details' }, [
        el('summary', { className: 'activity-panel__journey-summary', text: 'Outgoing edges' }),
        body,
    ]);
    const section = el('div', {
        className: 'activity-panel__message-edges',
        style: { display: 'none' },
    }, [
        el('div', { className: 'activity-panel__section-title', text: 'Team Messages' }),
        details,
    ]);
    const messagesSection = panel.dom.panelMessages?.closest?.('[data-section="messages"]');
    messagesSection?.appendChild(section);
    panel._messageEdgesSectionEl = section;
    panel._messageEdgesBodyEl = body;
    panel._registerAgentSection(section);
}

export function updateMessageEdges(panel, agent) {
    if (!panel._messageEdgesSectionEl || !panel._messageEdgesBodyEl) return;
    if (panel._mode !== 'agent' || !agent) {
        panel._hasMessageEdges = false;
        syncMessagesSectionVisibility(panel);
        return;
    }
    const messages = (Array.isArray(agent.sendMessages) ? agent.sendMessages : [])
        .slice(-PANEL_INTER_AGENT_MESSAGE_LIMIT);
    if (!messages.length) {
        panel._hasMessageEdges = false;
        panel._renderSignatures.messageEdges = '';
        syncMessagesSectionVisibility(panel);
        return;
    }
    const signature = hashRows(messages, [
        row => row?.ts || 0,
        row => row?.recipient || row?.to || row?.recipientName || row?.recipient_name || row?.target || row?.targetAgentId || '',
        row => row?.summary || row?.text || row?.message || '',
    ]);
    panel._hasMessageEdges = true;
    syncMessagesSectionVisibility(panel);
    if (signature === panel._renderSignatures.messageEdges) return;
    panel._renderSignatures.messageEdges = signature;
    replaceChildren(panel._messageEdgesBodyEl, [...messages].reverse().map(message => panel._messageEdgeRow(message)));
}

export function messageEdgeRow(panel, message) {
    const target = messageTargetName(panel, message);
    const text = message?.summary || message?.text || message?.message || message?.messageType || 'message';
    return el('div', { className: ['activity-panel__msg', 'activity-panel__msg--assistant'] }, [
        el('div', { className: 'activity-panel__msg-role', text: target }),
        el('div', { text: truncateText(text, 70) }),
    ]);
}

function messageTargetName(panel, message) {
    const raw = String(
        message?.recipient
        || message?.to
        || message?.recipientName
        || message?.recipient_name
        || message?.target
        || message?.targetAgentId
        || message?.target_agent_id
        || ''
    ).trim();
    if (!raw) return 'Unknown';
    const normalized = raw.toLowerCase();
    const world = panel._getWorld();
    for (const agent of world?.agents?.values?.() || []) {
        const candidates = [
            agent.id,
            agent.agentId,
            agent.agentName,
            agent.name,
            agent.displayName,
        ].map(value => String(value || '').trim().toLowerCase()).filter(Boolean);
        if (candidates.includes(normalized)) return agent.name || raw;
    }
    return raw;
}
