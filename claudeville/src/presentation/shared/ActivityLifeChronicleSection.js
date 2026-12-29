import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { AgentBiography } from '../../domain/value-objects/AgentBiography.js';
import { dialogueShape, dialogueSourceLabel } from '../../config/dialogue.js';
import { el, replaceChildren } from './DomSafe.js';
import { formatRelative, formatTokens, hashRows } from './Formatters.js';
import { buildBookOfLivesViewModel } from './BookOfLivesModel.js';
import { narrativeFeedEntries } from './NarrativeFeed.js';
import { marginaliaGlyph, emptyState } from './ActivityPanelShared.js';

const PANEL_RELATIONSHIP_LIMIT = 4;
const DIRECTOR_FEED_LIMIT = 12;
export const PANEL_DIRECTOR_FEED_VISIBLE = 5;
const NARRATION_ENTRY_LIMIT = 20;
export const PANEL_NARRATION_VISIBLE = 4;
const NARRATION_RETENTION_MS = 5 * 60_000;

function narrationMarginaliaShape(entry) {
    if (entry?.kind === 'plan') return 'task-slip';
    return dialogueShape(entry?.kind) === 'chip' ? 'read-page' : 'message-scroll';
}

function sceneMarginaliaShape(kind) {
    return ({
        handoff: 'child-return',
        parade: 'release-crown',
        incident: 'incident-bracket',
        arrival: 'check',
        departure: 'stale-seal',
    })[kind] || 'read-page';
}

function chapterMarginaliaShape(kind) {
    return ({
        commit: 'anchor',
        push: 'anchor',
        errored: 'incident-bracket',
        waiting: 'needs-you',
        rate_limited: 'limit-gate',
        resolved: 'check',
        completed: 'check',
    })[kind] || 'read-page';
}

const RELATIONSHIP_WARMTH_LABELS = Object.freeze({
    'hearth-warm': 'Hearth-warm',
    warm: 'Warm trail',
    cooling: 'Cooling trail',
    faint: 'Faint trail',
});

export function relationshipLoreLine(bond, now = Date.now()) {
    const commits = Number(bond?.sharedCommits) || 0;
    const commitLore = commits === 1 ? '1 shared commit' : `${commits} shared commits`;
    const showsWarmth = bond?.tier !== 'strangers';
    const warmthLore = showsWarmth
        ? RELATIONSHIP_WARMTH_LABELS[bond?.warmth] || 'Faint trail'
        : '';
    const ago = formatRelative(Number(bond?.lastInteractionAt), now);
    return [warmthLore, commitLore, ago ? `crossed paths ${ago}` : 'no meeting recorded']
        .filter(Boolean)
        .join(' · ');
}

export function initializeLife(panel) {
    panel._narrationAgentId = null;
    panel._narrationEntries = [];
    panel._chronicleSectionEl = null;
    panel._chronicleBodyEl = null;
    panel._chronicleFetchSeq = 0;
    panel._currentBiographyIdentityKey = null;
    panel._directorFeedSectionEl = null;
    panel._narrationSectionEl = null;
    panel._narrationBodyEl = null;
    panel._directorFeedBodyEl = null;
    panel._directorFeed = [];
    panel._directorFeedIds = new Set();
    panel._relationshipsSectionEl = null;
    panel._relationshipsBodyEl = null;
}

export function bindLifeEvents(panel) {
    panel._onBiographyUpdated = ({ identityKey, biography } = {}) => {
        if (panel._mode !== 'agent' || !panel.currentAgent) return;
        if (identityKey !== panel._biographyIdentityKey(panel.currentAgent)) return;
        renderChronicleBody(panel, biography);
    };
    panel._onAffinityChanged = ({ affinity } = {}) => {
        if (panel._mode !== 'agent' || !panel.currentAgent) return;
        const identityKey = panel._biographyIdentityKey(panel.currentAgent);
        if (!affinity || affinity.involves?.(identityKey)) panel._renderRelationships(panel.currentAgent);
    };
    panel._onAffinityReady = ({ service } = {}) => {
        if (panel._mode !== 'agent' || !panel.currentAgent) return;
        if (service && service !== getAffinityService(panel)) return;
        panel._renderRelationships(panel.currentAgent);
    };
    panel._listeners.add(eventBus.on(EVENTS.BIOGRAPHY_UPDATED, panel._onBiographyUpdated));
    panel._listeners.add(eventBus.on(EVENTS.AFFINITY_CHANGED, panel._onAffinityChanged));
    panel._listeners.add(eventBus.on(EVENTS.AFFINITY_READY, panel._onAffinityReady));
}

export function mountLifeChronicle(panel) {
    ensureChronicleSection(panel);
    ensureDirectorFeedSection(panel);
    ensureRelationshipsSection(panel);
}

export function ensureNarrationSection(panel) {
    if (panel._narrationSectionEl && panel._narrationBodyEl) return;
    const body = el('div', { className: 'activity-panel__narration-list' });
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [
        el('div', { className: 'activity-panel__section-title', text: 'Narration' }),
        body,
    ]);
    panel._mountSection('narration', section);
    panel._narrationSectionEl = section;
    panel._narrationBodyEl = body;
    panel._registerAgentSection(section);
}

export function resetNarration(panel, agentId = null) {
    panel._narrationAgentId = agentId;
    panel._narrationEntries = [];
    if (panel._renderSignatures) panel._renderSignatures.narration = '';
}

function narrationEntryKey(entry) {
    const actionId = entry?.actionId === null || entry?.actionId === undefined
        ? ''
        : String(entry.actionId).trim();
    if (actionId) return `action:${actionId}`;
    return `fallback:${String(entry?.source || '')}|${String(entry?.text || '')}|${Number(entry?.observedAt)}`;
}

function pruneNarrationEntries(panel, now = Date.now()) {
    const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    panel._narrationEntries = (panel._narrationEntries || [])
        .filter((entry) => {
            const observedAt = Number(entry?.observedAt);
            return Number.isFinite(observedAt) && current - observedAt <= NARRATION_RETENTION_MS;
        })
        .sort((a, b) => Number(b.observedAt) - Number(a.observedAt))
        .slice(0, NARRATION_ENTRY_LIMIT);
}

export function ingestNarration(panel, agent, now = Date.now()) {
    const agentId = agent?.id ?? null;
    if (agentId === null) return;
    if (agentId !== panel._narrationAgentId) panel._resetNarration(agentId);
    pruneNarrationEntries(panel, now);

    const dialogue = agent?.dialogue;
    if (!dialogue || typeof dialogue !== 'object') return;
    const text = typeof dialogue.text === 'string' ? dialogue.text : '';
    if (!text.trim()) return;
    const observedAt = Number(dialogue.observedAt);
    if (!Number.isFinite(observedAt)) return;

    const actionId = dialogue.actionId === null || dialogue.actionId === undefined
        ? ''
        : String(dialogue.actionId).trim();
    const entry = {
        text,
        full: typeof dialogue.full === 'string' && dialogue.full ? dialogue.full : null,
        kind: dialogue.kind || 'assistant',
        source: String(dialogue.source || ''),
        fidelity: dialogue.fidelity || null,
        redacted: dialogue.redacted === true,
        observedAt,
        actionId: actionId || null,
    };
    const key = narrationEntryKey(entry);
    if (panel._narrationEntries.some(existing => narrationEntryKey(existing) === key)) return;
    panel._narrationEntries.push(entry);
    pruneNarrationEntries(panel, now);
}

export function renderNarration(panel, agent, now = Date.now()) {
    if (!panel._narrationSectionEl || !panel._narrationBodyEl) return;
    if (panel._mode !== 'agent' || !agent) {
        panel._narrationSectionEl.style.display = 'none';
        panel._renderSignatures.narration = '';
        return;
    }

    pruneNarrationEntries(panel, now);
    const ordered = [...panel._narrationEntries];
    if (!ordered.length) {
        panel._narrationSectionEl.style.display = 'none';
        panel._renderSignatures.narration = '';
        replaceChildren(panel._narrationBodyEl, []);
        return;
    }
    const signature = hashRows(ordered, [
        entry => entry.actionId || '',
        entry => entry.text || '',
        entry => entry.full || '',
        entry => entry.kind || '',
        entry => entry.source || '',
        entry => entry.fidelity || '',
        entry => entry.redacted,
        entry => entry.observedAt,
        entry => formatRelative(entry.observedAt, now) || '',
    ]);
    panel._narrationSectionEl.style.display = '';
    if (signature === panel._renderSignatures.narration) return;
    panel._renderSignatures.narration = signature;
    const rows = ordered.map(entry => narrationRow(entry, now));
    if (rows.length <= PANEL_NARRATION_VISIBLE) {
        replaceChildren(panel._narrationBodyEl, rows);
        return;
    }
    const wasOpen = panel._narrationBodyEl.querySelector('.activity-panel__list-more')?.open || false;
    const visibleRows = rows.slice(0, PANEL_NARRATION_VISIBLE);
    const earlierRows = rows.slice(PANEL_NARRATION_VISIBLE);
    const disclosure = el('details', {
        className: 'activity-panel__list-more cv-inspection',
    }, [
        el('summary', {
            className: 'activity-panel__list-more-summary',
            text: `Show ${earlierRows.length} earlier ${earlierRows.length === 1 ? 'entry' : 'entries'}`,
        }),
        el('div', { className: 'activity-panel__list-more-body' }, earlierRows),
    ]);
    disclosure.open = wasOpen;
    replaceChildren(panel._narrationBodyEl, [...visibleRows, disclosure]);
}

function narrationRow(entry, now = Date.now()) {
    const shape = dialogueShape(entry.kind);
    const text = entry.full || entry.text;
    const flags = [];
    if (entry.fidelity === 'excerpt') {
        flags.push(el('span', {
            className: 'activity-panel__narration-flag',
            text: 'excerpt',
        }));
    }
    if (entry.redacted) {
        flags.push(el('span', {
            className: 'activity-panel__narration-flag',
            text: 'redacted',
        }));
    }
    const provenanceLabel = dialogueSourceLabel(entry);
    const footer = [
        el('span', {
            className: 'activity-panel__narration-provenance',
            text: provenanceLabel,
        }),
        ...flags,
        el('span', {
            className: 'activity-panel__narration-time',
            text: formatRelative(Number(entry.observedAt), now) || 'just now',
        }),
    ];
    return el('div', {
        className: [
            'activity-panel__narration-row',
            `activity-panel__narration-row--${shape}`,
        ],
    }, [
        marginaliaGlyph(narrationMarginaliaShape(entry), provenanceLabel),
        el('div', { className: 'activity-panel__narration-content' }, [
            el('div', { className: 'activity-panel__narration-text', text }),
            el('div', { className: 'activity-panel__narration-footer' }, footer),
        ]),
    ]);
}

function ensureChronicleSection(panel) {
    if (panel._chronicleSectionEl && panel._chronicleBodyEl) return;
    const body = el('div', { className: 'activity-panel__chronicle-body' });
    const details = el('details', { className: 'activity-panel__journey-details' }, [
        el('summary', { className: 'activity-panel__journey-summary', text: 'Lifetime dossier' }),
        body,
    ]);
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [
        el('div', { className: 'activity-panel__section-title', text: 'Chronicle' }),
        details,
    ]);
    panel._mountSection('chronicle', section);
    panel._chronicleSectionEl = section;
    panel._chronicleBodyEl = body;
    panel._registerAgentSection(section);
}

export async function fetchAndRenderChronicle(panel, agent) {
    if (!panel._chronicleSectionEl || !agent || panel._destroyed) return;
    const service = getBiographyService(panel);
    const identityKey = panel._biographyIdentityKey(agent);
    if (!service || !identityKey) {
        panel._chronicleSectionEl.style.display = 'none';
        return;
    }
    const seq = ++panel._chronicleFetchSeq;
    try {
        const biography = await service.getBiography(identityKey);
        if (
            seq !== panel._chronicleFetchSeq
            || panel._destroyed
            || panel._mode !== 'agent'
            || !panel.currentAgent
            || panel.currentAgent.id !== agent.id
            || identityKey !== panel._currentBiographyIdentityKey
        ) return;
        renderChronicleBody(panel, biography);
        panel._syncTabEmptyStates();
    } catch {
        if (
            !panel._destroyed
            && seq === panel._chronicleFetchSeq
            && identityKey === panel._currentBiographyIdentityKey
        ) {
            panel._setChronicleState('Biography unavailable');
        }
    }
}

export function setChronicleState(panel, text) {
    if (!panel._chronicleSectionEl || !panel._chronicleBodyEl) return;
    panel._renderSignatures.chronicle = `state:${text}`;
    panel._chronicleSectionEl.style.display = '';
    replaceChildren(panel._chronicleBodyEl, [emptyState(text)]);
}

function renderChronicleBody(panel, biography) {
    if (!panel._chronicleSectionEl || !panel._chronicleBodyEl) return;
    if (!hasBiographyContent(biography)) {
        panel._chronicleSectionEl.style.display = 'none';
        panel._renderSignatures.chronicle = '';
        return;
    }
    const book = buildBookOfLivesViewModel(biography);
    const signature = [
        biography.identityKey,
        biography.nickname || '',
        biography.sessionsCompleted,
        biography.lifetimeTokens,
        biography.commitsPushed,
        biography.errorsRecovered,
        book.firstSeenAt,
        book.lastSeenAt,
        book.milestones.map(milestone => `${milestone.at}:${milestone.label}`).join(','),
        [...book.archivedChapters, ...book.visibleChapters]
            .map(chapter => `${chapter.at}:${chapter.kind}:${chapter.project}`).join(','),
    ].join('|');
    panel._chronicleSectionEl.style.display = '';
    if (signature === panel._renderSignatures.chronicle) return;
    panel._renderSignatures.chronicle = signature;

    const nodes = [];
    if (biography.nickname) {
        nodes.push(el('div', { className: 'activity-panel__chronicle-nickname', text: biography.nickname }));
    }
    nodes.push(el('div', { className: 'activity-panel__token-grid' }, [
        tokenCell('Sessions', biography.sessionsCompleted.toLocaleString()),
        tokenCell('Tokens', formatTokens(biography.lifetimeTokens)),
        tokenCell('Pushes', biography.commitsPushed.toLocaleString()),
        tokenCell('Recovered', biography.errorsRecovered.toLocaleString()),
    ]));
    if (book.milestones.length) {
        nodes.push(el('div', { className: 'activity-panel__life-milestones' }, [
            el('div', { className: 'activity-panel__life-subtitle', text: 'Milestones' }),
            ...book.milestones.map(milestone => el('div', {
                className: 'activity-panel__life-milestone',
                text: milestone.label,
            })),
        ]));
    }
    nodes.push(bookOfLivesNode(book));
    replaceChildren(panel._chronicleBodyEl, nodes);
}

function bookOfLivesNode(book) {
    const chapterNodes = book.visibleChapters.map(chapter => bookOfLivesChapterNode(chapter));
    if (!chapterNodes.length) {
        chapterNodes.push(el('div', { className: 'activity-panel__life-empty', text: book.emptyLabel }));
    }
    if (book.archivedChapters.length) {
        chapterNodes.unshift(el('details', { className: 'activity-panel__life-archive' }, [
            el('summary', {
                className: 'activity-panel__life-archive-summary',
                text: `${book.archivedChapters.length} earlier ${book.archivedChapters.length === 1 ? 'chapter' : 'chapters'}`,
            }),
            el('div', { className: 'activity-panel__life-chapters' },
                book.archivedChapters.map(chapter => bookOfLivesChapterNode(chapter))),
        ]));
    }
    return el('section', {
        className: 'activity-panel__book-of-lives',
        ariaLabel: 'Book of Lives',
    }, [
        el('div', { className: 'activity-panel__life-title', text: 'Book of Lives' }),
        el('div', { className: 'activity-panel__life-scope', text: book.scopeLabel }),
        el('div', { className: 'activity-panel__life-seen' }, [
            buildingRow('First seen', book.firstSeenLabel),
            buildingRow('Last returned', book.lastReturnedLabel),
        ]),
        el('div', { className: 'activity-panel__life-chapters' }, chapterNodes),
        el('div', { className: 'activity-panel__life-summary-note', text: book.summaryLabel }),
    ]);
}

function bookOfLivesChapterNode(chapter) {
    return el('div', { className: 'activity-panel__life-chapter' }, [
        marginaliaGlyph(chapterMarginaliaShape(chapter.kind), chapter.label || chapter.kind),
        el('span', {
            className: `activity-panel__life-mark activity-panel__life-mark--${chapter.kind}`,
        }),
        el('span', { className: 'activity-panel__life-copy', text: chapter.copy }),
        el('time', { className: 'activity-panel__life-date', text: chapter.dateLabel }),
    ]);
}

function hasBiographyContent(biography) {
    if (!biography) return false;
    const statTotal = (
        Number(biography.sessionsCompleted) ||
        Number(biography.lifetimeTokens) ||
        Number(biography.commitsPushed) ||
        Number(biography.errorsRecovered)
    );
    const episodes = biography?.extensions?.lifeEpisodes;
    return !!(
        statTotal
        || biography.nickname
        || Number(biography.firstSeenAt)
        || (Array.isArray(biography.milestones) && biography.milestones.length)
        || (Array.isArray(episodes) && episodes.length)
    );
}

// ─── Director scene-log narrative ribbon (#47) ──────
// A live Chronicle feed consuming the `village:director` snapshot. Entries
// ("Handoff — Aria → Bren", "Parade — v0.16.0 sets sail") carry a
// kind-colored tick and a relative timestamp. No motion; the disclosure
// scrolls. Buffered as a bounded ring across snapshots, deduped by scene id.

function ensureDirectorFeedSection(panel) {
    if (panel._directorFeedSectionEl && panel._directorFeedBodyEl) return;
    const body = el('div', { className: 'activity-panel__director-feed' });
    const details = el('details', { className: 'activity-panel__journey-details' }, [
        el('summary', { className: 'activity-panel__journey-summary', text: 'Village chronicle' }),
        body,
    ]);
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [
        el('div', { className: 'activity-panel__section-title', text: 'Scene Log' }),
        details,
    ]);
    panel._mountSection('scene-log', section);
    panel._directorFeedSectionEl = section;
    panel._directorFeedBodyEl = body;
    panel._registerAgentSection(section);
}

export function accumulateDirectorFeed(panel, payload) {
    const entries = narrativeFeedEntries(payload);
    if (!entries.length) return;
    for (const entry of entries) {
        if (!entry?.id || panel._directorFeedIds.has(entry.id)) continue;
        panel._directorFeedIds.add(entry.id);
        panel._directorFeed.push(entry);
    }
    if (panel._directorFeed.length > DIRECTOR_FEED_LIMIT) {
        const dropped = panel._directorFeed.splice(0, panel._directorFeed.length - DIRECTOR_FEED_LIMIT);
        for (const entry of dropped) panel._directorFeedIds.delete(entry.id);
    }
}

export function renderDirectorFeed(panel) {
    if (!panel._directorFeedSectionEl || !panel._directorFeedBodyEl) return;
    if (panel._mode !== 'agent') {
        panel._directorFeedSectionEl.style.display = 'none';
        return;
    }
    if (!panel._directorFeed.length) {
        panel._directorFeedSectionEl.style.display = 'none';
        panel._renderSignatures.directorFeed = '';
        return;
    }
    // Newest first. Timestamps fold into the signature so the relative
    // labels refresh as scenes age.
    const ordered = [...panel._directorFeed].sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const now = Date.now();
    const signature = ordered.map(entry => `${entry.id}:${formatRelative(entry.ts, now) || ''}`).join('|');
    panel._directorFeedSectionEl.style.display = '';
    if (signature === panel._renderSignatures.directorFeed) return;
    panel._renderSignatures.directorFeed = signature;
    const rows = ordered.map(entry => directorFeedRow(entry, now));
    if (rows.length <= PANEL_DIRECTOR_FEED_VISIBLE) {
        replaceChildren(panel._directorFeedBodyEl, rows);
        panel._syncTabEmptyStates();
        return;
    }
    const wasOpen = panel._directorFeedBodyEl.querySelector('.activity-panel__list-more')?.open || false;
    const visibleRows = rows.slice(0, PANEL_DIRECTOR_FEED_VISIBLE);
    const earlierRows = rows.slice(PANEL_DIRECTOR_FEED_VISIBLE);
    const disclosure = el('details', {
        className: 'activity-panel__list-more cv-inspection',
    }, [
        el('summary', {
            className: 'activity-panel__list-more-summary',
            text: `Show ${earlierRows.length} earlier ${earlierRows.length === 1 ? 'scene' : 'scenes'}`,
        }),
        el('div', { className: 'activity-panel__list-more-body' }, earlierRows),
    ]);
    disclosure.open = wasOpen;
    replaceChildren(panel._directorFeedBodyEl, [...visibleRows, disclosure]);
    panel._syncTabEmptyStates();
}

function directorFeedRow(entry, now = Date.now()) {
    const ago = formatRelative(entry.ts, now) || 'just now';
    return el('div', { className: ['activity-panel__feed-row', `activity-panel__feed-row--${entry.kind}`] }, [
        marginaliaGlyph(sceneMarginaliaShape(entry.kind), `${entry.kind || 'scene'} scene`),
        el('span', { className: `activity-panel__feed-tick activity-panel__feed-tick--${entry.kind}` }),
        el('span', { className: 'activity-panel__feed-label', text: entry.label }),
        el('span', { className: 'activity-panel__feed-time', text: ago }),
    ]);
}

function ensureRelationshipsSection(panel) {
    if (panel._relationshipsSectionEl && panel._relationshipsBodyEl) return;
    const body = el('div', { className: 'activity-panel__rel-list' });
    const section = el('div', {
        className: 'activity-panel__section',
        style: { display: 'none' },
    }, [
        el('div', {
            className: 'activity-panel__section-title',
            text: 'Village Bonds',
            title: 'Bond warmth halves every 48 hours without a new meeting, message, or shared commit.',
        }),
        body,
    ]);
    panel._mountSection('village-bonds', section);
    panel._relationshipsSectionEl = section;
    panel._relationshipsBodyEl = body;
    panel._registerAgentSection(section);
}

/**
 * Surface the affinity the village already tracks. The service owns tier,
 * decay, and ranking semantics; this layer adds names and village voice.
 */
export function renderRelationships(panel, agent) {
    if (!panel._relationshipsSectionEl || !panel._relationshipsBodyEl || !agent) return;
    const service = getAffinityService(panel);
    const identityKey = panel._biographyIdentityKey(agent);
    if (!identityKey) {
        panel._relationshipsSectionEl.style.display = '';
        panel._renderSignatures.relationships = 'empty';
        replaceChildren(panel._relationshipsBodyEl, [emptyState('No shared work yet.')]);
        return;
    }
    const now = Date.now();
    const bonds = (service?.collaboratorsFor?.(identityKey, now) || [])
        .filter(bond => bond?.tier !== 'strangers' || Number(bond?.sharedCommits) > 0);
    panel._relationshipsSectionEl.style.display = '';
    if (!bonds.length) {
        const signature = 'empty';
        if (signature === panel._renderSignatures.relationships) return;
        panel._renderSignatures.relationships = signature;
        replaceChildren(panel._relationshipsBodyEl, [emptyState('No shared work yet.')]);
        return;
    }
    const shown = bonds.slice(0, PANEL_RELATIONSHIP_LIMIT);
    const nameByKey = identityDisplayNameMap(panel);
    for (const bond of shown) {
        bond.name = nameByKey.get(bond.identityKey) || identityKeyDisplayName(bond.identityKey);
    }
    const overflow = bonds.length - shown.length;
    const signature = shown
        .map(b => `${b.identityKey}:${b.tier}:${b.warmth}:${b.sharedCommits}:${formatRelative(b.lastInteractionAt, now)}`)
        .join('|') + `+${overflow}`;
    if (signature === panel._renderSignatures.relationships) return;
    panel._renderSignatures.relationships = signature;
    const rows = shown.map(bond => relationshipRow(bond, now));
    if (overflow > 0) {
        rows.push(el('div', {
            className: 'activity-panel__rel-more',
            text: `+${overflow} more ${overflow === 1 ? 'name' : 'names'} in the village annals`,
        }));
    }
    replaceChildren(panel._relationshipsBodyEl, rows);
}

function relationshipRow(bond, now = Date.now()) {
    const tier = bond?.tier === 'allies' || bond?.tier === 'acquaintances'
        ? bond.tier
        : 'strangers';
    const tierLabel = {
        allies: 'ally',
        acquaintances: 'acquaintance',
        strangers: 'stranger',
    }[tier];
    return el('div', { className: ['activity-panel__rel-row', `activity-panel__rel-row--${tier}`] }, [
        el('div', { className: 'activity-panel__rel-head' }, [
            el('span', { className: `activity-panel__rel-dot activity-panel__rel-dot--${tier}` }),
            el('span', { className: 'activity-panel__rel-name', text: bond.name }),
            el('span', { className: `activity-panel__rel-tier activity-panel__rel-tier--${tier}`, text: tierLabel }),
        ]),
        el('div', {
            className: 'activity-panel__rel-meta',
            text: relationshipLoreLine({ ...bond, tier }, now),
        }),
    ]);
}

/** Map live agents' biography identity keys to a display name, to resolve the other party. */
function identityDisplayNameMap(panel) {
    const map = new Map();
    const agents = panel._getWorld()?.agents;
    if (agents?.values) {
        for (const agent of agents.values()) {
            const key = panel._biographyIdentityKey(agent);
            if (!key || map.has(key)) continue;
            const name = agent.agentName || agent.name || agent.displayName || agent.id;
            if (name) map.set(key, String(name));
        }
    }
    return map;
}

/** Fallback display name parsed from an identity key (`named:provider:slug`). */
function identityKeyDisplayName(identityKey) {
    const slug = String(identityKey || '').split(':').at(-1) || 'someone';
    return slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function tokenCell(label, value) {
    return el('div', { className: 'activity-panel__token-cell' }, [
        el('span', { className: 'activity-panel__token-cell-label', text: label }),
        el('span', { className: 'activity-panel__token-cell-value', text: String(value) }),
    ]);
}

function buildingRow(label, value) {
    return el('div', { className: 'activity-panel__token-row' }, [
        el('span', { className: 'activity-panel__token-label', text: label }),
        el('span', { className: 'activity-panel__token-value', text: String(value) }),
    ]);
}

function getBiographyService(panel) {
    return panel._dependencies.biographyService?.() || null;
}

function getAffinityService(panel) {
    return panel._dependencies.affinityService?.() || null;
}

export function biographyIdentityKey(panel, agent) {
    return getBiographyService(panel)?.identityKeyFor?.(agent) || AgentBiography.identityKeyFor(agent);
}
