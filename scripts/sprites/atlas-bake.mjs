#!/usr/bin/env node

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { encodePng } from './lib/png.mjs';
import { bakeAtlas, sha256 } from './lib/atlas-raster.mjs';
import { createAtlasPlan, resolveAtlasDefinition, stableJson } from './atlas-layout.mjs';
import { validateAtlasOutputs } from './channel-validation.mjs';
import { loadSpriteManifest, spritesRoot } from './manifest-utils.mjs';

const args = process.argv.slice(2);
const atlasArg = args.find((arg) => arg.startsWith('--atlas='));
const atlasId = atlasArg?.slice('--atlas='.length) || 'world-pilot';
const dryRun = args.includes('--dry-run');
if (args.some((arg) => arg.startsWith('--ids='))) {
    console.error('[atlas-bake] --ids is intentionally unsupported: bake the reviewed ids declared by the atlas manifest entry');
    process.exit(1);
}

const manifest = loadSpriteManifest();
const atlas = resolveAtlasDefinition(manifest, atlasId);
if (args.includes('--check')) {
    if (dryRun) throw new Error('Choose either --check or --dry-run');
    const { errors } = validateAtlasOutputs(manifest, atlas);
    if (errors) process.exit(1);
    console.log(`[atlas-bake] ${atlas.id}: metadata and all channels current`);
    process.exit(0);
}
if (dryRun) {
    const plan = createAtlasPlan(manifest, atlas);
    console.log(`[atlas-bake] dry run ${plan.id}: ${plan.ids.length} ids, ${Object.keys(plan.frames).length} frames, ${plan.width}x${plan.height}`);
    for (const [channel, path] of Object.entries(plan.channels)) {
        console.log(`  ${channel}: ${path}`);
    }
    process.exit(0);
}

const { plan, outputs } = bakeAtlas(manifest, atlas, spritesRoot);
const channelHashes = {};
for (const channel of Object.keys(outputs)) {
    const declaredPath = plan.channels[channel];
    if (!declaredPath) throw new Error(`atlas ${plan.id} does not declare ${channel} output`);
    const bytes = encodePng(outputs[channel], { colorType: 6 });
    const outputPath = absoluteSpritePath(declaredPath);
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, bytes);
    channelHashes[channel] = sha256(bytes);
    console.log(`[atlas-bake] ${channel}: ${relativeSpritePath(declaredPath)} (${bytes.length} bytes)`);
}

plan.channelSha256 = channelHashes;
const metadataPath = absoluteSpritePath(atlas.metadata);
mkdirSync(dirname(metadataPath), { recursive: true });
writeFileSync(metadataPath, stableJson(plan));
console.log(`[atlas-bake] metadata: ${relativeSpritePath(atlas.metadata)}`);
console.log(`[atlas-bake] done: ${plan.ids.length} ids, ${Object.keys(plan.frames).length} frames, ${plan.width}x${plan.height}`);

function absoluteSpritePath(path) {
    return join(spritesRoot, relativeSpritePath(path));
}

function relativeSpritePath(path) {
    return String(path).replace(/^assets\/sprites\//, '');
}
