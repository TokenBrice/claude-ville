import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeTempDir } from './support/tmp.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hookPath = path.join(repoRoot, 'scripts/agent-hooks/claude-hook.cjs');
const { hooks } = JSON.parse(readFileSync(path.join(repoRoot, '.claude/settings.json'), 'utf8'));
const SPAWN_TIMEOUT_MS = 5000;
const require = createRequire(import.meta.url);
const { denyReason, mapClaudeHookEvent, runIngest } = require(hookPath);
const { mapAntigravityHookEvent } = require('../agent-hooks/antigravity-hook.cjs');
const { truncatePromptDetail } = require('../../claudeville/adapters/hooks.js');
const addedHookKinds = [
  'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop',
  'UserPromptSubmit', 'PermissionRequest', 'Notification'
];

function run(mode, input, options = {}) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [hookPath, mode], {
    cwd: repoRoot,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    ...options
  });
  return { ...result, elapsed: performance.now() - started };
}

function bash(command) {
  return { hook_event_name: 'PreToolUse', cwd: repoRoot, tool_name: 'Bash', tool_input: { command } };
}

const deniedCommands = [
  ['git reset --hard HEAD~1', 'git reset'],
  ['git reset --merge ORIG_HEAD', 'git reset'],
  ['sudo env CI=1 git -C "a directory" reset --keep HEAD', 'git reset'],
  ["# don't\ngit reset --hard", 'git reset'],
  ["echo ok # don't\r\ngit reset --hard", 'git reset'],
  ['echo abc#def; git reset --hard', 'git reset'],
  ['echo "#" && git reset --hard', 'git reset'],
  ['echo \\#; git reset --hard', 'git reset'],
  ['git status & git reset --hard', 'git reset'],
  ['echo ok |& git reset --hard', 'git reset'],
  ['(git reset --hard)', 'git reset'],
  ['{ git reset --hard; }', 'git reset'],
  ['CI=1 NOTE="two words" git reset --hard', 'git reset'],
  ['timeout -k 2 -s TERM 10s nice -n 5 command -p git reset --hard', 'git reset'],
  ['exec -a test nohup setsid stdbuf -o L time -f %E git reset --hard', 'git reset'],
  ['env -u HOME -- CI=1 sudo -u test git reset --hard', 'git reset'],
  ['git checkout -- "path with spaces.js"', 'git checkout'],
  ['git checkout main -- src/app.js', 'git checkout'],
  ['git checkout .', 'git checkout'],
  ['git checkout ./', 'git checkout'],
  ['git checkout -f', 'git checkout'],
  ['git checkout --force', 'git checkout'],
  ['git checkout --ours file.js', 'git checkout'],
  ['git checkout --theirs file.js', 'git checkout'],
  ['git checkout --pathspec-from-file=paths.txt', 'git checkout'],
  ['git checkout --pathspec-from-file paths.txt', 'git checkout'],
  ['git checkout HEAD file.js', 'git checkout'],
  ['git checkout HEAD "path with spaces.js"', 'git checkout'],
  ['git checkout main foo.js', 'git checkout'],
  ['git checkout -b feat origin/main src/a.js', 'git checkout'],
  ['git checkout -qf -b feat origin/main', 'git checkout'],
  ['git switch --discard-changes', 'git switch'],
  ['git switch -f', 'git switch'],
  ['git switch --force main', 'git switch'],
  ['git restore src/app.js', 'git restore'],
  ['git restore --staged --worktree src/app.js', 'git restore'],
  ['git restore --staged -W src/app.js', 'git restore'],
  ['git restore -SW src/app.js', 'git restore'],
  ['git restore -sSTABLE -- file.js', 'git restore'],
  ['git restore -S --no-staged file.js', 'git restore'],
  ['git restore -- -S', 'git restore'],
  ['git clean -f', 'git clean'],
  ['git clean -d', 'git clean'],
  ['git clean -x', 'git clean'],
  ['git clean -X', 'git clean'],
  ['git clean -fd -- -n', 'git clean'],
  ['git clean -fd -- --dry-run', 'git clean'],
  ['git clean -f -e -n', 'git clean'],
  ['git clean -f -efoo_n', 'git clean'],
  ['git clean -fen', 'git clean'],
  ['git clean -fe -n', 'git clean'],
  ['git clean -f --exclude -n', 'git clean'],
  ['git clean -f --exclude=-n', 'git clean'],
  ['git clean --dry-run --no-dry-run -f', 'git clean'],
  ['git stash drop', 'git stash'],
  ['git stash clear', 'git stash'],
  ['rm -rf node_modules/.cache', 'recursive forced removal'],
  ['rm -R --force "directory with spaces"', 'recursive forced removal'],
  ['rm -rf -- -f', 'recursive forced removal'],
  ['rm -r 2>&1 -f build', 'recursive forced removal'],
  ['xargs rm -rf', 'recursive forced removal'],
  ['xargs -0 -n 2 -- sudo rm --recursive -f', 'recursive forced removal'],
  ['find . -exec rm -rf {} \\;', 'recursive forced removal'],
  ['find . -execdir env CI=1 /bin/rm -Rf {} +', 'recursive forced removal'],
  ['git status\nrm -rf build', 'recursive forced removal'],
  ['git status\rgit reset --hard', 'git reset'],
  ['git status\r\ngit reset --hard', 'git reset'],
  ['git reset \\\n--hard', 'git reset'],
  ["find . -name '*.tmp' -delete", 'find -delete'],
  ["find . -name '-delete' -delete", 'find -delete'],
  ["find . -exec printf '%s' '-delete' ';' -delete", 'find -delete'],
  ['find . -exec echo {} + -delete', 'find -delete'],
  ['git status && find . -delete', 'find -delete'],
  ['prettier --write .', 'prettier'],
  ['prettier -w src/', 'prettier'],
  ['npx prettier --write .', 'prettier'],
  ['npx --yes prettier@3 --write .', 'prettier'],
  ['npm exec --package prettier -- prettier -w .', 'prettier'],
  ['npm exec prettier -- --write .', 'prettier'],
  ['biome --write .', 'biome'],
  ['biome check --write .', 'biome'],
  ['pnpm dlx biome format --write .', 'biome'],
  ['pnpm exec prettier --write .', 'prettier'],
  ['yarn prettier --write .', 'prettier'],
  ['yarn dlx prettier --write .', 'prettier'],
  ['yarn run eslint --fix src/', 'eslint'],
  ['eslint --fix src/', 'eslint'],
  ['bunx eslint --fix src/', 'eslint'],
  ['kill 123', 'kill'],
  ['env SIGNAL=TERM pkill node', 'pkill'],
  ['sudo killall node', 'killall'],
  ['fuser -k 4000/tcp', 'fuser'],
  ['fuser -km 4000/tcp', 'fuser'],
  ['fuser -uk 4000/tcp', 'fuser'],
  ['fuser --kill 4000/tcp', 'fuser'],
  ['xargs kill', 'xargs kill'],
  ['xargs -r kill -9', 'xargs kill'],
  ['xargs -I{} kill {}', 'xargs kill'],
  ['xargs -rI "{}" /bin/kill "{}"', 'xargs kill'],
  ['xargs -E "" kill', 'xargs kill'],
  ['xargs --max-args 1 -- kill', 'xargs kill'],
  ['lsof -ti :4000 | xargs kill', 'process lookup pipeline'],
  ['lsof -ti :4000 |& xargs kill', 'process lookup pipeline'],
  ['fuser 4000/tcp | xargs -r kill', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs env kill', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs env -C /tmp kill', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs sudo kill', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs -r nice kill -9', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs timeout 5 kill', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs pkill', 'process lookup pipeline'],
  ['lsof -ti :4000 | xargs killall node', 'process lookup pipeline'],
  ['fuser 4000/tcp | xargs env kill', 'process lookup pipeline'],
  ['xargs -r nohup time command pkill', 'xargs kill'],
  ['xargs --max-args 1 -- /usr/bin/env MODE=test sudo -u root nice -n 2 timeout -s TERM 5 /bin/kill', 'xargs kill'],
  ["cat <<'EOF'\ngit restore sample.txt\nEOF\ngit restore real.txt", 'git restore'],
  ["cat <<EOF\ndon't\nEOF\ngit reset --hard", 'git reset'],
  ['cat <<EOF\nvalue: $(git reset --hard)\nEOF', 'git reset'],
  ['cat <<EOF\nvalue: `rm -rf build`\nEOF', 'recursive forced removal'],
  ['cat <<< "text"\ngit reset --hard', 'git reset'],
  ['echo $((x << 2))\nrm -rf y', 'recursive forced removal'],
  ['echo $((x << 2)) $((y << 3))\ngit reset --hard', 'git reset'],
  ['cat <<EOF\nrm -rf y', 'recursive forced removal'],
  ['bash <<EOF\nrm -rf x\nEOF', 'recursive forced removal'],
  ["bash <<'EOF'\nrm -rf x\nEOF", 'recursive forced removal'],
  ['sh <<EOF\ngit reset --hard\nEOF', 'git reset'],
  ['zsh <<EOF\nrm -rf x\nEOF', 'recursive forced removal'],
  ['dash <<EOF\nrm -rf x\nEOF', 'recursive forced removal'],
  ['ksh <<EOF\nrm -rf x\nEOF', 'recursive forced removal'],
  ['ssh host <<EOF\nrm -rf x\nEOF', 'recursive forced removal'],
  ['sudo /bin/bash -s <<EOF\nrm -rf x\nEOF', 'recursive forced removal'],
  ['<<EOF bash\nrm -rf x\nEOF', 'recursive forced removal'],
  ['cat <<EOF | bash\nrm -rf x\nEOF', 'recursive forced removal']
];

test('guard identifies each destructive command class', () => {
  for (const [command, reason] of deniedCommands) {
    assert.match(denyReason(command), new RegExp(reason), command);
  }
});

test('guard allows documented safe cases', () => {
  for (const command of [
    '# comment; git reset --hard',
    'git status # comment; git reset --hard',
    'echo "# comment; git reset --hard"',
    'command -v kill',
    'command -V git reset --hard',
    'NOTE="git reset --hard" git status',
    'git restore --staged "path with spaces.js"',
    'git restore -S src/app.js',
    'git restore -qS -- -W',
    'git restore -S -sWIP -- file.js',
    'git restore -SW --no-worktree file.js',
    'git clean -nfd',
    'git clean --dry-run -fdx',
    'git clean -n -e foo -f',
    'git clean -ne foo -f',
    'git clean -n -efoo -f',
    'git clean -- -f',
    'git clean -efn',
    'git checkout -b feat origin/main',
    'git checkout -B feat origin/main',
    'git checkout -bfeat origin/main',
    'git checkout --orphan docs',
    'git checkout HEAD~1',
    'git checkout main',
    'git checkout --conflict diff3 main',
    'git switch -cfeat origin/main',
    'git switch --detach HEAD~1',
    'rm -r build',
    'rm -r -- -f',
    'rm -- -rf',
    'xargs rm -r -- -f',
    'xargs echo rm -rf',
    'find . -exec echo rm -rf {} +',
    'find . -exec rm -r -- -f {} +',
    "find . -name '*.tmp' -print",
    "find . -name '-delete' -print",
    "find . -ipath '-delete' -printf '-delete'",
    "find . -fprintf '-delete' '-delete'",
    "find . -exec printf '%s' + '-delete' ';'",
    "find . -exec echo '-delete' {} +",
    "find . -ok echo {} + '-delete' ';'",
    'npx prettier --check .',
    'npm exec -- prettier --check .',
    'pnpm dlx biome check .',
    'pnpm exec prettier --check .',
    'yarn dlx prettier --check .',
    'eslint src/',
    'eslint --fix-dry-run src/',
    'prettier -- --write',
    'fuser -m 4000/tcp',
    'kill -0 123',
    'kill -l',
    'xargs kill -0',
    'sudo /bin/kill -l TERM',
    'xargs grep -n kill',
    'xargs rg kill',
    'xargs env grep -n kill',
    'xargs env --chdir kill grep -n kill',
    'xargs timeout 5 rg kill',
    'xargs command -v kill',
    'xargs -I kill grep kill',
    'xargs --arg-file kill grep -n kill',
    'xargs -E "" grep kill',
    'lsof -ti :4000 | xargs grep -n kill',
    'fuser 4000/tcp | xargs rg kill',
    'printf "%s\\n" "quoted value"',
    'printf "%s" "first line\nrm -rf build"',
    'printf "%s" first\\\nline',
    "cat <<'EOF'\ngit restore sample.txt\nEOF",
    'cat <<"EOF"\ngit reset --hard\nEOF',
    "cat <<-'EOF'\n\tgit restore sample.txt\n\tEOF",
    'cat <<\\EOF\ngit restore sample.txt\nEOF',
    'cat <<EOF\ngit reset --hard\nEOF',
    'cat <<-END\n\trm -rf build\n\tEND',
    "cat <<'END' <<EOF\n$(git reset --hard)\nEND\nrm -rf build\nEOF",
    'cat <<EOF\ngit reset --hard\n$(echo ok)\nEOF',
    'cat > f <<EOF\nrm -rf x\nEOF',
    'sh -c true; cat > f <<EOF\nrm -rf x\nEOF',
    'echo $((x << 2))\necho ok',
    'bash <<EOF\necho ok\nEOF'
  ]) {
    assert.equal(denyReason(command), null, command);
  }
});

test('guard CLI reports denials on stderr and stays silent on allowed commands', () => {
  for (const command of ['git restore file.js', 'xargs rm -rf', 'kill 123', 'git status', 'kill -0 123']) {
    const result = run('guard', bash(command));
    const reason = denyReason(command);
    assert.equal(result.status, reason ? 2 : 0, command);
    assert.equal(result.stdout, '', command);
    assert.equal(result.stderr, reason
      ? `claudeville-hook: blocked ${reason}; AGENTS.md Git Hygiene forbids this — ask the operator.\n`
      : '', command);
  }
});

test('all modes fail open on malformed input', () => {
  for (const mode of ['session', 'guard', 'check-js', 'ingest']) {
    const result = run(mode, '{not json');
    assert.equal(result.status, 0, mode);
  }
});

test('check-js exits 2 on a syntax error so the agent sees it', () => {
  const result = run('check-js', {
    cwd: repoRoot,
    tool_input: { file_path: 'scripts/tests/agent-hooks.test.mjs' }
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');

  const fixtureDir = makeTempDir('claudeville-hook-');
  try {
    for (const file_path of ['missingSyntaxError.js', 'missing\nSyntaxError: file.js']) {
      const missing = run('check-js', { cwd: fixtureDir, tool_input: { file_path } });
      assert.equal(missing.status, 0);
      assert.match(missing.stderr, /MODULE_NOT_FOUND|ENOENT/);
    }

    writeFileSync(path.join(fixtureDir, 'invalid.js'), 'const = broken;\n');
    const preload = path.join(fixtureDir, 'slow.cjs');
    writeFileSync(preload, "if (process.execArgv.includes('--check')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.CHECK_DELAY));\n");
    const delayedCheck = (ms) => run('check-js', { cwd: fixtureDir, tool_input: { file_path: 'invalid.js' } }, {
      env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, CHECK_DELAY: String(ms) }
    });
    const invalid = delayedCheck(250);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /^\s*SyntaxError:/m);

    // A check that outlives the hook's budget never blocks the edit.
    const slow = delayedCheck(3000);
    assert.equal(slow.status, 0);
    assert.match(slow.stderr, /ETIMEDOUT/);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('session prints repository status, package version, and maintained-server warning', () => {
  const cwd = path.join(repoRoot, 'claudeville');
  const result = run('session', { cwd, hook_event_name: 'SessionStart', tool_input: {} }, { cwd });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.split('\n')[0], `ClaudeVille v${require('../../package.json').version}`);
  assert.match(result.stdout, /maintained server: http:\/\/localhost:4000 \(do not start\/stop\)/);
});

test('session distinguishes a delayed clean status, dirty output, Git failure and a timeout', (t) => {
  const cwd = makeTempDir('claudeville-hook-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = path.join(cwd, 'git');
  const status = (script) => {
    writeFileSync(git, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const result = run('session', { cwd }, {
      env: { ...process.env, PATH: `${cwd}${path.delimiter}${process.env.PATH}` }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n')[1];
  };
  assert.equal(status('exec sleep 0.25'), '(clean)');
  assert.equal(status('echo " M file.js"'), ' M file.js');
  assert.equal(status('exit 128'), '(git status unavailable/timed out)');
  assert.equal(status('exec sleep 3'), '(git status unavailable/timed out)');
});

test('ingest skips blank fields and retains only the first nonempty allowlisted value', () => {
  const event = { hook_event_name: 'PreToolUse', session_id: 's' };
  const tool_input = { command: ' \t ', file_path: '', pattern: 'match', description: 'other' };
  assert.deepEqual(mapClaudeHookEvent({ ...event, tool_input }).input, { pattern: 'match' });
  assert.equal(mapClaudeHookEvent({ ...event, tool_input: { command: ' ', prompt: 'private' } }).input, null);
});

test('ingest maps Claude lifecycle fixtures to allowlisted normalized payloads', () => {
  const base = {
    session_id: ' session-123 ',
    cwd: '/tmp/project',
    tool_name: 'Bash',
    prompt: 'never forward me',
    transcript_path: '/secret/transcript',
    tool_input: {
      command: 'deploy token=supersecretvalue --note ' + 'x'.repeat(220),
      prompt: 'never forward this either',
      file_content: 'private source'
    }
  };
  const pre = mapClaudeHookEvent({ ...base, hook_event_name: 'PreToolUse' }, 123456);
  assert.deepEqual(pre, {
    provider: 'claude',
    sessionId: 'session-123',
    kind: 'PreToolUse',
    tool: 'Bash',
    input: { command: 'deploy token=[REDACTED] --note [REDACTED]' },
    cwd: '/tmp/project',
    ts: 123456
  });
  assert.equal(JSON.stringify(pre).includes('never forward'), false);

  const pattern = mapClaudeHookEvent({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_input: { pattern: 'safe words '.repeat(30), prompt: 'not allowed' }
  }, 123456);
  assert.equal(pattern.input.pattern.length, 200);
  assert.equal(pattern.input.pattern.endsWith('…'), true);

  const post = mapClaudeHookEvent({
    ...base,
    hook_event_name: 'PostToolUse',
    tool_input: { file_path: '/tmp/example.js', content: 'not allowed' }
  }, 123457);
  assert.equal(post.kind, 'PostToolUse');
  assert.deepEqual(post.input, { file_path: '/tmp/example.js' });

  const stop = mapClaudeHookEvent({
    session_id: 'session-123',
    hook_event_name: 'Stop',
    cwd: '/tmp/project',
    stop_hook_active: true
  }, 123458);
  assert.deepEqual(stop, {
    provider: 'claude',
    sessionId: 'session-123',
    kind: 'Stop',
    tool: null,
    input: null,
    cwd: '/tmp/project',
    ts: 123458
  });
  assert.equal(mapClaudeHookEvent({ ...base, hook_event_name: 'Notification' }), null);
  assert.equal(mapClaudeHookEvent({ ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt' }), null);
  assert.equal(mapClaudeHookEvent({ ...base, hook_event_name: 'Unknown' }), null);
  for (const kind of addedHookKinds) {
    const mapped = mapClaudeHookEvent({
      ...base,
      hook_event_name: kind,
      notification_type: 'permission_prompt',
      message: 'private notification prose',
      agent_id: 'private child identity'
    }, 123459);
    const child = ['SubagentStop', 'PermissionRequest', 'Notification'].includes(kind);
    if (child) assert.match(mapped.childRef, /^[a-f0-9]{64}$/);
    assert.deepEqual(mapped, { ...pre, kind, ts: 123459, ...(child ? { fromSubagent: true, childRef: mapped.childRef } : {}) });
    assert.equal(JSON.stringify(mapped).includes('private'), false);
  }
});

test('committed hooks pass the project path as one argument and only ingest asynchronously on opt-in', () => {
  const projectDir = '/project with spaces';
  const modes = { SessionStart: 'session', PreToolUse: 'guard', PostToolUse: 'check-js' };
  for (const kind of [...addedHookKinds, 'PreToolUse', 'PostToolUse', 'Stop']) {
    const commands = hooks[kind].flatMap(entry => entry.hooks);
    const expectedModes = new Set(modes[kind] ? [modes[kind], 'ingest'] : ['ingest']);
    assert.equal(commands.length, expectedModes.size, kind);
    for (const hook of commands) {
      // Capture the shell's actual argv without sending any events to the local server.
      const argv = (enabled) => {
        const result = spawnSync('sh', ['-c', `node() { printf '%s\\n' "$@"; }\n${hook.command}`], {
          encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS,
          env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir, CLAUDEVILLE_DOGFOOD_HOOKS: enabled }
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const enabledArgs = argv('1');
      const [, mode] = enabledArgs.split('\n');
      assert.ok(expectedModes.delete(mode), kind);
      assert.equal(enabledArgs, `${projectDir}/scripts/agent-hooks/claude-hook.cjs\n${mode}\n`, kind);
      assert.equal(hook.type, 'command');
      assert.equal(hook.timeout, 10);
      assert.equal(hook.async, mode === 'ingest' ? true : undefined);
      assert.equal(hook.onFailure, mode === 'guard' ? 'block' : undefined);
      assert.equal(argv(''), mode === 'ingest' ? '' : enabledArgs, kind);
    }
  }
  assert.equal(hooks.Notification[0].matcher, 'permission_prompt');
});

test('committed Bash guard blocks from a subdirectory with a spaced project path and defaults to the root cwd', (t) => {
  const dir = makeTempDir('claudeville-hook-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project with spaces');
  symlinkSync(repoRoot, project, 'dir');
  const guard = hooks.PreToolUse.find(entry => entry.matcher === 'Bash').hooks[0];
  for (const [cwd, projectDir] of [[path.join(repoRoot, 'claudeville'), project], [repoRoot, undefined]]) {
    const result = spawnSync('sh', ['-c', guard.command], {
      cwd, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS,
      input: JSON.stringify(bash('git reset --hard')),
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir }
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^claudeville-hook: blocked git reset/);
  }
});

test('both hook clients redact credentials before posting', () => {
  const command = `env app_secret='short secret' db_password="short password" passwd=short token=short api-key=short node app.js`;
  const expected = 'env app_secret=[REDACTED] db_password=[REDACTED] passwd=[REDACTED] token=[REDACTED] api-key=[REDACTED] node app.js';
  const claude = mapClaudeHookEvent({ hook_event_name: 'PreToolUse', session_id: 's', tool_input: { command } });
  const agy = mapAntigravityHookEvent({
    hookEventName: 'PostToolUse', conversationId: 's', toolCall: { args: { CommandLine: command } },
  });
  assert.equal(claude.input.command, expected);
  assert.equal(agy.input.CommandLine, expected);
  assert.equal(truncatePromptDetail(command), expected);
  assert.equal(mapClaudeHookEvent({ hook_event_name: 'constructor', session_id: 's' }), null);
});

test('enabled added hooks retain redaction, authentication, and the 150 ms request timeout', () => {
  for (const kind of addedHookKinds) {
    let posted = null;
    let options = null;
    const handlers = {};
    let destroyed = false;
    const request = (value) => {
      options = value;
      return {
        on(event, listener) { handlers[event] = listener; },
        end(body) { posted = JSON.parse(body); },
        destroy() { destroyed = true; }
      };
    };
    assert.equal(runIngest({
      env: { CLAUDEVILLE_DOGFOOD_HOOKS: '1', CLAUDEVILLE_INGEST_TOKEN: 'synthetic-token' },
      read: () => ({
        hook_event_name: kind,
        notification_type: 'permission_prompt',
        session_id: 'session-added',
        cwd: '/tmp/project',
        tool_input: { command: 'npm test token=secret', content: 'private' }
      }),
      request,
      now: () => 123460
    }), 0);
    assert.equal(posted.kind, kind);
    assert.deepEqual(posted.input, { command: 'npm test token=[REDACTED]' });
    assert.equal(options.timeout, 150);
    assert.equal(options.headers['X-ClaudeVille-Ingest-Token'], 'synthetic-token');
    handlers.timeout();
    assert.equal(destroyed, true);
    assert.doesNotThrow(() => handlers.error(new Error('offline')));
  }
});

test('ingest flag unset exits zero without reading input or opening a request', () => {
  let read = false;
  let requested = false;
  assert.equal(runIngest({
    env: {},
    read: () => { read = true; },
    request: () => { requested = true; }
  }), 0);
  assert.equal(read, false);
  assert.equal(requested, false);

  const result = run('ingest', '{not json', { env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

// Keep normal-case latency budgets independent of the CLI and test timeouts.
// Interleave bare Node startups to account for machine load in the median.
const HOOK_RUN_BUDGET_MS = 500;
const HOOK_MEDIAN_OVER_BASELINE_MS = 250;

function medianMs(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// One bare `node -e ''` spawn: the load-dependent floor under every timing.
function bareNodeMs() {
  const started = performance.now();
  spawnSync(process.execPath, ['-e', ''], { cwd: repoRoot, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS });
  return performance.now() - started;
}

test('each hook mode stays under 500 ms per run and within a fixed budget over bare node startup', () => {
  // A fresh checkout (CI) can leave the index's stat data stale, so `git status`
  // must re-read tracked content (~100 MB of sprites) before it can answer.
  // Refresh once so the runs time the hook.
  spawnSync('git', ['update-index', '-q', '--refresh'], { cwd: repoRoot, stdio: 'ignore' });
  const fixtures = {
    session: { cwd: repoRoot, hook_event_name: 'SessionStart', tool_input: {} },
    guard: bash('git status --short'),
    'check-js': { cwd: repoRoot, tool_input: { file_path: 'scripts/agent-hooks/claude-hook.cjs' } },
    ingest: { cwd: repoRoot, tool_input: {} }
  };
  for (const [mode, fixture] of Object.entries(fixtures)) {
    const elapsed = [];
    const baseline = [];
    for (let runNumber = 1; runNumber <= 10; runNumber += 1) {
      baseline.push(bareNodeMs());
      const result = run(mode, fixture);
      assert.equal(result.status, 0, `${mode} run ${runNumber}`);
      assert.ok(result.elapsed < HOOK_RUN_BUDGET_MS, `${mode} run ${runNumber} took ${result.elapsed.toFixed(1)} ms`);
      elapsed.push(result.elapsed);
    }
    const hookMedian = medianMs(elapsed);
    const baselineMedian = medianMs(baseline);
    assert.ok(
      hookMedian - baselineMedian < HOOK_MEDIAN_OVER_BASELINE_MS,
      `${mode} median ${hookMedian.toFixed(1)} ms is ${(hookMedian - baselineMedian).toFixed(1)} ms over the `
        + `${baselineMedian.toFixed(1)} ms bare-node median (budget ${HOOK_MEDIAN_OVER_BASELINE_MS} ms)`
    );
  }
});

test('added hook mappings and enabled sender fit the latency budget over bare node startup, offline', () => {
  // Inject transport only: exercise opt-in ingestion and its real redaction,
  // payload serialization, and process startup without touching port 4000.
  const runner = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { runIngest } = require(${JSON.stringify(hookPath)});
    const kinds = JSON.parse(fs.readFileSync(0, 'utf8'));
    const posted = [];
    for (const kind of kinds) {
      runIngest({
        env: { CLAUDEVILLE_DOGFOOD_HOOKS: '1' },
        read: () => ({ hook_event_name: kind, session_id: 'latency-fixture', notification_type: 'permission_prompt' }),
        request: (options) => {
          assert.equal(options.timeout, 150);
          return { on() {}, end(body) { posted.push(JSON.parse(body).kind); } };
        }
      });
    }
    assert.deepEqual(posted, kinds);
  `;
  const elapsed = [];
  const baseline = [];
  for (let runNumber = 1; runNumber <= 10; runNumber += 1) {
    baseline.push(bareNodeMs());
    const started = performance.now();
    const result = spawnSync(process.execPath, ['-e', runner], {
      cwd: repoRoot, input: JSON.stringify(addedHookKinds), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS
    });
    const duration = performance.now() - started;
    assert.equal(result.status, 0, result.stderr);
    assert.ok(duration < HOOK_RUN_BUDGET_MS, `added hooks run ${runNumber} took ${duration.toFixed(1)} ms`);
    elapsed.push(duration);
  }
  const hookMedian = medianMs(elapsed);
  const baselineMedian = medianMs(baseline);
  assert.ok(
    hookMedian - baselineMedian < HOOK_MEDIAN_OVER_BASELINE_MS,
    `added hooks median ${hookMedian.toFixed(1)} ms is ${(hookMedian - baselineMedian).toFixed(1)} ms over the `
      + `${baselineMedian.toFixed(1)} ms bare-node median (budget ${HOOK_MEDIAN_OVER_BASELINE_MS} ms)`
  );
});

test('Claude child approvals and completions share a session-local reference without private ids', () => {
  const child = { session_id: 'lead', agent_id: 'private child', notification_type: 'permission_prompt' };
  const ref = mapClaudeHookEvent({ ...child, hook_event_name: 'PermissionRequest' }).childRef;
  assert.notEqual(ref, mapClaudeHookEvent({ ...child, hook_event_name: 'Stop', agent_id: 'sibling' }).childRef);
  for (const hook_event_name of ['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'PermissionRequest', 'Notification']) {
    const mapped = mapClaudeHookEvent({ ...child, hook_event_name });
    assert.equal(mapped.childRef, ref);
    assert.equal(mapped.fromSubagent, true);
    assert.equal(JSON.stringify(mapped).includes('private child'), false);
  }
});

test('credential scrubbing bounds long inputs without exposing partial tokens or quoted values', () => {
  const { redactSecrets, scrubCredentials } = require('../../claudeville/adapters/lib/hookRedaction.js');
  const sha = 'abcdef12'.repeat(5);
  const command = `git ${sha} https://me:pw@host Authorization: Bearer abc --token def DB_API_KEY='a b' ghp_${'x'.repeat(36)}`;
  assert.equal(scrubCredentials(command),
    `git ${sha} https://[redacted]@host Authorization: Bearer [redacted] --token [redacted] DB_API_KEY=[redacted] [redacted]`);
  assert.equal(redactSecrets(command),
    'git [REDACTED] https://[REDACTED]@host Authorization: Bearer [REDACTED] --token [REDACTED] DB_API_KEY=[REDACTED] [REDACTED]');
  for (const scrub of [scrubCredentials, redactSecrets]) {
    assert.doesNotMatch(scrub('A'.repeat(70) + '_TOKEN_SUFFIX=private'), /private/);
    assert.doesNotMatch(scrub('SECRET_' + 'X'.repeat(70) + '=private'), /private/);
    for (const tail of ['https://alice:pw@host', 'ghp_' + 'x'.repeat(36), 'TOKEN="pw a long secret"', '--token "pw a long secret"']) {
      assert.doesNotMatch(scrub('ok '.repeat(1361) + tail), /alice|ghp_|pw/);
    }
    for (const blob of ['token-'.repeat(1366), 'abcdef'.repeat(10240), 'token-'.repeat(680) + ' end']) {
      const times = Array.from({ length: 5 }, () => {
        const start = performance.now();
        const result = scrub(blob);
        const elapsed = performance.now() - start;
        assert.ok(result.length <= 4096);
        return elapsed;
      });
      assert.ok(times.sort((a, b) => a - b)[2] < 10, `median redaction time: ${times[2]} ms`);
    }
  }
});
