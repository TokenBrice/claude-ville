#!/usr/bin/env node

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MODES = new Set(['session', 'guard', 'check-js', 'ingest']);

function parseArgs(argv = process.argv.slice(2)) {
  const mode = argv[0] || '';
  return { mode: MODES.has(mode) ? mode : '' };
}

function readInput() {
  try {
    const value = JSON.parse(fs.readFileSync(0, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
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

  function skipQuotedHeredocs(afterNewlineIndex) {
    let cursor = afterNewlineIndex;
    while (pendingHeredocs.length > 0 && cursor < command.length) {
      const { delimiter, stripTabs } = pendingHeredocs.shift();
      while (cursor < command.length) {
        const nextNl = command.indexOf('\n', cursor);
        const lineEnd = nextNl === -1 ? command.length : nextNl;
        let line = command.slice(cursor, lineEnd);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
        cursor = nextNl === -1 ? command.length : nextNl + 1;
        if (candidate === delimiter) break;
      }
    }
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
    if (character === '<' && command[index + 1] === '<' && command[index + 2] !== '<') {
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
      if (delimiter && delimQuoted) pendingHeredocs.push({ delimiter, stripTabs });
      index = cursor - 1;
      continue;
    }
    if (character === '\n' || character === '\r') {
      finishPart(character);
      if (character === '\r' && command[index + 1] === '\n') index += 1;
      if (pendingHeredocs.length > 0) index = skipQuotedHeredocs(index + 1);
      continue;
    }
    if (/\s/.test(character)) {
      finishToken();
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (pair === '&&' || pair === '||') {
      finishPart(pair);
      index += 1;
      continue;
    }
    if (character === ';' || character === '|') {
      finishPart(character);
      continue;
    }
    token += character;
  }
  finishPart(null);
  return parts;
}

function commandTokens(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const executable = executableName(tokens[index]);
    if (executable === 'sudo') {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith('-')) {
        const option = tokens[index];
        index += 1;
        if (['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt',
          '-C', '--chdir', '-T', '--command-timeout', '-R', '--chroot'].includes(option)) {
          index += 1;
        }
      }
      continue;
    }
    if (executable === 'env') {
      index += 1;
      while (index < tokens.length) {
        const value = tokens[index];
        if (value === '--') {
          index += 1;
          break;
        }
        if (['-u', '--unset', '-C', '--chdir', '-a', '--argv0'].includes(value)) {
          index += 2;
          continue;
        }
        if (value.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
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
  const separator = args.indexOf('--');
  const options = separator === -1 ? args : args.slice(0, separator);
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

function findDeletes(args) {
  for (let index = 0; index < args.length; index += 1) {
    const predicate = args[index];
    if (predicate === '-delete') return true;
    if (FIND_OPERAND_PREDICATES.has(predicate) || /^-newer[acmBt]{2}$/.test(predicate)) {
      index += 1;
    } else if (predicate === '-fprintf') {
      index += 2;
    } else if (['-exec', '-execdir', '-ok', '-okdir'].includes(predicate)) {
      const acceptsPlus = predicate.startsWith('-exec');
      while (++index < args.length) {
        if (args[index] === ';' || (acceptsPlus && args[index] === '+' && args[index - 1] === '{}')) break;
      }
    }
  }
  return false;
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
const WRAPPER_OPERAND_OPTIONS = new Map([
  ['nice', ['-n', '--adjustment']],
  ['timeout', ['-k', '--kill-after', '-s', '--signal']],
  ['time', ['-f', '--format', '-o', '--output']],
  ['nohup', []],
  ['command', []],
  ['exec', ['-a']],
  ['setsid', []],
  ['stdbuf', ['-i', '--input', '-o', '--output', '-e', '--error']],
]);

function xargsRunsKill(args) {
  let tokens = xargsCommand(args);
  while (tokens.length) {
    tokens = commandTokens(tokens);
    const executable = executableName(tokens[0]);
    if (KILL_COMMANDS.has(executable)) return true;
    const operandOptions = WRAPPER_OPERAND_OPTIONS.get(executable);
    if (!operandOptions) return false;

    let index = 1;
    while (tokens[index]?.startsWith('-')) {
      const option = tokens[index++];
      if (option === '--') break;
      if (executable === 'command' && /^-[pVv]*[Vv]/.test(option)) return false;
      if (operandOptions.includes(option)) index += 1;
    }
    if (executable === 'timeout') index += 1; // Duration precedes the command.
    tokens = tokens.slice(index);
  }
  return false;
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
    if (git?.name === 'restore' && (!git.args.includes('--staged') || git.args.includes('--worktree'))) {
      return 'git restore can discard work';
    }
    if (git?.name === 'clean') {
      const dryRun = git.args.includes('--dry-run') || hasShortOption(git.args, 'n');
      const destructive = git.args.includes('--force') || git.args.includes('--directory') ||
        git.args.includes('--ignored') || git.args.includes('--ignored-only') ||
        ['f', 'd', 'x', 'X'].some((letter) => hasShortOption(git.args, letter));
      if (destructive && !dryRun) return 'git clean can delete untracked files';
    }
    if (git?.name === 'stash' && ['drop', 'clear'].includes(git.args[0])) {
      return 'git stash deletion is destructive';
    }
    if (executable === 'rm') {
      const recursive = tokens.includes('--recursive') || hasShortOption(tokens.slice(1), 'r') || hasShortOption(tokens.slice(1), 'R');
      const force = tokens.includes('--force') || hasShortOption(tokens.slice(1), 'f');
      if (recursive && force) return 'recursive forced removal is destructive';
    }
    if (KILL_COMMANDS.has(executable)) return `${executable} can terminate operator processes`;
    if (executable === 'find' && findDeletes(tokens.slice(1))) return 'find -delete can delete files';
    if (executable === 'fuser' && (tokens.includes('--kill') || hasShortOption(tokens.slice(1), 'k'))) {
      return 'fuser can terminate operator processes';
    }
    if (executable === 'xargs' && xargsRunsKill(tokens.slice(1))) {
      const previous = normalized[index - 1];
      if (previous?.operator === '|') {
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
    timeout: 150,
    windowsHide: true
  });
  if (result.status !== 0 || result.error) {
    const message = result.stderr || result.error?.message || `node --check failed for ${filePath}`;
    process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
  }
  return 0;
}

function runSession(input) {
  if (!input) return 0;
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  let version = 'unknown';
  try {
    version = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).version || version;
  } catch {}
  const status = spawnSync('git', ['status', '--short'], {
    cwd,
    encoding: 'utf8',
    timeout: 150,
    windowsHide: true
  });
  const statusText = status.status === 0 && status.stdout.trim() ? status.stdout.trimEnd() : '(clean or unavailable)';
  process.stdout.write(`ClaudeVille v${version}\n${statusText}\nmaintained server: http://localhost:4000 (do not start/stop)\n`);
  return 0;
}

function redactIngestValue(value) {
  const clean = String(value || '')
    .replace(/\b((?:[A-Za-z0-9_-]*?(?:key|token)))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi, '$1=[REDACTED]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (clean.length <= 200) return clean;
  return `${clean.slice(0, 199).trimEnd()}…`;
}

function mapClaudeHookEvent(input, now = Date.now()) {
  const kinds = {
    PreToolUse: 'PreToolUse',
    PostToolUse: 'PostToolUse',
    Stop: 'Stop',
    SessionStart: 'SessionStart',
    SessionEnd: 'SessionEnd',
    SubagentStart: 'SubagentStart',
    SubagentStop: 'SubagentStop',
    UserPromptSubmit: 'UserPromptSubmit',
    PermissionRequest: 'PermissionRequest',
    Notification: 'Notification'
  };
  const kind = kinds[input?.hook_event_name];
  if (kind === 'Notification' && input.notification_type !== 'permission_prompt') return null;
  const sessionId = typeof input?.session_id === 'string' ? input.session_id.trim() : '';
  if (!kind || !sessionId) return null;

  let safeInput = null;
  if (input.tool_input && typeof input.tool_input === 'object' && !Array.isArray(input.tool_input)) {
    for (const key of ['command', 'file_path', 'pattern', 'description']) {
      if (typeof input.tool_input[key] !== 'string') continue;
      const value = redactIngestValue(input.tool_input[key]);
      if (value) safeInput = { [key]: value };
      break;
    }
  }

  return {
    provider: 'claude',
    sessionId,
    kind,
    tool: typeof input.tool_name === 'string' ? redactIngestValue(input.tool_name)?.slice(0, 128) || null : null,
    input: safeInput,
    cwd: typeof input.cwd === 'string' ? input.cwd.slice(0, 4096) : '',
    ts: now
  };
}

function postIngestEvent(event, { request = http.request, token = process.env.CLAUDEVILLE_INGEST_TOKEN } = {}) {
  const body = JSON.stringify(event);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  };
  if (token) headers['X-ClaudeVille-Ingest-Token'] = token;
  try {
    const req = request({
      hostname: '127.0.0.1',
      port: 4000,
      path: '/api/ingest/hook',
      method: 'POST',
      headers,
      timeout: 150
    }, (res) => res.resume());
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
    req.end(body);
  } catch {}
}

function runIngest({ env = process.env, read = readInput, request = http.request, now = Date.now } = {}) {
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
