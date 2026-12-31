const portraitRenderer = require('../services/portraitRenderer');
const { normalizePortraitMood } = require('../src/config/portraitMood.cjs');
const { resolveAgentStatus } = require('../src/domain/services/StatusResolver.js');
const { chiefOfStaffRepoKey, normalizeChiefOfStaffScope } = require('../src/presentation/shared/ModelVisualIdentity.js');
const { hobotnicaPush, isSyntheticPushProvider, resolveSyntheticModel } = require('../adapters/hobotnicaPush');
const { gzipResponse, ifNoneMatchMatches, sendError } = require('./httpStatic');

function boundedQueryParam(searchParams, name, maxLen) {
  const raw = searchParams.get(name);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

const SAFE_ASSET_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;

function sanitizeAssetVersionHeader(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_ASSET_VERSION_RE.test(trimmed) ? trimmed : null;
}

function normalizePortraitProviderKey(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('codex') || lower.includes('openai')) return 'codex';
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity';
  if (lower.includes('zai') || lower.includes('zhipu') || lower === 'glm') return 'zai';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('deepseek') || lower === 'dsh') return 'deepseek';
  if (lower.includes('kimi')) return 'kimi';
  if (lower.includes('grok')) return 'grok';
  if (lower.includes('opencode')) return 'opencode';
  if (lower === 'omp') return 'omp';
  return lower;
}

function findTeamMemberInfoForPortrait(cachedTeams, agentId) {
  if (!agentId) return null;
  const teams = Array.isArray(cachedTeams) ? cachedTeams : [];
  for (const team of teams) {
    if (!Array.isArray(team?.members)) continue;
    for (const member of team.members) {
      if (member && member.agentId === agentId) {
        return {
          teamName: typeof team.name === 'string' && team.name.trim() ? team.name.trim() : null,
          model: typeof member.model === 'string' && member.model.trim() ? member.model.trim() : null,
        };
      }
    }
  }
  return null;
}

// The caller's scope wins; a missing or unknown one falls back to the live
// session, then to the push entry that matched it.
function chiefOfStaffScopeForPortrait(params, liveSession, pushEntry) {
  for (const value of [
    boundedQueryParam(params, 'chiefOfStaffScope', 32),
    boundedQueryParam(params, 'cosScope', 32),
    liveSession?.chiefOfStaffScope,
    liveSession?.hobotnica?.chiefOfStaffScope,
    pushEntry?.chiefOfStaffScope,
  ]) {
    const scope = normalizeChiefOfStaffScope(value);
    if (scope) return scope;
  }
  return null;
}

function projectForPortrait(params, liveSession, pushEntry) {
  const project = boundedQueryParam(params, 'project', 512);
  const repoRoot = boundedQueryParam(params, 'repoRoot', 512);
  if (chiefOfStaffRepoKey(project)) return { project };
  if (chiefOfStaffRepoKey(repoRoot)) return { project, repoRoot };
  if (chiefOfStaffRepoKey(liveSession?.repoRoot)) {
    return { repoRoot: liveSession.repoRoot, project: liveSession.project || liveSession.projectPath };
  }
  for (const path of [liveSession?.project, liveSession?.projectPath, pushEntry?.cwd]) {
    if (chiefOfStaffRepoKey(path)) return { project: path };
  }
  return { project, repoRoot };
}

function getPortraitAck() {
  let portraitAck = { portraitApi: true, assetVersion: null };
  try {
    const portraitStatus = portraitRenderer.getPortraitStatus();
    portraitAck = {
      portraitApi: portraitStatus?.portraitApi !== false,
      assetVersion: sanitizeAssetVersionHeader(portraitStatus?.assetVersion),
    };
  } catch {
    portraitAck = { portraitApi: true, assetVersion: null };
  }
  return portraitAck;
}

function createPortraitRoutes({ bootId, getLiveSessionsForPortrait, getCachedTeams }) {
  function findLiveSessionForPortrait(sessions, {
    canonicalId,
    agentId,
    sessionId,
    nativeSessionId,
    threadId,
    subagentId,
    provider,
  }) {
    if (!Array.isArray(sessions) || sessions.length === 0) return null;
    if (canonicalId) {
      const exact = sessions.find((s) => s?.sessionId === canonicalId);
      if (exact) return exact;
    }

    const normProvider = normalizePortraitProviderKey(provider);
    const directCandidates = new Set();
    const directLower = new Set();
    const addCandidate = (value) => {
      if (!value) return;
      directCandidates.add(value);
      directLower.add(value.toLowerCase());
    };
    addCandidate(sessionId);
    addCandidate(agentId);
    addCandidate(nativeSessionId);
    if (nativeSessionId && normProvider && normProvider !== 'claude') {
      const prefix = `${normProvider}-`;
      if (!nativeSessionId.startsWith(prefix)) {
        addCandidate(`${prefix}${nativeSessionId}`);
      }
    }

    let fallbackMatch = null;
    for (const session of sessions) {
      if (!session || typeof session !== 'object') continue;
      const sProvider = normalizePortraitProviderKey(session.provider);
      const providerMatches = !normProvider || !sProvider || sProvider === normProvider;

      const hbt = session.hobotnica;
      if (hbt && typeof hbt === 'object') {
        const pairMatch = Boolean(
          threadId
          && subagentId
          && (hbt.threadId === threadId || hbt.childThreadId === threadId)
          && hbt.subagentId === subagentId,
        );
        const subMatch = Boolean(subagentId && !threadId && hbt.subagentId === subagentId);
        const threadMatch = Boolean(
          threadId
          && !subagentId
          && (hbt.childThreadId === threadId || (!hbt.childThreadId && hbt.threadId === threadId)),
        );
        if (pairMatch || subMatch || threadMatch) return session;
      }

      if (directCandidates.size > 0) {
        const sId = typeof session.sessionId === 'string' ? session.sessionId : null;
        const prefix = sProvider ? `${sProvider}-` : '';
        const unprefixed = sId && prefix && sId.startsWith(prefix) ? sId.slice(prefix.length) : sId;
        const aliases = [sId, session.sourceSessionId, session.agentId, unprefixed].filter(
          (v) => typeof v === 'string' && v.length > 0,
        );
        const exactHit = aliases.some((alias) => directCandidates.has(alias));
        const lowerHit = !exactHit && Boolean(nativeSessionId) && aliases.some((alias) => directLower.has(alias.toLowerCase()));
        if (exactHit || lowerHit) {
          if (providerMatches) return session;
          if (!fallbackMatch && sId && directCandidates.has(sId)) fallbackMatch = session;
        }
      }
    }

    return fallbackMatch;
  }

  /**
   * GET /api/portrait/status
   * Report portrait renderer availability and sprite manifest assetVersion.
   */
  function handleGetPortraitStatus(req, res) {
    try {
      const status = portraitRenderer.getPortraitStatus();
      gzipResponse(req, res, 200, JSON.stringify({
        ok: true,
        portraitApi: true,
        assetVersion: sanitizeAssetVersionHeader(status.assetVersion),
        spriteCount: status.spriteCount,
        claudevilleBootId: bootId,
      }), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    } catch (err) {
      console.error('Failed to build portrait status:', err.message);
      sendError(res, 500, 'Unable to load portrait status.');
    }
  }

  /**
   * GET /api/portrait
   * Render a 32x32 or 64x64 RGBA PNG portrait matching ClaudeVille's live UI.
   */
  function handleGetPortrait(req, res, parsedUrl) {
    try {
      const params = parsedUrl.searchParams;
      const queryModel = boundedQueryParam(params, 'model', 128);
      const queryProvider = boundedQueryParam(params, 'provider', 64);
      const queryEffort = boundedQueryParam(params, 'effort', 32);
      const queryTeamName = boundedQueryParam(params, 'teamName', 128);
      const queryAgentColor = boundedQueryParam(params, 'agentColor', 32);
      const mood = normalizePortraitMood(params.get('mood'));
      const agentId = boundedQueryParam(params, 'agentId', 256);
      const sessionId = boundedQueryParam(params, 'sessionId', 256);
      const nativeSessionId = boundedQueryParam(params, 'nativeSessionId', 256);
      const threadId = boundedQueryParam(params, 'threadId', 256);
      const subagentId = boundedQueryParam(params, 'subagentId', 256);
      const rawSize = boundedQueryParam(params, 'size', 16);
      const size = portraitRenderer.normalizePortraitSize(rawSize);

      const hasIdentityHint = Boolean(agentId || sessionId || nativeSessionId || threadId || subagentId);
      const liveSessions = hasIdentityHint ? getLiveSessionsForPortrait() : [];
      const pushMatch = hasIdentityHint
        ? hobotnicaPush.resolveCanonicalEntry({
          agentId,
          sessionId,
          nativeSessionId,
          threadId,
          subagentId,
          provider: normalizePortraitProviderKey(queryProvider),
        })
        : null;
      const liveSession = hasIdentityHint
        ? findLiveSessionForPortrait(liveSessions, {
          canonicalId: pushMatch?.canonicalId || null,
          agentId,
          sessionId,
          nativeSessionId,
          threadId,
          subagentId,
          provider: queryProvider,
        })
        : null;

      const matched = Boolean(liveSession || pushMatch);
      const identityHeader = matched ? 'matched' : 'fallback';
      const canonicalId = liveSession?.sessionId
        || pushMatch?.canonicalId
        || hobotnicaPush.resolveCanonicalId({
          sessionId,
          nativeSessionId,
          threadId,
          subagentId,
          provider: queryProvider,
        })
        || agentId
        || nativeSessionId
        || sessionId
        || threadId
        || subagentId
        || null;

      const teamInfo = liveSession?.agentId ? findTeamMemberInfoForPortrait(getCachedTeams(), liveSession.agentId) : null;
      const pushModel = pushMatch?.entry
        ? (isSyntheticPushProvider(pushMatch.entry.provider)
          ? resolveSyntheticModel(pushMatch.entry.provider, pushMatch.entry.model)
          : pushMatch.entry.model)
        : null;
      const liveModel = (teamInfo?.model && teamInfo.model !== 'unknown')
        ? teamInfo.model
        : ((liveSession?.model && liveSession.model !== 'unknown') ? liveSession.model : (pushModel || null));
      const model = liveModel || queryModel;
      const provider = liveSession?.provider || pushMatch?.entry?.provider || queryProvider;
      const effort = liveSession?.reasoningEffort || liveSession?.effort || queryEffort;
      const teamName = teamInfo?.teamName || liveSession?.teamName || pushMatch?.entry?.teamName || queryTeamName;
      const agentColor = liveSession?.agentColor || queryAgentColor;

      const result = portraitRenderer.renderAgentPortrait({
        model,
        provider,
        effort,
        agentId: canonicalId,
        teamName,
        agentColor,
        chiefOfStaffScope: chiefOfStaffScopeForPortrait(params, liveSession, pushMatch?.entry),
        ...projectForPortrait(params, liveSession, pushMatch?.entry),
        mood,
        // An explicit mood supplies its own expression in the renderer.
        ...(liveSession && !mood && { status: resolveAgentStatus(liveSession) }),
        size,
      });
      if (!result) {
        return sendError(res, 404, 'portrait_not_found');
      }

      const safeAssetVersion = sanitizeAssetVersionHeader(result.assetVersion);
      const headers = {
        'Content-Type': 'image/png',
        ETag: result.etag,
        'Cache-Control': matched ? 'private, max-age=60' : 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-ClaudeVille-Identity': identityHeader,
        ...(safeAssetVersion ? { 'X-ClaudeVille-Asset-Version': safeAssetVersion } : {}),
        'X-ClaudeVille-Sprite-Id': result.spriteId,
        'X-ClaudeVille-Variant': String(result.variant),
      };
      if (ifNoneMatchMatches(req.headers['if-none-match'], result.etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }

      headers['Content-Length'] = result.png.length;
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : result.png);
    } catch (err) {
      console.error('Failed to render portrait:', err.message);
      sendError(res, 500, 'Unable to render portrait.');
    }
  }

  return {
    clearPortraitCache: () => portraitRenderer.clearPortraitCache?.(),
    handleGetPortrait,
    handleGetPortraitStatus,
  };
}

module.exports = { createPortraitRoutes, getPortraitAck };
