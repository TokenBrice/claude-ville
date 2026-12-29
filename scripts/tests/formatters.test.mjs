import test from 'node:test';
import assert from 'node:assert/strict';

import {
    codexWindows,
    formatResetCountdown,
    formatToolDetail,
    quotaAuthFailed,
    quotaErrorStatus,
    safePromptDetail,
    shortenHomePath,
} from '../../claudeville/src/presentation/shared/Formatters.js';

test('safePromptDetail redacts password and secret assignments', () => {
    assert.equal(safePromptDetail({ promptDetail: 'export password=hunter2' }), 'export password=[REDACTED]');
    assert.equal(
        safePromptDetail({ promptDetail: 'SECRET="two words" -passwd=short' }),
        'SECRET=[REDACTED] -passwd=[REDACTED]',
    );
});

test('formatToolDetail keeps the filename on long POSIX paths', () => {
    const detail = '/Users/ahirice/Documents/git/claude-ville/src/components/Widget.tsx';
    const formatted = formatToolDetail(detail, { max: 28 });

    assert.equal(formatted, '…/components/Widget.tsx');
    assert.equal(formatToolDetail('git/config/history.json', { max: 22 }), '…/config/history.json');
    assert.ok(formatted.length <= 28);
    assert.doesNotMatch(formatted, /^\/(?:Users|home)\//);
});

test('formatToolDetail makes paths inside the project relative', () => {
    assert.equal(
        formatToolDetail('/home/ahirice/project/src/components/Widget.tsx', {
            projectPath: '/home/ahirice/project',
        }),
        'src/components/Widget.tsx',
    );
});

test('formatToolDetail handles Windows home and project paths', () => {
    const detail = 'C:\\Users\\ahirice\\project\\src\\components\\Widget.tsx';
    const projectPath = 'C:\\Users\\ahirice\\project';

    assert.equal(shortenHomePath(detail), '~\\project\\src\\components\\Widget.tsx');
    assert.equal(
        formatToolDetail(detail, { projectPath }),
        'src\\components\\Widget.tsx',
    );
    assert.equal(
        formatToolDetail('C:/Users/Ahirice/project/src/Widget.tsx', {
            projectPath: 'c:/Users/ahirice/project',
        }),
        'src/Widget.tsx',
    );
});

test('formatToolDetail shortens home paths embedded in commands', () => {
    const formatted = formatToolDetail(
        'git diff -- /Users/ahirice/Documents/git/claude-ville/src/Widget.tsx',
        { max: 64 },
    );

    assert.equal(formatted, 'git diff -- ~/Documents/git/claude-ville/src/Widget.tsx');
    assert.doesNotMatch(formatted, /\/(?:Users|home)\//);
});

test('formatToolDetail uses ordinary truncation for non-path details', () => {
    assert.equal(formatToolDetail('Searching for matching symbols', { max: 12 }), 'Searching f…');
});

test('a detached sidebar age resumes on reattachment and stops on unsubscribe', async t => {
    const { subscribeElapsedText } = await import('../../claudeville/src/presentation/shared/Formatters.js');
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
    const node = { isConnected: true };
    const stop = subscribeElapsedText(node, now => now);
    node.isConnected = false;
    t.mock.timers.tick(5000);
    assert.equal(node.textContent, '1000');
    node.isConnected = true;
    t.mock.timers.tick(1000);
    assert.equal(node.textContent, '7000');
    stop();
    t.mock.timers.tick(1000);
    assert.equal(node.textContent, '7000');
});

test('Formatters preserves split quota windows, countdowns and credential statuses', () => {
    const now = Date.UTC(2026, 10, 26);
    const resetsAt = now + 25 * 60 * 60_000;
    const { weekly, fiveHour } = codexWindows({
        usedPercent: 100,
        weekly: { usedPercent: 17, resetsAt: resetsAt / 1000 },
        fiveHour: { usedPercent: 100, resetsAt: now },
    }, now);
    assert.equal(weekly.leftPercent, 83);
    assert.equal(fiveHour, null);
    assert.equal(formatResetCountdown(weekly.resetsAt, now), 'Resets 1d 1h');
    assert.equal(formatResetCountdown(null, now), '');
    assert.equal(quotaAuthFailed(quotaErrorStatus('401')), true);
    assert.equal(quotaAuthFailed(quotaErrorStatus('invalid-credential')), true);
    assert.equal(quotaAuthFailed(quotaErrorStatus('429')), false);
});
