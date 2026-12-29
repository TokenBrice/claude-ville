import { normalizeBuildingType } from '../../config/buildings.js';
import { BUILDING_ACCENTS, BUILDING_ACCENTS_RGB } from '../../config/theme.js';
import { buildingClassForAgent } from '../shared/AgentPresentation.js';
import { normalizeStatus } from '../shared/Formatters.js';

// W4.4 (§4.9) — nine static cached 44x40 district backdrops for portraits in situ.
export const DISTRICT_BACKDROP_KEYS = Object.freeze([
    'command',
    'taskboard',
    'archive',
    'mine',
    'forge',
    'harbor',
    'watchtower',
    'tavern',
    'portal',
]);
export const DISTRICT_BACKDROP_SIZE = Object.freeze({ width: 44, height: 40 });
const DISTRICT_BACKDROP_SET = new Set(DISTRICT_BACKDROP_KEYS);
const _districtBackdropCache = new Map();

export function districtKeyForAgent(agent) {
    if (!agent) return null;
    const fromTools = normalizeBuildingType(buildingClassForAgent(agent));
    if (fromTools && DISTRICT_BACKDROP_SET.has(fromTools)) return fromTools;
    for (const candidate of [agent.targetBuildingType, agent.lastKnownBuildingType, agent.buildingType, agent.building]) {
        const normalized = normalizeBuildingType(candidate);
        if (normalized && DISTRICT_BACKDROP_SET.has(normalized)) return normalized;
    }
    const status = normalizeStatus(agent.status);
    if (status === 'idle' || status === 'completed') return 'tavern';
    return null;
}

function paintDistrictBackdrop(ctx, key) {
    const w = DISTRICT_BACKDROP_SIZE.width;
    const h = DISTRICT_BACKDROP_SIZE.height;
    const rgb = BUILDING_ACCENTS_RGB[key] || '139, 139, 158';
    const accent = BUILDING_ACCENTS[key] || '#8b8b9e';
    const tint = (alpha) => `rgba(${rgb}, ${alpha})`;

    // Warm dark-keep base + stepped horizon band so the villager face pops cleanly.
    ctx.fillStyle = '#0e0a08';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = tint(0.14);
    ctx.fillRect(0, 0, w, 16);
    ctx.fillStyle = tint(0.08);
    ctx.fillRect(0, 16, w, 14);
    ctx.fillStyle = '#140f0c';
    ctx.fillRect(0, 30, w, 10);

    // Subtle masonry / timber architectural crop specific to each of the 9 districts.
    ctx.fillStyle = tint(0.24);
    switch (key) {
        case 'command':
            // Battlements + domed hall lintel
            for (let x = 2; x < w - 2; x += 6) ctx.fillRect(x, 3, 4, 4);
            ctx.fillRect(4, 7, w - 8, 2);
            ctx.fillStyle = tint(0.18);
            ctx.fillRect(10, 9, 4, 21);
            ctx.fillRect(w - 14, 9, 4, 21);
            break;
        case 'taskboard':
            // Timber eave + slate board frame + twin eave lantern pips
            ctx.fillRect(3, 5, w - 6, 3);
            ctx.fillRect(6, 8, 2, 22);
            ctx.fillRect(w - 8, 8, 2, 22);
            ctx.fillStyle = accent;
            ctx.fillRect(5, 9, 2, 2);
            ctx.fillRect(w - 7, 9, 2, 2);
            break;
        case 'archive':
            // Three tall Gothic lancet arches
            for (const lx of [6, 19, 32]) {
                ctx.fillRect(lx + 1, 5, 4, 2);
                ctx.fillRect(lx, 7, 6, 18);
                ctx.fillStyle = '#0e0a08';
                ctx.fillRect(lx + 1, 8, 4, 15);
                ctx.fillStyle = tint(0.24);
            }
            break;
        case 'mine':
            // Heavy timber tunnel props + stone lintel + faint ore glints
            ctx.fillRect(4, 6, w - 8, 4);
            ctx.fillRect(5, 10, 4, 22);
            ctx.fillRect(w - 9, 10, 4, 22);
            ctx.fillStyle = accent;
            ctx.fillRect(11, 14, 2, 2);
            ctx.fillRect(w - 14, 19, 2, 2);
            break;
        case 'forge':
            // Brick arch + low ember hearth glow
            ctx.fillRect(6, 6, w - 12, 3);
            ctx.fillRect(4, 9, 4, 21);
            ctx.fillRect(w - 8, 9, 4, 21);
            ctx.fillStyle = tint(0.32);
            ctx.fillRect(10, 26, w - 20, 6);
            ctx.fillStyle = accent;
            ctx.fillRect(14, 29, w - 28, 2);
            break;
        case 'harbor':
            // Quay timber pilings + stepped sea ripples
            ctx.fillRect(0, 24, w, 3);
            ctx.fillRect(6, 14, 3, 18);
            ctx.fillRect(w - 9, 14, 3, 18);
            ctx.fillStyle = tint(0.28);
            ctx.fillRect(4, 31, 12, 1);
            ctx.fillRect(24, 34, 14, 1);
            break;
        case 'watchtower':
            // Lighthouse masonry courses + narrow coastal slits + beacon band
            ctx.fillRect(12, 4, w - 24, 3);
            ctx.fillStyle = accent;
            ctx.fillRect(15, 7, w - 30, 3);
            ctx.fillStyle = tint(0.22);
            ctx.fillRect(11, 10, w - 22, 20);
            ctx.fillStyle = '#0e0a08';
            ctx.fillRect(20, 14, 4, 8);
            break;
        case 'tavern':
            // Half-timber crossbeams + warm leaded window pane
            ctx.fillRect(2, 6, w - 4, 3);
            ctx.fillRect(4, 9, 3, 21);
            ctx.fillRect(w - 7, 9, 3, 21);
            ctx.fillStyle = tint(0.28);
            ctx.fillRect(12, 12, 8, 10);
            ctx.fillRect(w - 20, 12, 8, 10);
            break;
        case 'portal':
            // Carved stone arch + perimeter rune pips
            ctx.fillRect(8, 5, w - 16, 3);
            ctx.fillRect(6, 8, 3, 22);
            ctx.fillRect(w - 9, 8, 3, 22);
            ctx.fillStyle = accent;
            for (const [rx, ry] of [[10, 10], [w - 12, 10], [8, 18], [w - 10, 18]]) {
                ctx.fillRect(rx, ry, 2, 2);
            }
            break;
        default:
            break;
    }

    // Crisp 1 px inner dark seam
    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.fillRect(0, 0, w, 1);
    ctx.fillRect(0, h - 1, w, 1);
}

/**
 * Return the static cached 44x40 district backdrop for `building` (zero
 * per-frame allocation; at most 9 entries cached for the lifetime of the tab).
 */
export function getDistrictBackdrop(building) {
    const key = normalizeBuildingType(building);
    if (!key || !DISTRICT_BACKDROP_SET.has(key)) return null;
    if (_districtBackdropCache.has(key)) return _districtBackdropCache.get(key);
    let canvas = null;
    let dataUrl = '';
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        canvas = document.createElement('canvas');
        canvas.width = DISTRICT_BACKDROP_SIZE.width;
        canvas.height = DISTRICT_BACKDROP_SIZE.height;
        const ctx = canvas.getContext?.('2d');
        if (ctx) {
            ctx.imageSmoothingEnabled = false;
            paintDistrictBackdrop(ctx, key);
            if (typeof canvas.toDataURL === 'function') {
                try { dataUrl = canvas.toDataURL('image/png') || ''; } catch { dataUrl = ''; }
            }
        }
    }
    const entry = Object.freeze({
        building: key,
        width: DISTRICT_BACKDROP_SIZE.width,
        height: DISTRICT_BACKDROP_SIZE.height,
        accent: BUILDING_ACCENTS[key],
        canvas,
        dataUrl,
    });
    _districtBackdropCache.set(key, entry);
    return entry;
}
