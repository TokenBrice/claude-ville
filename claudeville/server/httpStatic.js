const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const realpathSync = fs.realpathSync.native || fs.realpathSync;
const JSON_BODY_LIMIT_BYTES = 256 * 1024;

// ─── MIME type mapping ─────────────────────────────────────
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function normalizedHeader(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function acceptsGzip(req) {
  const header = normalizedHeader(req?.headers?.['accept-encoding']);
  if (!header) return false;
  let wildcardQuality = null;
  for (const entry of header.split(',')) {
    const [name, ...parameters] = entry.split(';').map(part => part.trim());
    let quality = 1;
    for (const parameter of parameters) {
      const match = parameter.match(/^q\s*=\s*(0(?:\.\d*)?|1(?:\.0*)?)$/);
      if (match) quality = Number(match[1]);
    }
    if (name === 'gzip') return quality > 0;
    if (name === '*') wildcardQuality = quality;
  }
  return wildcardQuality !== null && wildcardQuality > 0;
}

function gzipResponse(req, res, statusCode, body, headers = {}) {
  const source = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf-8');
  const responseHeaders = { ...headers, Vary: 'Accept-Encoding' };
  const isHead = req?.method === 'HEAD';

  if (!acceptsGzip(req)) {
    responseHeaders['Content-Length'] = source.length;
    res.writeHead(statusCode, responseHeaders);
    res.end(isHead ? undefined : source);
    return;
  }

  zlib.gzip(source, (err, compressed) => {
    if (res.destroyed || res.writableEnded) return;
    if (err) {
      responseHeaders['Content-Length'] = source.length;
      res.writeHead(statusCode, responseHeaders);
      res.end(isHead ? undefined : source);
      return;
    }
    responseHeaders['Content-Encoding'] = 'gzip';
    responseHeaders['Content-Length'] = compressed.length;
    res.writeHead(statusCode, responseHeaders);
    res.end(isHead ? undefined : compressed);
  });
}

function sendJson(res, statusCode, data) {
  gzipResponse(res.req, res, statusCode, JSON.stringify(data), {
    'Content-Type': 'application/json; charset=utf-8',
  });
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function sendApiPayload(res, label, buildPayload, errorMessage) {
  try {
    sendJson(res, 200, buildPayload());
  } catch (err) {
    console.error(`${label}:`, err.message);
    sendError(res, 500, errorMessage);
  }
}

function readJsonBody(req, res, callback) {
  const parsed = new Promise((resolve, reject) => {
    const chunks = [];
    let byteLength = 0;

    req.on('data', (chunk) => {
      byteLength += chunk.length;
      if (byteLength > JSON_BODY_LIMIT_BYTES) chunks.length = 0;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (byteLength > JSON_BODY_LIMIT_BYTES) {
        const err = new Error('Payload Too Large');
        err.statusCode = 413;
        return reject(err);
      }
      try {
        // Decode once: a UTF-8 character can be split across two chunks.
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
  return parsed.then(callback, err => (
    err.statusCode === 413
      ? sendError(res, 413, 'Payload Too Large')
      : sendError(res, 400, 'invalid JSON body')
  ));
}

function ifNoneMatchMatches(value, etag) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const normalizedEtag = etag.replace(/^W\//, '');
  return value.split(',').some((candidate) => {
    const token = candidate.trim();
    return token === '*' || token.replace(/^W\//, '') === normalizedEtag;
  });
}

function isContainedPath(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function realpathExistingPath(filePath) {
  return realpathSync(filePath);
}

// ─── Static file serving ─────────────────────────────────────

// SV-11 — the static route serves the client only: the page shell, its
// manifests and icons, and the client roots. Server source (`server.js`,
// `server/`, `adapters/`, `services/`) and agent docs (`CLAUDE.md`) live in the same
// directory and are never served, nor is anything dropped there later.
const CLIENT_STATIC_DIRECTORIES = new Set(['src', 'css', 'assets', 'vendor']);
const CLIENT_STATIC_FILES = new Set([
  'index.html',
  'favicon.svg',
  'favicon-alert.svg',
  'icon-192.png',
  'icon-512.png',
  'manifest.webmanifest',
  'm.webmanifest',
  'strip.webmanifest',
]);

function isClientStaticPath(relativePath) {
  const parts = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0 || parts[0] === '..' || parts.some(part => part.toLowerCase() === 'package.json')) return false;
  return parts.length === 1
    ? CLIENT_STATIC_FILES.has(parts[0])
    : CLIENT_STATIC_DIRECTORIES.has(parts[0]);
}

function createHttpStatic(STATIC_ROOT, CHANGELOG_PATH) {
  const STATIC_REAL_ROOT = realpathSync(STATIC_ROOT);

  function cacheControlFor(parsedUrl, filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const versioned = parsedUrl?.searchParams?.has('v');
    const isFont = ['.woff', '.woff2', '.ttf'].includes(ext);
    const spriteRoot = path.join(STATIC_ROOT, 'assets', 'sprites');
    const isSprite = isContainedPath(spriteRoot, filePath);
    if (versioned && (isFont || isSprite)) return 'public, max-age=31536000, immutable';
    return 'no-cache';
  }

  const staticEtagCache = new Map();
  const STATIC_ETAG_CACHE_MAX_ENTRIES = 512;
  const STATIC_ETAG_CACHE_MAX_BYTES = 16 * 1024 * 1024;
  let staticEtagCacheBytes = 0;

  function strongStaticEtag(filePath, stat, data, { gzip = false } = {}) {
    const cacheKey = `${stat.mtimeMs}:${stat.size}`;
    let cached = staticEtagCache.get(filePath);
    // Metadata indexes the cache, but byte equality protects strong validators
    // from same-size edits on filesystems with coarse mtime resolution.
    const byteIdentical = cached
      && cached.key === cacheKey
      && cached.data.length === data.length
      && cached.data.equals(data);
    if (!byteIdentical) {
      if (cached) {
        staticEtagCacheBytes -= cached.data.length;
        staticEtagCache.delete(filePath);
      }
      const digest = crypto.createHash('sha256').update(data).digest('base64url');
      cached = {
        key: cacheKey,
        data,
        identity: `"sha256-${digest}"`,
        gzip: `"sha256-${digest}-gzip"`,
      };
      if (data.length <= STATIC_ETAG_CACHE_MAX_BYTES) {
        staticEtagCache.set(filePath, cached);
        staticEtagCacheBytes += data.length;
      }
      while (
        staticEtagCache.size > STATIC_ETAG_CACHE_MAX_ENTRIES
        || staticEtagCacheBytes > STATIC_ETAG_CACHE_MAX_BYTES
      ) {
        const oldestPath = staticEtagCache.keys().next().value;
        const oldest = staticEtagCache.get(oldestPath);
        staticEtagCache.delete(oldestPath);
        staticEtagCacheBytes -= oldest?.data.length || 0;
      }
    } else {
      staticEtagCache.delete(filePath);
      staticEtagCache.set(filePath, cached);
    }
    return gzip ? cached.gzip : cached.identity;
  }

  let changelogCache = null;

  /**
   * GET /api/changelog
   * Returns CHANGELOG.md as plain text for the in-app changelog viewer.
   */
  function handleGetChangelog(req, res) {
    try {
      const { mtimeMs, size } = fs.statSync(CHANGELOG_PATH);
      if (!changelogCache || mtimeMs !== changelogCache.mtimeMs || size !== changelogCache.size) {
        changelogCache = { mtimeMs, size, content: fs.readFileSync(CHANGELOG_PATH) };
      }
    } catch {
      changelogCache = null;
      return sendError(res, 404, 'Changelog not found');
    }

    const headers = { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Accept-Encoding' };
    let body = changelogCache.content;
    if (acceptsGzip(req)) {
      changelogCache.gzip ??= zlib.gzipSync(body);
      body = changelogCache.gzip;
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(body);
  }

  function serveContainedFile(req, res, parsedUrl, { root, realRoot, label = 'Static', allow = null }) {
    if (process.env.DEBUG_STATIC) {
      console.log(`[${label}] request`, req.url);
    }
    try {
      let requestedPath;
      try {
        requestedPath = decodeURIComponent(parsedUrl.pathname || '/');
      } catch {
        return sendError(res, 400, 'Bad Request');
      }

      // `/m`, `/m/`, `/strip`, and `/strip/` are alternate profiles of the same
      // shell: index.html's head script reads the path, and its `<base href="/">`
      // keeps every relative URL rooted.
      const relativePath = (
        requestedPath === '/'
        || requestedPath === '/m'
        || requestedPath === '/m/'
        || requestedPath === '/strip'
        || requestedPath === '/strip/'
      )
        ? 'index.html'
        : requestedPath.replace(/^\/+/, '');
      let filePath = path.resolve(root, relativePath);
      if (!isContainedPath(root, filePath)) {
        return sendError(res, 403, 'Forbidden');
      }
      if (allow && !allow(path.relative(root, filePath))) {
        return sendError(res, 404, 'Not Found');
      }

      if (!fs.existsSync(filePath)) {
        return sendError(res, 404, 'Not Found');
      }

      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        filePath = path.resolve(filePath, 'index.html');
        if (!isContainedPath(root, filePath)) {
          return sendError(res, 403, 'Forbidden');
        }
        if (!fs.existsSync(filePath)) {
          return sendError(res, 404, 'Not Found');
        }
      }

      const realFilePath = realpathExistingPath(filePath);
      if (!isContainedPath(realRoot, realFilePath)) {
        return sendError(res, 403, 'Forbidden');
      }
      // A link inside a client root must also land inside one.
      if (allow && !allow(path.relative(realRoot, realFilePath))) {
        return sendError(res, 404, 'Not Found');
      }
      filePath = realFilePath;
      const fileStat = fs.statSync(filePath);

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      if (process.env.DEBUG_STATIC) {
        console.log(`[${label}] resolved`, filePath, 'type', contentType);
      }

      fs.readFile(filePath, (err, data) => {
        if (process.env.DEBUG_STATIC) {
          console.log(`[${label}] read callback for`, filePath, 'err?', Boolean(err));
        }
        if (err) {
          console.error('File read error:', err.message);
          return sendError(res, 500, 'Internal Server Error');
        }

        if (process.env.DEBUG_STATIC) {
          const byteLength = data.length;
          console.log(`[${label}] serving`, filePath, 'bytes', byteLength, 'type', contentType);
        }

        const canGzip = ['.css', '.js', '.mjs', '.json', '.html', '.yaml', '.yml', '.svg', '.webmanifest'].includes(ext);
        const useGzip = canGzip && acceptsGzip(req);
        const etag = strongStaticEtag(filePath, fileStat, data, { gzip: useGzip });
        const headers = {
          'Content-Type': contentType,
          'Cache-Control': cacheControlFor(parsedUrl, filePath),
          ETag: etag,
        };
        if (canGzip) headers.Vary = 'Accept-Encoding';

        if (
          (req.method === 'GET' || req.method === 'HEAD')
          && ifNoneMatchMatches(req.headers['if-none-match'], etag)
        ) {
          if (useGzip) headers['Content-Encoding'] = 'gzip';
          res.writeHead(304, headers);
          res.end();
          return;
        }

        if (canGzip) {
          gzipResponse(req, res, 200, data, headers);
          return;
        }
        headers['Content-Length'] = data.length;
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : data);
      });
    } catch (err) {
      console.error('Static file serving failed:', err.message);
      if (!res.headersSent) {
        sendError(res, 500, 'Internal Server Error');
      }
    }
  }

  function handleStaticFile(req, res, parsedUrl) {
    return serveContainedFile(req, res, parsedUrl, {
      root: STATIC_ROOT,
      realRoot: STATIC_REAL_ROOT,
      label: 'Static',
      allow: isClientStaticPath,
    });
  }

  function clearStaticEtagCache() {
    staticEtagCache.clear();
    staticEtagCacheBytes = 0;
  }

  return { cacheControlFor, clearStaticEtagCache, handleGetChangelog, handleStaticFile, serveContainedFile };
}

module.exports = {
  createHttpStatic,
  gzipResponse,
  ifNoneMatchMatches,
  isClientStaticPath,
  isContainedPath,
  normalizedHeader,
  readJsonBody,
  sendApiPayload,
  sendError,
  sendJson,
};
