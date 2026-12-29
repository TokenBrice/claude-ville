const fs = require('fs');
const path = require('path');

function createGitRepoIdentity() {
  const REPO_IDENTITY_TTL_MS = 60_000;
  const REPO_IDENTITY_MAX_ENTRIES = 2048;
  const GIT_STATE_MAX_REF_ENTRIES = 800;
  const GIT_METADATA_MAX_PROJECTS = 1024;
  // Entries used this recently belong to the active set. A working set larger
  // than a cache's limit would otherwise evict every entry just before its
  // next use; twice the limit stays a hard bound.
  const ACTIVE_CACHE_ENTRY_MS = 30_000;
  // Four server ref/reflog roots in each of the checkout/common git dirs.
  const GIT_METADATA_MAX_CACHED_ENTRIES = 8 * GIT_STATE_MAX_REF_ENTRIES;
  const _gitMetadataSnapshots = new Map();
  const _repoIdentityCache = new Map();
  const _packedRefsCache = new Map();

  // Mark an entry as the most recently used, then evict the oldest idle ones.
  function touchCacheEntry(cache, key, entry, limit) {
    const now = Date.now();
    entry.usedAt = now;
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > limit) {
      const [oldestKey, oldest] = cache.entries().next().value;
      if (now - oldest.usedAt < ACTIVE_CACHE_ENTRY_MS && cache.size <= 2 * limit) break;
      cache.delete(oldestKey);
    }
  }

  // ─── Repository identity (filesystem only, no subprocess) ───────────
  //
  // repoRoot is the main worktree: the parent of the common `.git` dir, the
  // common dir's `core.worktree` (submodules), or the common dir itself (a
  // bare repository with linked worktrees). checkout is the top level of the
  // worktree containing the path. Subdirectories walk up to their checkout.

  function normalizeProjectPath(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    return path.isAbsolute(text) ? path.resolve(text) : text;
  }

  function readFileSafe(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  function realpathOr(value) {
    try {
      return fs.realpathSync(value);
    } catch {
      return value;
    }
  }

  function readCoreWorktree(commonDir) {
    const config = readFileSafe(path.join(commonDir, 'config'));
    const core = /^\s*\[core\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(config);
    const match = core && /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(core[1]);
    return match ? realpathOr(path.resolve(commonDir, match[1].replace(/^"(.*)"$/, '$1'))) : null;
  }

  function buildRepoIdentity(checkoutPath, gitDirPath) {
    const checkout = realpathOr(checkoutPath);
    const gitDir = realpathOr(gitDirPath);
    const commonDir = realpathOr(resolveGitCommonDir(gitDir));
    // `git worktree list` names the main worktree: the parent of a `.git`
    // common dir, else `core.worktree`, else the common dir itself (separate
    // git dirs and bare repositories). The main worktree's git dir is the
    // common dir.
    let repoRoot;
    if (path.basename(commonDir) === '.git') repoRoot = path.dirname(commonDir);
    else repoRoot = readCoreWorktree(commonDir) || commonDir;
    return {
      repoRoot,
      checkout,
      gitDir,
      commonDir,
      worktree: { name: path.basename(checkout), path: checkout, isMain: gitDir === commonDir },
    };
  }

  function isBareRepository(dir) {
    try {
      if (!fs.statSync(path.join(dir, 'HEAD')).isFile()) return false;
      if (!fs.statSync(path.join(dir, 'objects')).isDirectory()) return false;
    } catch {
      return false;
    }
    return /^\s*bare\s*=\s*true\s*$/im.test(readFileSafe(path.join(dir, 'config')));
  }

  function holdsHead(gitDir) {
    try {
      return fs.statSync(path.join(gitDir, 'HEAD')).isFile();
    } catch {
      return false;
    }
  }

  function dotGitStamp(dotGit) {
    try {
      const stat = fs.statSync(dotGit);
      return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  function resolveRepoIdentity(dir) {
    const normalized = normalizeProjectPath(dir);
    if (!normalized || !path.isAbsolute(normalized)) return null;
    const now = Date.now();
    const cacheKey = `${normalized}\0${process.env.GIT_CEILING_DIRECTORIES || ''}`;
    const cached = _repoIdentityCache.get(cacheKey);
    if (cached && now - cached.at < REPO_IDENTITY_TTL_MS && dotGitStamp(cached.dotGit) === cached.stamp) {
      return cached.value;
    }

    // Symlinked paths walk from their real location. Misses are not cached: a
    // repository can be initialized at any moment.
    let value = null;
    let foundDotGit = null;
    // Like git, never search up into a GIT_CEILING_DIRECTORIES entry.
    const ceilings = new Set(String(process.env.GIT_CEILING_DIRECTORIES || '')
      .split(path.delimiter).filter((entry) => path.isAbsolute(entry)).map((entry) => realpathOr(path.resolve(entry))));
    for (let current = realpathOr(normalized); ;) {
      const dotGit = path.join(current, '.git');
      let stat = null;
      try { stat = fs.statSync(dotGit); } catch { /* keep walking up */ }
      let gitDir = null;
      // Like git: a `.git` directory without HEAD (an empty one) is not a
      // repository, so the search goes on up; a `.git` file that does not point
      // at a git dir is a broken gitfile, and the search ends there.
      if (stat?.isDirectory()) {
        if (holdsHead(dotGit)) gitDir = dotGit;
      } else if (stat?.isFile()) {
        const pointer = readFileSafe(dotGit).match(/^\s*gitdir:\s*(.+?)\s*$/im);
        const target = pointer ? path.resolve(current, pointer[1]) : null;
        if (!target || !holdsHead(target)) break;
        gitDir = target;
      }
      if (gitDir) {
        value = buildRepoIdentity(current, gitDir);
        foundDotGit = dotGit;
        break;
      }
      if (isBareRepository(current)) {
        value = buildRepoIdentity(current, current);
        foundDotGit = path.join(current, 'HEAD');
        break;
      }
      const parent = path.dirname(current);
      if (parent === current || ceilings.has(parent)) break;
      current = parent;
    }
    _repoIdentityCache.delete(cacheKey);
    if (!value) return null;
    _repoIdentityCache.set(cacheKey, { at: now, value, dotGit: foundDotGit, stamp: dotGitStamp(foundDotGit) });
    while (_repoIdentityCache.size > REPO_IDENTITY_MAX_ENTRIES) {
      _repoIdentityCache.delete(_repoIdentityCache.keys().next().value);
    }
    return value;
  }

  function readHeadState(gitDir) {
    const head = readFileSafe(path.join(gitDir, 'HEAD')).trim();
    if (!head) return null;
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (match) {
      // Git reftable repositories write `ref: refs/heads/.invalid` as a stub
      // so legacy tools fail safely instead of mistaking it for a branch.
      if (match[1] === '.invalid') return null;
      return { branch: match[1], detached: false };
    }
    const detached = /^[0-9a-f]{40,64}$/.test(head);
    return detached ? { branch: '', detached, sha: head } : { branch: '', detached };
  }

  function packedRefs(commonDir) {
    const file = path.join(commonDir, 'packed-refs');
    let stat;
    try { stat = fs.statSync(file); } catch { return new Set(); }
    const key = `${stat.mtimeMs}:${stat.size}`;
    const cached = _packedRefsCache.get(commonDir);
    if (cached?.key === key) {
      touchCacheEntry(_packedRefsCache, commonDir, cached, GIT_METADATA_MAX_PROJECTS);
      return cached.refs;
    }
    const refs = new Set();
    for (const line of readFileSafe(file).split('\n')) {
      const match = /^[0-9a-f]{40,64} (refs\/\S+)$/.exec(line.trim());
      if (match) refs.add(match[1]);
    }
    touchCacheEntry(_packedRefsCache, commonDir, { key, refs }, GIT_METADATA_MAX_PROJECTS);
    return refs;
  }

  function repoHasRef(commonDir, ref) {
    try {
      if (fs.statSync(path.join(commonDir, ref)).isFile()) return true;
    } catch { /* not a loose ref */ }
    return packedRefs(commonDir).has(ref);
  }

  // A push positional names a tag (not a branch) when only refs/tags has it.
  function repoHasTag(identity, name) {
    if (!name || name.startsWith('-') || name.startsWith('refs/') || /[\s:~^?*[\\]/.test(name)) return false;
    return repoHasRef(identity.commonDir, `refs/tags/${name}`)
      && !repoHasRef(identity.commonDir, `refs/heads/${name}`);
  }

  function resolveGitCommonDir(gitDir) {
    try {
      const commonDir = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      return commonDir ? path.resolve(gitDir, commonDir) : gitDir;
    } catch {
      return gitDir;
    }
  }

  function gitMetadataSnapshot(project) {
    let snapshot = _gitMetadataSnapshots.get(project);
    if (!snapshot) snapshot = { directories: new Map(), entryCount: 0 };
    touchCacheEntry(_gitMetadataSnapshots, project, snapshot, GIT_METADATA_MAX_PROJECTS);
    // Never retain leaf stats between probes: a nested ref can be rewritten
    // without changing its directory. Only directory listings are reusable.
    const stats = new Map();
    return {
      snapshot,
      stat(file) {
        if (!stats.has(file)) {
          try { stats.set(file, fs.statSync(file)); } catch { stats.set(file, null); }
        }
        return stats.get(file);
      },
    };
  }

  function gitDirectoryIdentity(stat) {
    return stat
      ? `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
      : null;
  }

  function rememberGitDirectory(metadata, directory, identity, entries) {
    const { snapshot } = metadata;
    const previous = snapshot.directories.get(directory);
    if (previous) snapshot.entryCount -= previous.entries.length + 1;
    snapshot.directories.delete(directory);
    const weight = entries.length + 1;
    if (weight > GIT_METADATA_MAX_CACHED_ENTRIES) return;
    while (snapshot.entryCount + weight > GIT_METADATA_MAX_CACHED_ENTRIES) {
      const oldest = snapshot.directories.keys().next().value;
      snapshot.entryCount -= snapshot.directories.get(oldest).entries.length + 1;
      snapshot.directories.delete(oldest);
    }
    snapshot.directories.set(directory, { identity, entries });
    snapshot.entryCount += weight;
  }

  function gitDirectoryEntries(metadata, directory, limit, full = false) {
    const identity = gitDirectoryIdentity(metadata.stat(directory));
    const cached = metadata.snapshot.directories.get(directory);
    if (identity && cached?.identity === identity) {
      if (full) return { entries: cached.entries.slice(), truncated: false };
      return { entries: cached.entries.slice(0, limit), truncated: cached.entries.length > limit };
    }
    if (cached) {
      metadata.snapshot.entryCount -= cached.entries.length + 1;
      metadata.snapshot.directories.delete(directory);
    }
    const entries = [];
    let dir;
    let truncated = false;
    try {
      dir = fs.opendirSync(directory);
      const bound = full ? GIT_STATE_MAX_REF_ENTRIES : limit;
      while (entries.length < bound) {
        const entry = dir.readSync();
        if (!entry) break;
        entries.push(entry);
      }
      if (entries.length >= bound && dir.readSync()) truncated = true;
    } finally {
      try { dir?.closeSync(); } catch { /* ignore */ }
    }
    if (!truncated && identity) rememberGitDirectory(metadata, directory, identity, entries);
    // The server historically sorts the entire directory before applying its
    // traversal cap. Oversized roots must keep that behavior; the worker must
    // instead keep its bounded native-order prefix, so these are not cached.
    if (full && truncated) {
      return { entries: fs.readdirSync(directory, { withFileTypes: true }), truncated: false };
    }
    return { entries, truncated };
  }

  function gitStateFilePart(metadata, file, label) {
    const stat = metadata.stat(file);
    return stat?.isFile() ? `${label}:${Math.round(stat.mtimeMs)}:${stat.size}` : null;
  }

  function appendGitRefDirParts(metadata, parts, root, label, directories = null) {
    const stack = [{ dir: root, depth: 0 }];
    let entries = 0;
    while (stack.length > 0 && entries < GIT_STATE_MAX_REF_ENTRIES) {
      const current = stack.pop();
      directories?.set(current.dir, gitDirectoryIdentity(metadata.stat(current.dir)));
      let dirents;
      try {
        dirents = gitDirectoryEntries(metadata, current.dir, GIT_STATE_MAX_REF_ENTRIES, true).entries;
      } catch {
        continue;
      }
      for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
        if (++entries > GIT_STATE_MAX_REF_ENTRIES) break;
        const entryPath = path.join(current.dir, dirent.name);
        if (dirent.isDirectory()) {
          if (current.depth < 8) stack.push({ dir: entryPath, depth: current.depth + 1 });
          continue;
        }
        if (!dirent.isFile()) continue;
        const part = gitStateFilePart(metadata, entryPath, `${label}/${path.relative(root, entryPath)}`);
        if (part) parts.push(part);
      }
    }
    if (entries >= GIT_STATE_MAX_REF_ENTRIES) parts.push(`${label}:truncated`);
  }

  const REF_ROOTS = ['refs/heads', 'refs/remotes', 'logs/refs/heads', 'logs/refs/remotes'];

  // The server signs every active project in one synchronous pass, and many of
  // them are worktrees or subdirectories of one repository. Within a pass each
  // common dir's refs and reflogs are walked once, and each git dir is signed
  // once. A pass ends with its event-loop turn, or when a project is signed
  // again, so a repeated probe always reads fresh leaf metadata.
  let signaturePass = null;

  function currentSignaturePass(project) {
    if (!signaturePass || signaturePass.projects.has(project)) {
      const pass = { projects: new Set(), commonParts: new Map(), signatures: new Map() };
      signaturePass = pass;
      setImmediate(() => {
        if (signaturePass === pass) signaturePass = null;
      }).unref();
    }
    signaturePass.projects.add(project);
    return signaturePass;
  }

  // Packed refs, reftable table list, branches, remote-tracking refs and their
  // reflogs: the state every worktree of a repository shares.
  function commonRefParts(pass, identity) {
    let common = pass.commonParts.get(identity.commonDir);
    if (common) return common;
    const metadata = gitMetadataSnapshot(identity.repoRoot);
    const parts = [];
    for (const [fileName, label] of [['packed-refs', 'packed-refs'], [path.join('reftable', 'tables.list'), 'reftable/tables.list']]) {
      const part = gitStateFilePart(metadata, path.join(identity.commonDir, fileName), label);
      if (part) parts.push(part);
    }
    for (const label of REF_ROOTS) {
      appendGitRefDirParts(metadata, parts, path.join(identity.commonDir, label), label);
    }
    parts.sort();
    common = { parts, linked: null };
    pass.commonParts.set(identity.commonDir, common);
    return common;
  }

  function projectGitStateSignature(project) {
    if (!project) return null;
    // Subdirectory sessions walk up to their checkout's git dir.
    const identity = resolveRepoIdentity(project);
    if (!identity) return null;
    const { gitDir, commonDir } = identity;
    const projectKey = normalizeProjectPath(project);
    const pass = currentSignaturePass(projectKey);
    const signed = pass.signatures.get(gitDir);
    if (signed !== undefined) return signed;

    const common = commonRefParts(pass, identity);
    const metadata = gitMetadataSnapshot(projectKey);
    const parts = [];
    for (const fileName of ['HEAD', 'FETCH_HEAD', 'ORIG_HEAD', path.join('logs', 'HEAD')]) {
      const part = gitStateFilePart(metadata, path.join(gitDir, fileName), fileName);
      if (part) parts.push(part);
    }
    let signature;
    if (commonDir === gitDir) {
      signature = [...parts, ...common.parts].sort().join('|');
    } else {
      // A linked worktree keeps HEAD and its reflog in its own git dir, but its
      // branches, remote-tracking refs and packed refs live in the common dir,
      // so a push from the worktree changes only those.
      const packed = gitStateFilePart(metadata, path.join(gitDir, 'packed-refs'), 'packed-refs');
      if (packed) parts.push(packed);
      for (const label of REF_ROOTS) {
        appendGitRefDirParts(metadata, parts, path.join(gitDir, label), label);
      }
      // The sorted `common/…` parts are contiguous in the sorted signature, so
      // every worktree inserts the same joined block.
      common.linked ??= common.parts.map((part) => `common/${part}`).join('|');
      parts.sort();
      signature = [
        ...parts.filter((part) => part < 'common/'),
        ...(common.linked ? [common.linked] : []),
        ...parts.filter((part) => part >= 'common/'),
      ].join('|');
    }
    pass.signatures.set(gitDir, signature);
    return signature;
  }

  // SV-9 — the enrichment path signs every repository on every rescan, a stat
  // per loose ref. Git moves a loose ref by renaming a lock file over it, which
  // changes the identity of the ref's directory, so the leaf signature is
  // reused while HEAD, packed-refs, every ref directory and each worktree HEAD
  // keep theirs. A ref rewritten in place (no git command does that) is
  // re-signed within REPO_SIGNATURE_LEAF_TTL_MS; the five-second project probe
  // (`projectGitStateSignature`) still signs every leaf.
  const REPO_SIGNATURE_LEAF_TTL_MS = 5000;
  const REPO_SIGNATURE_CACHE_MAX = 1024;
  const _repoSignatureCache = new Map();

  // Repository-wide ref state: the shared branches, remote-tracking refs and
  // packed refs, plus every worktree's HEAD. Unchanged means a scan would see
  // nothing new, so warm polls launch no subprocess.
  function repoStateSignature(identity) {
    const metadata = gitMetadataSnapshot(identity.repoRoot);
    const commonDir = identity.commonDir;
    const structure = [];
    for (const [fileName, label] of [
      ['HEAD', 'HEAD'],
      ['packed-refs', 'packed-refs'],
      [path.join('reftable', 'tables.list'), 'reftable/tables.list'],
    ]) {
      const part = gitStateFilePart(metadata, path.join(commonDir, fileName), label);
      if (part) structure.push(part);
    }
    let worktreeEntries = [];
    try {
      worktreeEntries = gitDirectoryEntries(metadata, path.join(commonDir, 'worktrees'), 64).entries;
    } catch { /* no linked worktrees */ }
    for (const entry of worktreeEntries) {
      const part = gitStateFilePart(metadata, path.join(commonDir, 'worktrees', entry.name, 'HEAD'), `worktrees/${entry.name}/HEAD`);
      if (part) structure.push(part);
    }
    // Validate exactly the directories visited by the bounded leaf walk.
    // Even a truncated flat directory costs a single stat on warm polls.
    const key = structure.join('|');
    const now = Date.now();
    const cached = _repoSignatureCache.get(identity.repoRoot);
    if (cached?.key === key && now - cached.at < REPO_SIGNATURE_LEAF_TTL_MS) {
      let valid = true;
      for (const [dir, previous] of cached.directories) {
        if (gitDirectoryIdentity(metadata.stat(dir)) !== previous) {
          valid = false;
          break;
        }
      }
      if (valid) {
        touchCacheEntry(_repoSignatureCache, identity.repoRoot, cached, REPO_SIGNATURE_CACHE_MAX);
        return cached.signature;
      }
    }
    const directories = new Map();
    for (const label of ['refs/heads', 'refs/remotes']) {
      appendGitRefDirParts(metadata, structure, path.join(commonDir, label), label, directories);
    }
    // A rename past the leaf cap must still invalidate the scan.
    if (structure.some(part => part.endsWith(':truncated'))) {
      for (const [dir, stamp] of directories) structure.push(`dir:${dir}:${stamp}`);
    }
    const signature = structure.sort().join('|');
    touchCacheEntry(_repoSignatureCache, identity.repoRoot, { key, signature, directories, at: now }, REPO_SIGNATURE_CACHE_MAX);
    return signature;
  }

  function normalizeLocalBranchName(branch) {
    return String(branch || '').trim().replace(/^refs\/heads\//, '');
  }

  function pseudoIdentity(project) {
    const root = normalizeProjectPath(project) || String(project || '');
    return {
      repoRoot: root,
      checkout: root,
      gitDir: path.join(root, '.git'),
      commonDir: path.join(root, '.git'),
      worktree: { name: path.basename(root), path: root, isMain: true },
    };
  }

  function scanCwd(identity) {
    try {
      if (fs.statSync(identity.repoRoot).isDirectory()) return identity.repoRoot;
    } catch { /* fall back to the checkout */ }
    return identity.checkout || identity.repoRoot;
  }

  // During a stopped rebase HEAD holds a temporary replay of the named
  // branch, whose original tips are still in refs/heads. Scan it once.
  function scanHead(gitDir) {
    const head = readHeadState(gitDir);
    if (!head?.detached) return head;
    for (const backend of ['rebase-merge', 'rebase-apply']) {
      const name = readFileSafe(path.join(gitDir, backend, 'head-name')).trim();
      if (name.startsWith('refs/heads/')) return { branch: normalizeLocalBranchName(name), detached: false };
    }
    return head;
  }

  function repoWorktreeHeads(identity) {
    const worktrees = [];
    const main = scanHead(identity.commonDir);
    if (main && identity.repoRoot !== identity.commonDir) worktrees.push({ path: identity.repoRoot, ...main });
    let names = [];
    try {
      names = fs.readdirSync(path.join(identity.commonDir, 'worktrees'));
    } catch { /* no linked worktrees */ }
    for (const name of names.slice(0, 64)) {
      const dir = path.join(identity.commonDir, 'worktrees', name);
      const head = scanHead(dir);
      const pointer = readFileSafe(path.join(dir, 'gitdir')).trim();
      if (!head || !pointer) continue;
      worktrees.push({ path: realpathOr(path.dirname(path.resolve(dir, pointer))), ...head });
    }
    return worktrees;
  }

  return {
    _gitMetadataSnapshots,
    _repoIdentityCache,
    normalizeLocalBranchName,
    normalizeProjectPath,
    projectGitStateSignature,
    pseudoIdentity,
    readHeadState,
    repoHasRef,
    repoHasTag,
    repoStateSignature,
    repoWorktreeHeads,
    resolveRepoIdentity,
    scanCwd,
  };
}

module.exports = { createGitRepoIdentity };
