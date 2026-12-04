/**
 * T3 Code & Hobotnica orchestration state database (`statev2.sqlite`) helpers.
 *
 * Reads `~/.t3/userdata/statev2.sqlite` and `$HOBOTNICA_HOME/userdata/statev2.sqlite`
 * (default `~/.local/share/hobotnica/userdata/statev2.sqlite`) strictly read-only
 * through `node:sqlite` (unflagged from Node 22.13; graceful no-op when `node:sqlite`
 * is unavailable, or when a database is missing, locked, or uses a reduced schema).
 * Queries are cached per database path and file stats. WAL-only changes refresh
 * cached queries at most once every two seconds.
 */
const { hobotnicaHomeDir, T3_PARENT_PREFIXES: T3_PARENT_PREFIX } = require('./shared');
const { projectT3Todos } = require('./lib/glmTranscript');
const {
  cachedStateQuery,
  clearT3Cache,
  hobotnicaStateDbPath,
  hobotnicaUserDataDir,
  t3StateDbExists,
  t3StateDbPath,
  t3UserDataDir,
} = require('./lib/t3StateDb');
const {
  T3_ACTIVE_RUN_STATUSES,
  readT3ActiveDelegates,
  readT3ActiveRunNativeIds,
  readT3Lineage,
  readT3RenamedTitles,
  readT3RootThreadState,
} = require('./lib/t3Lineage');
const {
  cleanT3UserPrompt,
  readT3AcpGlmSessionDetail,
  readT3AcpGlmSessions,
} = require('./lib/t3GlmProjection');

module.exports = {
  T3_ACTIVE_RUN_STATUSES,
  T3_PARENT_PREFIX,
  clearT3Cache,
  cleanT3UserPrompt,
  hobotnicaHomeDir,
  hobotnicaStateDbPath,
  hobotnicaUserDataDir,
  projectT3Todos,
  readT3AcpGlmSessionDetail,
  readT3AcpGlmSessions,
  readT3ActiveDelegates,
  readT3ActiveRunNativeIds,
  readT3Lineage,
  readT3RenamedTitles,
  readT3RootThreadState,
  t3StateDbExists,
  t3StateDbPath,
  t3UserDataDir,
  _test: { cachedStateQuery },
};
