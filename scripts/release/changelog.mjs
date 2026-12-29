export const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const MONTH = `(?:${MONTHS.join('|')})`;
const DATE = `${MONTH} \\d{1,2}(?:–\\d{1,2})?, \\d{4}`;
const VERSION = '0\\.\\d+\\.\\d+(?:\\.\\d+)?';

const NAMED_HEADER = new RegExp(
    `^## v(${VERSION}) — \\*([^*]+)\\* · (${DATE})$`
);
const HOTFIX_HEADER = new RegExp(
    `^## v(${VERSION}) · (${DATE}) — Hotfix$`
);

export function parseReleaseHeader(line) {
    const named = line.match(NAMED_HEADER);
    if (named) {
        return {
            version: named[1],
            type: 'named',
            name: named[2],
            date: named[3],
            hasDateRange: named[3].includes('–'),
        };
    }

    const hotfix = line.match(HOTFIX_HEADER);
    if (hotfix) {
        return {
            version: hotfix[1],
            type: 'hotfix',
            name: 'Hotfix',
            date: hotfix[2],
            hasDateRange: hotfix[2].includes('–'),
        };
    }

    return null;
}

export function* changelogHeadings(text) {
    let fence = null;
    for (const match of text.matchAll(/^(?:## | {0,3}(`{3,}|~{3,}))([^\r\n]*)/gm)) {
        const [line, marker, rest] = match;
        if (!marker) {
            if (!fence) yield { line, index: match.index };
            continue;
        }
        if (fence) {
            if (marker.startsWith(fence) && !rest.trim()) fence = null;
        } else if (marker[0] !== '`' || !rest.includes('`')) {
            fence = marker;
        }
    }
}

export function extractReleaseSection(text, version) {
    let start;
    let end = text.length;
    for (const { line, index } of changelogHeadings(text)) {
        if (!line.startsWith('## v')) continue;
        if (start !== undefined) {
            end = index;
            break;
        }
        if (parseReleaseHeader(line)?.version === version) start = index;
    }
    if (start === undefined) return null;
    return text.slice(start, end).replace(/\r?\n\r?\n---\r?\n\s*$/, '\n');
}
