import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    extractReleaseSection,
    parseReleaseHeader,
} from '../release/changelog.mjs';
import {
    inspectRelease,
    prepareRelease,
    verifyRelease,
} from '../release/prepare.mjs';
import { makeTempDir } from './support/tmp.mjs';

const roots = [];

after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(changelog, packageVersion = '0.38.0', uiVersion = 'v0.38') {
    const root = makeTempDir('claudeville-release-test-');
    roots.push(root);
    mkdirSync(join(root, 'claudeville'));
    writeFileSync(join(root, 'CHANGELOG.md'), changelog);
    writeFileSync(join(root, 'package.json'), `{
  "name": "fixture",
  "version": "${packageVersion}"
}\n`);
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
        version: packageVersion,
        packages: { '': { version: packageVersion }, 'node_modules/fixture': { version: '1.0.0' } },
    }));
    writeFileSync(join(root, 'claudeville/index.html'),
        `<span class="topbar__version" tabindex="0">${uiVersion}</span>\n`);
    return root;
}

test('parses a named release header', () => {
    assert.deepEqual(
        parseReleaseHeader('## v0.40.0 — *River Roads* · Sep 03, 2026'),
        {
            version: '0.40.0',
            type: 'named',
            name: 'River Roads',
            date: 'Sep 03, 2026',
            hasDateRange: false,
        }
    );
});

test('parses a hotfix header', () => {
    assert.deepEqual(
        parseReleaseHeader('## v0.40.0.1 · Sep 03, 2026 — Hotfix'),
        {
            version: '0.40.0.1',
            type: 'hotfix',
            name: 'Hotfix',
            date: 'Sep 03, 2026',
            hasDateRange: false,
        }
    );
});

test('extracts exactly one release section at its boundary', () => {
    const text = `# Changelog

---

## v0.40.0 — *River Roads* · Sep 03, 2026

First notes.

---

## v0.39.1 — *Titan Tides* · Sep 02, 2026

Older notes.
`;
    assert.equal(
        extractReleaseSection(text, '0.40.0'),
        `## v0.40.0 — *River Roads* · Sep 03, 2026

First notes.\n`
    );
    assert.equal(extractReleaseSection(text, '0.41.0'), null);
});

test('rejects a requested version that does not match the top entry', () => {
    const root = fixture(`## v0.40.0 — *River Roads* · Sep 03, 2026\n`);
    assert.throws(() => inspectRelease(root, '0.39.0'), /not 0\.39\.0/);
});

test('rejects a malformed top release header', () => {
    const root = fixture(`## Release v0.40.0 - River Roads - Sep 03, 2026\n`);
    assert.throws(() => inspectRelease(root, '0.40.0'), /Malformed top CHANGELOG header/);
});

test('parses historical date ranges but rejects one as the top entry', () => {
    const header = '## v0.5.1.1 · May 5–16, 2026 — Hotfix';
    assert.equal(parseReleaseHeader(header)?.hasDateRange, true);
    assert.equal(
        parseReleaseHeader('## v0.2.0 — *The Town Crier* · Feb 19–23, 2026')?.hasDateRange,
        true
    );
    const root = fixture(`${header}\n`);
    assert.throws(() => inspectRelease(root, '0.5.1.1'), /single date/);
});

test('dry-run is read-only and write mode syncs all version fields and exact notes', () => {
    const changelog = `# Changelog

---

## v0.40.0 — *River Roads* · Sep 03, 2026

Release body.

---

## v0.39.0 — *Old Road* · Sep 02, 2026

Old body.\n`;
    const root = fixture(changelog);
    const packagePath = join(root, 'package.json');
    const lockPath = join(root, 'package-lock.json');
    const indexPath = join(root, 'claudeville/index.html');
    const packageBefore = readFileSync(packagePath, 'utf8');
    const lockBefore = readFileSync(lockPath, 'utf8');
    const indexBefore = readFileSync(indexPath, 'utf8');

    const dryRun = prepareRelease(root, '0.40.0');
    assert.equal(readFileSync(packagePath, 'utf8'), packageBefore);
    assert.equal(readFileSync(lockPath, 'utf8'), lockBefore);
    assert.equal(readFileSync(indexPath, 'utf8'), indexBefore);
    assert.equal(dryRun.notes, extractReleaseSection(changelog, '0.40.0'));

    const written = prepareRelease(root, '0.40.0', { write: true, notesDirectory: root });
    assert.match(readFileSync(packagePath, 'utf8'), /"version": "0\.40\.0"/);
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(lock.version, '0.40.0');
    assert.equal(lock.packages[''].version, '0.40.0');
    assert.equal(lock.packages['node_modules/fixture'].version, '1.0.0');
    assert.match(readFileSync(indexPath, 'utf8'), />v0\.40<\/span>/);
    assert.equal(readFileSync(written.notesPath, 'utf8'), written.notes);
    assert.equal(verifyRelease(root).release.version, '0.40.0');
});

test('release verification rejects either stale lockfile version independently', () => {
    const root = fixture('## v0.40.0 — *River Roads* · Sep 03, 2026\n', '0.40.0', 'v0.40');
    const lockPath = join(root, 'package-lock.json');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lock.version = '0.39.0';
    writeFileSync(lockPath, JSON.stringify(lock));
    assert.throws(() => verifyRelease(root), /package-lock\.json version does not match/);

    lock.version = '0.40.0';
    lock.packages[''].version = '0.39.0';
    writeFileSync(lockPath, JSON.stringify(lock));
    assert.throws(() => verifyRelease(root), /package-lock\.json packages\[""\]\.version does not match/);
});

test('top release requires a real calendar date including leap-year rules', () => {
    const dated = (date) => fixture(`## v0.40.0 — *River Roads* · ${date}\n`);
    for (const date of ['Feb 31, 2026', 'Apr 31, 2026', 'Feb 29, 2025', 'Feb 29, 1900', 'Jan 00, 2026', 'Jan 01, 0000']) {
        assert.throws(() => inspectRelease(dated(date), '0.40.0'), /Invalid calendar date/, date);
    }
    for (const date of ['Feb 29, 2000', 'Feb 29, 2024', 'Apr 30, 2026', 'Dec 31, 2026']) {
        assert.equal(inspectRelease(dated(date), '0.40.0').release.date, date);
    }
    assert.throws(() => inspectRelease(dated('Jan 1, 2026'), '0.40.0'), /Mon DD, YYYY/);
});

test('top version must strictly increase across named and hotfix releases in numeric order', () => {
    const header = (version) => version.split('.').length === 4
        ? `## v${version} · Sep 02, 2026 — Hotfix`
        : `## v${version} — *River Roads* · Sep 02, 2026`;
    const inspect = (top, previous) => inspectRelease(fixture(`${header(top)}\n\n${header(previous)}\n`), top);
    for (const [top, previous] of [
        ['0.40.0', '0.40.0'], ['0.9.0', '0.10.0'], ['0.40.0', '0.40.0.1'],
        ['0.40.0.2', '0.40.0.10'], ['0.40.0.1', '0.40.0.1'],
    ]) {
        assert.throws(() => inspect(top, previous), /must be greater than/, `${top} after ${previous}`);
    }
    for (const [top, previous] of [
        ['0.10.0', '0.9.0'], ['0.40.0.1', '0.40.0'], ['0.40.0.10', '0.40.0.9'], ['0.40.1', '0.40.0.9'],
    ]) {
        assert.equal(inspect(top, previous).version.value, top);
    }
});

test('fenced headings neither select the top release nor interrupt its verbatim notes', () => {
    const example = '## v0.99.0 — *Example* · Sep 03, 2026';
    const notes = [
        '## v0.40.0 — *River Roads* · Sep 03, 2026',
        '   ~~~markdown', example, '   ~~~~',
        '````', '```', '~~~', example, '````',
        'Notes continue here.', '',
    ].join('\r\n');
    const changelog = ['```md', example, '```', notes, '---', '', '## v0.39.0 — *Old Road* · Sep 02, 2026'].join('\r\n');
    assert.equal(extractReleaseSection(changelog, '0.99.0'), null);
    assert.equal(inspectRelease(fixture(changelog), '0.40.0').notes, notes.replace(/\r\n$/, '\n'));
    assert.equal(extractReleaseSection(`~~~\n${example}\n`, '0.99.0'), null);
});

const releaseHeader = '## v0.40.0 — *River Roads* · Sep 03, 2026\n';

test('verification and writes use only the root package version', () => {
    const root = fixture(releaseHeader, '0.40.0', 'v0.40');
    const path = join(root, 'package.json');
    const pkg = { nested: { version: '0.40.0' }, version: '0.39.0' };
    writeFileSync(path, JSON.stringify(pkg, null, 2));
    assert.throws(() => verifyRelease(root), /package\.json does not match/);

    pkg.nested.version = '1.2.3';
    writeFileSync(path, JSON.stringify(pkg, null, 2));
    prepareRelease(root, '0.40.0', { write: true, notesDirectory: root });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...pkg, version: '0.40.0' });
    assert.equal(verifyRelease(root).version.value, '0.40.0');

    writeFileSync(path, JSON.stringify({ nested: { version: '0.40.0' } }, null, 2));
    assert.throws(() => verifyRelease(root), /Could not find the package\.json version field/);
});

function runCli(root, args, temp = root) {
    const script = fileURLToPath(new URL('../release/prepare.mjs', import.meta.url));
    return spawnSync(process.execPath, [script, ...args], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: root, TMPDIR: temp, TEMP: temp, TMP: temp },
    });
}

function stubGit(root) {
    writeFileSync(join(root, 'git'), `#!/bin/sh
printf '%s\\n' "$*" >> git.log
if [ "$1" = status ] && [ -f dirty ]; then
    echo ' M CHANGELOG.md'
fi
if [ "$1" = tag ]; then
    read -r header < "$TMPDIR/claudeville-release-$3.md" || exit 1
    printf '%s\\n' "$header" >> git.log
fi
`, { mode: 0o755 });
}

test('--tag rejects stale root metadata and mismatched requests before Git or notes writes', () => {
    const root = fixture(releaseHeader, '0.40.0', 'v0.40');
    stubGit(root);
    const notes = join(root, 'claudeville-release-v0.40.0.md');
    writeFileSync(notes, 'stale');
    const mismatch = runCli(root, ['0.39.0', '--tag']);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /not 0\.39\.0/);

    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.39.0' }, null, 2));
    const stale = runCli(root, ['0.40.0', '--tag']);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /package\.json does not match/);
    assert.equal(existsSync(join(root, 'git.log')), false);
    assert.equal(readFileSync(notes, 'utf8'), 'stale');
});

test('--tag stops before tagging or printing a publish command on dirty status or a notes error', () => {
    for (const dirty of [true, false]) {
        const root = fixture(releaseHeader, '0.40.0', 'v0.40');
        stubGit(root);
        const notes = join(root, 'claudeville-release-v0.40.0.md');
        if (dirty) writeFileSync(join(root, 'dirty'), '');
        else mkdirSync(notes);
        const result = runCli(root, ['0.40.0', '--tag']);
        assert.equal(result.status, 1);
        assert.match(result.stderr, dirty ? /git status --porcelain is not empty/ : /EISDIR/);
        assert.doesNotMatch(result.stdout, /gh release create/);
        assert.equal(readFileSync(join(root, 'git.log'), 'utf8'), 'status --porcelain\n');
        if (dirty) assert.equal(existsSync(notes), false);
    }
});

test('--tag refreshes stale notes before requesting an annotated local tag', () => {
    const body = `${releaseHeader}\nCurrent release notes.\n`;
    const root = fixture(body, '0.40.0', 'v0.40');
    stubGit(root);
    const notes = join(root, 'claudeville-release-v0.40.0.md');
    writeFileSync(notes, 'obsolete notes\n');
    const result = runCli(root, ['0.40.0', '--tag']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(notes, 'utf8'), body);
    assert.equal(readFileSync(join(root, 'git.log'), 'utf8'),
        `status --porcelain\ntag -a v0.40.0 -m v0.40.0 - River Roads HEAD\n${releaseHeader}`);
});

test('--check matches the default preview and blocks --write and --tag in either order', () => {
    const root = fixture(releaseHeader);
    stubGit(root);
    const paths = ['package.json', 'package-lock.json', 'claudeville/index.html'];
    const versions = () => paths.map((path) => readFileSync(join(root, path), 'utf8'));
    const before = versions();
    const preview = runCli(root, ['0.40.0']);
    const check = runCli(root, ['--check', '0.40.0']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stdout, preview.stdout);
    for (const flag of ['--write', '--tag']) {
        for (const args of [['--check', '0.40.0', flag], [flag, '0.40.0', '--check']]) {
            const blocked = runCli(root, args);
            assert.equal(blocked.status, 1);
            assert.match(blocked.stderr, /--check cannot be combined with --write or --tag/);
        }
    }
    assert.deepEqual(versions(), before);
    assert.equal(existsSync(join(root, 'claudeville-release-v0.40.0.md')), false);
    assert.equal(existsSync(join(root, 'git.log')), false);
});

test('printed gh command preserves the literal title and notes path in a POSIX shell', () => {
    const name = 'The "King\'s" $HOME `printf example` $(printf sample)';
    const root = fixture(releaseHeader.replace('River Roads', name));
    const temp = join(root, "King's notes $HOME");
    mkdirSync(temp);
    const preview = runCli(root, ['0.40.0'], temp);
    assert.equal(preview.status, 0, preview.stderr);
    const command = preview.stdout.trimEnd().split('\n').at(-1);
    const shell = spawnSync('/bin/sh', ['-c', `gh() { printf '%s\\n' "$@"; }\n${command}`], {
        cwd: root, encoding: 'utf8', env: { PATH: root, HOME: root },
    });
    assert.equal(shell.status, 0, shell.stderr);
    assert.deepEqual(shell.stdout.trimEnd().split('\n'), [
        'release', 'create', 'v0.40.0', '--title', `v0.40.0 - ${name}`,
        '--notes-file', join(temp, 'claudeville-release-v0.40.0.md'),
    ]);
});

test('extractReleaseSection stops cleanly before a trailing Archive section', () => {
    const text = `# Changelog

---

## v0.70.0 — *The Admiralty's Chart* · Dec 03, 2026

Final active entry.

---

## Archive

Older releases (\`v0.1.0–v0.69.8\`) are archived in [\`docs/changelog-archive.md\`](docs/changelog-archive.md).
`;
    assert.equal(
        extractReleaseSection(text, '0.70.0'),
        `## v0.70.0 — *The Admiralty's Chart* · Dec 03, 2026

Final active entry.\n`
    );
});

test('repo CHANGELOG.md keeps v0.70.0+ and archives v0.1.0–v0.69.x in docs/changelog-archive.md', () => {
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const active = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    const archive = readFileSync(join(repoRoot, 'docs/changelog-archive.md'), 'utf8');
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

    assert.equal(verifyRelease(repoRoot).release.version, pkg.version);
    const v70 = extractReleaseSection(active, '0.70.0');
    assert.ok(v70, 'v0.70.0 stays in CHANGELOG.md');
    assert.doesNotMatch(v70, /## Archive|changelog-archive\.md/);
    assert.equal(extractReleaseSection(active, '0.69.8'), null, 'v0.69.8 is archived out of CHANGELOG.md');
    assert.match(active, /\[`docs\/changelog-archive\.md`\]\(docs\/changelog-archive\.md\)/);

    assert.ok(extractReleaseSection(archive, '0.69.8'), 'v0.69.8 is preserved in docs/changelog-archive.md');
    assert.ok(extractReleaseSection(archive, '0.1.0'), 'v0.1.0 is preserved in docs/changelog-archive.md');
});

test('TopBarChangelog renders one DOM-safe archive footer without duplicating markdown Archive prose', async (t) => {
    const { MiniElement, installFolioGlobals } = await import('./support/dashboard-folio-dom.mjs');
    const { buildChangelogContent } = await import('../../claudeville/src/presentation/shared/TopBarChangelog.js');
    const doc = {
        createElement: tag => new MiniElement(tag),
        createTextNode: textContent => Object.assign(new MiniElement('#text'), { nodeType: 3, textContent }),
    };
    installFolioGlobals(t, { Node: MiniElement, document: doc });

    const nodes = buildChangelogContent([
        '## v0.70.0 — *The Admiralty\'s Chart* · Dec 03, 2026',
        '- Active note',
        '',
        '---',
        '',
        '## Archive',
        '',
        'Older releases (`v0.1.0–v0.69.8`) are archived in [`docs/changelog-archive.md`](docs/changelog-archive.md).',
    ].join('\n'));

    const archiveNotes = nodes.filter(n => n.classList?.contains('cl-archive-note'));
    assert.equal(archiveNotes.length, 1);
    const footer = archiveNotes[0];
    assert.equal(nodes.at(-1), footer);
    assert.match(footer.textContent, /v0\.1\.0–v0\.69\.x/);
    assert.match(footer.textContent, /docs\/changelog-archive\.md/);
    const link = footer.querySelector('a.cl-archive-link') ?? footer.querySelector('a');
    assert.ok(link, 'footer includes an anchor link');
    assert.equal(link.textContent, 'docs/changelog-archive.md');
    assert.equal(link.getAttribute('href'), 'https://github.com/TokenBrice/claude-ville/blob/main/docs/changelog-archive.md');
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(nodes.some(n => n !== footer && /changelog-archive\.md/.test(n.textContent)), false);
});
