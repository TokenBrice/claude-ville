const fs = require('node:fs');
const { truncatePromptDetail } = require('../../claudeville/adapters/lib/hookRedaction');

function readInput() {
  try {
    const value = JSON.parse(fs.readFileSync(0, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function pickIngestInput(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  for (const field of fields) {
    if (typeof input[field] !== 'string') continue;
    const value = truncatePromptDetail(input[field]);
    return value ? { [field]: value } : null;
  }
  return null;
}

function redactToolName(value) {
  return typeof value === 'string' ? truncatePromptDetail(value)?.slice(0, 128) || null : null;
}

function postIngestEvent(event, { request = require('node:http').request, token = process.env.CLAUDEVILLE_INGEST_TOKEN } = {}) {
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

module.exports = { readInput, pickIngestInput, postIngestEvent, redactToolName };
