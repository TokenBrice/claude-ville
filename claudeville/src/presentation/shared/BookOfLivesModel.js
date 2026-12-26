import { formatRelative } from './Formatters.js';

export const BOOK_OF_LIVES_VISIBLE_CHAPTER_LIMIT = 6;
export const BOOK_OF_LIVES_CHAPTER_LIMIT = 32;
export const BOOK_OF_LIVES_MILESTONE_LIMIT = 6;

const BOOK_OF_LIVES_EPISODE_LABELS = Object.freeze({
    arrived: 'Arrived',
    departed: 'Departed',
    completed: 'Completed a task',
    waiting: 'Waited for you',
    resolved: 'Recovered',
    errored: 'Encountered an error',
    rate_limited: 'Paused at a rate limit',
    commit: 'Committed',
    push: 'Pushed',
    release: 'Shipped a release',
    mended: 'Mended a failing command',
    compacted: 'Compacted context',
});

const BOOK_OF_LIVES_NICKNAME_LABELS = Object.freeze({
    'nickname-errorsRecovered-10': 'Earned the nickname "the Debugger"',
    'nickname-commitsPushed-25': 'Earned the nickname "the Shipwright"',
    'nickname-sessionsCompleted-25': 'Earned the nickname "the Veteran"',
    'nickname-lifetimeTokens-100000000': 'Earned the nickname "the Tokensmith"',
});

const BOOK_OF_LIVES_DATE_FORMAT = new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
});

function bookOfLivesDate(timestamp) {
    const at = Number(timestamp);
    if (!Number.isFinite(at) || at <= 0) return 'Unknown';
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return 'Unknown';
    return BOOK_OF_LIVES_DATE_FORMAT.format(date);
}

function bookOfLivesProject(value) {
    const project = String(value || '').trim().slice(0, 80);
    return project && project !== '_unknown' ? project : '';
}

function generatedMilestoneLabel(milestone) {
    const id = String(milestone?.id || '');
    if (id === 'first-seen') return 'Settled in the village';
    if (id === 'village-founder') return 'Founded the village';
    if (BOOK_OF_LIVES_NICKNAME_LABELS[id]) return BOOK_OF_LIVES_NICKNAME_LABELS[id];
    const match = /^(sessionsCompleted|commitsPushed|lifetimeTokens|errorsRecovered)-(\d+)$/.exec(id);
    if (!match) return '';
    const value = Number(match[2]);
    switch (match[1]) {
        case 'sessionsCompleted':
            return value === 1 ? 'First session completed' : `${value} sessions completed`;
        case 'commitsPushed':
            return value === 1 ? 'First push to the harbor' : `${value} pushes to the harbor`;
        case 'lifetimeTokens':
            return `${value >= 1e9 ? `${value / 1e9}B` : `${value / 1e6}M`} lifetime tokens`;
        case 'errorsRecovered':
            return value === 1 ? 'First error overcome' : `${value} errors overcome`;
        default:
            return '';
    }
}

/**
 * Build the bounded, prose-free presentation model for a villager's memory.
 * Episode and milestone labels are regenerated from closed identifiers; stored
 * labels, prompts, reasoning, and transcript text never enter the model.
 */
export function buildBookOfLivesViewModel(biography, { now = Date.now(), chapterLimit = null } = {}) {
    const identityKey = String(biography?.identityKey || '');
    const projectScoped = identityKey.startsWith('project:');
    const sessionScoped = !projectScoped && !identityKey.startsWith('named:');
    const rawFirstSeenAt = Number(biography?.firstSeenAt);
    const firstSeenAt = Number.isFinite(rawFirstSeenAt) && rawFirstSeenAt > 0 ? rawFirstSeenAt : 0;
    const rawLastSeenAt = Number(biography?.lastSeenAt);
    const lastSeenAt = Number.isFinite(rawLastSeenAt) && rawLastSeenAt > 0 ? rawLastSeenAt : firstSeenAt;
    const rawChapterLimit = chapterLimit == null ? null : Number(chapterLimit);
    const effectiveChapterLimit = rawChapterLimit !== null && Number.isFinite(rawChapterLimit)
        ? Math.max(0, Math.min(BOOK_OF_LIVES_CHAPTER_LIMIT, Math.floor(rawChapterLimit)))
        : BOOK_OF_LIVES_CHAPTER_LIMIT;
    const rawEpisodes = Array.isArray(biography?.extensions?.lifeEpisodes)
        ? biography.extensions.lifeEpisodes
        : [];
    const selectedRaw = [];
    if (effectiveChapterLimit > 0 && rawEpisodes.length > 0) {
        if (effectiveChapterLimit < rawEpisodes.length && effectiveChapterLimit <= 8) {
            // Keep only the newest `effectiveChapterLimit` entries in ascending
            // (at, _order) order without allocating or sorting discarded episodes.
            // The life ring normally arrives oldest first. Start at the newest
            // end so older deeds rarely need to enter the Hall's short list.
            for (let index = rawEpisodes.length - 1; index >= 0; index--) {
                const episode = rawEpisodes[index];
                const kind = String(episode?.kind || '');
                const label = BOOK_OF_LIVES_EPISODE_LABELS[kind];
                const at = Number(episode?.at);
                if (!label || !Number.isFinite(at) || at <= 0) continue;
                if (
                    selectedRaw.length === effectiveChapterLimit
                    && (at < selectedRaw[0].at || (at === selectedRaw[0].at && index < selectedRaw[0]._order))
                ) continue;
                const entry = { kind, at, label, rawProject: episode?.project, _order: index };
                let insertAt = selectedRaw.length;
                while (
                    insertAt > 0
                    && (
                        selectedRaw[insertAt - 1].at > at
                        || (selectedRaw[insertAt - 1].at === at && selectedRaw[insertAt - 1]._order > index)
                    )
                ) {
                    insertAt--;
                }
                selectedRaw.splice(insertAt, 0, entry);
                if (selectedRaw.length > effectiveChapterLimit) selectedRaw.shift();
            }
        } else {
            const candidates = [];
            for (let index = 0; index < rawEpisodes.length; index++) {
                const episode = rawEpisodes[index];
                const kind = String(episode?.kind || '');
                const label = BOOK_OF_LIVES_EPISODE_LABELS[kind];
                const at = Number(episode?.at);
                if (!label || !Number.isFinite(at) || at <= 0) continue;
                candidates.push({
                    kind,
                    at,
                    label,
                    rawProject: episode?.project,
                    _order: index,
                });
            }
            candidates.sort((a, b) => a.at - b.at || a._order - b._order);
            const start = Math.max(0, candidates.length - effectiveChapterLimit);
            for (let i = start; i < candidates.length; i++) selectedRaw.push(candidates[i]);
        }
    }
    const episodes = selectedRaw.map(({ kind, at, label, rawProject }) => {
        const project = bookOfLivesProject(rawProject);
        return {
            kind,
            at,
            label,
            project,
            copy: project ? `${label} in ${project}` : label,
            dateLabel: bookOfLivesDate(at),
        };
    });
    const visibleChapters = episodes.slice(-BOOK_OF_LIVES_VISIBLE_CHAPTER_LIMIT);
    const archivedChapters = episodes.slice(0, -BOOK_OF_LIVES_VISIBLE_CHAPTER_LIMIT);
    const milestones = (Array.isArray(biography?.milestones) ? biography.milestones : [])
        .map((milestone, index) => ({
            at: Number(milestone?.at) || 0,
            label: generatedMilestoneLabel(milestone),
            _order: index,
        }))
        .filter(milestone => milestone.label)
        .sort((a, b) => a.at - b.at || a._order - b._order)
        .slice(-BOOK_OF_LIVES_MILESTONE_LIMIT)
        .map(({ _order, ...milestone }) => milestone);

    return {
        sessionScoped,
        scopeLabel: sessionScoped
            ? 'This history is scoped to this session; this villager has no durable identity.'
            : projectScoped
                ? 'This history follows the project lead across sessions. Concurrent mains on one repo share this project identity.'
                : 'This history follows this named villager across sessions.',
        firstSeenAt,
        firstSeenLabel: firstSeenAt ? bookOfLivesDate(firstSeenAt) : 'Not recorded',
        lastSeenAt,
        lastReturnedLabel: lastSeenAt ? (formatRelative(lastSeenAt, now) || 'just now') : 'Not recorded',
        summaryLabel: 'History is retained as a summary of generated event labels; no transcript content is stored.',
        emptyLabel: 'No life chapters have been recorded yet.',
        milestones,
        visibleChapters,
        archivedChapters,
        chapterCount: episodes.length,
    };
}
