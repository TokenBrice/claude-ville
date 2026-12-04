import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectSpriteEntries, loadSpriteManifest, repoRoot } from '../sprites/manifest-utils.mjs';

export const REPO_ROOT = path.resolve(repoRoot);

export function fromRoot(...parts) {
    return path.join(REPO_ROOT, ...parts);
}

export async function loadConfigExports(relativePath, exportNames) {
    const config = await import(pathToFileURL(fromRoot(relativePath)).href);
    return Object.fromEntries(exportNames.map((name) => {
        if (!Object.hasOwn(config, name)) throw new Error(`Missing export ${name} in ${relativePath}`);
        return [name, config[name]];
    }));
}

export async function loadManifestIds(relativePath = 'claudeville/assets/sprites/manifest.yaml') {
    const manifest = loadSpriteManifest(fromRoot(relativePath));
    return new Set(collectSpriteEntries(manifest, Object.keys(manifest))
        .map((entry) => entry?.id)
        .filter((id) => typeof id === 'string'));
}
