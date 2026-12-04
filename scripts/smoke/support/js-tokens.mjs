// Lex source without evaluating browser modules or mistaking comments and literals for code.
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'do', 'else', 'yield', 'await', 'of', 'export', 'default',
]);
const EXPR_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'of', 'case', 'default',
]);
const EXPR_PRECEDING_PUNCTS = new Set([
  '=', '(', '[', ',', '?', '!', '&', '|', '^', '+', '-', '*', '/', '/=', '%', '<', '>', '~', '${',
]);
const CONDITION_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function readJsEscape(source, i) {
  if (i + 1 >= source.length) return { text: '', next: source.length };
  const esc = source[i + 1];
  if (esc === '\n') return { text: '', next: i + 2 };
  if (esc === '\r') return { text: '', next: source[i + 2] === '\n' ? i + 3 : i + 2 };
  if (esc === 'x' && /^[0-9a-fA-F]{2}/.test(source.slice(i + 2, i + 4))) {
    return { text: String.fromCharCode(parseInt(source.slice(i + 2, i + 4), 16)), next: i + 4 };
  }
  if (esc === 'u' && source[i + 2] === '{') {
    const close = source.indexOf('}', i + 3);
    const hex = close > i + 3 ? source.slice(i + 3, close) : '';
    if (/^[0-9a-fA-F]+$/.test(hex)) {
      return { text: String.fromCodePoint(parseInt(hex, 16)), next: close + 1 };
    }
  }
  if (esc === 'u' && /^[0-9a-fA-F]{4}/.test(source.slice(i + 2, i + 6))) {
    return { text: String.fromCharCode(parseInt(source.slice(i + 2, i + 6), 16)), next: i + 6 };
  }
  const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' };
  return { text: esc in simple ? simple[esc] : esc, next: i + 2 };
}

export function tokenizeJavaScript(source) {
  const tokens = [];
  const parenStack = [];
  const braceIsBlockStack = [];
  const templateBraceStack = [];
  let braceDepth = 0;
  let ternaryDepth = 0;
  let prev = null;
  let lastCloseWasCondition = false;
  let lastCloseWasBlock = true;
  let pendingExprCallable = false;
  let pendingExprCallableParens = false;
  let i = 0;

  const isExpressionPosition = () => {
    if (!prev) return false;
    if (prev.type === 'ident') return EXPR_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === ':') {
        return ternaryDepth > 0 || (braceIsBlockStack.length > 0 && !braceIsBlockStack.at(-1));
      }
      return EXPR_PRECEDING_PUNCTS.has(prev.value);
    }
    return false;
  };

  let start = 0;
  const emit = token => {
    token.start = start;
    token.end = i;
    tokens.push(token);
    prev = token;
  };

  const scanTemplate = isHead => {
    let value = '';
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') {
        const escaped = readJsEscape(source, i);
        value += escaped.text;
        i = escaped.next;
        continue;
      }
      if (ch === '`') {
        i++;
        emit({ type: isHead ? 'string' : 'template_tail', value });
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        braceDepth++;
        braceIsBlockStack.push(true);
        templateBraceStack.push(braceDepth);
        emit({ type: isHead ? 'template_head' : 'template_middle', value });
        return;
      }
      value += ch;
      i++;
    }
    emit({ type: 'template_tail', value: '' });
  };

  const canStartRegex = () => {
    if (!prev || prev.type === 'template_head' || prev.type === 'template_middle') return true;
    if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === ')') return lastCloseWasCondition;
      if (prev.value === '}') return lastCloseWasBlock;
      return prev.value !== ']' && prev.value !== '++' && prev.value !== '--';
    }
    return false;
  };

  while (i < source.length) {
    start = i;
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch === '/' && source[i + 1] === '/') || (i === 0 && source.startsWith('#!'))) {
      i += 2;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < source.length) i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let value = '';
      while (i < source.length && source[i] !== quote && source[i] !== '\n' && source[i] !== '\r') {
        if (source[i] === '\\') {
          const escaped = readJsEscape(source, i);
          value += escaped.text;
          i = escaped.next;
        } else {
          value += source[i++];
        }
      }
      if (source[i] === quote) i++;
      emit({ type: 'string', value });
      continue;
    }
    if (ch === '`') {
      i++;
      scanTemplate(true);
      continue;
    }
    if (ch === '/') {
      if (canStartRegex()) {
        const start = i;
        i++;
        let inClass = false;
        let closed = false;
        while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
          const cur = source[i];
          if (cur === '\\') {
            if (i + 1 < source.length && source[i + 1] !== '\n' && source[i + 1] !== '\r') i += 2;
            else break;
          } else if (cur === '[') {
            inClass = true;
            i++;
          } else if (cur === ']' && inClass) {
            inClass = false;
            i++;
          } else if (cur === '/' && !inClass) {
            i++;
            while (i < source.length && /[A-Za-z]/.test(source[i])) i++;
            closed = true;
            break;
          } else {
            i++;
          }
        }
        if (closed) {
          emit({ type: 'regex', value: '' });
          continue;
        }
        i = start;
      }
      if (source[i + 1] === '=') {
        i += 2;
        emit({ type: 'punct', value: '/=' });
      } else {
        i++;
        emit({ type: 'punct', value: '/' });
      }
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
      i++;
      while (i < source.length && /[0-9A-Za-z_.]/.test(source[i])) {
        if ((source[i] === 'e' || source[i] === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) i += 2;
        else i++;
      }
      emit({ type: 'number', value: '' });
      continue;
    }
    if (/[A-Za-z_$\u0080-\uffff]/.test(ch)) {
      const start = i;
      i++;
      while (i < source.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(source[i])) i++;
      const word = source.slice(start, i);
      const isProp = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      if (!isProp && (word === 'function' || word === 'class')) {
        pendingExprCallable = isExpressionPosition();
        pendingExprCallableParens = word === 'function';
      }
      emit({ type: isProp ? 'prop' : 'ident', value: word });
      continue;
    }
    if (ch === '(') {
      const isCondition = prev?.type === 'ident' && CONDITION_KEYWORDS.has(prev.value);
      const isExprFuncParam = pendingExprCallable && pendingExprCallableParens;
      if (isExprFuncParam) pendingExprCallableParens = false;
      parenStack.push({ isCondition, isExprFuncParam });
      i++;
      emit({ type: 'punct', value: '(' });
      continue;
    }
    if (ch === ')') {
      const entry = parenStack.pop() ?? { isCondition: false, isExprFuncParam: false };
      lastCloseWasCondition = entry.isCondition;
      if (entry.isExprFuncParam) pendingExprCallable = true;
      i++;
      emit({ type: 'punct', value: ')' });
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      let isBlock = !isExpressionPosition();
      if (pendingExprCallable && (prev?.value === ')' || (prev?.type === 'ident' && !EXPR_PRECEDING_KEYWORDS.has(prev.value)))) {
        isBlock = false;
      }
      pendingExprCallable = false;
      pendingExprCallableParens = false;
      braceIsBlockStack.push(isBlock);
      i++;
      emit({ type: 'punct', value: '{' });
      continue;
    }
    if (ch === '}') {
      i++;
      const wasBlock = braceIsBlockStack.pop() ?? true;
      if (templateBraceStack.length && templateBraceStack.at(-1) === braceDepth) {
        templateBraceStack.pop();
        braceDepth--;
        scanTemplate(false);
      } else {
        if (braceDepth > 0) braceDepth--;
        lastCloseWasBlock = wasBlock;
        emit({ type: 'punct', value: '}' });
      }
      continue;
    }
    if (source.startsWith('...', i)) {
      i += 3;
      emit({ type: 'punct', value: '...' });
      continue;
    }
    const pair = source.slice(i, i + 2);
    if (pair === '++' || pair === '--' || pair === '=>' || (pair === '?.' && !/[0-9]/.test(source[i + 2] || ''))) {
      i += 2;
      emit({ type: 'punct', value: pair });
      continue;
    }
    if (ch === '?') {
      ternaryDepth++;
    } else if (ch === ':' && ternaryDepth > 0 && (!braceIsBlockStack.length || braceIsBlockStack.at(-1))) {
      ternaryDepth--;
    }
    if (ch === ';' || ch === ',') {
      pendingExprCallable = false;
      pendingExprCallableParens = false;
    }
    i++;
    emit({ type: 'punct', value: ch });
  }
  return tokens;
}
