const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseEpochMsRaw } = require('../shared');
const { GIT_LANDED_SHAS_MAX } = require('./gitWireCodec');

function createGitShellParser(repo, wire) {
  const {
    normalizeProjectPath,
    readHeadState,
    repoHasRef,
    repoHasTag,
    resolveRepoIdentity,
  } = repo;
  const {
    GH_EVENT_TYPES,
    GIT_EVENT_TYPES,
    dedupeGitEvents,
    forgeUrlsByType,
    isForgeEventType,
    scrubEventStrings,
    stableHash,
    stripSecrets,
  } = wire;

  const GH_EVENT_COMMANDS = Object.freeze({
    pr: new Set(['create', 'merge']),
    issue: new Set(['create']),
    // `release edit` counts only when it publishes a prior draft
    // (`--draft=false`); the emitting branch filters ordinary metadata edits.
    release: new Set(['create', 'edit']),
  });
  // Spec 04 §3.3 — separate from GH_EVENT_TYPES (`{ pr, issue, release }`) so
  // the Harbor's forge URL pipeline is untouched.
  const GH_CHECK_COMMANDS = Object.freeze({
    pr: new Set(['checks']),
    run: new Set(['watch']),
  });
  const GH_CHECKS_FAIL_EVIDENCE_RE = /(?:^|\s)fail(?:\s|$)/im;
  const GH_CHECKS_FAILING_COUNT_RE = /(?<!\d)0*[1-9]\d* failing/;
  const GH_CHECKS_REJECTED_OUTPUT_RE = /^\s*(?:The user doesn't want to proceed with this tool use|\[Request interrupted by user)/;
  const GH_GLOBAL_FLAGS_WITH_VALUE = new Set([
    '--repo',
    '-R',
    '--hostname',
    '--config',
  ]);
  const GIT_GLOBAL_FLAGS_WITH_VALUE = new Set([
    '-C',
    '-c',
    '--config-env',
    '--exec-path',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--super-prefix',
  ]);
  const HELP_FLAGS = new Set(['--help', '-h']);
  // `git tag` forms that list, delete or verify rather than create a tag.
  const GIT_TAG_NON_CREATE_FLAGS = new Set(['-l', '--list', '-d', '--delete', '-v', '--verify', '-n']);
  const GIT_TAG_FLAGS_WITH_VALUE = new Set(['-m', '--message', '-F', '--file', '-u', '--local-user']);
  const GIT_EVENT_STDERR_MAX_CHARS = 2048;
  const GIT_EVENT_REASON_MAX_CHARS = 200;
  const GIT_OUTPUT_MAX_CHARS = 64 * 1024;
  const GIT_STDERR_RESERVE_CHARS = 16 * 1024;
  const GIT_COMMAND_MAX_CHARS = 64 * 1024;
  const GIT_HEREDOC_RAW_MAX_CHARS = 512 * 1024;
  const GIT_FROZEN_EVENT_MAX = 20_000;

  function tryParseJson(value) {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return value;
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) return value;

    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }

  // A shell argv[0]: a bare name or a path ending in one (`/bin/bash`, `./sh`).
  const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
  const SHELL_ARGV0_RE = new RegExp(`(?:^|/)(?:${[...SHELL_WRAPPERS].join('|')})$`);

  function maxCommandChars(text) {
    return typeof text === 'string' && text.includes('<<')
      ? GIT_HEREDOC_RAW_MAX_CHARS
      : GIT_COMMAND_MAX_CHARS;
  }

  // One shell word: bare when every character is shell-safe, single-quoted
  // otherwise (an embedded quote closes, escapes itself and reopens).
  function shellQuoteArgvWord(part) {
    if (part === '') return "''";
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part)) return part;
    return `'${part.replace(/'/g, "'\\''")}'`;
  }

  // An argv-array command (legacy Codex `function_call` arguments, OpenCode
  // `input.command`). When argv[0] is a shell, only its option run can carry
  // the payload: the element after a `-c` or a short cluster containing `c`
  // (`-lc`, `-ic`), reached before `--` or the first non-option operand — for
  // a shell that operand is the script, and everything after it is the
  // script's own data. No payload there, or any other executable: every
  // element joins as exactly one quoted shell word, so argument data can never
  // become a second command.
  function commandFromArgvArray(parts) {
    if (!Array.isArray(parts) || !parts.length || parts.length > GIT_COMMAND_MAX_CHARS) return null;
    let length = parts.length - 1;
    let hasHeredoc = false;
    for (const part of parts) {
      if (typeof part !== 'string') return null;
      if (!hasHeredoc && part.includes('<<')) hasHeredoc = true;
      length += part.length;
      if (length > GIT_HEREDOC_RAW_MAX_CHARS) return null;
    }
    const cap = hasHeredoc ? GIT_HEREDOC_RAW_MAX_CHARS : GIT_COMMAND_MAX_CHARS;
    if (length > cap) return null;
    if (SHELL_ARGV0_RE.test(parts[0])) {
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i];
        if (part === '--' || !part.startsWith('-')) break;
        if (/^-[^-]*c/.test(part)) {
          const script = parts[i + 1];
          return typeof script === 'string' && script.length <= maxCommandChars(script) ? script : null;
        }
      }
    }
    const command = parts.map(shellQuoteArgvWord).join(' ');
    return command.length <= maxCommandChars(command) ? command : null;
  }

  function extractCommand(value, depth = 0) {
    if (!value || depth > 4) return null;
    const parsed = tryParseJson(value);

    if (typeof parsed === 'string') return parsed.length <= maxCommandChars(parsed) ? parsed : null;
    if (Array.isArray(parsed)) return commandFromArgvArray(parsed);
    if (parsed && typeof parsed === 'object') {
      for (const key of ['command', 'cmd']) {
        if (typeof parsed[key] === 'string') {
          return parsed[key].length <= maxCommandChars(parsed[key]) ? parsed[key] : null;
        }
        const argv = commandFromArgvArray(parsed[key]);
        if (argv) return argv;
      }

      for (const key of ['input', 'arguments', 'args', 'payload', 'data']) {
        const command = extractCommand(parsed[key], depth + 1);
        if (command) return command;
      }
    }

    return null;
  }
  const OUTPUT_FIELD_KEYS = new Set([
    'aggregated_output',
    'content',
    'message',
    'output',
    'result',
    'stderr',
    'stdout',
    'text',
    'tool_result',
    'toolUseResult',
  ]);

  function outputBuffer(remaining = GIT_OUTPUT_MAX_CHARS) {
    return { parts: [], seen: new Set(), remaining, truncated: false };
  }

  function appendOutput(output, value) {
    // Keep the first occurrence without hashing an oversized string. The
    // newline between distinct parts also counts against the shared budget.
    if (value.length <= GIT_OUTPUT_MAX_CHARS && output.seen.has(value)) return;
    if (output.parts.length) {
      if (output.remaining <= 0) {
        output.truncated = true;
        return;
      }
      output.remaining--;
    }
    if (value.length > output.remaining) output.truncated = true;
    const part = value.slice(0, output.remaining);
    output.parts.push(part);
    output.remaining -= part.length;
    if (output.remaining) output.seen.add(part);
  }

  function collectOutputStrings(value, output, depth = 0, active = false) {
    if (!output.remaining || value == null || depth > 6) return;
    if (typeof value === 'string') {
      if (active && /\S/.test(value)) appendOutput(output, value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectOutputStrings(item, output, depth + 1, active);
        if (!output.remaining) break;
      }
      return;
    }
    if (typeof value !== 'object') return;

    for (const key in value) {
      if (!Object.hasOwn(value, key) || /^(?:command|cmd|input|arguments|args)$/i.test(key)) continue;
      const childIsOutput = active
        || OUTPUT_FIELD_KEYS.has(key)
        || /(?:output|result|stdout|stderr)/i.test(key);
      collectOutputStrings(value[key], output, depth + 1, childIsOutput);
      if (!output.remaining) break;
    }
  }

  // ─── Shell command parsing ──────────────────────────────────────────
  //
  // A tool call's command is a small shell script. It is parsed into simple
  // commands with the connector that follows each one (`&&`, `||`, `;`, `|`,
  // `&`), subshell boundaries, `cd` / `git -C` working directories and wrapper
  // prefixes. Heredoc bodies are removed first: their lines are data, never
  // commands.

  const HEREDOC_PLACEHOLDER_RE = /<<__CV_HEREDOC_(\d+)__/g;

  function stripHeredocs(command) {
    const bodies = [];
    const pending = [];
    let out = '';
    let quote = null;
    // `$(` opened inside double quotes: the `-m "$(cat <<'EOF' … EOF)"` idiom.
    let substitutionDepth = 0;
    for (let i = 0; i < command.length; i++) {
      const ch = command[i];
      if (ch === '\\' && quote !== "'") {
        out += ch + (command[i + 1] ?? '');
        i++;
        continue;
      }
      if (quote === "'") {
        out += ch;
        if (ch === "'") quote = null;
        continue;
      }
      if (ch === '\n' && pending.length) {
        out += ch;
        let cursor = i + 1;
        for (const heredoc of pending) {
          const lines = [];
          let closed = false;
          while (cursor < command.length) {
            const end = command.indexOf('\n', cursor);
            const line = command.slice(cursor, end === -1 ? command.length : end);
            cursor = end === -1 ? command.length : end + 1;
            const candidate = line.endsWith('\r') ? line.slice(0, -1) : line;
            const normalized = heredoc.stripTabs ? candidate.replace(/^\t+/, '') : candidate;
            if (normalized === heredoc.delimiter) {
              closed = true;
              break;
            }
            lines.push(line);
          }
          bodies[heredoc.index] = lines.join('\n');
          if (!closed) break;
        }
        pending.length = 0;
        i = cursor - 1;
        continue;
      }
      if (quote === '"') {
        if (ch === '$' && command[i + 1] === '(') {
          substitutionDepth++;
          out += '$(';
          i++;
          continue;
        }
        if (ch === ')' && substitutionDepth > 0) substitutionDepth--;
        else if (ch === '"' && substitutionDepth === 0) quote = null;
        if (!(ch === '<' && substitutionDepth > 0)) {
          out += ch;
          continue;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === '<' && command[i + 1] === '<') {
        // Consume `<<<` here-strings whole so the second `<` is never misread as `<<`.
        if (command[i + 2] === '<') {
          out += '<<<';
          i += 2;
          continue;
        }
        const match = /^<<(-)?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z0-9_.-]+))/.exec(command.slice(i));
        if (match) {
          const index = bodies.length;
          bodies.push('');
          pending.push({ delimiter: match[2] ?? match[3] ?? match[4], stripTabs: Boolean(match[1]), index });
          out += `<<__CV_HEREDOC_${index}__`;
          i += match[0].length - 1;
          continue;
        }
      }
      out += ch;
    }
    return { text: out, bodies };
  }

  function heredocIndexes(text) {
    return [...String(text || '').matchAll(HEREDOC_PLACEHOLDER_RE)].map((match) => Number(match[1]));
  }

  function displayCommand(text) {
    return String(text || '').replace(HEREDOC_PLACEHOLDER_RE, '<<EOF');
  }

  // Simple commands with their trailing connector, plus `(`/`)` subshell
  // markers. A backslash-newline is whitespace; `#` starts a comment.
  function splitShellItems(text) {
    const items = [];
    let current = '';
    let quote = null;
    let substitutions = [];
    const flush = (next) => {
      const trimmed = current.trim();
      current = '';
      if (trimmed) {
        items.push({ kind: 'command', text: trimmed, next, substitutions });
        substitutions = [];
        return;
      }
      const last = items[items.length - 1];
      if (next && last?.kind === 'close' && !last.next) last.next = next;
    };

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];
      if (ch === '\\') {
        if (next === '\n') current += ' ';
        else current += ch + (next ?? '');
        i++;
        continue;
      }
      // Substitutions run in their own shell, including inside double
      // quotes. Balance nested parentheses without treating quoted ')' as
      // the end or reparsing a single-quoted example as a command.
      if (quote !== "'" && ch === '$' && next === '(') {
        const quotes = [null];
        let end = i + 2;
        for (; end < text.length; end++) {
          const inner = text[end];
          const active = quotes.at(-1);
          if (inner === '\\' && active !== "'") end++;
          else if (inner === active) quotes[quotes.length - 1] = null;
          else if (!active && (inner === '"' || inner === "'")) quotes[quotes.length - 1] = inner;
          else if (inner === '(' && (!active || (active === '"' && text[end - 1] === '$'))) quotes.push(null);
          else if (!active && inner === ')') {
            quotes.pop();
            if (!quotes.length) break;
          }
        }
        const script = text.slice(i + 2, end);
        if (end < text.length && !script.startsWith('(') && mayNameGitCommand(script)) {
          substitutions.push(script);
          current += '$()';
        } else current += text.slice(i, end + 1);
        i = end;
        continue;
      }
      if (quote) {
        current += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '#' && (!current || /\s$/.test(current))) {
        const end = text.indexOf('\n', i);
        i = (end === -1 ? text.length : end) - 1;
        continue;
      }
      if (ch === '(' && !current.trim()) {
        flush(null);
        items.push({ kind: 'open' });
        continue;
      }
      if (ch === ')') {
        flush(null);
        items.push({ kind: 'close', next: null });
        continue;
      }
      if (ch === '&' && next === '&') {
        flush('&&');
        i++;
        continue;
      }
      if (ch === '|' && next === '|') {
        flush('||');
        i++;
        continue;
      }
      if (ch === '|') {
        if (next === '&') i++;
        flush('|');
        continue;
      }
      if (ch === ';') {
        if (next === ';') i++;
        flush(';');
        continue;
      }
      if (ch === '\n') {
        flush(';');
        continue;
      }
      if (ch === '&') {
        // `2>&1` and `&>file` are redirections, not background jobs.
        if (/[<>]$/.test(current) || next === '>') {
          current += ch;
          continue;
        }
        flush('&');
        continue;
      }
      current += ch;
    }
    flush(null);
    return items;
  }

  const REDIRECTION_RE = /^(\d*|&)(>>?|<<?<?)(&?)(.*)$/;

  function tokenizeShellSegment(segment) {
    const tokens = [];
    let current = '';
    let quoted = false;
    let started = false;
    let quote = null;
    const flush = () => {
      if (started) tokens.push({ value: current, quoted });
      current = '';
      quoted = false;
      started = false;
    };

    for (let i = 0; i < segment.length; i++) {
      const ch = segment[i];
      if (ch === '\\' && quote !== "'") {
        if (i + 1 < segment.length) current += segment[++i];
        started = true;
        quoted = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        else current += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        quoted = true;
        started = true;
        continue;
      }
      if (/\s/.test(ch)) {
        flush();
        continue;
      }
      // Split unquoted attached redirections (`main>push.log`, `main&>push.log`,
      // `foo<in.txt`) before tokenization so redirections never pollute arguments.
      if (ch === '&' && segment[i + 1] === '>' && started) {
        flush();
      } else if ((ch === '>' || ch === '<') && started) {
        const continuesOp = ch === '>'
          ? (!quoted && (/^\d+$/.test(current) || current === '&' || /^(?:\d*|&)>$/.test(current)))
          : (!quoted && (/^\d+$/.test(current) || /^\d*<<?$/.test(current)));
        if (!continuesOp) flush();
      }
      current += ch;
      started = true;
    }
    flush();

    // Unquoted redirections (`> file`, `2>&1`, `>/dev/null`, `<<EOF`) are not
    // arguments: a push refspec list must never contain `>` or `/dev/null`.
    const values = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const match = token.quoted ? null : REDIRECTION_RE.exec(token.value);
      if (match) {
        if (!match[3] && !match[4]) i++;
        continue;
      }
      values.push(token.value);
    }
    return values;
  }

  function isEnvAssignment(token) {
    return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
  }

  // Index of the command word after env assignments and transparent wrappers
  // (`env`, `time`, `timeout`, `command`, `nice`, `sudo`, `nohup`, `exec`),
  // plus leading `!` negation parity and any `env -C/--chdir` working dir.
  function parseCommandPrefix(tokens) {
    let index = 0;
    let negated = false;
    const envDirs = [];
    while (index < tokens.length) {
      const token = tokens[index];
      if (token === '!') {
        negated = !negated;
        index++;
        continue;
      }
      if (isEnvAssignment(token) || token === '{') {
        index++;
        continue;
      }
      switch (path.basename(token)) {
        case 'env':
          index++;
          while (index < tokens.length) {
            const option = tokens[index];
            if (isEnvAssignment(option)) index++;
            else if (option === '-C' || option === '--chdir') {
              if (tokens[index + 1] !== undefined) envDirs.push(tokens[index + 1]);
              index += 2;
            } else if (option.startsWith('--chdir=')) {
              envDirs.push(option.slice('--chdir='.length));
              index++;
            } else if (option.startsWith('-C') && option.length > 2) {
              envDirs.push(option.slice(2));
              index++;
            } else if (['-u', '--unset', '-S', '--split-string'].includes(option)) index += 2;
            else if (option.startsWith('-')) index++;
            else break;
          }
          continue;
        case 'time':
          index++;
          while (tokens[index] === '-p') index++;
          continue;
        case 'timeout':
          index++;
          while (index < tokens.length && tokens[index].startsWith('-')) {
            index += ['-s', '--signal', '-k', '--kill-after'].includes(tokens[index]) ? 2 : 1;
          }
          index++;
          continue;
        case 'nice':
          index++;
          while (index < tokens.length && tokens[index].startsWith('-')) {
            index += ['-n', '--adjustment'].includes(tokens[index]) ? 2 : 1;
          }
          continue;
        case 'sudo':
          index++;
          while (index < tokens.length && tokens[index].startsWith('-')) {
            index += /^-[ugpChrtTDR]$/.test(tokens[index]) ? 2 : 1;
          }
          continue;
        case 'command':
          index++;
          if (tokens[index] === '-v' || tokens[index] === '-V') return { start: -1, negated, envDirs };
          while (tokens[index] === '-p') index++;
          continue;
        case 'nohup':
        case 'exec':
          index++;
          continue;
        default:
          return { start: index, negated, envDirs };
      }
    }
    return { start: -1, negated, envDirs };
  }

  // The inline script of `bash -c '…'` / `sh -lc '…'`, or null.
  function shellWrapperScript(tokens, start) {
    let sawC = false;
    for (let i = start + 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === '-o' || token === '+o') {
        i++;
        continue;
      }
      if (/^-[A-Za-z]+$/.test(token)) {
        if (token.includes('c')) sawC = true;
        continue;
      }
      return sawC ? token : null;
    }
    return null;
  }

  // A directory the parser cannot know: a shell variable, a command
  // substitution, `cd -`, or anything relative to one of those. Events there
  // belong to no repository, never to the session's.
  const UNKNOWN_DIR = '\u0000unknown-dir';

  function resolveShellPath(base, target) {
    const text = String(target ?? '');
    if (!text || /[$`*?]/.test(text)) return null;
    if (text === '~' || text.startsWith('~/')) return path.join(os.homedir(), text.slice(1));
    if (path.isAbsolute(text)) return path.resolve(text);
    if (base === UNKNOWN_DIR) return UNKNOWN_DIR;
    return base ? path.resolve(base, text) : null;
  }

  // Walks one script level, recording simple commands in order with the
  // working directory each one runs in.
  // Every segment records the groups it sits in (`( … )`, `{ …; }`, a
  // `bash -c` script) so short-circuit evaluation can skip a whole group.
  function collectShellSegments(text, scope, walk, depth = 0, groups = [], conditional = false) {
    const subshells = [];
    const controls = [];
    groups = groups.slice();
    const openGroup = () => {
      walk.groupSeq = (walk.groupSeq || 0) + 1;
      groups.push(walk.groupSeq);
    };
    const closeGroup = (next) => {
      groups.pop();
      const last = walk.segments[walk.segments.length - 1];
      if (next && last && (!last.next || last.next === ';')) last.next = next;
    };
    for (const item of splitShellItems(text)) {
      if (item.kind === 'open') {
        subshells.push(scope);
        scope = { parent: scope };
        openGroup();
        continue;
      }
      if (item.kind === 'close') {
        if (subshells.length) scope = subshells.pop();
        closeGroup(item.next);
        continue;
      }
      let tokens = tokenizeShellSegment(item.text);
      // Walk a loop body once. Only literal guards are decidable without
      // executing the script. Never use a skipped arm's cwd or output.
      const keyword = /^(if|then|elif|else|fi|while|until|for|do|done)(?=\s|$)/.exec(item.text)?.[1];
      if (keyword === 'fi' || keyword === 'done') {
        const control = controls.pop();
        if (control) {
          scope = control.scope;
          // A non-entered if/loop returns zero, even for a false guard.
          if (!control.taken && !control.uncertain && !controls.some(parent => parent.skip)) {
            walk.segments.push({ word: 'true', start: -1, scope, groups: groups.slice() });
          }
          closeGroup(item.next);
        }
        continue;
      }
      const literal = tokens.length === 2 && ['true', 'false'].includes(tokens[1]) ? tokens[1] === 'true' : null;
      if (keyword === 'if' || keyword === 'while' || keyword === 'until' || keyword === 'for') {
        openGroup();
        const guard = keyword === 'until' && literal !== null ? !literal : literal;
        controls.push({ guard, scope, taken: false, uncertain: false, skip: false, conditional: false });
      } else if (keyword && controls.length) {
        const control = controls.at(-1);
        scope = control.scope;
        control.skip = control.taken;
        control.conditional = control.uncertain;
        if (keyword === 'elif') {
          control.guard = literal;
        } else {
          const guard = keyword === 'else' ? true : control.guard;
          control.skip ||= guard === false;
          control.conditional ||= guard === null;
          control.uncertain ||= guard === null;
          control.taken ||= guard === true;
        }
        if (control.conditional) scope = { parent: scope };
      }
      if (controls.some(control => control.skip)) continue;
      const guarded = conditional || controls.some(control => control.conditional);
      if (keyword) tokens = tokens.slice(1);
      if (item.substitutions.length && depth < 3) {
        const before = walk.segments.length;
        openGroup();
        for (const script of item.substitutions) collectShellSegments(script, { parent: scope }, walk, depth + 1, groups, guarded);
        const assignment = tokens.every(isEnvAssignment);
        if (walk.segments.length > before) walk.segments.at(-1).next = assignment ? item.next : ';';
        closeGroup(null);
        if (assignment) continue;
      }
      if (!tokens.length || keyword === 'for') continue;
      if (tokens.length === 1 && tokens[0] === '}') {
        closeGroup(item.next);
        continue;
      }
      if (tokens[0] === '{') {
        openGroup();
        tokens = tokens.slice(1);
        if (!tokens.length) continue;
      }
      const { start, negated, envDirs } = parseCommandPrefix(tokens);
      const segment = {
        text: item.text,
        next: item.next,
        scope,
        conditional: guarded,
        tokens,
        start,
        negated,
        envDirs,
        word: start >= 0 ? path.basename(tokens[start]) : '',
        groups: groups.slice(),
      };
      if (SHELL_WRAPPERS.has(segment.word) && depth < 3) {
        const script = shellWrapperScript(tokens, start);
        if (script !== null) {
          const before = walk.segments.length;
          walk.groupSeq = (walk.groupSeq || 0) + 1;
          collectShellSegments(script, { parent: scope }, walk, depth + 1, [...groups, walk.groupSeq], guarded);
          if (walk.segments.length > before) {
            // The wrapper exits with its script's last status.
            walk.segments[walk.segments.length - 1].next = item.next;
            continue;
          }
        }
      }
      walk.segments.push(segment);
    }
  }

  // Resolve directories after literal short circuits, before looking up any
  // repository. Subshells and uncertain arms inherit a private directory stack.
  function resolveSegmentDirectories(segments) {
    applyShortCircuit(segments, segments, 0);
    for (const segment of segments) {
      if (segment.skipped) continue;
      const { scope, tokens, start, word } = segment;
      if (!scope.stack) {
        let parent = scope.parent;
        while (!parent.stack) parent = parent.parent;
        scope.cwd = parent.cwd;
        scope.stack = parent.stack.slice();
      }
      let effectiveCwd = scope.cwd;
      for (const envDir of segment.envDirs || []) {
        effectiveCwd = resolveShellPath(effectiveCwd, envDir) || UNKNOWN_DIR;
      }
      segment.cwd = effectiveCwd;
      if (segment.maybeSkipped) continue;
      if (word === 'cd' || word === 'pushd') {
        const target = tokens.slice(start + 1).find(token => !token.startsWith('-') || token === '-');
        const resolved = target === undefined ? os.homedir() : (target === '-' ? null : resolveShellPath(scope.cwd, target));
        if (word === 'pushd') scope.stack.push(scope.cwd);
        scope.cwd = resolved || UNKNOWN_DIR;
      } else if (word === 'popd' && scope.stack.length) {
        scope.cwd = scope.stack.pop();
      }
    }
  }

  // `git [global options] <subcommand>`: the subcommand, its index and the
  // directory the command runs in after `-C` / `--work-tree`.
  function parseGitInvocation(tokens, start, cwd) {
    if (start < 0 || path.basename(tokens[start] || '') !== 'git') return null;
    let dir = cwd;
    // Git resolves relative environment paths after applying all -C flags.
    let gitDir;
    let workTree;
    for (const token of tokens.slice(0, start)) {
      if (token.startsWith('GIT_DIR=')) gitDir = token.slice('GIT_DIR='.length);
      if (token.startsWith('GIT_WORK_TREE=')) workTree = token.slice('GIT_WORK_TREE='.length);
    }
    for (let index = start + 1; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.startsWith('-C')) {
        const value = token === '-C' ? tokens[++index] : token.slice(2);
        if (value !== '') dir = resolveShellPath(dir, value) || UNKNOWN_DIR;
        continue;
      }
      if (token === '--work-tree' || token.startsWith('--work-tree=')) {
        workTree = token === '--work-tree' ? tokens[++index] : token.slice('--work-tree='.length);
        continue;
      }
      if (token === '--git-dir' || token.startsWith('--git-dir=')) {
        gitDir = token === '--git-dir' ? tokens[++index] : token.slice('--git-dir='.length);
        continue;
      }
      if (GIT_GLOBAL_FLAGS_WITH_VALUE.has(token)) {
        index++;
        continue;
      }
      if (token.startsWith('-')) continue;
      if (workTree !== undefined) dir = resolveShellPath(dir, workTree) || UNKNOWN_DIR;
      else if (gitDir !== undefined) {
        dir = resolveShellPath(dir, gitDir) || UNKNOWN_DIR;
        if (path.basename(dir) === '.git') dir = path.dirname(dir);
      }
      return { subcommand: token, subcommandIndex: index, dir };
    }
    return null;
  }

  // Flags, option values and positionals of a git subcommand. Option values are
  // consumed (`-m "--dry-run"` is a message, not a flag), clusters like `-am`
  // are expanded, and everything after `--` is positional. `bools` records each
  // flag's final boolean state in argument order (pflag semantics: a bare flag
  // or `=true` enables, an explicit false spelling disables, the last one
  // wins); `shortBools` maps a boolean short flag to its long name, so `-d` and
  // `-d=false` read as `--draft` and `--draft=false`.
  function scanSubcommandArgs(tokens, subcommandIndex, { shortWithValue = '', longWithValue = new Set(), shortBools = {} } = {}) {
    const flags = new Set();
    const values = new Map();
    const bools = new Map();
    const positionals = [];
    const addValue = (flag, value) => {
      flags.add(flag);
      if (!values.has(flag)) values.set(flag, []);
      values.get(flag).push(value);
    };
    const addBool = (flag, text) => {
      bools.set(flag, !['0', 'f', 'false'].includes(String(text).trim().toLowerCase()));
    };
    for (let i = subcommandIndex + 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === '--') {
        positionals.push(...tokens.slice(i + 1));
        break;
      }
      if (token.startsWith('--')) {
        const eq = token.indexOf('=');
        if (eq > 0) {
          addValue(token.slice(0, eq), token.slice(eq + 1));
          addBool(token.slice(0, eq), token.slice(eq + 1));
        } else if (longWithValue.has(token)) addValue(token, tokens[++i] ?? '');
        else {
          flags.add(token);
          addBool(token, true);
        }
        continue;
      }
      if (token.startsWith('-') && token.length > 1) {
        for (let c = 1; c < token.length; c++) {
          const ch = token[c];
          const flag = `-${ch}`;
          if (shortWithValue.includes(ch)) {
            const rest = token.slice(c + 1);
            addValue(flag, rest || (tokens[++i] ?? ''));
            break;
          }
          if (shortBools[ch]) {
            const rest = token.slice(c + 1);
            if (rest.startsWith('=')) {
              addValue(shortBools[ch], rest.slice(1));
              addBool(shortBools[ch], rest.slice(1));
              break;
            }
            addBool(shortBools[ch], true);
            continue;
          }
          flags.add(flag);
          addBool(flag, true);
        }
        continue;
      }
      positionals.push(token);
    }
    return { flags, values, bools, positionals };
  }

  const COMMIT_ARG_SPEC = {
    shortWithValue: 'mFCct',
    longWithValue: new Set([
      '--message', '--file', '--reuse-message', '--reedit-message', '--author', '--date',
      '--cleanup', '--fixup', '--squash', '--template', '--trailer', '--pathspec-from-file',
    ]),
  };
  const PUSH_ARG_SPEC = {
    shortWithValue: 'o',
    longWithValue: new Set(['--push-option', '--receive-pack', '--exec', '--repo']),
  };
  const PULL_FETCH_ARG_SPEC = {
    shortWithValue: 'ojXs',
    longWithValue: new Set([
      '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--jobs', '--upload-pack',
      '--server-option', '--refmap', '--negotiation-tip', '--strategy', '--strategy-option',
      '--recurse-submodules-default',
    ]),
  };
  const COMMIT_STATUS_MODES = ['--dry-run', '--short', '--porcelain', '--long'];
  const GIT_PULL_FETCH_TRACKED_FLAGS = ['--all', '--prune', '--tags'];

  function isHelpFlag(scan) {
    return scan.flags.has('-h') || scan.flags.has('--help');
  }

  function normalizeCommand(command) {
    return String(command || '').trim().replace(/\s+/g, ' ');
  }

  function findGhInvocation(tokens, commandTable) {
    let index = 0;
    if (path.basename(tokens[index] || '') !== 'gh') return null;

    let hasHelp = false;
    index++;
    while (index < tokens.length) {
      const token = tokens[index];
      if (token === '--') return null;
      if (GH_GLOBAL_FLAGS_WITH_VALUE.has(token)) {
        index += 2;
        continue;
      }
      if (token.startsWith('--repo=') || token.startsWith('--hostname=') || token.startsWith('--config=')) {
        index++;
        continue;
      }
      if (token.startsWith('-')) {
        if (HELP_FLAGS.has(token)) hasHelp = true;
        index++;
        continue;
      }

      const group = String(token).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(commandTable, group)) return null;
      index++;
      while (index < tokens.length) {
        const actionToken = tokens[index];
        if (actionToken === '--') return null;
        if (GH_GLOBAL_FLAGS_WITH_VALUE.has(actionToken)) {
          index += 2;
          continue;
        }
        if (actionToken.startsWith('--repo=') || actionToken.startsWith('--hostname=') || actionToken.startsWith('--config=')) {
          index++;
          continue;
        }
        if (actionToken.startsWith('-')) {
          if (HELP_FLAGS.has(actionToken)) hasHelp = true;
          index++;
          continue;
        }

        const action = String(actionToken).toLowerCase();
        if (!commandTable[group]?.has(action)) return null;
        return { group, action, actionIndex: index, hasHelp };
      }
    }

    return null;
  }

  function findGhCommand(tokens) {
    const found = findGhInvocation(tokens, GH_EVENT_COMMANDS);
    return found ? { type: found.group, action: found.action, actionIndex: found.actionIndex, hasHelp: found.hasHelp } : null;
  }

  function findGhCheckCommand(tokens) {
    const found = findGhInvocation(tokens, GH_CHECK_COMMANDS);
    if (!found || found.hasHelp) return null;
    return { source: found.group, action: found.action, actionIndex: found.actionIndex };
  }

  const GH_PR_CHECKS_ARG_SPEC = {
    shortWithValue: 'iqtR',
    longWithValue: new Set(['--interval', '--jq', '--json', '--template', '--repo', '--hostname', '--config']),
  };
  const GH_RUN_WATCH_ARG_SPEC = {
    shortWithValue: 'iR',
    longWithValue: new Set(['--interval', '--repo', '--hostname', '--config']),
  };

  function parseGhChecksPrNumber(selector) {
    if (typeof selector !== 'string') return null;
    const trimmed = selector.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isSafeInteger(num) && num > 0 ? num : null;
    }
    const match = trimmed.match(/^https?:\/\/(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)(?:[/?#]|$)/i);
    if (match) {
      const num = Number(match[1]);
      return Number.isSafeInteger(num) && num > 0 ? num : null;
    }
    return null;
  }

  // `gh` subcommand options that take a value, so a quoted flag spelling inside
  // one (`gh pr merge --subject "--auto"`) is that option's value, never a flag.
  const GH_PR_MERGE_ARG_SPEC = {
    shortWithValue: 'tbFRA',
    longWithValue: new Set(['--subject', '--body', '--body-file', '--match-head-commit', '--repo', '--hostname', '--config', '--author-email']),
  };
  const GH_RELEASE_VALUE_FLAGS = new Set(['--title', '--tag', '--notes', '--notes-file', '--target', '--discussion-category', '--repo', '--hostname', '--config']);
  const GH_RELEASE_EDIT_ARG_SPEC = {
    shortWithValue: 'tnFR',
    longWithValue: GH_RELEASE_VALUE_FLAGS,
  };
  // `gh release create -d` is `--draft`, with its value attached (`-d=false`).
  const GH_RELEASE_CREATE_ARG_SPEC = {
    ...GH_RELEASE_EDIT_ARG_SPEC,
    shortBools: { d: '--draft' },
  };

  const GH_PR_CREATE_ARG_SPEC = {
    shortWithValue: 'tbaBHFjlmpRr',
    longWithValue: new Set([
      '--title', '--body', '--body-file', '--base', '--head', '--assignee', '--label',
      '--milestone', '--project', '--reviewer', '--template', '--recover',
      '--repo', '--hostname', '--config',
    ]),
  };
  const GH_ISSUE_CREATE_ARG_SPEC = {
    shortWithValue: 'tbaFlmpRT',
    longWithValue: new Set([
      '--title', '--body', '--body-file', '--assignee', '--label',
      '--milestone', '--project', '--template', '--recover',
      '--repo', '--hostname', '--config',
    ]),
  };

  function ghForgeArgSpec(forge) {
    if (forge.type === 'pr' && forge.action === 'merge') return GH_PR_MERGE_ARG_SPEC;
    if (forge.type === 'pr' && forge.action === 'create') return GH_PR_CREATE_ARG_SPEC;
    if (forge.type === 'issue' && forge.action === 'create') return GH_ISSUE_CREATE_ARG_SPEC;
    if (forge.type === 'release' && forge.action === 'create') return GH_RELEASE_CREATE_ARG_SPEC;
    if (forge.type === 'release') return GH_RELEASE_EDIT_ARG_SPEC;
    return {};
  }

  // The effective setting of a `gh` boolean option, pflag semantics: assignments
  // evaluate in argument order and the final one wins, so `--auto=false --auto`
  // defers while `--auto --auto=false` does not.
  function ghFlagEnabled(scan, flag) {
    const value = scan.bools?.get(flag);
    return value === undefined ? false : value;
  }

  // `gh pr merge --auto` output reporting the merge itself done (gh merges
  // immediately when the pull request is already mergeable). Enablement-only
  // output ("auto-merge enabled", "will be automatically merged") is not it.
  const GH_MERGE_LANDED_OUTPUT_RE = /\b(?:squashed and merged|rebased and merged|merged)\s+pull request\b/i;

  function normalizeRefName(ref) {
    const text = String(ref || '').trim();
    if (!text) return null;

    const withoutForce = text.startsWith('+') ? text.slice(1) : text;
    const target = withoutForce.includes(':')
      ? withoutForce.slice(withoutForce.lastIndexOf(':') + 1)
      : withoutForce;
    if (!target) return null;

    return target
      .replace(/^refs\/heads\//, '')
      .replace(/^refs\/tags\//, '');
  }

  // The tag a `git tag [-a|-s] [-m msg] <name> [<commit>]` segment creates, or
  // null (a list/delete/verify form).
  function createdTagName(tokens, subcommandIndex) {
    for (let i = subcommandIndex + 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === '--') return tokens[i + 1] || null;
      if (GIT_TAG_NON_CREATE_FLAGS.has(token) || token.startsWith('--list=') || token.startsWith('--contains')
        || token.startsWith('--no-contains') || token.startsWith('--points-at') || token.startsWith('--merged')
        || token.startsWith('--no-merged')) return null;
      if (GIT_TAG_FLAGS_WITH_VALUE.has(token) || /^-[a-zA-Z]*[mFu]$/.test(token)) {
        i++;
        continue;
      }
      if (token.startsWith('-')) continue;
      return token;
    }
    return null;
  }

  function clampConfidence(value, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(0, Math.min(1, numeric));
  }

  function capText(value, limit) {
    const text = String(value || '');
    return text.length > limit ? text.slice(text.length - limit) : text;
  }

  // ─── Command output evidence ────────────────────────────────────────

  const COMMIT_OUTPUT_RE = /^\[([^\]\n]+?) ([0-9a-f]{7,40})\] ?(.*)$/gm;
  const NOTHING_TO_COMMIT_RE = /nothing to commit|no changes added to commit|nothing added to commit/i;
  const PUSH_PORCELAIN_RE = /^([ +*=!-])\t([^:\t]*):([^\t]+)\t(.+)$/;
  const PUSH_REF_LINE_RE = /^(?:([+*=!-])\s*)?(\[[^\]]+\]|[0-9a-f]{4,40}\.\.\.?[0-9a-f]{4,40})\s+(\S+)\s+->\s+(\S+)(?:\s+\((.+)\))?\s*$/;
  const PUSH_DELETED_LINE_RE = /^-\s+\[deleted\]\s+(\S+)/;
  const PUSH_REF_PREFIX_RE = /^(?:[+*=!-]\s*)?(?:\[[^\]]+\]|[0-9a-f]{4,40}\.\.)/i;
  const PUSH_RELEVANT_LINE_RE = /^(?:To \S|error:|fatal:|hint:|remote:|Everything up-to-date|Updates were rejected|branch '.*' set up to track)/i;
  const PUSH_FAILURE_LINE_RE = /^(?:fatal:|error:|ERROR:)|Permission denied|Could not read from remote repository|Authentication failed/;

  function commitOutputLines(output) {
    return [...String(output || '').matchAll(COMMIT_OUTPUT_RE)].map((match) => {
      const head = match[1].replace(/\(root-commit\)\s*/, '').trim();
      const detached = head === 'detached HEAD';
      return {
        branch: detached ? '' : head,
        detached,
        sha: match[2].toLowerCase(),
        subject: match[3].trim(),
      };
    });
  }

  function pushOutputRefs(output) {
    const refs = [];
    const relevant = [];
    let upToDate = false;
    for (const line of String(output || '').split('\n')) {
      if (/Everything up-to-date/.test(line)) upToDate = true;
      // A leading space is itself a porcelain status. Only human-readable
      // ref lines accept indentation, which we skip once before matching.
      const porcelain = PUSH_PORCELAIN_RE.exec(line);
      if (porcelain) {
        relevant.push(line);
        const [, flag, from, to, summary] = porcelain;
        refs.push({
          from: shortRefName(from), to: shortRefName(to),
          status: flag === '!' ? 'rejected' : flag === '=' ? 'up-to-date' : 'ok',
          sha: /\.\.\.?([0-9a-f]+)\b/.exec(summary)?.[1],
          deleted: flag === '-',
          porcelain: true,
          tag: from.startsWith('refs/tags/') || to.startsWith('refs/tags/'),
        });
        continue;
      }
      const refLine = line.trimStart();
      if (PUSH_RELEVANT_LINE_RE.test(line) || PUSH_REF_PREFIX_RE.test(refLine)) relevant.push(line);
      const deleted = PUSH_DELETED_LINE_RE.exec(refLine);
      if (deleted) {
        refs.push({ from: '', to: shortRefName(deleted[1]), status: 'ok', deleted: true });
        continue;
      }
      const match = PUSH_REF_LINE_RE.exec(refLine);
      if (!match) continue;
      const flag = match[1] || ' ';
      const summary = match[2];
      const sha = /\.\.\.?([0-9a-f]+)$/.exec(summary)?.[1];
      refs.push({
        from: shortRefName(match[3]),
        to: shortRefName(match[4]),
        status: flag === '!' ? 'rejected' : (flag === '=' || /up to date/i.test(summary) ? 'up-to-date' : 'ok'),
        sha: sha || undefined,
        reason: match[5] || null,
        line: refLine.trimEnd(),
      });
    }
    return { refs, upToDate, relevant };
  }

  function shortRefName(ref) {
    return String(ref || '').replace(/^refs\/(?:heads|tags)\//, '');
  }

  function firstReasonLine(lines) {
    const line = lines.find((candidate) => /^\s*!/.test(candidate))
      || lines.find((candidate) => PUSH_FAILURE_LINE_RE.test(candidate))
      || lines.find((candidate) => candidate.trim());
    if (!line) return null;
    const text = stripSecrets(line);
    return text.length > GIT_EVENT_REASON_MAX_CHARS ? `${text.slice(0, GIT_EVENT_REASON_MAX_CHARS - 1)}…` : text;
  }

  // ─── Event identity and frozen observation state ────────────────────

  // Repository state read at observation time (HEAD branch, worktree identity,
  // tag existence) is frozen by event id: re-parsing a transcript never
  // re-labels an event because HEAD moved since.
  const _frozenGitEventFields = new Map();

  function frozenFields(id) {
    return _frozenGitEventFields.get(id) || null;
  }

  function freezeFields(id, fields) {
    const existing = _frozenGitEventFields.get(id);
    // Re-freezing the same values keeps the same object, so a memo of parsed
    // events can tell "unchanged" by identity (SV-2b).
    const unchanged = existing && Object.keys(fields).every((key) => existing[key] === fields[key]);
    const value = unchanged ? existing : existing ? { ...existing, ...fields } : fields;
    _frozenGitEventFields.delete(id);
    _frozenGitEventFields.set(id, value);
    while (_frozenGitEventFields.size > GIT_FROZEN_EVENT_MAX) {
      _frozenGitEventFields.delete(_frozenGitEventFields.keys().next().value);
    }
    return value;
  }

  function gitEventIdentity(type, commandHash, context, segmentIndex) {
    const parts = [
      context.provider || 'unknown',
      context.sessionId || null,
      context.sourceId || null,
      normalizeProjectPath(context.project),
      parseEpochMsRaw(context.identityTs ?? context.ts),
      type,
      commandHash,
    ];
    if (segmentIndex > 0) parts.push(`#${segmentIndex}`);
    return parts.filter(Boolean).join('|');
  }

  function checkoutKey(dir) {
    return resolveRepoIdentity(dir)?.checkout || dir || '';
  }

  // The branch a `git switch` / `git checkout` segment moves HEAD to, or null
  // when it is a path checkout or cannot be told.
  function switchTarget(tokens, git) {
    const isSwitch = git.subcommand === 'switch';
    const scan = scanSubcommandArgs(tokens, git.subcommandIndex, isSwitch
      ? { shortWithValue: 'cC', longWithValue: new Set(['--create', '--force-create', '--orphan']) }
      : { shortWithValue: 'bB', longWithValue: new Set(['--orphan']) });
    if (isHelpFlag(scan)) return null;
    for (const flag of isSwitch ? ['-c', '-C', '--create', '--force-create', '--orphan'] : ['-b', '-B', '--orphan']) {
      const value = scan.values.get(flag)?.[0];
      if (value) return { branch: shortRefName(value), detached: false };
    }
    if (scan.flags.has('--detach') || (isSwitch && scan.flags.has('-d'))) return { branch: '', detached: true };
    const name = scan.positionals[0];
    if (!name || name === '-' || (!isSwitch && (scan.positionals.length !== 1 || tokens.includes('--')))) return null;
    if (isSwitch) return { branch: shortRefName(name), detached: false };
    const identity = resolveRepoIdentity(git.dir);
    return identity && repoHasRef(identity.commonDir, `refs/heads/${shortRefName(name)}`)
      ? { branch: shortRefName(name), detached: false }
      : null;
  }

  function observationState(cwd, { branchHint = null, switchedHead = null, tagNames = [] } = {}) {
    // A directory that does not exist (or is unknown) names no repository,
    // even inside one: the command could not have run there.
    const identity = cwd && cwd !== UNKNOWN_DIR && fs.existsSync(cwd) ? resolveRepoIdentity(cwd) : null;
    const head = identity ? readHeadState(identity.gitDir) : null;
    let headBranch = head?.branch || '';
    let detached = head?.detached === true;
    if (switchedHead) {
      headBranch = switchedHead.branch;
      detached = switchedHead.detached;
    } else if (branchHint && branchHint !== 'HEAD') {
      headBranch = branchHint;
      detached = false;
    }
    return {
      repoRoot: identity?.repoRoot || null,
      checkout: identity?.checkout || null,
      worktree: identity?.worktree || null,
      headBranch,
      detached,
      tags: identity ? tagNames.filter((name) => repoHasTag(identity, name)) : [],
    };
  }

  function applyIdentityFields(event, state, cwd) {
    if (cwd && cwd !== UNKNOWN_DIR) event.cwd = cwd;
    if (!state.repoRoot) event.unresolved = true;
    if (state.repoRoot) event.repoRoot = state.repoRoot;
    if (state.checkout) event.checkout = state.checkout;
    if (state.worktree) event.worktree = { ...state.worktree };
  }

  function createGitEvent(segmentText, type, dryRun, context, parsed = {}) {
    const forge = isForgeEventType(type);
    const rawNormalized = normalizeCommand(displayCommand(segmentText));
    // Forge command arguments can contain titles, prompts, and credentials.
    // Keep only the executable/action for new event records; Git events retain
    // their existing command field after secret scrubbing.
    const normalized = forge
      ? `gh ${type} ${parsed.action || 'create'}`
      : stripSecrets(rawNormalized);
    const commandHash = parsed.commandHash || stableHash(forge ? stripSecrets(rawNormalized) : normalized);
    const segmentIndex = Number(parsed.segmentIndex) || 0;
    const provider = context.provider || 'unknown';
    const sessionId = context.sessionId || null;
    const sourceId = context.sourceId || null;
    const ts = parseEpochMsRaw(context.ts);
    const project = normalizeProjectPath(context.project);
    const completedAt = parseEpochMsRaw(context.completedAt);
    const confidence = forge
      ? 0.7
      : (parsed.completionKnown ? 0.98 : (parsed.evidence ? 0.92 : 0.85));

    const event = {
      id: parsed.id || `git-${type}-${stableHash(gitEventIdentity(type, commandHash, context, segmentIndex))}`,
      type,
      command: normalized,
      project,
      provider,
      sessionId,
      sourceId,
      // Chained segments get monotonically increasing sub-timestamps so
      // `git push && git commit` keeps the later commit after the push.
      ts: ts ? ts + segmentIndex : ts,
      commandHash,
      dryRun,
      source: context.source || 'command-parser',
      confidence: clampConfidence(context.confidence, confidence),
      inferred: forge || context.inferred === true,
      observed: !forge && context.observed !== false && context.inferred !== true,
    };

    if (forge && parsed.action) event.action = parsed.action;
    if (forge && parsed.url) event.url = parsed.url;
    if (type === 'pr' && parsed.number) event.number = parsed.number;
    // gh can run outside a checkout. Keep the session project as a fallback
    // only when the command has not moved to a different directory.
    if (parsed.state && (!forge || parsed.state.repoRoot || parsed.cwd !== project)) {
      applyIdentityFields(event, parsed.state, parsed.cwd);
    }
    if (parsed.targetRef) event.targetRef = parsed.targetRef;
    if (parsed.refspec) event.refspec = parsed.refspec;
    if (Array.isArray(parsed.refspecs) && parsed.refspecs.length) event.refspecs = parsed.refspecs;
    if (parsed.branch) event.branch = parsed.branch;
    if (parsed.detached) event.detached = true;
    if (parsed.sha) event.sha = parsed.sha;
    if (parsed.label) event.label = parsed.label;
    if (type === 'commit' && !forge) event.attribution = 'observed';
    if (type === 'push') {
      if (Array.isArray(parsed.refs)) event.refs = parsed.refs;
      if (parsed.tag) event.tag = parsed.tag;
      if (parsed.tagsOnly) event.tagsOnly = true;
      if (parsed.force) event.force = parsed.force;
      if (parsed.deleted) event.deleted = true;
      if (parsed.upToDate) event.upToDate = true;
      if (parsed.remote) event.remote = parsed.remote;
      if (Array.isArray(parsed.landedShas)) {
        event.landedShas = parsed.landedShas.slice(0, GIT_LANDED_SHAS_MAX);
      }
    }
    if (type === 'pull' || type === 'fetch') {
      if (parsed.remote) event.remote = parsed.remote;
      if (Array.isArray(parsed.flags) && parsed.flags.length) event.flags = parsed.flags;
    }
    if (forge) {
      // Only a forge command that owns the call outcome inherits it here.
      if (typeof context.success === 'boolean') event.success = context.success;
      if (context.exitCode !== null && context.exitCode !== undefined && Number.isFinite(Number(context.exitCode))) {
        event.exitCode = Number(context.exitCode);
      }
    }
    if (typeof parsed.success === 'boolean') event.success = parsed.success;
    if (Number.isFinite(parsed.exitCode)) event.exitCode = parsed.exitCode;
    if (parsed.status) event.status = parsed.status;
    else if (context.status) event.status = context.status;
    if (parsed.reason) event.reason = parsed.reason;
    if (completedAt) event.completedAt = completedAt + segmentIndex;
    if (!forge && parsed.stderr) event.stderr = stripSecrets(capText(parsed.stderr, GIT_EVENT_STDERR_MAX_CHARS));

    return scrubEventStrings(event);
  }

  function collectParserOutput(context, options, commandSource) {
    // Reserve bounded space for stderr when present so verbose stdout cannot
    // hide a rejected ref or fatal push error on stderr.
    const hasExplicitStderr = options?.stderr != null || context?.stderr != null;
    const mainBudget = hasExplicitStderr
      ? GIT_OUTPUT_MAX_CHARS - GIT_STDERR_RESERVE_CHARS
      : GIT_OUTPUT_MAX_CHARS;
    const output = outputBuffer(mainBudget);
    const stderrBuf = hasExplicitStderr ? outputBuffer(GIT_STDERR_RESERVE_CHARS) : null;
    for (const source of [options, context]) {
      for (const key of [
        'output',
        'stdout',
        'stderr',
        'result',
        'toolOutput',
        'tool_output',
        'toolResult',
        'tool_result',
        'aggregated_output',
      ]) {
        const target = key === 'stderr' && stderrBuf ? stderrBuf : output;
        if (!target.remaining) {
          target.truncated = true;
          continue;
        }
        const raw = source?.[key];
        const includeSource = source === context && key === 'output' && commandSource != null;
        if (raw == null && !includeSource) continue;
        const value = tryParseJson(raw);
        if (typeof value === 'string' && !includeSource) {
          collectOutputStrings(value, target, 0, true);
          continue;
        }
        // Deduplicate within each field and then across complete fields.
        // The completion and the command source can report distinct pushes
        // with identical lines, so concatenate those two reports in order.
        const field = outputBuffer(target.remaining - (target.parts.length ? 1 : 0));
        collectOutputStrings(value, field, 0, typeof raw === 'string');
        if (includeSource && field.remaining) {
          field.seen.clear();
          collectOutputStrings(commandSource, field);
        } else if (includeSource && !field.remaining) {
          field.truncated = true;
        }
        if (field.truncated) target.truncated = true;
        if (field.parts.length) appendOutput(target, field.parts.join('\n'));
      }
    }
    const parts = [...output.parts];
    if (stderrBuf?.parts.length) {
      for (const part of stderrBuf.parts) {
        if (!output.seen.has(part)) parts.push(part);
      }
    }
    return { text: parts.join('\n'), truncated: output.truncated || Boolean(stderrBuf?.truncated) };
  }

  function callExitStatus(context) {
    if (typeof context.success === 'boolean') return context.success;
    const exitCode = Number(context.exitCode);
    if (context.exitCode !== undefined && context.exitCode !== null && Number.isFinite(exitCode)) return exitCode === 0;
    return null;
  }

  function commitMessageSubject(scan, bodies) {
    const fromValue = (value) => {
      const text = String(value || '');
      const placeholder = /<<__CV_HEREDOC_(\d+)__/.exec(text);
      const body = placeholder ? bodies[Number(placeholder[1])] : text;
      return String(body || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
    };
    const message = scan.values.get('-m')?.[0] ?? scan.values.get('--message')?.[0];
    if (message !== undefined) return fromValue(message);
    return '';
  }

  // Classifies each git segment of one tool call. The call's exit status
  // belongs to the segment that ran last: in a trailing `&&` run, segments
  // before the failing one succeeded and segments after it never ran. A
  // segment's own output (`[branch sha]`, `! [rejected]`) always wins, so
  // `|| true` cannot launder a rejection.
  const PRESUMED_OK_COMMANDS = new Set(['git', 'cd', 'pushd', 'popd', 'true', 'echo', 'printf', 'export', 'set', ':']);

  function chainOutcomes(segments, exit) {
    const count = segments.length;
    let runStart = count - 1;
    while (runStart > 0 && segments[runStart - 1].next === '&&') runStart--;
    let lastOk = runStart - 1;
    let failing = count;
    if (exit === false) {
      for (let i = runStart; i < count; i++) {
        if (segments[i].evidence === 'ok') lastOk = i;
      }
      // Without output evidence, the failure is the first segment that could
      // plausibly fail: shell builtins and git plumbing such as `git add` or
      // `git tag` are presumed to have succeeded.
      failing = lastOk + 1;
      while (failing < count && !segments[failing].candidate && PRESUMED_OK_COMMANDS.has(segments[failing].word)) failing++;
      for (let i = lastOk + 1; i < count; i++) {
        if (['failed', 'rejected', 'nothing'].includes(segments[i].evidence)) {
          failing = i;
          break;
        }
      }
    }
    segments.forEach((segment, index) => {
      if (!segment.candidate) return;
      let status = null;
      let fromExit = false;
      const piped = segment.next === '|';
      if (exit === true && index >= runStart && !piped) {
        status = segment.negated ? 'failed' : 'ok';
        fromExit = true;
      } else if (exit === false && index >= runStart) {
        if (index <= lastOk) {
          status = segment.negated ? 'failed' : 'ok';
          fromExit = true;
        } else if (index === failing && !piped) {
          status = segment.negated ? 'ok' : 'failed';
          fromExit = true;
        } else if (index > failing) {
          status = 'notRun';
        }
      }
      if (segment.conditional) {
        status = null;
        fromExit = false;
      }
      if (segment.evidence && segment.evidence !== 'ok') {
        // The exit code still belongs to the segment that failed with it.
        fromExit = fromExit && status === 'failed';
        status = segment.evidence;
      } else if (segment.evidence === 'ok' && status !== 'ok') {
        status = 'ok';
      }
      segment.outcome = status;
      segment.outcomeFromExit = fromExit;
    });
    applyShortCircuit(segments, segments, 0);
  }

  const SEGMENT_FAILED = ['failed', 'rejected', 'nothing'];

  function segmentStatus(segment) {
    let raw = 'unknown';
    if (segment.evidence === 'ok' || segment.outcome === 'ok') raw = 'ok';
    else if (SEGMENT_FAILED.includes(segment.evidence) || SEGMENT_FAILED.includes(segment.outcome)) raw = 'fail';
    else if (!segment.candidate && segment.word === 'true') raw = 'ok';
    else if (!segment.candidate && segment.word === 'false') raw = 'fail';
    if (segment.negated && raw !== 'unknown') return raw === 'ok' ? 'fail' : 'ok';
    return raw;
  }

  // Shell short-circuiting over `&&`/`||` lists, with groups as units: `a || b`
  // skips b after a success, `a && b` after a failure, and a skipped unit keeps
  // the list's previous status (`a || b && c` still runs c). A skipped unit's
  // segments did not run; a unit that only maybe ran cannot take the call's
  // exit status as its own. Returns the status of the last executed unit.
  function applyShortCircuit(all, segments, depth) {
    const units = [];
    for (const segment of segments) {
      const key = segment.groups?.[depth];
      const last = units[units.length - 1];
      if (key !== undefined && last?.key === key) last.segments.push(segment);
      else units.push({ key, segments: [segment] });
    }
    let status = 'unknown';
    units.forEach((unit, index) => {
      const previous = index > 0 ? units[index - 1].segments.at(-1) : null;
      const connector = previous?.next || null;
      let runs = 'yes';
      // After an unknown status, `&&` keeps the run-level deduction made from
      // the call's exit status; only `||` loses it.
      if (connector === '&&') runs = status === 'fail' ? 'no' : 'yes';
      else if (connector === '||') runs = status === 'fail' ? 'yes' : (status === 'ok' ? 'no' : 'maybe');
      if (unit.segments.some((segment) => segment.evidence)) runs = 'yes';
      if (runs === 'no') {
        for (const segment of unit.segments) {
          segment.skipped = true;
          if (segment.candidate && !segment.evidence) {
            segment.outcome = 'notRun';
            segment.outcomeFromExit = false;
          }
        }
        return;
      }
      const unitStatus = unit.key === undefined ? segmentStatus(unit.segments[0]) : applyShortCircuit(all, unit.segments, depth + 1);
      if (runs === 'maybe') {
        for (const segment of unit.segments) {
          segment.maybeSkipped = true;
          if (segment.candidate && segment.outcomeFromExit && segment.outcome === 'ok') {
            segment.outcome = null;
            segment.outcomeFromExit = false;
          }
        }
        status = 'unknown';
        return;
      }
      status = unitStatus;
    });
    return status;
  }

  // A later `git log -1 --oneline` / `git rev-parse HEAD` names a quiet
  // commit's sha: a log line must carry the commit's own subject; a lone
  // rev-parse sha counts only straight after the commit in an `&&` run.
  function followUpCommitLine(segments, commitSegment, subject, output) {
    let followUp = null;
    let chained = true;
    for (let index = commitSegment.index + 1; index < segments.length; index++) {
      chained = chained && segments[index - 1].next === '&&';
      const next = segments[index];
      const git = parseGitInvocation(next.tokens || [], next.start, next.cwd);
      if (git?.subcommand === 'commit') break;
      if (git && ['log', 'show', 'rev-parse'].includes(git.subcommand)) {
        followUp = git.subcommand;
        break;
      }
    }
    if (!followUp) return null;
    const lines = String(output || '').split('\n').map((line) => line.trim());
    if (followUp === 'rev-parse') {
      const shas = lines.filter((line) => /^[0-9a-f]{7,40}$/.test(line));
      return chained && shas.length === 1 ? { branch: '', detached: false, sha: shas[0], subject } : null;
    }
    if (!subject) return null;
    for (const line of lines) {
      const match = /^(?:commit )?([0-9a-f]{7,40})\s+(?:\([^)]*\)\s+)?(.+)$/.exec(line);
      if (match && match[2].trim() === subject) return { branch: '', detached: false, sha: match[1], subject };
    }
    return null;
  }

  function tagRefName(name) {
    const text = String(name || '');
    return text.startsWith('refs/tags/') ? text : `refs/tags/${shortRefName(text)}`;
  }

  function pushRefs(scan, { remoteFromFlag, headBranch, createdTags, tagNames }) {
    const refspecs = remoteFromFlag ? scan.positionals : scan.positionals.slice(1);
    const deleteFlag = scan.flags.has('-d') || scan.flags.has('--delete');
    const isTagName = (name) => createdTags.has(name) || tagNames.has(name);
    const refs = [];
    for (let index = 0; index < refspecs.length; index++) {
      const spec = refspecs[index];
      if (spec === 'tag' && refspecs[index + 1]) {
        const name = tagRefName(refspecs[++index]);
        refs.push({ src: name, dst: name, tag: true });
        continue;
      }
      const force = spec.startsWith('+');
      const text = force ? spec.slice(1) : spec;
      const colon = text.indexOf(':');
      const rawSrc = colon >= 0 ? text.slice(0, colon) : text;
      const rawDst = colon >= 0 ? text.slice(colon + 1) : text;
      if (deleteFlag || (colon === 0 && rawDst)) {
        refs.push({ src: '', dst: shortRefName(rawDst || rawSrc), deleted: true });
        continue;
      }
      const tag = rawSrc.startsWith('refs/tags/') || rawDst.startsWith('refs/tags/')
        || (!rawSrc.startsWith('refs/') && isTagName(rawSrc));
      // Tag refs keep their namespace: `refs/tags/feature` never names the
      // `feature` branch.
      let src = rawSrc === 'HEAD' || rawSrc === '@' ? headBranch : shortRefName(rawSrc);
      let dst = colon >= 0 ? shortRefName(rawDst) : src;
      if (tag) {
        if (rawSrc.startsWith('refs/tags/') || isTagName(rawSrc)) src = tagRefName(rawSrc);
        dst = tagRefName(colon >= 0 ? rawDst : rawSrc);
      }
      const ref = { src, dst };
      if (tag) ref.tag = true;
      if (force) ref.force = true;
      refs.push(ref);
    }
    const explicit = refspecs.length > 0;
    const allRefs = scan.flags.has('--all') || scan.flags.has('--branches') || scan.flags.has('--mirror');
    if (!explicit && !allRefs && !scan.flags.has('--tags') && headBranch) {
      refs.push({ src: headBranch, dst: headBranch });
    }
    return { refs, refspecs };
  }

  function parsePushSegment(segment, git, walk, state) {
    const scan = scanSubcommandArgs(segment.tokens, git.subcommandIndex, PUSH_ARG_SPEC);
    if (isHelpFlag(scan)) return null;
    const dryRun = scan.flags.has('--dry-run') || scan.flags.has('-n');
    const remoteFromFlag = scan.values.has('--repo');
    const { refs, refspecs } = pushRefs(scan, {
      remoteFromFlag,
      headBranch: state.detached ? '' : state.headBranch,
      createdTags: segment.createdTags,
      tagNames: new Set(state.tags),
    });
    let force = null;
    if (scan.flags.has('--force-with-lease')) force = 'lease';
    else if (scan.flags.has('--force-if-includes')) force = 'includes';
    else if (scan.flags.has('-f') || scan.flags.has('--force') || refs.some((ref) => ref.force)) force = true;
    const branchRefs = refs.filter((ref) => !ref.tag);
    const tagRefs = refs.filter((ref) => ref.tag);
    const deleted = refs.length > 0 && refs.every((ref) => ref.deleted);
    const tagsOnly = (branchRefs.length === 0 && (scan.flags.has('--tags') || tagRefs.length > 0));
    const first = branchRefs[0];
    const parsed = {
      dryRun,
      quiet: scan.flags.has('-q') || scan.flags.has('--quiet'),
      refs: refs.map(({ src, dst, tag, deleted }) => ({
        src, dst, status: null, ...(tag && { tag }), ...(deleted && { deleted }),
      })),
      refspec: refspecs[0],
      refspecs,
      remote: remoteFromFlag ? scan.values.get('--repo')[0] : (scan.positionals[0] || null),
      force,
      deleted,
      tagsOnly,
      branch: first ? (first.deleted ? first.dst : first.src) || undefined : undefined,
      targetRef: first ? first.dst : (tagRefs[0] ? shortRefName(tagRefs[0].dst) : undefined),
    };
    if (tagRefs.length === 1) parsed.tag = shortRefName(tagRefs[0].dst);
    return parsed;
  }

  function pushOutputBlocks(output) {
    const blocks = [];
    for (const line of String(output || '').split('\n')) {
      // A push with nothing to send prints no `To …` header, only this line:
      // it is a block (and an outcome) of its own.
      if (/^To \S/.test(line) || /^Everything up-to-date/.test(line)) blocks.push([line]);
      else if (blocks.length) blocks[blocks.length - 1].push(line);
    }
    return blocks.map((lines) => lines.join('\n'));
  }

  function allocatePushOutput(pushes, output) {
    const audible = pushes.filter(({ push }) => !push.dryRun || !push.quiet);
    if (audible.length === 1) {
      audible[0].output = output;
      return;
    }
    const blocks = pushOutputBlocks(output).map(text => ({ text, ...pushOutputRefs(text) }));
    const matches = (push, block) => {
      if (!block.refs.length) return block.upToDate;
      return !push.refs.length || push.refs.some(ref => block.refs.some(line => line.to === shortRefName(ref.dst)));
    };
    for (const [index, candidate] of audible.entries()) {
      const blockIndex = blocks.findIndex(block => matches(candidate.push, block));
      if (blockIndex < 0) continue;
      // A preview can be silent. Reserve a matching block for each later
      // live push before consuming any surplus as preview output.
      if (candidate.dryRun) {
        const available = blocks.slice();
        for (const later of audible.slice(index + 1)) {
          if (later.dryRun) continue;
          const reserved = available.findLastIndex(block => matches(later.push, block));
          if (reserved >= 0) available.splice(reserved, 1);
        }
        if (!available.includes(blocks[blockIndex])) continue;
      }
      candidate.output = blocks.splice(blockIndex, 1)[0].text;
    }
  }

  function pushEvidence(parsed, output) {
    const { refs: lines, upToDate, relevant } = pushOutputRefs(output);
    if (lines.length && lines.every(line => line.deleted)) parsed.deleted = true;
    else if (lines.length ? lines.every(line => line.deleted || line.status === 'up-to-date') : upToDate) parsed.upToDate = true;
    if (!parsed.refspecs.length && lines.length && lines.every(line => line.porcelain)) {
      // Porcelain is a complete per-ref report, including implicit refspecs.
      parsed.refs = lines.map(line => ({ src: line.from, dst: line.to, status: null, ...(line.tag && { tag: true }) }));
    }
    let rejected = lines.some(line => line.status === 'rejected');
    let ok = false;
    for (const ref of parsed.refs) {
      const src = shortRefName(ref.src);
      const dst = shortRefName(ref.dst);
      const line = lines.find((candidate) => (candidate.from && (candidate.from === src || candidate.from === 'HEAD') && candidate.to === dst)
        || candidate.to === dst);
      if (line) {
        ref.status = line.status;
        if (line.deleted) ref.deleted = true;
        if (line.sha) ref.sha = line.sha;
        if (line.status === 'rejected') rejected = true;
        else ok = true;
      } else if (upToDate) {
        ref.status = 'up-to-date';
        ok = true;
      }
    }
    if (!parsed.refs.length && lines.length) {
      rejected = lines.some((line) => line.status === 'rejected');
      ok = !rejected;
    }
    if (!parsed.refs.length && upToDate) ok = true;
    if (rejected) return { evidence: 'rejected', relevant };
    if (ok) return { evidence: 'ok', relevant };
    if (relevant.some((line) => PUSH_FAILURE_LINE_RE.test(line) || /! \[/.test(line))) {
      return { evidence: /! \[(?:remote )?rejected\]|Updates were rejected/.test(relevant.join('\n')) ? 'rejected' : 'failed', relevant };
    }
    return { evidence: null, relevant };
  }

  // SV-2a: every event comes from a segment whose command word is `gh`, or
  // `git` with a GIT_EVENT_TYPES subcommand (basename and token compared
  // exactly), so a command without those whole words cannot produce one. `git`
  // alone is not enough: it matches every path under a `~/…/git/` checkout
  // root, 82 % of one real fortnight of commands. The tokenizer joins quoted
  // and escaped pieces (`g"i"t`, `pu\sh`), so the words are also looked for
  // with every quote and backslash removed.
  const GH_WORD_RE = /\bgh\b/;
  const GIT_WORD_RE = /\bgit\b/;
  const GIT_EVENT_WORD_RE = new RegExp(`\\b(?:${[...GIT_EVENT_TYPES].join('|')})\\b`);
  const SHELL_QUOTING_RE = /["'\\]/g;

  function namesGitEventCommand(text) {
    return GH_WORD_RE.test(text) || (GIT_WORD_RE.test(text) && GIT_EVENT_WORD_RE.test(text));
  }

  function mayNameGitCommand(command) {
    if (namesGitEventCommand(command)) return true;
    return /["'\\]/.test(command) && namesGitEventCommand(command.replace(SHELL_QUOTING_RE, ''));
  }

  function parseGitEventsFromCommand(command, context = {}, options = {}, commandSource) {
    // A partial shell script can silently lose a guard, quote or --dry-run.
    if (typeof command !== 'string') return [];
    const hasHeredoc = command.includes('<<');
    if (command.length > (hasHeredoc ? GIT_HEREDOC_RAW_MAX_CHARS : GIT_COMMAND_MAX_CHARS)) return [];
    if (!mayNameGitCommand(command)) return [];

    const { text, bodies } = stripHeredocs(command.trimStart());
    if (text.length > GIT_COMMAND_MAX_CHARS) return [];
    const collected = collectParserOutput(context, options, commandSource);
    const output = collected.text;
    const outputTruncated = collected.truncated;
    const forgeUrls = forgeUrlsByType(output);
    const forgeUrlIndexes = new Map();
    const ignoreDryRun = options.ignoreDryRun !== false;
    if (typeof context.exitCode === 'string' && !context.exitCode.trim()) context = { ...context, exitCode: undefined };
    const exit = callExitStatus(context);
    const project = normalizeProjectPath(context.project);
    const initialCwd = typeof context.cwd === 'string' && context.cwd
      ? (resolveShellPath(project, context.cwd.trim()) || UNKNOWN_DIR)
      : project;
    const walk = { segments: [] };
    collectShellSegments(text, { cwd: initialCwd, stack: [] }, walk);
    resolveSegmentDirectories(walk.segments);

    const createdTags = new Set();
    let branchMoved = false;
    // `git switch feature && git commit …` commits on feature even though HEAD
    // is back on main by the time the transcript is read.
    const branchByCheckout = new Map();
    const commitLines = commitOutputLines(output);
    const usedCommitLines = new Set();

    walk.segments.forEach((segment, segmentIndex) => {
      segment.index = segmentIndex;
      if (segment.skipped || segment.start < 0) return;
      if (segment.word === 'gh') {
        const ghTokens = segment.tokens.slice(segment.start);
        const forge = findGhCommand(ghTokens);
        if (forge) {
          const scan = scanSubcommandArgs(ghTokens, forge.actionIndex, ghForgeArgSpec(forge));
          if (forge.hasHelp || isHelpFlag(scan)) return;
          const dryRun = ghFlagEnabled(scan, '--dry-run');
          if (dryRun && ignoreDryRun) return;
          // Only an edit whose effective `--draft` is an explicit false publishes
          // a prior draft; ordinary metadata edits and re-drafting stay out.
          if (forge.type === 'release' && forge.action === 'edit' && scan.bools.get('--draft') !== false) return;
          // `--disable-auto` only cancels a pending auto-merge: there is no merge
          // outcome to report.
          if (forge.type === 'pr' && forge.action === 'merge' && ghFlagEnabled(scan, '--disable-auto')) return;
          const merge = forge.type === 'pr' && forge.action === 'merge';
          // GT-1/GT-3 — `--auto` only enables a merge GitHub may never run, and a
          // `--draft` (`-d`) release is not published: the call's own exit 0 is
          // not that outcome, so the event reports no outcome (never a success).
          segment.candidate = {
            type: forge.type,
            forge,
            dryRun,
            autoEnabled: merge && ghFlagEnabled(scan, '--auto'),
            number: merge && /^\d+$/.test(scan.positionals[0] || '') ? parseGhChecksPrNumber(scan.positionals[0]) : null,
            deferred: forge.type === 'release' && forge.action === 'create' && ghFlagEnabled(scan, '--draft'),
          };
          return;
        }
        const check = findGhCheckCommand(ghTokens);
        if (!check) return;
        const argSpec = check.source === 'pr' ? GH_PR_CHECKS_ARG_SPEC : GH_RUN_WATCH_ARG_SPEC;
        const scan = scanSubcommandArgs(ghTokens, check.actionIndex, argSpec);
        if (check.hasHelp || isHelpFlag(scan)) return;
        segment.candidate = {
          type: 'checks',
          check,
          watch: check.source === 'run' ? true : ghFlagEnabled(scan, '--watch'),
          formatted: ['--json', '--jq', '-q', '--template', '-t'].some(flag => scan.flags.has(flag)),
          exitStatusFlag: check.source === 'run' ? ghFlagEnabled(scan, '--exit-status') : false,
          pr: check.source === 'pr' ? parseGhChecksPrNumber(scan.positionals[0]) : null,
        };
        return;
      }
      const git = parseGitInvocation(segment.tokens, segment.start, segment.cwd);
      if (!git) return;
      if (git.subcommand === 'checkout' || git.subcommand === 'switch') {
        branchMoved = true;
        const target = switchTarget(segment.tokens, git);
        if (target) branchByCheckout.set(checkoutKey(git.dir), target);
      }
      if (git.subcommand === 'tag') {
        const tag = createdTagName(segment.tokens, git.subcommandIndex);
        if (tag) createdTags.add(tag);
        return;
      }
      if (!GIT_EVENT_TYPES.has(git.subcommand)) return;
      segment.createdTags = new Set(createdTags);
      segment.git = git;
      segment.branchHintUsable = !branchMoved && git.dir === initialCwd;
      segment.switchedHead = branchByCheckout.get(checkoutKey(git.dir)) || null;
      segment.candidate = { type: git.subcommand };
    });

    // Output reporting a merge itself done (GH_MERGE_LANDED_OUTPUT_RE) overrides
    // the `--auto` deferral — but a landed line can only vouch for its own
    // call's single merge. When one call holds several `gh pr merge` segments,
    // which merge the line reports is ambiguous, so every `--auto` segment
    // stays pending whatever the output says.
    const mergeSegments = walk.segments.filter((segment) => segment.candidate?.forge?.type === 'pr'
      && segment.candidate.forge.action === 'merge');
    const landedMergeReported = mergeSegments.length === 1 && GH_MERGE_LANDED_OUTPUT_RE.test(output);
    for (const segment of mergeSegments) {
      if (landedMergeReported) segment.evidence = 'ok';
      if (segment.candidate.autoEnabled && !landedMergeReported) segment.candidate.deferred = true;
    }

    const candidates = walk.segments.filter((segment) => segment.candidate);
    const forgeCounts = new Map();
    for (const { candidate } of candidates) {
      if (candidate.forge) forgeCounts.set(candidate.type, (forgeCounts.get(candidate.type) || 0) + 1);
    }
    for (const segment of candidates) {
      const { type } = segment.candidate;
      if (isForgeEventType(type)) {
        const urls = forgeUrls.get(type) || [];
        const index = forgeUrlIndexes.get(type) || 0;
        segment.candidate.url = urls[index];
        forgeUrlIndexes.set(type, index + 1);
        if (segment.candidate.forge.action === 'create' && urls[index]
            && urls.length === forgeCounts.get(type)) {
          segment.evidence = 'ok';
        }
        continue;
      }
      if (type === 'checks') continue;
      const displayText = normalizeCommand(displayCommand(segment.text));
      const commandHash = stableHash(stripSecrets(displayText));
      const id = `git-${type}-${stableHash(gitEventIdentity(type, commandHash, context, segment.index))}`;
      segment.candidate.id = id;
      segment.candidate.commandHash = commandHash;
      let frozen = frozenFields(id);
      if (!frozen?.state) {
        const tagNames = type === 'push'
          ? scanSubcommandArgs(segment.tokens, segment.git.subcommandIndex, PUSH_ARG_SPEC).positionals
          : [];
        const state = observationState(segment.git.dir, {
          branchHint: segment.branchHintUsable ? context.branchHint : null,
          switchedHead: segment.switchedHead,
          tagNames,
        });
        // An unresolved lookup is retried on the next parse: the repository
        // may only exist once a pending `git init` has run.
        frozen = state.repoRoot ? freezeFields(id, { state }) : { ...(frozen || {}), state };
      }
      segment.candidate.state = frozen.state;
      segment.candidate.frozen = frozen;

      if (type === 'commit') {
        const scan = scanSubcommandArgs(segment.tokens, segment.git.subcommandIndex, COMMIT_ARG_SPEC);
        if (isHelpFlag(scan)) {
          segment.candidate = null;
          continue;
        }
        segment.candidate.dryRun = COMMIT_STATUS_MODES.some((flag) => scan.flags.has(flag));
        let subject = commitMessageSubject(scan, bodies);
        const file = scan.values.get('-F')?.[0] ?? scan.values.get('--file')?.[0];
        if (!subject && file === '-') {
          const index = heredocIndexes(segment.text)[0];
          if (index !== undefined) subject = String(bodies[index] || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
        }
        segment.candidate.subject = subject;
      } else if (type === 'push') {
        const parsed = parsePushSegment(segment, segment.git, walk, segment.candidate.state);
        if (!parsed) {
          segment.candidate = null;
          continue;
        }
        segment.candidate.push = parsed;
        segment.candidate.dryRun = parsed.dryRun;
      } else {
        const scan = scanSubcommandArgs(segment.tokens, segment.git.subcommandIndex, PULL_FETCH_ARG_SPEC);
        if (isHelpFlag(scan)) {
          segment.candidate = null;
          continue;
        }
        segment.candidate.dryRun = scan.flags.has('--dry-run');
        const refspecs = scan.positionals.slice(1).filter(Boolean);
        segment.candidate.pullFetch = {
          remote: scan.positionals[0] || null,
          refspecs,
          targetRef: refspecs.map(normalizeRefName).find(Boolean) || null,
          flags: GIT_PULL_FETCH_TRACKED_FLAGS.filter((flag) => scan.flags.has(flag)),
        };
      }
      if (type !== 'push' && segment.candidate.dryRun && ignoreDryRun) segment.candidate = null;
    }

    // Output evidence, attributed per segment. Several pushes in one call each
    // consume their own `To <remote>` block: one push's success line can never
    // vouch for another.
    const pushes = walk.segments.map(segment => segment.candidate).filter(candidate => candidate?.type === 'push');
    if (pushes.length) allocatePushOutput(pushes, output);
    for (const segment of walk.segments) {
      const candidate = segment.candidate;
      if (!candidate || isForgeEventType(candidate.type) || candidate.type === 'checks') continue;
      if (candidate.type === 'commit') {
        let lineIndex = commitLines.findIndex((line, index) => !usedCommitLines.has(index)
          && candidate.subject && line.subject === candidate.subject);
        if (lineIndex < 0) lineIndex = commitLines.findIndex((_, index) => !usedCommitLines.has(index));
        const follow = lineIndex < 0 ? followUpCommitLine(walk.segments, segment, candidate.subject, output) : null;
        if (lineIndex >= 0) {
          usedCommitLines.add(lineIndex);
          candidate.commitLine = commitLines[lineIndex];
          segment.evidence = 'ok';
        } else if (follow) {
          // `git commit -q … && git log --oneline -1`: the follow-up printed
          // the new commit, so the commit ran and succeeded.
          candidate.commitLine = follow;
          segment.evidence = 'ok';
        } else if (NOTHING_TO_COMMIT_RE.test(output)) {
          segment.evidence = 'nothing';
        }
      } else if (candidate.type === 'push') {
        const evidence = pushEvidence(candidate.push, candidate.output || '');
        candidate.pushLines = evidence.relevant;
        if (evidence.evidence) {
          // Never let truncated stdout override an explicit failing push exit.
          if (!(outputTruncated && exit === false && evidence.evidence === 'ok' && segment.index === walk.segments.length - 1)) {
            segment.evidence = evidence.evidence;
          }
        }
      }
    }
    chainOutcomes(walk.segments, exit);

    const events = [];
    const contextExitCode = Number.isFinite(Number(context.exitCode)) && context.exitCode !== null && context.exitCode !== undefined
      ? Number(context.exitCode)
      : null;
    for (const segment of walk.segments) {
      const candidate = segment.candidate;
      if (!candidate || segment.outcome === 'notRun' || (candidate.dryRun && ignoreDryRun)) continue;
      if (isForgeEventType(candidate.type)) {
        const parsed = {
          action: candidate.forge.action, segmentIndex: segment.index,
          cwd: segment.cwd, state: observationState(segment.cwd),
        };
        if (candidate.url) parsed.url = candidate.url;
        else if (candidate.number) parsed.number = candidate.number;

        // A deferred forge action carries no outcome from the call: the merge
        // or release it armed may never happen, and the client and monument
        // gates already treat a pending event as landed-nothing.
        // An unrelated command's exit does not verify a forge action.
        const confirmed = segment.evidence === 'ok' && !candidate.deferred;
        if (confirmed) {
          parsed.success = true;
          if (exit !== null) parsed.exitCode = 0;
        }
        const ownsExit = !candidate.deferred && !segment.conditional && !confirmed
          && (walk.segments.length === 1 || segment.outcomeFromExit);
        const forgeContext = ownsExit ? context : { ...context, success: undefined, exitCode: undefined, status: undefined };
        events.push(createGitEvent(segment.text, candidate.type, candidate.dryRun, forgeContext, parsed));
        continue;
      }

      if (candidate.type === 'checks') {
        const cancelledOrRejected = context.interrupted === true
          || context.rejected === true
          || context.status === 'cancelled'
          || context.status === 'canceled'
          || context.status === 'rejected'
          || GH_CHECKS_REJECTED_OUTPUT_RE.test(output);
        if (cancelledOrRejected) continue;
        const completedAt = parseEpochMsRaw(context.completedAt);
        const hasCompletion = completedAt > 0
          || exit !== null
          || contextExitCode !== null
          || typeof context.success === 'boolean'
          || context.exitCodeSource === 'exit'
          || context.exitCodeSource === 'flag';
        if (!hasCompletion) continue;

        const isLastSegment = segment.index === walk.segments.length - 1;
        const allAndAndZero = exit === true && segment.outcomeFromExit === true;
        const takesExitCode = segment.outcomeFromExit === true && (isLastSegment || allAndAndZero);

        let rawExitCode = contextExitCode !== null && Number.isInteger(contextExitCode) ? contextExitCode : null;
        let rawExitCodeSource = (context.exitCodeSource === 'exit' || context.exitCodeSource === 'flag')
          ? context.exitCodeSource
          : null;
        if (rawExitCodeSource === null) {
          if (rawExitCode !== null && context.exitCodeSource !== null) {
            rawExitCodeSource = 'exit';
          } else if (typeof context.success === 'boolean') {
            rawExitCodeSource = 'flag';
            if (context.success === true && rawExitCode === null) rawExitCode = 0;
          }
        }

        const effectiveExitCode = takesExitCode ? rawExitCode : null;
        const effectiveExitCodeSource = takesExitCode ? rawExitCodeSource : null;

        let checkOutcome = 'unknown';
        if (takesExitCode) {
          if (candidate.check.source === 'pr') {
            if (effectiveExitCode === 0) {
              checkOutcome = candidate.formatted ? 'unknown' : 'pass';
            } else if (effectiveExitCode === 8 && effectiveExitCodeSource === 'exit') {
              checkOutcome = 'pending';
            } else if (
              effectiveExitCode === 1
              && effectiveExitCodeSource === 'exit'
              && (GH_CHECKS_FAIL_EVIDENCE_RE.test(output) || GH_CHECKS_FAILING_COUNT_RE.test(output))
            ) {
              checkOutcome = 'fail';
            } else {
              checkOutcome = 'unknown';
            }
          } else if (candidate.check.source === 'run') {
            if (!candidate.exitStatusFlag) {
              checkOutcome = 'unknown';
            } else if (effectiveExitCode === 0) {
              checkOutcome = 'pass';
            } else if (effectiveExitCode !== null && effectiveExitCode !== 0 && effectiveExitCodeSource === 'exit') {
              checkOutcome = 'fail';
            } else {
              checkOutcome = 'unknown';
            }
          }
        }

        const rawNormalized = normalizeCommand(displayCommand(segment.text));
        const commandHash = stableHash(stripSecrets(rawNormalized));
        const segmentIndex = Number(segment.index) || 0;
        const ts = parseEpochMsRaw(context.ts);
        const event = {
          id: `git-checks-${stableHash(gitEventIdentity('checks', commandHash, context, segmentIndex))}`,
          type: 'checks',
          command: candidate.check.source === 'pr' ? 'gh pr checks' : 'gh run watch',
          source: candidate.check.source,
          watch: candidate.watch === true,
          outcome: checkOutcome,
          exitCode: effectiveExitCode,
          exitCodeSource: effectiveExitCodeSource,
          pr: candidate.pr,
          project: normalizeProjectPath(context.project),
          provider: context.provider || 'unknown',
          sessionId: context.sessionId || null,
          sourceId: context.sourceId || null,
          ts: ts ? ts + segmentIndex : ts,
          completedAt: completedAt ? completedAt + segmentIndex : null,
          commandHash,
          inferred: false,
          observed: true,
          confidence: 0.9,
        };
        const state = observationState(segment.cwd);
        if (state.repoRoot || segment.cwd !== project) applyIdentityFields(event, state, segment.cwd);
        events.push(scrubEventStrings(event));
        continue;
      }

      const outcome = segment.outcome;
      if (candidate.type === 'commit' && ['failed', 'rejected', 'nothing'].includes(outcome)) continue;

      const state = candidate.state;
      const parsed = {
        id: candidate.id,
        commandHash: candidate.commandHash,
        segmentIndex: segment.index,
        state,
        cwd: segment.git.dir,
        completionKnown: exit !== null,
        evidence: Boolean(segment.evidence),
      };
      if (outcome === 'ok') {
        parsed.success = true;
        if (exit !== null) parsed.exitCode = 0;
        if (candidate.type === 'push') parsed.status = 'success';
      } else if (outcome === 'failed' || outcome === 'rejected') {
        parsed.success = false;
        if (segment.outcomeFromExit && contextExitCode !== null) parsed.exitCode = contextExitCode;
        parsed.status = outcome;
      }

      if (candidate.type === 'commit') {
        const line = candidate.commitLine;
        if (line?.detached) parsed.detached = true;
        else if (line?.branch && line.branch !== 'HEAD') parsed.branch = line.branch;
        else if (state.detached) parsed.detached = true;
        else if (state.headBranch) parsed.branch = state.headBranch;
        parsed.sha = line?.sha || candidate.frozen.sha || undefined;
        parsed.label = line?.subject || candidate.subject || undefined;
        parsed.stderr = output;
      } else if (candidate.type === 'push') {
        Object.assign(parsed, candidate.push);
        parsed.stderr = candidate.pushLines.join('\n');
        if (outcome === 'failed' || outcome === 'rejected') parsed.reason = firstReasonLine(candidate.pushLines.length ? candidate.pushLines : output.split('\n'));
        if (outcome === 'rejected') {
          for (const ref of parsed.refs) if (!ref.status) ref.status = 'rejected';
        } else if (outcome === 'failed') {
          for (const ref of parsed.refs) if (!ref.status) ref.status = 'failed';
        }
        if (candidate.frozen.landedShas) parsed.landedShas = candidate.frozen.landedShas;
      } else {
        const pullFetch = candidate.pullFetch;
        parsed.remote = pullFetch.remote;
        parsed.flags = pullFetch.flags;
        parsed.targetRef = pullFetch.targetRef;
        if (pullFetch.refspecs.length) {
          parsed.refspec = pullFetch.refspecs[0];
          parsed.refspecs = pullFetch.refspecs;
        }
        parsed.branch = normalizeRefName(pullFetch.targetRef) || (state.detached ? undefined : state.headBranch) || undefined;
        parsed.stderr = output;
      }
      events.push(createGitEvent(segment.text, candidate.type, candidate.dryRun,
        segment.conditional ? { ...context, status: undefined } : context, parsed));
    }

    return dedupeGitEvents(events);
  }

  function commitSubjectFromCommand(command) {
    if (typeof command !== 'string' || command.length > maxCommandChars(command)) return '';
    const { text, bodies } = stripHeredocs(command.trimStart());
    for (const item of splitShellItems(text)) {
      if (item.kind !== 'command') continue;
      const tokens = tokenizeShellSegment(item.text);
      const git = parseGitInvocation(tokens, parseCommandPrefix(tokens).start, null);
      if (!git || git.subcommand !== 'commit') continue;
      const subject = commitMessageSubject(scanSubcommandArgs(tokens, git.subcommandIndex, COMMIT_ARG_SPEC), bodies);
      if (subject) return subject;
    }
    return '';
  }

  function extractGitEventsFromCommandSource(source, context = {}, options = {}) {
    const parsedSource = tryParseJson(source);
    const command = extractCommand(parsedSource);
    if (!command) return [];
    let parserContext = context;
    // Tool inputs may name their own working directory (Codex `workdir`).
    const workdir = parsedSource && typeof parsedSource === 'object' && !Array.isArray(parsedSource)
      ? [parsedSource.workdir, parsedSource.cwd, parsedSource.working_directory].find((value) => typeof value === 'string' && value.trim())
      : null;
    if (workdir) {
      const base = normalizeProjectPath(context.cwd) || normalizeProjectPath(context.project);
      const cwd = resolveShellPath(base, workdir.replace(/^file:\/\//, '')) || UNKNOWN_DIR;
      parserContext = { ...context, cwd };
    }
    return parseGitEventsFromCommand(command, parserContext, options, parsedSource);
  }

  return {
    GH_CHECK_COMMANDS,
    commitSubjectFromCommand,
    extractCommand,
    extractGitEventsFromCommandSource,
    findGhCheckCommand,
    freezeFields,
    frozenFields,
    _frozenGitEventFields,
    parseGitEventsFromCommand,
  };
}

module.exports = { createGitShellParser };
