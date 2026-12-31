#!/usr/bin/env node

// Deterministic companion-channel authoring for the R1-08 character roster and
// land tiles. Material classes and emissive colors are reviewed semantic data;
// this script never derives emission from luminance.

import {
    existsSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Compositor, HEAD_APEX_COLUMNS, STRIP_HEAD_MATCHED, sourceList } from '../../claudeville/src/presentation/character-mode/Compositor.js';
import { robeSourceList } from '../../claudeville/src/domain/utils/PaletteSwap.js';
import { DIRECTIONS, WALK_FRAMES } from '../../claudeville/src/presentation/character-mode/SpriteSheet.js';
import { CODEX_WRIST_SPRITE_IDS } from '../../claudeville/src/presentation/character-mode/CodexWeaponStyles.js';
import { PNG } from 'pngjs';
import { hexToRgb, rgbKey } from './lib/color.mjs';
import { readPng, samePixels, writePng } from './lib/png.mjs';
import { materialClassId } from '../../claudeville/src/presentation/character-mode/MaterialRegistry.js';
import {
    actionStripPathsForEntry,
    collectSpriteEntries,
    loadSpriteManifest,
    pathForEntry,
    spritesRoot,
} from './manifest-utils.mjs';

// Exact source colors keep glow semantic and sparse. Contribution is encoded
// in emissive alpha and deliberately remains below 0.20 for daylight restraint.
const PROFILES = Object.freeze({
    'agent.claude.fable': character('fabric', 0.10, ['#f9c855', '#f9cc57', '#f6c658']),
    // Second Fable body: no shoulder motes, so no reviewed glow source.
    'agent.claude.fable.b': character('fabric'),
    'agent.claude.fable.c': character('fabric'),
    // The rune tablet is pale stone: no reviewed glow source on this body.
    'agent.claude.mythos': character('fabric'),
    'agent.claude.opus': character('fabric'),
    'agent.claude.opus.b': character('fabric'),
    'agent.claude.sonnet': {
        ...character('fabric', 0.12, ['#d59cfb', '#c15df4', '#dba4f2']),
        // Reviewed source palette (pass 2 crescent-staff body): exposed face,
        // the crescent crystal at the staff head.
        materialColors: {
            unlit: ['d59f99', 'efa096', 'eca9a2', 'e89e99', 'e9a59b', 'd68884'],
            'glass-rune': ['d59cfb', 'c15df4', 'dba4f2', 'a464dc', 'd385ed'],
        },
    },
    'agent.claude.haiku': character('fabric'),
    'agent.codex.default': character('metal', 0.14, ['#27dae2', '#7ef4f7']),
    'agent.codex.default.b': character('metal', 0.12, ['#3eedf5', '#3dacbc']),
    'agent.codex.gpt56terra': {
        ...character('metal', 0.14, ['#e69744', '#da8e43']),
        // Reviewed source palette: olive cloth, leather fittings and bare skin.
        materialColors: {
            fabric: ['697b59', '3e4b38', '5e6955', '515b4e', '81514a', '73413c', '684747', '4e3f3e', '39262a'],
            unlit: ['ba8375', 'a66758', '8b655e', 'd1a292', '9f7873', 'eab9a1', 'd98f79'],
            'glass-rune': ['e69744', 'da8e43'],
        },
    },
    'agent.codex.gpt56luna': character('metal'),
    'agent.codex.gpt56luna.b': character('metal'),
    // Sampled 2026-10-13: the reactor core's oranges (chest height, front facings).
    'agent.codex.gpt56sol': character('metal', 0.18, ['#cb6728', '#d26e1b', '#9b3c0f']),
    'agent.codex.gpt56sol.b': character('metal'),
    'agent.codex.gpt56sol.c': character('metal'),
    // Sampled 2026-10-13 from the sheet: the violet visor slit only (head rows).
    'agent.codex.gpt6astra': character('metal', 0.16, ['#9d73d4', '#8e6dc3']),
    // Second Astra body: open-faced, no visor slit, so no reviewed glow source.
    'agent.codex.gpt6astra.b': character('metal'),
    'agent.codex.gpt6astra.c': character('metal'),
    'agent.gemini.base': character('glass-rune', 0.10, ['#9ab3d9', '#a5bef3', '#9eaae9']),
    'agent.gemini.carbon': character('glass-rune', 0.16, ['#e7fcfc', '#cbfbfb', '#a7f9f9', '#7bf1f0']),
    'agent.gemini.carbon.b': character('glass-rune', 0.16, ['#a9f5f7', '#76d2da', '#b9e3e8', '#cef2f2']),
    'agent.gemini.argon': character('glass-rune', 0.14, ['#f6dffe', '#f0d1fe', '#ddadf8', '#b77cf2', '#b26ffc']),
    'agent.gemini.argon.b': character('glass-rune', 0.14, ['#daa2f6', '#b276e8']),
    'agent.gemini.neon': character('glass-rune', 0.16, [
        '#c5f3f6', '#9ef1f5', '#65eff3', '#75e5ec', '#47d7dc', '#3ebfe1', '#7eced6', '#2aaecf', '#44b9c3',
    ]),
    'agent.gemini.neon.b': character('glass-rune', 0.16, [
        '#d3ffff', '#9cf7f8', '#53e3e3', '#50ced1', '#40a9b3',
    ]),
    'agent.gemini.neon.c': character('glass-rune', 0.16, [
        '#60dfdf', '#60bcbe',
    ]),
    // Bespoke Global Chief of Staff Sovereign of the Celestial Scales: glowing
    // golden solar astrolabe medallion core & visor highlight only.
    'agent.gemini.neon.sovereign': character('glass-rune', 0.16, [
        '#feeda6', '#fddc7e',
    ]),
    // Bespoke Repo Project Chiefs of Staff: authored chest/belt/hem glows only.
    'agent.gemini.neon.pharos': character('glass-rune', 0.16, [
        '#fedf6f', '#fcec9f', '#307e7f',
    ]),
    'agent.gemini.neon.hobotnica': character('glass-rune', 0.16, [
        '#44cfce', '#54ebe6',
    ]),
    'agent.gemini.neon.claudeville': character('glass-rune', 0.16, [
        '#fde488', '#fba638',
    ]),
    'agent.gemini.helium': character('glass-rune', 0.18, ['#fff9d6', '#ffea6e', '#f7bd38']),
    'agent.gemini.hydrogen': character('glass-rune', 0.12, ['#c2feff', '#81f5f9', '#85d4f3', '#94e1f2']),
    'agent.gemini.hydrogen.b': character('glass-rune', 0.12, ['#aceef8', '#66d0e8', '#ade9f5', '#4bddf2']),
    'agent.gemini.flash': character('glass-rune', 0.12, ['#fbf0ad', '#fae981', '#fdea5a', '#f9de64', '#fad849']),
    'agent.kimi.base': character('fabric'),
    'agent.deepseek.pro': character('earth', 0.10, ['#61ab9d', '#319893']),
    'agent.deepseek.pro.b': character('earth', 0.12, ['#4ec6a6', '#309a86']),
    // Sampled 2026-09-10 from each regenerated sheet: the sparse bright teals
    // on the cloak's rune edging, not the leather body greens. Re-mapped
    // through the 2026-10-15 value lift (scripts/sprites/value-lift.mjs).
    'agent.deepseek.flash': character('earth', 0.08, ['#77dabf', '#72eac0', '#c1f0e9']),
    'agent.deepseek.flash.b': character('earth', 0.08, ['#41d08e', '#2cbb78']),
    'agent.deepseek.flash.c': character('earth', 0.08, ['#48ca88', '#3ab578']),
    'agent.deepseek.flash.high': character('earth', 0.10, ['#b9eee2', '#2efad0']),
    'agent.deepseek.flash.high.b': character('earth', 0.10, ['#bcf5ef', '#38c7a1']),
    'agent.deepseek.flash.xhigh': character('earth', 0.12, ['#bbf6e7', '#b8fae8']),
    'agent.deepseek.flash.xhigh.b': character('earth', 0.12, ['#bff3e5', '#68bea4']),
    'agent.grok.base': character('fabric', 0.14, ['#46a9d1', '#59d3e4']),
    'agent.grok.base.b': character('fabric', 0.14, ['#f6b23e', '#ee7c24', '#4cc6d6']),
    'agent.zai.glm': character('fabric', 0.12, ['#40865d', '#569c77', '#70ca84']),
    'agent.zai.glm.b': character('fabric', 0.12, ['#3f906e']),
    'agent.zai.flash': character('fabric'),
    // building.command's material sidecar: scripts/sprites/paint-facade-materials.mjs
    // (EN-2), whose reviewed regions separate the oak gate and iron fittings
    // from wall colours a palette alone cannot disambiguate.
    'terrain.grass-dirt': terrain('earth'),
    'terrain.grass-cobble': terrain('cobble'),
    'terrain.grass-shore': terrain('foliage'),
    'terrain.cobble-square': terrain('cobble'),
});

function main() {
    const check = process.argv.includes('--check');
    const requested = process.argv.find(arg => arg.startsWith('--id='))?.slice(5);
    if (requested !== undefined && !Object.hasOwn(PROFILES, requested)) throw new Error(`Unknown roster id: ${requested}`);
    const ids = requested ? [requested] : Object.keys(PROFILES).sort();
    const entries = new Map(collectSpriteEntries(loadSpriteManifest()).map((entry) => [entry.id, entry]));
    let failures = 0;
    if (check && !requested) {
        const missingProfiles = [...entries.values()]
            .filter((entry) => entry.id?.startsWith('agent.') && requiresSidecarProfile(entry))
            .filter((entry) => !PROFILES[entry.id])
            .map((entry) => entry.id);
        if (missingProfiles.length) {
            console.error(`[author-roster-channels] missing required character profiles: ${missingProfiles.join(', ')}`);
            failures += missingProfiles.length;
        }
    }
    const palettes = {};
    const anchors = {};
    const anchorsPath = join(spritesRoot, 'characters', 'anchors.json');
    let existingAnchors;
    try {
        existingAnchors = JSON.parse(readFileSync(anchorsPath, 'utf8'))?.models ?? {};
    } catch (error) {
        console.error(`[author-roster-channels] cannot read anchors.json: ${error.message}`);
        process.exitCode = 1;
        return;
    }
    // Even --id rewrites the shared file. Check every hand-authored record
    // before generating any output, including keys a full bake would drop.
    const wristErrors = validateRosterWrists(entries, existingAnchors);
    if (wristErrors.length) {
        for (const error of wristErrors) console.error(`[author-roster-channels] ${error}`);
        process.exitCode = 1;
        return;
    }
    for (const id of ids) {
        const profile = PROFILES[id];
        const entry = entries.get(id);
        if (!entry) throw new Error(`missing manifest entry ${id}`);
        if (id.startsWith('agent.') && !declaresSidecarFile(entry)) continue;
        // The same reviewed colour classification serves the base sheet and the
        // optional C2 action strip; both are the same character's albedo pixels.
        const sources = [pathForEntry(entry), ...actionStripPathsForEntry(entry).slice(0, 1)];
        const images = sources.map(path => readPng(join(spritesRoot, path)));
        let codes;
        if (id.startsWith('agent.')) {
            const palette = paletteFor(entry, images);
            palettes[id] = palette.model;
            codes = palette.codes;
            anchors[id] = anchorsFor(entry, images, existingAnchors[id]);
        }
        const sheets = sources.map((sourcePath, i) => ({ sourcePath, albedo: images[i] }));
        failures += authorSidecars(entry, profile, sheets, { check, codes });
    }

    for (const [name, generated] of [['roster-palettes', palettes], ['anchors', anchors]]) {
        const path = join(spritesRoot, 'characters', name + '.json');
        let models = generated;
        if (requested) {
            // A focused run must never replace the roster with a single model.
            if (!Object.hasOwn(models, requested)) continue;
            const current = name === 'anchors' ? existingAnchors : JSON.parse(readFileSync(path, 'utf8')).models;
            if (check) {
                if (JSON.stringify(current[requested]) !== JSON.stringify(models[requested])) {
                    console.error(`[author-roster-channels] STALE ${path}: ${requested}`);
                    failures++;
                }
                continue;
            }
            models = { ...current, ...generated };
        }
        const firelight = name === 'roster-palettes'
            ? ',"firelight":' + JSON.stringify([...readPng(join(spritesRoot, 'luts/light-ramp.command.png')).data])
            : '';
        const json = '{"version":1' + firelight + ',"models":{\n' + Object.keys(models).sort()
            .map(id => JSON.stringify(id) + ':' + JSON.stringify(models[id])).join(',\n') + '\n}}\n';
        if (check) {
            if (!existsSync(path) || readFileSync(path, 'utf8') !== json) {
                console.error('[author-roster-channels] STALE ' + path);
                failures++;
            }
        } else if (failures === 0) writeFileSync(path, json);
    }
    if (failures) {
        console.error(`[author-roster-channels] ${failures} stale or missing channel file(s)`);
        process.exit(1);
    }
    console.log(`[author-roster-channels] ${check ? 'check passed' : 'done'}: ${ids.length} ids`);
}

export function authorSidecars(entry, profile, sheets, { root = spritesRoot, check = false, codes } = {}) {
    let failures = 0;
    const authored = sheets.map(({ sourcePath, albedo }) => {
        const channels = authorChannels(albedo, profile, codes);
        const emissivePixels = channels.emissive ? countContributingPixels(channels.emissive) : 0;
        return { sourcePath, channels, emissivePixels };
    });
    // Both character sheets share one manifest declaration.
    const expected = {
        material: true,
        emissive: authored.some(({ emissivePixels }) => emissivePixels > 0),
        occluder: profile.occluder !== 'none',
    };
    for (const { sourcePath, channels, emissivePixels } of authored) {
        for (const [channel, png] of Object.entries(channels)) {
            const outputPath = join(root, sourcePath.replace(/\.png$/, `.${channel}.png`));
            const declaration = `${channel}Sidecar`;
            if (check && Boolean(entry[declaration]) !== expected[channel]) {
                console.error(`[author-roster-channels] ${sourcePath}:${channel} must ${expected[channel] ? 'declare' : 'omit'} ${declaration}`);
                failures++;
            }
            if (!expected[channel]) {
                if (check) {
                    if (existsSync(outputPath)) {
                        console.error(`[author-roster-channels] STALE blank sidecar ${outputPath}`);
                        failures++;
                    }
                } else rmSync(outputPath, { force: true });
                continue;
            }
            if (existsSync(outputPath) && samePixels(readPng(outputPath), png)) continue;
            if (check) {
                console.error(`[author-roster-channels] STALE ${sourcePath}:${channel}`);
                failures++;
            } else writePng(outputPath, png, { colorType: 6 });
        }
        console.log(`[author-roster-channels] ${check ? 'checked' : 'authored'} ${sourcePath}: ${profile.material}, ${emissivePixels} emissive pixels`);
    }
    return failures;
}

function declaresSidecarFile(entry) {
    return Object.entries(entry).some(([key, value]) => key.endsWith('Sidecar') && value === true);
}

function requiresSidecarProfile(entry) {
    if (declaresSidecarFile(entry)) return true;
    return declaresSidecarRequiredGeometry(entry);
}

function declaresSidecarRequiredGeometry(value) {
    if (Array.isArray(value)) return value.some(declaresSidecarRequiredGeometry);
    if (!value || typeof value !== 'object') return false;
    if (value.geometry === 'sidecar-required') return true;
    return Object.values(value).some(declaresSidecarRequiredGeometry);
}

function character(material, emissiveContribution = 0, emissiveColors = []) {
    return { material, emissiveContribution, emissiveColors, occluder: 'alpha-silhouette' };
}

function terrain(material) {
    return { material, emissiveContribution: 0, emissiveColors: [], occluder: 'none' };
}

function paletteFor(entry, images) {
    const robeAnchors = robeSourceList(entry.paletteSource).map(hexToRgb);
    const trimAnchors = sourceList(entry.paletteSource?.trim).map(hexToRgb);
    const codes = new Map();
    const robeColors = [];
    for (const { data } of images) {
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 16) continue;
            const key = data.readUIntBE(i, 3);
            if (codes.has(key)) continue;
            const matches = a => a.every((v, c) => Math.abs(data[i + c] - v) <= 12);
            const robe = robeAnchors.findIndex(matches);
            const trim = trimAnchors.findIndex(matches);
            codes.set(key, trim < 0 ? 0 : 32 + trim);
            if (robe >= 0) robeColors.push([data[i], data[i+1], data[i+2], robe, trim]);
        }
    }
    if (robeColors.length > 31) throw new Error(entry.id + ' exceeds 31 robe slots');
    robeColors.sort((a, b) => a[3]-b[3] || a[0]-b[0] || a[1]-b[1] || a[2]-b[2]);
    robeColors.forEach(([r,g,b], i) => codes.set((r << 16) | (g << 8) | b, i + 1));
    const robeTurns = entry.paletteSource?.robeTurns;
    return { model: { robeAnchors, robeColors, trimAnchors, ...(robeTurns && { robeTurns }) }, codes };
}

// Where a raised fist is, per wait frame: the top of the largest silhouette
// region the wait cell adds over the standing idle cell. The request slip is
// held there (GuildGestures.js). `headApex` cannot say this: the top of the
// head art is as often a hat, crown or wing.
const WAIT_GRIP_MAX_Y = 50;
const WAIT_GRIP_MIN_TEXELS = 8;
const WAIT_GRIP_IDLE_MARGIN = 2;
// Reviewed cells where another part moves more than the arm does.
const WAIT_GRIP_OVERRIDES = Object.freeze({
    // Facing se this opus lifts the staff: the fist is on the shaft, and the
    // added silhouette tops out at the finial.
    'agent.claude.opus': { se: [[62, 39], [64, 33], [63, 26]] },
});

// The margin comes first; an arm raised in front of the head lies wholly
// inside it, so a cell with nothing outside is measured without the margin.
export function waitGripAt(base, actions, cell, column, row) {
    return gripOutsideIdle(base, actions, cell, column, row, WAIT_GRIP_IDLE_MARGIN)
        ?? gripOutsideIdle(base, actions, cell, column, row, 0);
}

function gripOutsideIdle(base, actions, cell, column, row, margin) {
    const x0 = column * cell, y0 = row * cell, idleY = WALK_FRAMES * cell;
    const opaque = (image, x, y) => image.data[(y * image.width + x) * 4 + 3] > 24;
    // A head that only bobs or turns leaves a sliver beside its idle outline;
    // ignoring that margin keeps the sliver from joining the arm.
    const nearIdle = (x, y) => {
        for (let dy = -margin; dy <= margin; dy++) {
            for (let dx = -margin; dx <= margin; dx++) {
                const nx = x + dx, ny = y + dy;
                if (nx >= 0 && nx < cell && ny >= 0 && opaque(base, x0 + nx, idleY + ny)) return true;
            }
        }
        return false;
    };
    const added = (x, y) => x >= 0 && x < cell && y >= 0 && y < WAIT_GRIP_MAX_Y
        && opaque(actions, x0 + x, y0 + y) && !nearIdle(x, y);
    const seen = new Set();
    let largest = [];
    for (let y = 0; y < WAIT_GRIP_MAX_Y; y++) {
        for (let x = 0; x < cell; x++) {
            if (seen.has(y * cell + x) || !added(x, y)) continue;
            const region = [[x, y]];
            seen.add(y * cell + x);
            for (let i = 0; i < region.length; i++) {
                const [cx, cy] = region[i];
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const nx = cx + dx, ny = cy + dy;
                        if (!added(nx, ny) || seen.has(ny * cell + nx)) continue;
                        seen.add(ny * cell + nx);
                        region.push([nx, ny]);
                    }
                }
            }
            if (region.length > largest.length) largest = region;
        }
    }
    if (largest.length < WAIT_GRIP_MIN_TEXELS) return null;
    const top = Math.min(...largest.map(point => point[1]));
    const tip = largest.filter(point => point[1] <= top + 3);
    return [Math.round(tip.reduce((sum, point) => sum + point[0], 0) / tip.length), top];
}

function waitGripFor(entry, base, actions, cell) {
    const wait = entry.actionStrip?.groups?.wait;
    if (!wait) return null;
    const [first, last] = wait.rows;
    const grips = {};
    for (const direction of wait.directions || DIRECTIONS) {
        const column = DIRECTIONS.indexOf(direction);
        grips[direction] = Array.from({ length: last - first + 1 }, (_, frame) =>
            WAIT_GRIP_OVERRIDES[entry.id]?.[direction]?.[frame]
                ?? waitGripAt(base, actions, cell, column, first + frame));
    }
    return grips;
}

// A staff or raised hand can win the top-six-row silhouette scan. Recheck
// suspect cells against the same facing's idle head, including its colours
// (a solid gauntlet can match a hood's alpha alone). Keep genuine run leans.
function checkHeadApex(base, image, cell, col, row, idle, point, group) {
    if (!idle || !point) return point;
    const [cx, top] = idle;
    const raised = group === 'wait' || group === 'strike' || group === 'celebrate';
    // A runner can lean by a full head width. Northwest DeepSeek frames
    // also raise a staff beside the hood, so recheck that facing.
    const lean = group === 'run' && DIRECTIONS[col] !== 'nw';
    if (top - point[1] < (raised ? 3 : 5)
        && (lean || Math.abs(cx - point[0]) < (raised ? 5 : 8))) return point;
    let best = -Infinity, match = point;
    for (let dy = -6; dy <= 10; dy++) {
        for (let dx = -12; dx <= 12; dx++) {
            let score = -3 * (Math.abs(dx) + Math.abs(dy));
            for (let y = top - 2; y < top + 18; y++) {
                for (let x = cx - 10; x <= cx + 10; x++) {
                    const i = ((WALK_FRAMES * cell + y) * base.width + col * cell + x) * 4;
                    const j = ((row * cell + y + dy) * image.width + col * cell + x + dx) * 4;
                    const a = base.data, b = image.data;
                    if (a[i + 3] < 16) score -= b[j + 3] >= 16 ? 1 : 0;
                    else if (b[j + 3] < 16) score -= 2;
                    else if (a[i] === b[j] && a[i+1] === b[j+1] && a[i+2] === b[j+2]) score += 3;
                    else score += 1 - (Math.abs(a[i] - b[j]) + Math.abs(a[i+1] - b[j+1])
                        + Math.abs(a[i+2] - b[j+2])) / 300;
                }
            }
            if (score > best) {
                best = score;
                match = [cx + dx, top + dy];
            }
        }
    }
    return Math.abs(match[0] - point[0]) >= 5 || Math.abs(match[1] - point[1]) >= 4 ? match : point;
}

function validateRosterWrists(entries, models) {
    const errors = [];
    for (const [id, model] of Object.entries(models)) {
        if (model && Object.hasOwn(model, 'wristR') && !CODEX_WRIST_SPRITE_IDS.has(id)) {
            errors.push(`${id}: orphaned hand-authored wristR in anchors.json`);
        }
    }
    for (const id of CODEX_WRIST_SPRITE_IDS) {
        const entry = entries.get(id);
        if (!entry || !Object.hasOwn(PROFILES, id) || !declaresSidecarFile(entry)) {
            errors.push(`${id}: no roster output for required wristR in anchors.json`);
            continue;
        }
        const base = readPng(join(spritesRoot, pathForEntry(entry)));
        errors.push(...validateHandAuthoredWristR(entry, base, base.width / DIRECTIONS.length, models[id]?.wristR));
    }
    return errors;
}

// `anchors.json` (`models[id].wristR`) is the sole hand-authored wrist-grip
// authority for Codex/Astra models. Never regenerate `wristR` from JS tables;
// validate its shape and coordinate bounds while preserving it intact.
export function validateHandAuthoredWristR(entry, base, cell, wristR) {
    const errors = [];
    const required = CODEX_WRIST_SPRITE_IDS.has(entry.id);
    if (!wristR) {
        if (required) errors.push(`${entry.id}: missing hand-authored wristR in anchors.json`);
        return errors;
    }
    if (typeof wristR !== 'object' || Array.isArray(wristR)) {
        errors.push(`${entry.id}: wristR must be an object of pose groups`);
        return errors;
    }
    const idleFrames = Math.round(base.height / cell) - WALK_FRAMES;
    const expectedCounts = { walk: WALK_FRAMES, idle: idleFrames };
    const stripGroups = entry.actionStrip?.groups || {};
    if (required && stripGroups.run) {
        const [first, last] = stripGroups.run.rows;
        expectedCounts.run = last - first + 1;
    }
    for (const group of Object.keys(wristR)) {
        if (group === 'walk' || group === 'idle' || Object.hasOwn(expectedCounts, group)) continue;
        const meta = stripGroups[group];
        if (!meta?.rows) {
            errors.push(`${entry.id}: wristR.${group} has no matching actionStrip group`);
            continue;
        }
        expectedCounts[group] = meta.rows[1] - meta.rows[0] + 1;
    }
    for (const [group, expectedLength] of Object.entries(expectedCounts)) {
        const table = wristR[group];
        if (!table || typeof table !== 'object' || Array.isArray(table)) {
            errors.push(`${entry.id}: missing hand-authored wristR.${group} in anchors.json`);
            continue;
        }
        for (const direction of DIRECTIONS) {
            const frames = table[direction];
            if (!Array.isArray(frames) || frames.length !== expectedLength) {
                errors.push(`${entry.id}: wristR.${group}.${direction} expected ${expectedLength} frames, got ${Array.isArray(frames) ? frames.length : typeof frames}`);
                continue;
            }
            for (let i = 0; i < frames.length; i++) {
                const point = frames[i];
                if (!Array.isArray(point) || point.length !== 2
                    || !Number.isInteger(point[0]) || !Number.isInteger(point[1])
                    || point[0] < 0 || point[0] >= cell || point[1] < 0 || point[1] >= cell) {
                    errors.push(`${entry.id}: wristR.${group}.${direction}[${i}] must be integer [x, y] within 0..${cell - 1}`);
                }
            }
        }
    }
    return errors;
}

function anchorsFor(entry, [base, actions], existing = null) {
    const cell = base.width / DIRECTIONS.length;
    const scan = Compositor.prototype;
    const columns = HEAD_APEX_COLUMNS[entry.id];
    const templates = STRIP_HEAD_MATCHED.has(entry.id) ? scan._headTemplates(base, cell, columns) : null;
    // Measure idle first so the same template can reject stray gear on both sheets.
    const groups = { idle: [base, WALK_FRAMES, base.height/cell-1], walk: [base, 0, WALK_FRAMES-1] };
    for (const [name, group] of Object.entries(entry.actionStrip?.groups || {})) groups[name] = [actions, ...group.rows];
    const headApex = { walk: {}, idle: {} };
    for (const [name, [image, first, last]] of Object.entries(groups)) {
        headApex[name] = {};
        for (const [col, direction] of DIRECTIONS.entries()) {
            // Neon’s raised blade tips alternate sides outside the hairline.
            const scanColumns = entry.id === 'agent.gemini.neon' && name === 'run' && direction === 's'
                ? [41, 52] : columns;
            const points = [];
            for (let row = first; row <= last; row++) {
                const x = col * cell, y = row * cell;
                // Mythos turns the hood in profile. The idle template finds
                // the torso, but the central columns still exclude the staff.
                const profileRun = entry.id === 'agent.claude.mythos' && name === 'run' && direction === 'e';
                const apex = image === actions && templates?.[col] && !profileRun
                    ? scan._matchHead(image.data, image.width, x, y, cell, templates[col])
                    : scan._cellHeadApex(image.data, image.width, x, y, cell, scanColumns);
                const point = apex.found ? [Math.round(apex.centroidX - x), apex.topY - y] : null;
                if (entry.id === 'agent.codex.gpt56luna.b' && name === 'walk' && direction === 'ne') {
                    // The glow ring blinks on rows 1, 2, 4 and 5. Follow the two outlined ears.
                    points.push([row < 3 ? 42 : 41, 19]);
                } else if (name === 'walk' || (image === actions && !templates)) {
                    points.push(checkHeadApex(base, image, cell, col, row, headApex.idle[direction][0], point, name));
                } else points.push(point);
            }
            headApex[name][direction] = points;
        }
    }
    const waitGrip = waitGripFor(entry, base, actions, cell);
    const held = waitGrip ? { headApex, waitGrip } : { headApex };
    const wristR = existing?.wristR;
    return wristR ? { ...held, wristR } : held;
}

function authorChannels(albedo, profile, codes) {
    const material = blankLike(albedo);
    const emissive = blankLike(albedo);
    const occluder = blankLike(albedo);
    const selected = new Set(profile.emissiveColors.map(normalizeHex));
    const materialIndex = materialClassId(profile.material);
    const materialColors = new Map(Object.entries(profile.materialColors || {}).flatMap(
        ([name, colors]) => colors.map(color => [normalizeHex(color), materialClassId(name)])
    ));
    for (let index = 0; index < albedo.data.length; index += 4) {
        const alpha = albedo.data[index + 3];
        if (alpha === 0) continue;
        const rgb = rgbKey(albedo.data[index], albedo.data[index + 1], albedo.data[index + 2]);
        material.data[index] = materialColors.get(rgb) ?? materialIndex;
        if (codes && alpha >= 16) material.data[index + 1] = codes.get(albedo.data.readUIntBE(index, 3));
        material.data[index + 3] = alpha;

        if (profile.occluder === 'alpha-silhouette') {
            occluder.data[index + 1] = alpha;
            occluder.data[index + 3] = alpha;
        }

        if (selected.has(rgb)) {
            emissive.data[index] = albedo.data[index];
            emissive.data[index + 1] = albedo.data[index + 1];
            emissive.data[index + 2] = albedo.data[index + 2];
            emissive.data[index + 3] = Math.min(alpha, Math.round(alpha * profile.emissiveContribution));
        }
    }
    const channels = { material, emissive, occluder };
    return profile.channels ? Object.fromEntries(profile.channels.map(name => [name, channels[name]])) : channels;
}

function blankLike(source) {
    return new PNG({ width: source.width, height: source.height, colorType: 6 });
}

function normalizeHex(value) {
    const hex = String(value).replace(/^#/, '').toLowerCase();
    if (!/^[0-9a-f]{6}$/.test(hex)) throw new Error(`invalid authored RGB ${value}`);
    return rgbKey(...hexToRgb(hex));
}

function countContributingPixels(png) {
    let count = 0;
    for (let index = 3; index < png.data.length; index += 4) {
        if (png.data[index] > 0) count++;
    }
    return count;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
