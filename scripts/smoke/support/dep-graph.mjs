import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tokenizeJavaScript } from './js-tokens.mjs';

const JS = /\.[cm]?js$/;
const toPosix = filePath => filePath.replaceAll('\\', '/');
export const ALL_NAMED = Symbol('all named exports');

function sourceScripts(file, source) {
  if (JS.test(file)) return [source];
  return Array.from(source.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi))
    .flatMap(([, attrs, script]) => {
      const type = attrs.match(/(?:^|\s)type\s*=\s*["']?([^"'\s]+)/i)?.[1]?.toLowerCase();
      return !/(?:^|\s)src\s*=/i.test(attrs)
        && (!type || ['module', 'text/javascript', 'application/javascript'].includes(type)) ? [script] : [];
    });
}

function inspect(source, file, root, addExport, addUse) {
  // Files with neither declarations nor module references need no tokenization.
  if (!/\b(?:export|exports|import|require|createRequire|URL|loadConfigExports)\b/.test(source)) return;
  const tokens = tokenizeJavaScript(source);
  const val = i => tokens[i]?.value;
  const is = (i, value) => tokens[i]?.type !== 'string' && val(i) === value;
  const isString = i => tokens[i]?.type === 'string';
  const isName = i => tokens[i]?.type === 'ident' || tokens[i]?.type === 'prop';
  const mate = [];
  const parent = [];
  const stack = [];
  const closes = { ')': '(', ']': '[', '}': '{' };
  const punct = i => tokens[i]?.type === 'punct';
  for (let i = 0; i < tokens.length; i++) {
    parent[i] = stack.at(-1);
    const type = tokens[i].type;
    if (type === 'template_middle' || type === 'template_tail') {
      if (['template_head', 'template_middle'].includes(tokens[stack.at(-1)]?.type)) {
        mate[stack.pop()] = i;
      }
    }
    if ((punct(i) && ['{', '[', '('].includes(val(i))) || type === 'template_head' || type === 'template_middle') {
      stack.push(i);
    } else if (punct(i) && closes[val(i)] === val(stack.at(-1)) && stack.length) {
      mate[i] = stack.at(-1);
      mate[stack.pop()] = i;
    }
  }
  const next = i => mate[i] > i ? mate[i] + 1 : i + 1;
  const lineBreak = i => /[\r\n\u2028\u2029]/.test(source.slice(tokens[i - 1]?.end, tokens[i]?.start));

  function commaItems(start, end) {
    const items = [];
    for (let i = start; i < end; i = next(i)) {
      if (is(i, ',')) {
        items.push([start, i]);
        start = i + 1;
      }
    }
    if (start < end) items.push([start, end]);
    return items;
  }

  const requires = new Set(['require']);
  const declarations = new Map();
  for (let i = 0; i < tokens.length; i++) {
    if (is(i, 'const') && isName(i + 1) && is(i + 2, '=')) {
      const name = val(i + 1);
      if (is(i + 3, 'createRequire') && is(i + 4, '(')) requires.add(name);
      if (!declarations.has(name)) declarations.set(name, []);
      declarations.get(name).push(i);
    }
  }

  // Resolve the constant path expressions used by smoke scripts without running them.
  function constant(start, end, depth = 0, partial) {
    if (start >= end || depth > 12) return;
    if (isString(start) && start + 1 === end) return val(start);
    if (is(start, '(') && mate[start] === end - 1) return constant(start + 1, end - 1, depth + 1, partial);
    let plus;
    for (let i = start; i < end; i = next(i)) {
      if (tokens[i]?.type === 'template_head') {
        while (tokens[mate[i]]?.type === 'template_middle') i = mate[i];
        i = mate[i];
        if (partial && i + 1 < end && !is(i + 1, '+')) return;
      }
      // A lower-precedence operator can change which string reaches import().
      if (partial && ((punct(i) && /^[?=<>|&^]$/.test(val(i)))
          || (tokens[i]?.type === 'ident' && ['in', 'instanceof'].includes(val(i))))) return;
      if (is(i, '+')) {
        plus = i;
        if (!partial) break;
      }
    }
    if (plus !== undefined) {
      const left = constant(start, plus, depth + 1, partial);
      if (left === undefined) return;
      const right = constant(plus + 1, end, depth + 1, partial);
      if (right !== undefined) return left + right;
      if (partial) partial.prefix = left + (partial.prefix ?? '');
      return;
    }
    if (isString(start)) return;
    if (tokens[start]?.type === 'template_head') {
      let result = val(start);
      for (let i = start; mate[i] < end; i = mate[i]) {
        // Query/hash interpolation cannot affect the module path.
        if (/[?#]/.test(result) && !partial) return result;
        const value = constant(i + 1, mate[i], depth + 1);
        if (value === undefined) {
          if (partial) partial.prefix = result;
          return;
        }
        result += value + val(mate[i]);
        if (tokens[mate[i]].type === 'template_tail') return result;
      }
      return;
    }
    const absoluteFile = path.resolve(root, file);
    const code = tokens.slice(start, end).map(token => token.value).join('');
    if (code === 'import.meta.url') return pathToFileURL(absoluteFile).href;
    if (code === 'import.meta.dirname' || code === '__dirname') return toPosix(path.dirname(absoluteFile));
    if (isName(start) && start + 1 === end) {
      const candidates = declarations.get(val(start)) || [];
      for (const declaration of candidates.toReversed()) {
        if (declaration >= start) continue;
        let scope = parent[start];
        while (scope !== undefined && scope !== parent[declaration]) scope = parent[scope];
        if (scope !== parent[declaration]) continue;
        let finish = declaration + 3;
        while (finish < tokens.length && !is(finish, ';') && !is(finish, ',') && !is(finish, '}')) {
          const after = next(finish);
          if (lineBreak(after) && !['.', '+'].includes(val(after))) {
            finish = after;
            break;
          }
          finish = after;
        }
        return constant(declaration + 3, finish, depth + 1, partial);
      }
      return;
    }
    const call = is(start, 'new') ? start + 1 : start;
    const open = is(call + 1, '.') ? call + 3 : call + 1;
    if (!is(open, '(')) return;
    const close = mate[open];
    const suffix = close + 1 === end ? '' : is(close + 1, '.') && close + 3 === end ? val(close + 2) : null;
    if (suffix === null) return;
    const method = tokens.slice(call, open).map(token => token.value).join('');
    const args = commaItems(open + 1, close).map(([a, b]) => constant(a, b, depth + 1));
    if (!args.length || args.includes(undefined)) return;
    if (method === 'path.join') return toPosix(path.join(...args));
    if (method === 'path.resolve') return toPosix(path.resolve(root, ...args));
    if (method === 'path.dirname') return toPosix(path.dirname(args[0]));
    if (method === 'require.resolve') return toPosix(path.resolve(path.dirname(absoluteFile), args[0]));
    if (method === 'fileURLToPath' && args[0].startsWith('file:')) {
      try { return toPosix(fileURLToPath(args[0])); } catch { return; }
    }
    if (method === 'pathToFileURL') return pathToFileURL(path.resolve(root, args[0])).href;
    if (method === 'URL' && is(start, 'new') && args[1]) {
      if (!URL.canParse(args[0], args[1])) return;
      const url = new URL(args[0], args[1]);
      return suffix === 'pathname' ? url.pathname : url.href;
    }
  }

  function objectKeys(open) {
    const keys = [];
    for (const [start] of commaItems(open + 1, mate[open])) {
      if (is(start, '...')) return null;
      if (is(start, '[')) {
        if (!isString(start + 1) || !is(start + 2, ']')) return null;
        keys.push(val(start + 1));
      } else if (isName(start) || isString(start)) {
        keys.push(val(start));
      }
    }
    return keys;
  }

  function exportBindings(start) {
    if (is(start, '...')) start++;
    const object = is(start, '{');
    if (object || is(start, '[')) {
      for (const [first, end] of commaItems(start + 1, mate[start])) {
        if (first === end) continue;
        const separator = next(first);
        exportBindings(object && is(separator, ':') ? separator + 1 : first);
      }
    } else if (isName(start)) {
      addExport(val(start));
    }
  }

  function member(after) {
    if ((is(after, '.') || is(after, '?.')) && isName(after + 1)) return val(after + 1);
    if (is(after, '?.')) after++;
    if (is(after, '[') && isString(after + 1) && is(after + 2, ']')) return val(after + 1);
  }

  function previousPattern(equal) {
    const before = equal - 1;
    return is(before, '}') || is(before, ']') ? mate[before] : before;
  }

  function namespace(binding, start, end) {
    const names = new Set();
    for (let i = start; i < end; i++) {
      if (i === binding || tokens[i]?.type !== 'ident' || val(i) !== val(binding)) continue;
      const name = member(i + 1);
      if (name !== undefined) {
        names.add(name);
      } else if (is(i - 1, '=') && is(i - 2, '}')) {
        const keys = objectKeys(mate[i - 2]);
        if (!keys) return null;
        for (const key of keys) names.add(key);
      } else {
        return null;
      }
    }
    return [...names];
  }

  function patternUse(binding, start, end) {
    if (is(binding, '{')) return objectKeys(binding);
    if (tokens[binding]?.type === 'ident') return namespace(binding, start, end);
    return null;
  }

  function callback(after) {
    if (!is(after, '.') || !is(after + 1, 'then') || !is(after + 2, '(')) return;
    let binding = after + 3;
    if (is(binding, 'async') && !is(binding + 1, '=>')) binding++;
    if (is(binding, '(') && is(mate[binding] + 1, '=>')) binding++;
    else if (!is(binding + 1, '=>')) return;
    return { binding, end: mate[after + 2] };
  }

  function dynamicUse(call, close) {
    let before = is(call - 1, 'await') ? call - 2 : call - 1;
    let after = close + 1;
    while (is(before, '(') && mate[before] === after) {
      before--;
      after++;
    }
    // These handlers preserve the successful module value.
    while (is(after, '.') && ['catch', 'finally'].includes(val(after + 1)) && is(after + 2, '(')) {
      after = mate[after + 2] + 1;
    }
    if (is(after, '.') && is(after + 1, 'then') && is(after + 2, '(') && !callback(after)) return null;
    const then = callback(after);
    if (then) return patternUse(then.binding, next(then.binding), then.end);

    const key = member(after);
    if (key !== undefined) return [key];

    // Match each module to its slot in the Promise.all result, when destructured.
    const array = parent[call];
    if (is(array, '[') && is(array - 1, '(') && is(array - 2, 'all')
        && is(array - 3, '.') && is(array - 4, 'Promise')) {
      const inputs = commaItems(array + 1, mate[array]);
      const slot = inputs.findIndex(([a, b]) => a <= call && call < b);
      const allThen = callback(mate[array - 1] + 1);
      const binding = allThen?.binding ?? (is(array - 6, '=') ? previousPattern(array - 6) : undefined);
      if (is(binding, '[')) {
        const result = commaItems(binding + 1, mate[binding])[slot];
        if (!result || result[0] === result[1]) return [];
        return patternUse(result[0], mate[binding] + 1, allThen?.end ?? mate[parent[binding]] ?? tokens.length);
      }
    }
    if (is(before, '=')) {
      const binding = previousPattern(before);
      if (is(binding, '{')) return objectKeys(binding);
      if (['const', 'let', 'var'].some(keyword => is(binding - 1, keyword))) {
        // Without await this binds a promise, which can escape before it resolves.
        if (is(call, 'import') && !is(call - 1, 'await')) return null;
        return patternUse(binding, after, mate[parent[binding]] ?? tokens.length);
      }
    }
    if (!is(call, 'import')) return null;
    if (is(after, '[') || is(after, '.') || is(after, '?.')) return null;
    if (tokens[before]?.type === 'ident' && val(before) === 'void') return [];
    const start = before + 1;
    const container = parent[start];
    if (container !== undefined && !is(container, '{')) return null;
    const control = mate[before] - 1;
    const followsCondition = is(before, ')') && tokens[control]?.type === 'ident'
      && ['if', 'for', 'while', 'with'].includes(val(control));
    let followsSwitchLabel = false;
    if (is(before, ':') && container !== undefined && is(container, '{')
        && is(container - 1, ')') && is(mate[container - 1] - 1, 'switch')) {
      let ternarySkip = 0;
      for (let k = before - 1; k > container; k--) {
        if (parent[k] !== container) continue;
        if (is(k, ':')) {
          ternarySkip++;
        } else if (is(k, '?')) {
          if (is(k - 1, '?')) {
            k--;
          } else {
            if (ternarySkip === 0) break;
            ternarySkip--;
          }
        } else if (is(k, ';') || is(k, '}')) {
          break;
        } else if (ternarySkip === 0 && tokens[k]?.type === 'ident'
            && (val(k) === 'case' || val(k) === 'default')) {
          followsSwitchLabel = true;
          break;
        }
      }
    }
    const priorType = tokens[before]?.type;
    const priorExpression = is(before, ')') || is(before, ']')
      || ['prop', 'string', 'number', 'regex', 'template_tail'].includes(priorType)
      || (priorType === 'ident' && !/^(?:await|case|default|delete|in|instanceof|new|of|throw|typeof|void|yield)$/.test(val(before)));
    const startsStatement = before < 0 || [';', '{', '}'].some(mark => is(before, mark))
      || followsCondition || followsSwitchLabel
      || (priorType === 'ident' && ['do', 'else'].includes(val(before)))
      || (!is(start, '(') && priorExpression && lineBreak(start));
    const endsStatement = after === tokens.length || is(after, ';') || is(after, '}')
      || (tokens[after]?.type === 'ident' && !['in', 'instanceof'].includes(val(after)) && lineBreak(after));
    return startsStatement && endsStatement ? [] : null;
  }

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'ident') continue;
    if (is(i, 'import') && isString(i + 1)) addUse(val(i + 1), []);
    if (is(i, 'new') && is(i + 1, 'URL') && is(i + 2, '(')) {
      const url = constant(i, mate[i + 2] + 1);
      if (url?.startsWith('file:')) addUse(url, []);
    }
    if (is(i, 'export') || (is(i, 'import') && !is(i + 1, '(') && !is(i + 1, '.') && !isString(i + 1))) {
      const exported = is(i, 'export');
      let cursor = i + 1;

      if (is(cursor, '{') || is(cursor, '*') || !exported) {
        const names = [];
        let all = false;
        if (!exported && isName(cursor)) {
          names.push('default');
          cursor += is(cursor + 1, ',') ? 2 : 1;
        }
        if (is(cursor, '{')) {
          for (const [start] of commaItems(cursor + 1, mate[cursor])) {
            if (isName(start) || isString(start)) {
              names.push(val(start));
              if (exported) addExport(is(start + 1, 'as') ? val(start + 2) : val(start));
            }
          }
          cursor = mate[cursor] + 1;
        } else if (is(cursor, '*')) {
          all = true;
          if (is(cursor + 1, 'as')) {
            if (exported) addExport(val(cursor + 2));
            else {
              const members = namespace(cursor + 2, 0, tokens.length);
              all = members === null;
              if (members) names.push(...members);
            }
            cursor += 3;
          } else {
            all = false;
            names.push(ALL_NAMED);
            cursor++;
          }
        }
        if (is(cursor, 'from') && isString(cursor + 1)) {
          addUse(val(cursor + 1), all ? null : names, false, exported);
        }
      } else if (is(cursor, 'default')) {
        addExport('default');
      } else {
        if (is(cursor, 'async')) cursor++;
        if (['function', 'class'].includes(val(cursor))) {
          addExport(val(is(cursor + 1, '*') ? cursor + 2 : cursor + 1));
        } else if (['const', 'let', 'var'].includes(val(cursor))) {
          do {
            cursor++;
            exportBindings(cursor);
            cursor = next(cursor);
            while (cursor < tokens.length && ![';', ',', '}'].some(value => is(cursor, value))) {
              const after = next(cursor);
              if (lineBreak(after)
                  && /^(?:export|import|const|let|var|class|function)$/.test(val(after))) break;
              cursor = after;
            }
          } while (is(cursor, ','));
        }
      }
    }

    if ((is(i, 'module') && is(i + 1, '.') && is(i + 2, 'exports')) || is(i, 'exports')) {
      const after = i + (is(i, 'module') ? 3 : 1);
      if (is(i, 'module') && is(after, '=') && is(after + 1, '{')) {
        for (const [start] of commaItems(after + 2, mate[after + 1])) {
          let key = start;
          if (isName(start) && ['get', 'set', 'async'].includes(val(start))) {
            const method = start + (is(start + 1, '*') ? 2 : 1);
            if ((isName(method) || isString(method) || is(method, '[')) && is(next(method), '(')) key = method;
          }
          if (is(key, '*')) key++;
          if (isName(key) || isString(key)) addExport(val(key), true);
          else if (is(key, '[') && isString(key + 1) && is(key + 2, ']')) addExport(val(key + 1), true);
        }
      } else {
        const key = member(after);
        const equal = is(after, '[') ? after + 3 : after + 2;
        if (key !== undefined && is(equal, '=')) addExport(key, true);
      }
    }

    if ((is(i, 'import') || requires.has(val(i)) || is(i, 'loadConfigExports')) && is(i + 1, '(')) {
      const close = mate[i + 1];
      const args = commaItems(i + 2, close);
      if (!args.length) continue;
      const partial = is(i, 'import') ? {} : undefined;
      const specifier = constant(...args[0], 0, partial);
      if (specifier === undefined) {
        if (partial?.prefix) addUse(partial.prefix, dynamicUse(i, close), true);
        continue;
      }
      if (is(i, 'loadConfigExports') && is(args[1]?.[0], '[')) {
        const names = commaItems(args[1][0] + 1, mate[args[1][0]]).map(([name]) => val(name));
        addUse(path.resolve(root, specifier), names);
      } else {
        addUse(specifier, dynamicUse(i, close));
      }
    }
  }
}

function targetPath(root, importer, specifier) {
  if (specifier.startsWith('file:')) {
    try {
      return toPosix(path.relative(root, fileURLToPath(specifier)));
    } catch {
      return;
    }
  }
  let clean;
  try {
    clean = decodeURIComponent(specifier.split(/[?#]/, 1)[0]);
  } catch {
    return;
  }
  const posixClean = toPosix(clean);
  if (posixClean.startsWith('/src/')) return path.posix.join('claudeville', posixClean);
  if (path.isAbsolute(clean) || path.win32.isAbsolute(clean)) {
    return toPosix(path.relative(root, clean));
  }
  if (posixClean.startsWith('./') || posixClean.startsWith('../') || importer.endsWith('.html')) {
    return path.posix.join(path.posix.dirname(toPosix(importer)), posixClean);
  }
}

// Both consumers see the same working tree (including unstaged additions).
// Query/hash interpolation can leave the module path completely determined.
export function scanDependencies(root, { onSource, onExport, onImport, onUnresolved } = {}) {
  const files = new Set(execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }).split('\0').filter(file => JS.test(file) || file.endsWith('.html')));
  for (const file of files) {
    const filename = path.join(root, file);
    if (!existsSync(filename)) continue;
    const text = readFileSync(filename, 'utf8');
    onSource?.(file, text);
    for (const source of sourceScripts(file, text)) {
      inspect(source, file, root, (name, commonJs = false) => {
        if (name) onExport?.(file, name, commonJs);
      }, (specifier, names, partial = false, reexport = false) => {
        const base = targetPath(root, file, specifier);
        if (!base) return;
        const hasFilename = !partial || (/^[^?#]*[?#]/.test(specifier) && !base.endsWith('/'));
        const target = hasFilename && [base, `${base}.js`, `${base}/index.js`].find(candidate => files.has(candidate));
        if (target) onImport?.(file, target, names, reexport);
        else if (partial) onUnresolved?.(file, base, specifier);
      });
    }
  }
}
