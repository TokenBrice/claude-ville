// The command that reopens a session in its own CLI, checked against each
// CLI's `--help`. Providers without one are absent: Gemini resumes only by list
// position, and DeepSeek and GLM threads have no interactive session.
const { RESUME_COMMANDS, t3ProviderAliases } = require('./providerIdentity');
const { readT3RootThreadState } = require('./t3Lineage');

const RESUME = RESUME_COMMANDS;

/**
 * Callers pass only sessions a person can continue, never a subagent or a
 * headless run. Hobotnica and T3 Code delegates look like ordinary sessions in
 * the provider's own files, so their thread record decides here.
 */
function resumeCommand(provider, nativeId, project = null) {
  // Session ids and folders come from files: an id must be a plain word, and
  // the folder is quoted.
  if (!RESUME[provider] || !/^[A-Za-z0-9][\w.-]{0,127}$/.test(nativeId || '')) return null;
  if (/[\u0000-\u001f\u007f]/.test(project || '')) return null;
  const threads = readT3RootThreadState(t3ProviderAliases(provider), [nativeId]);
  if (threads.get(nativeId.toLowerCase())?.isSubagent) return null;
  const folder = project ? `cd '${String(project).replaceAll("'", "'\\''")}' && ` : '';
  return folder + RESUME[provider](nativeId);
}

module.exports = { resumeCommand };
