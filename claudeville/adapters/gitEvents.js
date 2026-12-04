const { createGitRepoIdentity } = require('./lib/gitRepoIdentity');
const { createGitShellParser } = require('./lib/gitShellParser');
const { createGitWireCodec } = require('./lib/gitWireCodec');
const { createGitWorker } = require('./lib/gitWorker');

// Each load owns its caches and worker so reloads start a fresh instance.
const repo = createGitRepoIdentity();
const wire = createGitWireCodec();
const parser = createGitShellParser(repo, wire);

const { normalizeProjectPath, projectGitStateSignature, repoStateSignature, resolveRepoIdentity } = repo;
const {
  GH_EVENT_TYPES,
  MAX_CHECKS_EVENTS_PER_PROJECT,
  MAX_FORGE_EVENTS_PER_PROJECT,
  compactGitEventsForWire,
  dedupeGitEvents,
  stableHash,
} = wire;
const {
  GH_CHECK_COMMANDS,
  extractCommand,
  extractGitEventsFromCommandSource,
  findGhCheckCommand,
  freezeFields,
  frozenFields,
  parseGitEventsFromCommand,
} = parser;
const {
  configureGitEnrichmentWorker,
  containmentSteps,
  getGitEnrichmentPerfStats,
  getGitWorkerPerfStats,
  inferUnpushedGitEventsForSessions,
  invalidateGitStatusCaches,
  isGitEnrichmentDisabled,
  mergeUnpushedGitEvents,
  requestGitWorkerRefresh,
  shutdownGitEnrichmentWorker,
} = createGitWorker(repo, parser, wire);

module.exports = {
  _test: { containmentSteps, findGhCheckCommand, freezeFields, GH_CHECK_COMMANDS, GH_EVENT_TYPES, repoStateSignature },
  MAX_CHECKS_EVENTS_PER_PROJECT,
  MAX_FORGE_EVENTS_PER_PROJECT,
  compactGitEventsForWire,
  dedupeGitEvents,
  configureGitEnrichmentWorker,
  extractCommand,
  extractGitEventsFromCommandSource,
  frozenGitEventFields: frozenFields,
  getGitEnrichmentPerfStats,
  getGitWorkerPerfStats,
  invalidateGitStatusCaches,
  inferUnpushedGitEventsForSessions,
  isGitEnrichmentDisabled,
  mergeUnpushedGitEvents,
  normalizeProjectPath,
  parseGitEventsFromCommand,
  projectGitStateSignature,
  requestGitWorkerRefresh,
  resolveRepoIdentity,
  shutdownGitEnrichmentWorker,
  stableHash,
};
