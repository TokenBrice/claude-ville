import assert from 'node:assert/strict';
import test from 'node:test';
import gitEvents from '../../claudeville/adapters/gitEvents.js';

const { extractCommand, extractGitEventsFromCommandSource, parseGitEventsFromCommand: parse } = gitEvents;
const push = 'git push origin main';
const update = '1234567..abcdef0  main -> main';
const limit = 64 * 1024;

test('push output with 64,000 leading spaces parses in under 25 ms', (t) => {
  const [expected] = parse(push, { output: 'progress\n   ' + update });
  assert.deepEqual(expected.refs, [{ src: 'main', dst: 'main', status: 'ok', sha: 'abcdef0' }]);
  assert.equal(expected.status, 'success');
  const padding = ' '.repeat(64_000);
  // A failed ref match used to retry every split of the indentation.
  for (const output of [padding + 'progress\n   ' + update, padding + update]) {
    // Use the median so a single scheduler pause in the parallel suite is harmless.
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const [actual] = parse(push, { output });
      samples.push(performance.now() - start);
      assert.deepEqual(actual, expected);
    }
    const median = samples.sort((a, b) => a - b)[1];
    t.diagnostic(`Parsed padded output in ${median.toFixed(2)} ms (median)`);
    assert.ok(median < 25, `Expected <25 ms, took ${median.toFixed(2)} ms`);
  }
});

test('push preserves porcelain space flags, rejections and deleted refs', () => {
  const [porcelain] = parse('git push --porcelain', {
    output: ' \trefs/heads/main:refs/heads/main\t1234567..abcdef0',
  });
  assert.deepEqual(porcelain.refs, [{ src: 'main', dst: 'main', status: 'ok', sha: 'abcdef0' }]);

  const reason = '! [rejected] main -> main (non-fast-forward)';
  const [rejected] = parse(push + ' || true', { output: '   ' + reason, exitCode: 0 });
  assert.equal(rejected.success, false);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, reason);
  assert.deepEqual(rejected.refs, [{ src: 'main', dst: 'main', status: 'rejected' }]);

  const [deleted] = parse('git push origin --delete old', { output: '  - [deleted] old' });
  assert.deepEqual(deleted.refs, [{ src: '', dst: 'old', status: 'ok', deleted: true }]);
  assert.equal(deleted.deleted, true);
});

test('command source and completion preserve commit, push and PR evidence in order', () => {
  const command = 'git commit -m "Keep this" && git push origin main && gh pr create --fill';
  const commitLine = '[main (root-commit) abcdef0] Keep this';
  const url = 'https://github.com/demo/team/pull/42';
  const lines = [commitLine, 'To repo', '   ' + update, url];
  const events = extractGitEventsFromCommandSource({
    cmd: ['bash', '-lc', ' '.repeat(64_000) + command],
    result: { content: [lines[1], lines[2], { text: url }] },
  }, { output: commitLine });
  assert.deepEqual(events, parse(command, { output: lines.join('\n') }));
  assert.deepEqual(events.map(event => [event.type, event.success]), [
    ['commit', true], ['push', true], ['pr', true],
  ]);
  const [commit, pushed, pr] = events;
  assert.equal(commit.branch, 'main');
  assert.equal(commit.sha, 'abcdef0');
  assert.equal(commit.label, 'Keep this');
  assert.equal(pushed.remote, 'origin');
  assert.deepEqual(pushed.refs, [{ src: 'main', dst: 'main', status: 'ok', sha: 'abcdef0' }]);
  assert.equal(pr.command, 'gh pr create');
  assert.equal(pr.action, 'create');
  assert.equal(pr.url, url);
});

test('identical push reports in the completion and command source belong to separate pushes', () => {
  const output = 'To repo\n   ' + update;
  const events = extractGitEventsFromCommandSource({
    command: 'git push origin main; git push backup main',
    output,
  }, { output });
  assert.deepEqual(events.map(event => [event.remote, event.status, event.refs[0].sha]), [
    ['origin', 'success', 'abcdef0'], ['backup', 'success', 'abcdef0'],
  ]);
});

test('output collection counts separators, ignores duplicates and stops at 64 KiB', () => {
  const prefix = 'x'.repeat(limit - update.length - 1);
  const result = { content: [prefix, prefix, update] };
  Object.defineProperty(result, 'stderr', {
    enumerable: true,
    get() { assert.fail('read beyond the output budget'); },
  });
  const [event] = parse(push, { result });
  assert.equal(event.refs[0].sha, 'abcdef0');
  assert.equal(event.stderr, '1234567..abcdef0 main -> main');
  const split = { output: prefix, result: { content: [update], get stderr() { assert.fail('read past limit'); } } };
  assert.deepEqual(parse(push, split), [event]);

  const source = { command: push, get output() { assert.fail('read source after truncation'); } };
  const [truncated] = extractGitEventsFromCommandSource(source, {
    output: update + '\n' + 'x'.repeat(limit) + '\n ! [rejected] main -> main',
    stderr: '! [rejected] main -> main',
    exitCode: 1,
  });
  // Dedicated stderr reserve preserves rejection even when stdout fills the main budget.
  assert.equal(truncated.success, false);
  assert.equal(truncated.status, 'rejected');

  // Truncated stdout without stderr still cannot override an explicit failing push exit.
  const [truncatedNoStderr] = parse(push, {
    output: update + '\n' + 'x'.repeat(limit),
    exitCode: 1,
  });
  assert.equal(truncatedNoStderr.success, false);
  assert.notEqual(truncatedNoStderr.status, 'success');

  // Large heredoc body followed by commit and push still parses cleanly.
  const heredocCmd = `cat <<'EOF' > notes.txt\n${'a'.repeat(78_000)}\nEOF\ngit commit -m "Keep" && git push origin main`;
  const heredocEvents = parse(heredocCmd, {
    output: '[main abcdef0] Keep\nTo repo\n   ' + update,
    exitCode: 0,
  });
  assert.deepEqual(heredocEvents.map(e => [e.type, e.success]), [['commit', true], ['push', true]]);
});

test('oversized shell scripts and argv cannot produce events from a partial command', () => {
  const atLimit = push.padStart(limit);
  assert.deepEqual(parse(atLimit), parse(push));
  const oversized = push.padEnd(limit) + '--dry-run';
  assert.deepEqual(parse(oversized, { exitCode: 0 }), []);
  assert.deepEqual(extractGitEventsFromCommandSource({ command: oversized }), []);
  assert.equal(extractCommand(['bash', '-lc', oversized]), null);
  assert.equal(extractCommand(['git', 'push', 'origin', 'a'.repeat(limit)]), null);
});
