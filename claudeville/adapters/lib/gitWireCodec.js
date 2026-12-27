const crypto = require('crypto');
const { isDeepStrictEqual, types } = require('util');
const { parseEpochMsRaw } = require('../shared');

const MAX_UNPUSHED_COMMITS_PER_BRANCH = 120;
const GIT_LANDED_SHAS_MAX = 200;

// Clone the JSON value directly. In particular, a missing object property
// contributes no bitmap bit, whereas a missing array element becomes null.
function cloneJsonValue(value, key, ancestors) {
  if (value !== null && (typeof value === 'object' || typeof value === 'function' || typeof value === 'bigint')) {
    const toJSON = value.toJSON;
    if (typeof toJSON === 'function') value = toJSON.call(value, key);
    if (types.isBoxedPrimitive(value)) {
      if (types.isNumberObject(value)) value = Number(value);
      else if (types.isStringObject(value)) value = String(value);
      else if (types.isBooleanObject(value)) value = Boolean.prototype.valueOf.call(value);
      else if (types.isBigIntObject(value)) value = BigInt.prototype.valueOf.call(value);
    }
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value || 0 : null;
  if (typeof value === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (typeof value !== 'object') return undefined;
  if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
  ancestors.add(value);
  const result = Array.isArray(value) ? new Array(value.length) : {};
  if (Array.isArray(value)) {
    for (let i = 0; i < result.length; i++) result[i] = cloneJsonValue(value[i], String(i), ancestors) ?? null;
  } else {
    for (const name of Object.keys(value)) {
      const child = cloneJsonValue(value[name], name, ancestors);
      if (child === undefined) continue;
      if (name === '__proto__') {
        Object.defineProperty(result, name, { value: child, enumerable: true, writable: true, configurable: true });
      } else {
        result[name] = child;
      }
    }
  }
  ancestors.delete(value);
  return result;
}

function createGitWireCodec() {
  const GIT_EVENT_TYPES = new Set(['commit', 'push', 'pull', 'fetch']);
  const GH_EVENT_TYPES = new Set(['pr', 'issue', 'release']);
  const MAX_CHECKS_EVENTS_PER_PROJECT = 8;
  // Forge events are transcript-derived and intentionally bounded like the
  // repository commit cache. The newest records win when a scan is larger.
  const MAX_FORGE_EVENTS_PER_PROJECT = MAX_UNPUSHED_COMMITS_PER_BRANCH;
  const normalizedEvents = new WeakMap();
  let previousWire = null;

  function normalizeEvent(event) {
    if (normalizedEvents.has(event)) return normalizedEvents.get(event);
    const normalized = cloneJsonValue(event, '', new Set());
    if (Object.isFrozen(event)) normalizedEvents.set(event, normalized);
    return normalized;
  }

  function sessionEvents(session) {
    if (!session || typeof session !== 'object' || Array.isArray(session)) return null;
    return Array.isArray(session.gitEvents) ? session.gitEvents : [];
  }

  // One key per row, whatever its position. Rows sharing an id (or lacking
  // one) are told apart by their occurrence.
  function sessionWireKeys(sessions) {
    const occurrences = new Map();
    return sessions.map((session) => {
      const id = `${session?.provider || ''}\0${session?.sessionId || ''}`;
      const occurrence = occurrences.get(id) || 0;
      occurrences.set(id, occurrence + 1);
      return occurrence ? `${id}\0${occurrence}` : id;
    });
  }

  function matchesPreviousWire(session, key) {
    if (!previousWire.rows.has(key)) return false;
    const events = sessionEvents(session);
    const previous = previousWire.rows.get(key).events;
    // Only frozen lists are kept by reference, so identity proves equality.
    if (events === previous) return true;
    if (!events || !previous || events.length !== previous.length) return false;
    for (let i = 0; i < events.length; i++) {
      if (events[i] !== previous[i]) return false;
    }
    return true;
  }

  // Encounter order decides which of several distinct events under one id gets
  // the plain key, so the rows holding them must keep their relative order.
  // Every other row can move without changing the encoded table.
  function keepsTieOrder(keys) {
    const { tiedRows } = previousWire;
    if (!tiedRows.length) return true;
    const tied = new Set(tiedRows);
    let next = 0;
    for (const key of keys) {
      if (tied.has(key) && key !== tiedRows[next++]) return false;
    }
    return true;
  }

  function wirePayload(sessions, keys, { table, rows }) {
    return {
      sessions: sessions.map((session, index) => {
        const { refs } = rows.get(keys[index]);
        return refs ? { ...session, gitEvents: refs } : session;
      }),
      ...table,
    };
  }

  function stableHash(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
  }

  const SECRET_ASSIGNMENT_RE = /(^|[\s?&,;])(?:--)?(?:key|token)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|,]*)/gi;
  const SECRET_TOKEN_RE = /[A-Za-z0-9_-]{32,}/g;

  // Credentials of any length: URL userinfo (`https://user:pass@host`,
  // `https://token@host`), auth headers, provider token shapes, and
  // `*TOKEN=` / `*PASSWORD=` / `*SECRET=` style assignments.
  const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi;
  const AUTH_HEADER_RE = /(authorization:\s*(?:bearer|basic|token)\s+)[^\s'"]+/gi;
  // Full-length provider token formats, standalone only: `feature/ghp_cache`
  // is a branch name, not a token.
  const PROVIDER_TOKEN_RE = /(?<![A-Za-z0-9_./-])(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|glpat-[A-Za-z0-9_-]{20}|xox[abprs]-[A-Za-z0-9-]{10,})(?![A-Za-z0-9_])/g;
  const CREDENTIAL_ASSIGNMENT_RE = /\b([A-Za-z0-9_.-]*(?:token|password|passwd|secret|api[_-]?key|credential)[A-Za-z0-9_.-]*)(\s*=\s*)("[^"]*"|'[^']*'|[^\s'";&|,]+)/gi;

  function scrubCredentials(value) {
    return String(value ?? '')
      .replace(URL_USERINFO_RE, '$1[redacted]@')
      .replace(AUTH_HEADER_RE, '$1[redacted]')
      .replace(PROVIDER_TOKEN_RE, '[redacted]')
      .replace(CREDENTIAL_ASSIGNMENT_RE, '$1$2[redacted]');
  }

  // Identity fields are names, never credentials: redacting them would merge
  // distinct branches, refs or paths. Free text and remotes are scrubbed.
  const IDENTITY_FIELDS = new Set([
    'id', 'sha', 'commandHash', 'sessionId', 'sourceId', 'project', 'repoRoot', 'checkout', 'cwd', 'path', 'name',
    'branch', 'branches', 'src', 'dst', 'tag', 'targetRef', 'refspec', 'refspecs', 'upstream', 'comparisonRef',
    'oldShas', 'landedShas', 'oldSha', 'newSha', 'oldIds', 'type', 'source', 'provider', 'attribution', 'status',
  ]);

  // Every string a git event carries leaves through here.
  function scrubEventStrings(value, key = '') {
    if (typeof value === 'string') {
      return IDENTITY_FIELDS.has(key) ? value : scrubCredentials(value);
    }
    if (Array.isArray(value)) return value.map((item) => scrubEventStrings(item, key));
    if (value && typeof value === 'object') {
      for (const [childKey, child] of Object.entries(value)) value[childKey] = scrubEventStrings(child, childKey);
    }
    return value;
  }

  function stripSecrets(value) {
    return scrubCredentials(value)
      .replace(SECRET_ASSIGNMENT_RE, '$1')
      .replace(SECRET_TOKEN_RE, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isForgeEventType(type) {
    return GH_EVENT_TYPES.has(String(type || '').toLowerCase());
  }

  function normalizeForgeUrl(value, type) {
    let candidate = String(value || '').trim().replace(/[),.;!?]+$/g, '');
    if (!candidate || stripSecrets(candidate) !== candidate) return null;

    const route = type === 'pr'
      ? /\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/i
      : type === 'issue'
        ? /\/[^/\s]+\/[^/\s]+\/issues\/\d+\/?$/i
        : /\/[^/\s]+\/[^/\s]+\/releases\/tag\/[^/\s?#]+\/?$/i;
    if (!/^https?:\/\/(?:www\.)?github\.com\//i.test(candidate) || !route.test(candidate)) return null;
    return candidate;
  }

  function forgeUrlsByType(output) {
    const urls = new Map();
    const text = String(output || '');
    const matches = text.match(/https?:\/\/(?:www\.)?github\.com\/[^\s<>"'`]+/gi) || [];
    for (const match of matches) {
      for (const type of GH_EVENT_TYPES) {
        const url = normalizeForgeUrl(match, type);
        if (!url) continue;
        const values = urls.get(type) || [];
        if (!values.includes(url)) values.push(url);
        urls.set(type, values);
        break;
      }
    }
    return urls;
  }

  function scrubForgeEventOutput(event) {
    const type = String(event?.type || event?.kind || '').toLowerCase();
    if (!isForgeEventType(type)) return;

    if (!event.url) {
      const output = [event.stderr, event.stdout, event.output, event.result]
        .filter(value => typeof value === 'string')
        .join('\n');
      const url = forgeUrlsByType(output).get(type)?.[0];
      if (url) event.url = url;
    } else {
      const url = normalizeForgeUrl(event.url, type);
      if (url) event.url = url;
      else delete event.url;
    }

    // Completion records may temporarily attach stdout/stderr after parsing.
    // Parse the URL above, then discard the provider prose and any credentials.
    for (const field of ['stderr', 'stdout', 'output', 'result']) delete event[field];
  }

  // `scrubbed`: every event already left `parseGitEventsFromCommand`, whose
  // own pass scrubbed it; scrubbing is idempotent, so a merge skips the rerun.
  function dedupeGitEvents(events, { scrubbed = false } = {}) {
    const seen = new Set();
    const unique = [];

    for (const event of events) {
      const type = event?.type || event?.kind;
      if (!scrubbed) {
        if (!isForgeEventType(type) && typeof event?.stderr === 'string') {
          event.stderr = stripSecrets(event.stderr);
        }
        scrubForgeEventOutput(event);
      }
      if (!event || !event.id || seen.has(event.id)) continue;
      seen.add(event.id);
      unique.push(event);
    }

    // Adapter scans can contain many old tool records for one repository. Keep
    // the newest forge records without imposing a new limit on Git history, and
    // cap `checks` events to MAX_CHECKS_EVENTS_PER_PROJECT (8) newest per project.
    const dropped = new Set();
    const forgeCountsByProject = new Map();
    const checksCountsByProject = new Map();
    for (let index = unique.length - 1; index >= 0; index--) {
      const event = unique[index];
      const type = String(event?.type || event?.kind || '').toLowerCase();
      const project = String(event?.project || '').trim() || '<unknown>';
      if (isForgeEventType(type)) {
        const count = forgeCountsByProject.get(project) || 0;
        if (count >= MAX_FORGE_EVENTS_PER_PROJECT) {
          dropped.add(index);
          continue;
        }
        forgeCountsByProject.set(project, count + 1);
      } else if (type === 'checks') {
        const count = checksCountsByProject.get(project) || 0;
        if (count >= MAX_CHECKS_EVENTS_PER_PROJECT) {
          dropped.add(index);
          continue;
        }
        checksCountsByProject.set(project, count + 1);
      }
    }

    return unique.filter((_, index) => !dropped.has(index));
  }

  function gitEventWireReference(value) {
    let hash = 2166136261;
    const text = String(value || '');
    for (let index = 0; index < text.length; index++) {
      hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    }
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let encoded = '';
    let remaining = hash >>> 0;
    for (let index = 0; index < 6; index++) {
      encoded = alphabet[remaining % 64] + encoded;
      remaining = Math.floor(remaining / 64);
    }
    return encoded;
  }

  /**
   * Replace repeated session git-event objects with payload-level references.
   * Event ids are the normal table keys. A deterministic content suffix keeps
   * two non-identical events with the same id lossless instead of silently
   * merging them. Session references use stable short aliases derived from the
   * sorted full ids, while bitmap rows and repeated-string tables remove JSON
   * field-name overhead without changing the rehydrated event shape.
   */
  function compactGitEventsForWire(sessions) {
    if (!Array.isArray(sessions)) {
      return {
        sessions: [],
        gitEventFields: [],
        gitEventStringTables: [],
        gitEventsById: {},
      };
    }

    // Overlay folds replace session metadata but retain the event objects.
    // Rows are matched by session, so an activity reorder reuses the table.
    const keys = sessionWireKeys(sessions);
    if (previousWire && sessions.length === previousWire.rows.size
      && sessions.every((session, index) => matchesPreviousWire(session, keys[index]))
      && keepsTieOrder(keys)) {
      return wirePayload(sessions, keys, previousWire);
    }

    const gitEventsById = Object.create(null);
    const entriesById = new Map();
    const referenceByEvent = new Map();
    const baseKeyByKey = new Map();
    const tiedIds = new Set();

    const referenceFor = (event) => {
      if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
      const known = referenceByEvent.get(event);
      if (known) return known;
      const eventId = String(event.id || '').trim();
      let serialized = null;
      const serialize = () => {
        if (serialized === null) serialized = JSON.stringify(event);
        return serialized;
      };
      const baseKey = eventId || `git-event-${stableHash(serialize())}`;
      const existing = entriesById.get(baseKey) || [];
      for (const entry of existing) {
        if (!isDeepStrictEqual(entry.event, event)) continue;
        // Equal copies still encode differently when nested keys are ordered
        // differently, and the first copy met is the one encoded.
        if (JSON.stringify(entry.event) !== serialize()) tiedIds.add(baseKey);
        referenceByEvent.set(event, entry.key);
        return entry.key;
      }

      let key = baseKey;
      if (existing.length > 0) {
        tiedIds.add(baseKey);
        const contentHash = stableHash(serialize());
        key = `${baseKey}~${contentHash}`;
        let suffix = 2;
        while (Object.prototype.hasOwnProperty.call(gitEventsById, key)) {
          key = `${baseKey}~${contentHash}-${suffix++}`;
        }
      }
      gitEventsById[key] = event;
      existing.push({ key, event });
      entriesById.set(baseKey, existing);
      baseKeyByKey.set(key, baseKey);
      referenceByEvent.set(event, key);
      return key;
    };

    // Copy mutable lists so an in-place insertion or reorder invalidates the
    // cache. A frozen list is shared by every session of its repository.
    const refsByList = new Map();
    const tiedLists = new Set();
    const lists = sessions.map((session) => {
      const list = sessionEvents(session);
      return !list || Object.isFrozen(list) ? list : list.slice();
    });
    for (const list of lists) {
      if (!list || refsByList.has(list)) continue;
      const references = [];
      for (const event of list) {
        const reference = referenceFor(event);
        if (reference) references.push(reference);
      }
      refsByList.set(list, references);
    }
    if (tiedIds.size) {
      for (const [list, references] of refsByList) {
        if (references.some((reference) => tiedIds.has(baseKeyByKey.get(reference)))) tiedLists.add(list);
      }
    }

    const gitEventIds = Object.keys(gitEventsById).sort();
    const gitEventReferenceById = new Map();
    const usedReferences = new Set();
    for (const id of gitEventIds) {
      const baseReference = gitEventWireReference(id);
      let reference = baseReference;
      let suffix = 2;
      while (usedReferences.has(reference)) reference = `${baseReference}~${suffix++}`;
      usedReferences.add(reference);
      gitEventReferenceById.set(id, reference);
    }
    const events = gitEventIds.map((id) => normalizeEvent(gitEventsById[id]));
    const gitEventFields = [...new Set(events.flatMap((event) => Object.keys(event)))].sort();
    const gitEventStringTables = [];
    const stringTableByField = new Map();

    for (let fieldIndex = 0; fieldIndex < gitEventFields.length; fieldIndex++) {
      const field = gitEventFields[fieldIndex];
      const values = events
        .filter((event) => Object.prototype.hasOwnProperty.call(event, field))
        .map((event) => event[field]);
      if (!values.length || values.some((value) => typeof value !== 'string')) continue;

      const counts = new Map();
      for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
      const uniqueValues = [...counts.keys()];
      const indexByValue = new Map(uniqueValues.map((value, index) => [value, index]));
      let rawBytes = 0;
      // The brackets and commas of the serialized table, plus its row overhead.
      let indexedBytes = uniqueValues.length + 1 + 10;
      for (const [value, count] of counts) {
        const bytes = Buffer.byteLength(JSON.stringify(value));
        rawBytes += bytes * count;
        indexedBytes += bytes + String(indexByValue.get(value)).length * count;
      }
      if (indexedBytes >= rawBytes) continue;

      stringTableByField.set(field, indexByValue);
      gitEventStringTables.push([fieldIndex, uniqueValues]);
    }

    const encodedGitEventsById = Object.create(null);
    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
      const event = events[eventIndex];
      const masks = [];
      for (let start = 0; start < gitEventFields.length; start += 30) {
        let mask = 0;
        for (let offset = 0; offset < 30 && start + offset < gitEventFields.length; offset++) {
          if (Object.prototype.hasOwnProperty.call(event, gitEventFields[start + offset])) {
            mask += 2 ** offset;
          }
        }
        masks.push(mask);
      }

      const row = [masks];
      for (const field of gitEventFields) {
        if (!Object.prototype.hasOwnProperty.call(event, field)) continue;
        const value = event[field];
        row.push(stringTableByField.has(field)
          ? stringTableByField.get(field).get(value)
          : value);
      }
      encodedGitEventsById[gitEventIds[eventIndex]] = row;
    }

    for (const refs of refsByList.values()) {
      for (let i = 0; i < refs.length; i++) refs[i] = gitEventReferenceById.get(refs[i]);
    }
    const table = { gitEventFields, gitEventStringTables, gitEventsById: encodedGitEventsById };
    const rows = new Map(keys.map((key, index) => [key, {
      events: lists[index],
      refs: refsByList.get(lists[index]) || null,
    }]));
    previousWire = { rows, table, tiedRows: keys.filter((_, index) => tiedLists.has(lists[index])) };
    return wirePayload(sessions, keys, previousWire);
  }

  function eventTime(event) {
    return parseEpochMsRaw(event?.completedAt || event?.completed_at || event?.ts || event?.timestamp || event?.time);
  }

  function eventSha(event) {
    return String(event?.sha || event?.commit || event?.hash || event?.commitSha || event?.revision || '')
      .trim()
      .toLowerCase();
  }

  function eventRepoKey(event) {
    return event?.repoRoot || event?.project || null;
  }

  return {
    GH_EVENT_TYPES,
    GIT_EVENT_TYPES,
    MAX_CHECKS_EVENTS_PER_PROJECT,
    MAX_FORGE_EVENTS_PER_PROJECT,
    compactGitEventsForWire,
    dedupeGitEvents,
    eventRepoKey,
    eventSha,
    eventTime,
    forgeUrlsByType,
    isForgeEventType,
    scrubEventStrings,
    stableHash,
    stripSecrets,
  };
}

module.exports = { createGitWireCodec, GIT_LANDED_SHAS_MAX, MAX_UNPUSHED_COMMITS_PER_BRANCH };
