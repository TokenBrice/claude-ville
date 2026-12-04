const PROMPT_DETAIL_MAX_LENGTH = 200;

function redactSecrets(value) {
  return String(value || '')
    .replace(/(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*(?:key|token|secret|password|passwd))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi, '$1$2=[REDACTED]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[REDACTED]');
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

module.exports = { PROMPT_DETAIL_MAX_LENGTH, redactSecrets, truncatePromptDetail };
