import { el } from './DomSafe.js';

const CHANGELOG_ARCHIVE_PATH = 'docs/changelog-archive.md';
const CHANGELOG_ARCHIVE_URL = 'https://github.com/TokenBrice/claude-ville/blob/main/docs/changelog-archive.md';

function buildArchiveFooter() {
    const link = el('a', {
        className: 'cl-archive-link',
        text: CHANGELOG_ARCHIVE_PATH,
        title: CHANGELOG_ARCHIVE_URL,
        style: {
            color: 'var(--ink-2)',
            textDecoration: 'underline',
        },
    });
    link.setAttribute('href', CHANGELOG_ARCHIVE_URL);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');

    return el('p', {
        className: 'cl-archive-note',
        style: {
            marginTop: '16px',
            paddingTop: '12px',
            borderTop: '1px solid var(--line-1)',
            color: 'var(--ink-3)',
        },
    }, [
        'Older releases (',
        el('code', { text: 'v0.1.0–v0.69.x' }),
        ') live in ',
        link,
        '.',
    ]);
}

function changelogInlineNodes(text) {
    const value = String(text || '');
    const tokenRe = /(\*\*[^*\n]+?\*\*|\*[^*\n]+?\*|`[^`\n]+?`)/g;
    const result = [];
    let cursor = 0;
    for (const match of value.matchAll(tokenRe)) {
        const index = match.index ?? 0;
        if (index > cursor) result.push(value.slice(cursor, index));
        const raw = match[0];
        if (raw.startsWith('**')) {
            result.push(el('strong', { text: raw.slice(2, -2) }));
        } else if (raw.startsWith('*')) {
            result.push(el('em', { text: raw.slice(1, -1) }));
        } else {
            result.push(el('code', { text: raw.slice(1, -1) }));
        }
        cursor = index + raw.length;
    }
    if (cursor < value.length) result.push(value.slice(cursor));
    return result;
}

export function buildChangelogContent(md) {
    const lines = String(md || '').split(/\r?\n/);
    const nodes = [];
    const listStack = [];
    let inArchiveSection = false;

    const closeAllLists = () => {
        listStack.length = 0;
    };
    const closeListsAbove = (indent) => {
        while (listStack.length > 0 && listStack.at(-1).indent > indent) {
            listStack.pop();
        }
    };

    for (const line of lines) {
        const trimmed = line.trim();
        if (line.startsWith('## ')) {
            closeAllLists();
            const text = line.slice(3).trim();
            if (text.toLowerCase() === 'archive') {
                inArchiveSection = true;
                continue;
            }
            inArchiveSection = false;
            const hotfixM = text.match(/^(v[\d.]+)\s+·\s+(.+?)\s+—\s+Hotfix/);
            const namedM = text.match(/^(v[\d.]+)\s+—\s+\*(.+?)\*\s+·\s+(.+)/);
            if (namedM) {
                const [, ver, name, date] = namedM;
                nodes.push(el('div', { className: 'cl-release' }, [
                    el('span', { className: 'cl-ver', text: ver }),
                    el('span', { className: 'cl-name', text: name }),
                    el('span', { className: 'cl-date', text: date }),
                ]));
            } else if (hotfixM) {
                const [, ver, date] = hotfixM;
                nodes.push(el('div', { className: ['cl-release', 'cl-release--hotfix'] }, [
                    el('span', { className: 'cl-ver', text: ver }),
                    el('span', { className: 'cl-hotfix-badge', text: 'Hotfix' }),
                    el('span', { className: 'cl-date', text: date }),
                ]));
            }
        } else if (inArchiveSection) {
            continue;
        } else if (line.startsWith('# ') || trimmed === '---') {
            closeAllLists();
        } else {
            const bulletM = line.match(/^([ \t]*)[-*]\s+(.+)$/);
            if (bulletM) {
                const indent = bulletM[1].replace(/\t/g, '  ').length;
                closeListsAbove(indent);
                let top = listStack.at(-1);
                if (!top) {
                    const ul = el('ul', { className: 'cl-list' });
                    nodes.push(ul);
                    top = { indent, listEl: ul, lastLi: null };
                    listStack.push(top);
                } else if (indent > top.indent) {
                    const subUl = el('ul', { className: ['cl-list', 'cl-list--nested'] });
                    (top.lastLi || top.listEl).append(subUl);
                    top = { indent, listEl: subUl, lastLi: null };
                    listStack.push(top);
                }
                const li = el('li', {}, changelogInlineNodes(bulletM[2]));
                top.listEl.append(li);
                top.lastLi = li;
            } else if (trimmed === '') {
                closeAllLists();
            } else {
                closeAllLists();
                nodes.push(el('p', {}, changelogInlineNodes(line)));
            }
        }
    }
    nodes.push(buildArchiveFooter());
    return nodes;
}

export async function openTopBarChangelog(host) {
    if (!host.modal || host._destroyed) return;
    host._closeAllPopovers();
    const request = host.modal.beginRequest();
    if (request === null) return;
    let markdown = host._changelogMarkdown;
    let loadFailed = false;
    if (markdown === null) {
        host._changelogController?.abort?.();
        const controller = new AbortController();
        host._changelogController = controller;
        try {
            const res = await fetch('/api/changelog', { signal: controller.signal });
            if (!res.ok) throw new Error(res.statusText);
            markdown = await res.text();
            host._changelogMarkdown = markdown;
        } catch (err) {
            if (err?.name === 'AbortError') return;
            loadFailed = true;
        } finally {
            if (host._changelogController === controller) host._changelogController = null;
        }
    }
    if (host._destroyed || !host.modal.isRequestCurrent(request)) return;
    const content = loadFailed
        ? el('p', { text: 'Failed to load changelog.' })
        : host._buildChangelogContent(markdown);
    host.modal.openContent('Changelog', content, { wide: true, request });
}
