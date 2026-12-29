#!/usr/bin/env node

if (require.main === module && process.argv[2] === 'ingest' && process.env.CLAUDEVILLE_DOGFOOD_HOOKS !== '1') {
  return;
}

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readInput, pickIngestInput, postIngestEvent, redactToolName } = require('./ingest-client.cjs');

const MODES = new Set(['session', 'guard', 'check-js', 'ingest']);
const SHELL_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ssh']);

function parseArgs(argv = process.argv.slice(2)) {
  const mode = argv[0] || '';
  return { mode: MODES.has(mode) ? mode : '' };
}

function shellParts(command) {
  const parts = [];
  const pendingHeredocs = [];
  let tokens = [];
  let token = '';
  let quote = '';
  let quoted = false;
  let escaped = false;

  function finishToken() {
    if (token || quoted) tokens.push(token);
    token = '';
    quoted = false;
  }

  function finishPart(operator) {
    finishToken();
    if (tokens.length) parts.push({ tokens, operator });
    tokens = [];
  }

  function heredocRunsInShell(partIndex) {
    for (let i = partIndex; i < parts.length; i += 1) {
      if (parts[i].tokens.some((tok) => SHELL_EXECUTABLES.has(executableName(tok)))) return true;
      if (parts[i].operator !== '|' && parts[i].operator !== '|&') break;
    }
    return false;
  }

  function skipHeredocs(afterNewlineIndex) {
    let cursor = afterNewlineIndex;
    while (pendingHeredocs.length > 0 && cursor < command.length) {
      const { delimiter, stripTabs, delimQuoted, partIndex } = pendingHeredocs.shift();
      const bodyStart = cursor;
      let bodyEnd = command.length;
      let found = false;
      while (cursor < command.length) {
        const nextNl = command.indexOf('\n', cursor);
        const lineEnd = nextNl === -1 ? command.length : nextNl;
        let line = command.slice(cursor, lineEnd);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
        const lineStart = cursor;
        cursor = lineEnd + 1;
        if (candidate === delimiter) {
          bodyEnd = lineStart;
          found = true;
          break;
        }
      }
      if (!found) {
        pendingHeredocs.length = 0;
        return bodyStart - 1;
      }
      const body = command.slice(bodyStart, bodyEnd);
      if (heredocRunsInShell(partIndex)) {
        for (const part of shellParts(body)) parts.push(part);
      }
      // An unquoted delimiter permits expansion. Inspect simple command
      // substitutions without treating the surrounding document as Bash.
      if (!delimQuoted) {
        const substitutions = /(?<!\\)(?:\$\(([^()]*)\)|`([^`]*)`)/g;
        for (const match of body.matchAll(substitutions)) {
          for (const part of shellParts(match[1] ?? match[2])) parts.push(part);
        }
      }
    }
    pendingHeredocs.length = 0;
    return cursor - 1;
  }

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (escaped) {
      if (character !== '\n') token += character;
      escaped = false;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = '';
      else token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      quoted = true;
      continue;
    }
    if (character === '#' && !token && !quoted) {
      while (index + 1 < command.length && !/[\r\n]/.test(command[index + 1])) index += 1;
      continue;
    }
    if (character === '<' && command[index - 1] !== '<' && command[index + 1] === '<' && command[index + 2] !== '<') {
      finishToken();
      let cursor = index + 2;
      let stripTabs = false;
      if (command[cursor] === '-') {
        stripTabs = true;
        cursor += 1;
      }
      while (cursor < command.length && (command[cursor] === ' ' || command[cursor] === '\t')) cursor += 1;
      let delimiter = '';
      let delimQuote = '';
      let delimQuoted = false;
      let delimEscaped = false;
      while (cursor < command.length) {
        const ch = command[cursor];
        if (delimEscaped) {
          delimiter += ch;
          delimEscaped = false;
          cursor += 1;
          continue;
        }
        if (ch === '\\' && delimQuote !== "'") {
          delimEscaped = true;
          delimQuoted = true;
          cursor += 1;
          continue;
        }
        if (delimQuote) {
          if (ch === delimQuote) delimQuote = '';
          else delimiter += ch;
          cursor += 1;
          continue;
        }
        if (ch === "'" || ch === '"') {
          delimQuote = ch;
          delimQuoted = true;
          cursor += 1;
          continue;
        }
        if (/[\s;&|<>()]/.test(ch)) break;
        delimiter += ch;
        cursor += 1;
      }
      if (delimiter || delimQuoted) pendingHeredocs.push({ delimiter, stripTabs, delimQuoted, partIndex: parts.length });
      index = cursor - 1;
      continue;
    }
    if (character === '\n' || character === '\r') {
      finishPart(character);
      if (character === '\r' && command[index + 1] === '\n') index += 1;
      if (pendingHeredocs.length > 0) index = skipHeredocs(index + 1);
      continue;
    }
    if (/\s/.test(character)) {
      finishToken();
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (pair === '&&' || pair === '||' || pair === '|&') {
      finishPart(pair);
      index += 1;
      continue;
    }
    const background = character === '&' && !/[<>]/.test(command[index - 1]) && command[index + 1] !== '>';
    if (background || character === ';' || character === '|' || character === '(' || character === ')') {
      finishPart(character);
      continue;
    }
    token += character;
  }
  finishPart(null);
  return parts;
}

const WRAPPER_OPERAND_OPTIONS = new Map([
  ['sudo', ['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt',
    '-C', '--chdir', '-T', '--command-timeout', '-R', '--chroot']],
  ['env', ['-u', '--unset', '-C', '--chdir', '-a', '--argv0']],
  ['nice', ['-n', '--adjustment']],
  ['timeout', ['-k', '--kill-after', '-s', '--signal']],
  ['time', ['-f', '--format', '-o', '--output']],
  ['nohup', []],
  ['command', []],
  ['exec', ['-a']],
  ['setsid', []],
  ['stdbuf', ['-i', '--input', '-o', '--output', '-e', '--error']],
]);

function commandTokens(tokens) {
  let index = 0;
  while (index < tokens.length) {
    if (tokens[index] === '{' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
      index += 1;
      continue;
    }
    const executable = executableName(tokens[index]);
    const operandOptions = WRAPPER_OPERAND_OPTIONS.get(executable);
    if (!operandOptions) break;
    index += 1;
    while (tokens[index]?.startsWith('-')) {
      const option = tokens[index++];
      if (option === '--') break;
      if (executable === 'command' && /^-[pVv]*[Vv]/.test(option)) return [];
      if (operandOptions.includes(option)) index += 1;
    }
    if (executable === 'timeout') index += 1; // Duration precedes the command.
  }
  return tokens.slice(index, tokens.at(-1) === '}' ? -1 : undefined);
}

function executableName(value = '') {
  return path.posix.basename(value.replaceAll('\\', '/'));
}

function gitCommand(tokens) {
  if (executableName(tokens[0]) !== 'git') return null;
  let index = 1;
  const optionsWithValues = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
  while (index < tokens.length && tokens[index].startsWith('-')) {
    const option = tokens[index];
    index += 1;
    if (optionsWithValues.has(option)) index += 1;
  }
  if (index >= tokens.length) return null;
  return { name: tokens[index], args: tokens.slice(index + 1) };
}

function hasShortOption(args, letter) {
  return args.some((argument) => /^-[^-]/.test(argument) && argument.slice(1).includes(letter));
}

function gitRestoresWorktree(args) {
  let staged = false;
  let worktree = false;
  for (const arg of optionsBeforeSeparator(args)) {
    // A source ref attached to -s can itself contain S or W.
    const flags = /^-([^-sU]*)/.exec(arg)?.[1] || '';
    if (arg === '--staged' || flags.includes('S')) staged = true;
    if (arg === '--worktree' || flags.includes('W')) worktree = true;
    if (arg === '--no-staged') staged = false;
    if (arg === '--no-worktree') worktree = false;
  }
  return !staged || worktree;
}

function gitDiscardsOnCheckout({ name, args }) {
  const checkout = name === 'checkout';
  const shortWithValue = checkout ? /^-([^-]*?)[bBU](.*)$/ : /^-([^-]*?)[cC](.*)$/;
  const longWithValue = checkout
    ? ['--orphan', '--conflict', '--inter-hunk-context']
    : ['--orphan', '--conflict', '--create', '--force-create'];
  let positionals = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') return checkout;
    if (arg === '--force' || (!checkout && arg === '--discard-changes')) return true;
    if (checkout && (['--ours', '--theirs', '--pathspec-from-file'].includes(arg)
      || arg.startsWith('--pathspec-from-file='))) return true;

    const short = shortWithValue.exec(arg);
    if (short ? short[1].includes('f') : hasShortOption([arg], 'f')) return true;
    if (short?.[2] === '' || longWithValue.includes(arg)) {
      index += 1;
    } else if (checkout && (!arg.startsWith('-') || arg === '-')) {
      positionals += 1;
      if (arg === '.' || arg === './' || positionals >= 2) return true;
    }
  }
  return false;
}

function writingFormatter(tokens, executable) {
  const npmExec = executable === 'npm' && tokens[1] === 'exec';
  const subcommand = npmExec
    || (executable === 'pnpm' && ['dlx', 'exec'].includes(tokens[1]))
    || (executable === 'yarn' && ['dlx', 'run'].includes(tokens[1]));
  let index = subcommand ? 2 : 1;
  const wrapped = subcommand || ['npx', 'bunx', 'yarn'].includes(executable);
  let separated = false;
  if (wrapped) {
    while (tokens[index]?.startsWith('-')) {
      const option = tokens[index++];
      if (option === '--') {
        separated = true;
        break;
      }
      if (['-p', '--package', '-w', '--workspace', '--registry', '--cache', '--prefix',
        '-c', '--call', '-C', '--dir'].includes(option)) index += 1;
    }
  }
  const formatter = wrapped ? executableName(tokens[index]).replace(/@[^@]+$/, '') : executable;
  if (!['prettier', 'biome', 'eslint'].includes(formatter)) return null;

  const args = tokens.slice(wrapped ? index + 1 : 1);
  if (npmExec && !separated && args.includes('--')) args.splice(args.indexOf('--'), 1);
  const options = optionsBeforeSeparator(args);
  if (formatter === 'eslint' ? options.includes('--fix')
    : options.includes('--write') || (formatter === 'prettier' && options.includes('-w'))) return formatter;
  return null;
}

const FIND_OPERAND_PREDICATES = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex',
  '-lname', '-ilname', '-type', '-xtype', '-user', '-uid', '-group', '-gid', '-perm',
  '-size', '-inum', '-links', '-samefile', '-fstype', '-context', '-mtime', '-mmin',
  '-ctime', '-cmin', '-atime', '-amin', '-Btime', '-Bmin', '-maxdepth', '-mindepth',
  '-newer', '-anewer', '-cnewer', '-used', '-printf', '-fprint', '-fprint0', '-fls',
  '-regextype', '-files0-from', '-D', '-f',
]);

const REMOVAL_REASON = 'recursive forced removal is destructive';

function findDeleteReason(args) {
  for (let index = 0; index < args.length; index += 1) {
    const predicate = args[index];
    if (predicate === '-delete') return 'find -delete can delete files';
    if (FIND_OPERAND_PREDICATES.has(predicate) || /^-newer[acmBt]{2}$/.test(predicate)) {
      index += 1;
    } else if (predicate === '-fprintf') {
      index += 2;
    } else if (['-exec', '-execdir', '-ok', '-okdir'].includes(predicate)) {
      const start = index + 1;
      const acceptsPlus = predicate.startsWith('-exec');
      while (++index < args.length) {
        if (args[index] === ';' || (acceptsPlus && args[index] === '+' && args[index - 1] === '{}')) break;
      }
      if (runsForcedRemoval(commandTokens(args.slice(start, index)))) return REMOVAL_REASON;
    }
  }
  return null;
}

function xargsCommand(args) {
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') return args.slice(index + 1);
    if (!arg.startsWith('-') || arg === '-') break;
    // Required values can be attached to a short option or supplied as the next argument.
    if (/^-[0oprtx]*[adEIJLnPRsS]$/.test(arg) ||
      /^--(?:arg-file|delimiter|max-lines|max-args|max-procs|max-chars|process-slot-var)$/.test(arg)) index += 1;
  }
  return args.slice(index);
}

const KILL_COMMANDS = new Set(['kill', 'pkill', 'killall']);

function runsKill(tokens) {
  const executable = executableName(tokens[0]);
  if (executable === 'kill' && ['-0', '-l'].includes(tokens[1])) return false;
  return KILL_COMMANDS.has(executable);
}

function optionsBeforeSeparator(args) {
  const separator = args.indexOf('--');
  return separator === -1 ? args : args.slice(0, separator);
}

function runsForcedRemoval(tokens) {
  if (executableName(tokens[0]) !== 'rm') return false;
  const args = optionsBeforeSeparator(tokens.slice(1));
  const recursive = args.includes('--recursive') || hasShortOption(args, 'r') || hasShortOption(args, 'R');
  return recursive && (args.includes('--force') || hasShortOption(args, 'f'));
}

function gitCleanDestructive(args) {
  let dryRun = false;
  let destructive = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') break;
    if (arg === '--exclude') {
      index += 1;
      continue;
    }
    if (arg.startsWith('--exclude=')) continue;
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--no-dry-run') {
      dryRun = false;
      continue;
    }
    if (['--force', '--directory', '--ignored', '--ignored-only'].includes(arg)) {
      destructive = true;
      continue;
    }
    if (/^-[^-]/.test(arg)) {
      for (let i = 1; i < arg.length; i += 1) {
        const flag = arg[i];
        if (flag === 'e') {
          if (i === arg.length - 1) index += 1;
          break;
        }
        if (flag === 'n') dryRun = true;
        else if ('fdxX'.includes(flag)) destructive = true;
      }
    }
  }
  return destructive && !dryRun;
}

function denyReason(command) {
  const parts = shellParts(command);
  const normalized = parts.map((part) => ({ ...part, command: commandTokens(part.tokens) }));

  for (const [index, part] of normalized.entries()) {
    const tokens = part.command;
    const executable = executableName(tokens[0]);
    const git = gitCommand(tokens);
    if (git?.name === 'reset' && git.args.some((arg) => ['--hard', '--merge', '--keep'].includes(arg))) {
      return 'git reset can discard work';
    }
    if (['checkout', 'switch'].includes(git?.name) && gitDiscardsOnCheckout(git)) {
      return `git ${git.name} can discard work`;
    }
    if (git?.name === 'restore' && gitRestoresWorktree(git.args)) {
      return 'git restore can discard work';
    }
    if (git?.name === 'clean' && gitCleanDestructive(git.args)) {
      return 'git clean can delete untracked files';
    }
    if (git?.name === 'stash' && ['drop', 'clear'].includes(git.args[0])) {
      return 'git stash deletion is destructive';
    }
    if (runsForcedRemoval(tokens)) return REMOVAL_REASON;
    if (runsKill(tokens)) return `${executable} can terminate operator processes`;
    if (executable === 'find') {
      const reason = findDeleteReason(tokens.slice(1));
      if (reason) return reason;
    }
    if (executable === 'fuser' && (tokens.includes('--kill') || hasShortOption(tokens.slice(1), 'k'))) {
      return 'fuser can terminate operator processes';
    }
    if (executable === 'xargs') {
      const target = commandTokens(xargsCommand(tokens.slice(1)));
      if (runsForcedRemoval(target)) return REMOVAL_REASON;
      if (!runsKill(target)) continue;
      const previous = normalized[index - 1];
      if (previous?.operator === '|' || previous?.operator === '|&') {
        const [source, ...args] = previous.command;
        const lookup = executableName(source);
        if (lookup === 'fuser' || (lookup === 'lsof' && hasShortOption(args, 't') &&
          hasShortOption(args, 'i') && args.some((arg) => /^:\d+$/.test(arg)))) {
          return 'a process lookup pipeline can terminate operator processes';
        }
      }
      return 'xargs kill can terminate operator processes';
    }
    const formatter = writingFormatter(tokens, executable);
    if (formatter) return `${formatter} can rewrite files`;
  }
  return null;
}

function runGuard(input) {
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return 0;
  const reason = denyReason(command);
  if (!reason) return 0;
  process.stderr.write(`claudeville-hook: blocked ${reason}; AGENTS.md Git Hygiene forbids this — ask the operator.\n`);
  return 2;
}

function runCheckJs(input) {
  const filePath = input?.tool_input?.file_path;
  if (typeof filePath !== 'string' || !/\.(?:js|cjs|mjs)$/.test(filePath)) return 0;
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const result = spawnSync(process.execPath, ['--check', filePath], {
    cwd,
    encoding: 'utf8',
    timeout: 2000,
    windowsHide: true
  });
  if (result.status !== 0 || result.error) {
    const message = result.stderr || result.error?.message || `node --check failed for ${filePath}`;
    process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
  }
  // PostToolUse stderr reaches the agent only on exit 2. A timeout or a
  // missing file is not the edit's fault, so those stay 0.
  const stderr = result.stderr || '';
  const missing = /^\s*(?:code: ['"](?:MODULE_NOT_FOUND|ENOENT)['"]|Error: ENOENT:)/m.test(stderr);
  return !result.error && result.status !== 0 && !missing && /^\s*SyntaxError:/m.test(stderr) ? 2 : 0;
}

function runSession(input) {
  if (!input) return 0;
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const root = path.resolve(__dirname, '../..');
  let version = 'unknown';
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || version;
  } catch {}
  const status = spawnSync('git', ['status', '--short'], {
    cwd,
    encoding: 'utf8',
    timeout: 1000,
    windowsHide: true
  });
  const statusText = status.status === 0 && !status.error
    ? status.stdout.trimEnd() || '(clean)'
    : '(git status unavailable/timed out)';
  process.stdout.write(`ClaudeVille v${version}\n${statusText}\nmaintained server: http://localhost:4000 (do not start/stop)\n`);
  return 0;
}

const CLAUDE_HOOK_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SessionStart',
  'SessionEnd',
  'SubagentStart',
  'SubagentStop',
  'UserPromptSubmit',
  'PermissionRequest',
  'Notification',
]);
const INPUT_KEYS = ['command', 'file_path', 'pattern', 'description'];

function mapClaudeHookEvent(input, now = Date.now()) {
  const kind = input?.hook_event_name;
  if (!CLAUDE_HOOK_EVENTS.has(kind)) return null;
  if (kind === 'Notification' && input.notification_type !== 'permission_prompt') return null;
  const sessionId = typeof input.session_id === 'string' ? input.session_id.trim() : '';
  if (!sessionId) return null;
  const childId = typeof input.agent_id === 'string' ? input.agent_id.trim() : '';
  const child = ['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'PermissionRequest', 'Notification'].includes(kind)
    && (input.fromSubagent === true || childId);

  return {
    provider: 'claude',
    sessionId,
    kind,
    // Correlate siblings within this session without forwarding private ids.
    ...(child ? { fromSubagent: true } : {}),
    ...(child && childId ? { childRef: require('node:crypto').hash('sha256', sessionId + '\0' + childId) } : {}),
    tool: redactToolName(input.tool_name),
    input: pickIngestInput(input.tool_input, INPUT_KEYS),
    cwd: typeof input.cwd === 'string' ? input.cwd.slice(0, 4096) : '',
    ts: now
  };
}

function runIngest({ env = process.env, read = readInput, request, now = Date.now } = {}) {
  if (env.CLAUDEVILLE_DOGFOOD_HOOKS !== '1') return 0;
  const event = mapClaudeHookEvent(read(), now());
  if (event) postIngestEvent(event, { request, token: env.CLAUDEVILLE_INGEST_TOKEN });
  return 0;
}

function main(argv = process.argv.slice(2)) {
  const { mode } = parseArgs(argv);
  if (!mode) return 0;
  if (mode === 'ingest') return runIngest();
  const input = readInput();
  if (mode === 'guard') return runGuard(input);
  if (mode === 'check-js') return runCheckJs(input);
  return runSession(input);
}

module.exports = {
  parseArgs,
  shellParts,
  commandTokens,
  denyReason,
  mapClaudeHookEvent,
  runIngest,
  main
};

if (require.main === module) process.exitCode = main();
