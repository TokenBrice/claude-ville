const PROMPT_DETAIL_MAX_LENGTH = 200;
const MAX_REDACTION_LENGTH = 4096;

// Credentials of any length: URL userinfo (`https://user:pass@host`,
// `https://token@host`), auth headers, provider token shapes, `*TOKEN=` /
// `*PASSWORD=` / `*SECRET=` / `*API_KEY=` / `*CREDENTIAL=` assignments, and
// `--password <val>` / `--token <val>` CLI options.
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@'"]+@/gi;
const AUTH_HEADER_RE = /(authorization:\s*(?:bearer|basic|token)\s+)[^\s'"]+/gi;
// Full-length provider token formats, standalone only: `feature/ghp_cache`
// is a branch name, not a token.
const PROVIDER_TOKEN_RE = /(?<![A-Za-z0-9_./-])(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|glpat-[A-Za-z0-9_-]{20}|xox[abprs]-[A-Za-z0-9-]{10,})(?![A-Za-z0-9_])/g;
const CREDENTIAL_KEYWORD_RE = /token|password|passwd|secret|api[_-]?key|credential/i;
function assignmentPattern(name) {
  return new RegExp(String.raw`(?<![A-Za-z0-9_.-])(${name})(\s*=\s*)("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s'";&|,]+)`, 'gi');
}
const CREDENTIAL_ASSIGNMENT_RE = assignmentPattern(`[A-Za-z0-9_.-]{0,64}(?:${CREDENTIAL_KEYWORD_RE.source})[A-Za-z0-9_.-]{0,64}`);
// For longer names, match the assignment once and test its name separately.
const LONG_ASSIGNMENT_RE = assignmentPattern('[A-Za-z0-9_.-]{65,4096}');
const CLI_SECRET_FLAG_RE = /(^|[\s;|&(])(--(?:[a-z0-9-]*-)?(?:password|passwd|token|secret|api-?key))(\s+)("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s-][^\s'";&|,]*)/gi;
const KEY_ASSIGNMENT_RE = /(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*(?:key|token|secret|password|passwd))(\s*=\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s&;,]+)/gi;
const LONG_SECRET_TOKEN_RE = /[A-Za-z0-9_-]{32,}/g;

// Scrub credentials while preserving 40-char git SHAs (for git events/wire).
function scrubCredentials(value, replacement = '[redacted]') {
  let text = String(value ?? '');
  if (text.length > MAX_REDACTION_LENGTH) {
    // A cut token may lack its identifying suffix (e.g. URL userinfo before @).
    let end = MAX_REDACTION_LENGTH;
    while (end && !/\s/.test(text[end])) end--;
    text = text.slice(0, end);
  }
  return text
    .replace(URL_USERINFO_RE, `$1${replacement}@`)
    .replace(AUTH_HEADER_RE, `$1${replacement}`)
    .replace(PROVIDER_TOKEN_RE, replacement)
    .replace(CREDENTIAL_ASSIGNMENT_RE, `$1$2${replacement}`)
    .replace(LONG_ASSIGNMENT_RE, (match, name, separator) =>
      CREDENTIAL_KEYWORD_RE.test(name) ? name + separator + replacement : match)
    .replace(CLI_SECRET_FLAG_RE, `$1$2$3${replacement}`);
}

// Broad redaction for ephemeral hook/push prompt detail and ingest payloads.
function redactSecrets(value) {
  return scrubCredentials(value || '', '[REDACTED]')
    .replace(KEY_ASSIGNMENT_RE, '$1$2$3[REDACTED]')
    .replace(LONG_SECRET_TOKEN_RE, '[REDACTED]');
}

function truncatePromptDetail(value) {
  const clean = redactSecrets(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (clean.length <= PROMPT_DETAIL_MAX_LENGTH) return clean;
  return `${clean.slice(0, PROMPT_DETAIL_MAX_LENGTH - 1).trimEnd()}…`;
}

module.exports = { redactSecrets, scrubCredentials, truncatePromptDetail };
