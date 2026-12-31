// Both resident renderers and Canvas use these same shoulder and head stamps.
// The mirrored half-wings cover the interval before the authored pair decodes.
import { ART_RAMPS } from '../../config/artPalette.js';
import { fnv1aHash } from '../../domain/utils/ColorMath.js';
import { effortHeadDelta, effortHeadOffsetX } from './ProviderEffortRegalia.js';

export const COS_WINGS_ID_PREFIX = 'cos-wings:';
export const COS_CROWN_ID_PREFIX = 'cos-crown:';
export const COS_CROWN_GAP = 2;
export const COS_WINGS_OVERLAY_IDS = Object.freeze({
    project: 'overlay.cos.neon.wings.project',
    global: 'overlay.cos.neon.wings.global',
});

const HOVER_PERIOD_MS = 2600;
const stampCache = new Map();

export function normalizeChiefOfStaffScope(value) {
    if (typeof value !== 'string') return null;
    if (value === 'project' || value === 'global') return value;
    const scope = value.trim().toLowerCase();
    return scope === 'project' || scope === 'global' ? scope : null;
}

export function cosWingsOverlayId(scope) {
    return COS_WINGS_OVERLAY_IDS[normalizeChiefOfStaffScope(scope)] || null;
}

export function cosEmissiveGateFloor(scope) {
    const tier = normalizeChiefOfStaffScope(scope);
    return tier === 'global' ? 1 : tier === 'project' ? 0.86 : 0;
}

export function cosRegaliaHoverLift(agentId, motionTimeMs = 0, animated = true) {
    if (!(animated > 0) || !Number.isFinite(motionTimeMs)) return 0;
    const phase = ((motionTimeMs + fnv1aHash(agentId)) % HOVER_PERIOD_MS) / HOVER_PERIOD_MS;
    return Math.sin(phase * Math.PI * 2) > 0.35 ? -1 : 0;
}

// Follow the change from the idle apex of this facing. A missing strip
// anchor leaves the wings at their calibrated rest position.
export function cosWingsOrigin(dx, dy, cellSize, spriteId, width, height, scope, poseGroup, direction, poseFrame = 0) {
    const shoulderY = normalizeChiefOfStaffScope(scope) === 'global' ? 31 : 33;
    const leanX = effortHeadOffsetX(spriteId, poseGroup, direction, poseFrame, cellSize);
    const leanY = effortHeadDelta(spriteId, poseGroup, direction, poseFrame, 1);
    return {
        x: Math.round(dx + cellSize / 2) + leanX - (width >> 1),
        baseY: Math.round(dy + (shoulderY + leanY) * cellSize / 92) - (height >> 1),
    };
}

const [L, M, B, G] = ART_RAMPS.trimGold;
const COLORS = {
    O: '#060402', L, M, B, G,
    S: '#9eb8cc', K: '#d0e8f8', Q: '#eef8ff',
    D: '#208ab8', C: '#54deff', I: '#a6f4ff', W: '#f2feff',
};
// The ink, silver mounts and shadowed gold stay dark on the sidecar.
const EMISSION = { D: 0.20, B: 0.22, G: 0.30, C: 0.34, I: 0.40, W: 0.52 };

const PROJECT_WING = [
    '....O.........................',
    '...OWO........................',
    '...OCWOO......................',
    '....OCWWO.....................',
    '....ODCWWO....................',
    '.....OCWWWO...................',
    '.....ODCWWWO..................',
    '......ODCIWWO.................',
    '.O....ODDCIWWO................',
    'OWOOO..ODCCWWIO...............',
    '.OCWWOOODDCIIIIO..............',
    '..OCWWWOODDCCIIO..............',
    '...OCWWWWOODCCIOO.............',
    '...ODCCIWWWOCCCOQO............',
    '....ODCCIWWIOCCOQQO...........',
    '.....ODDCIIIIOCOKQQO..........',
    '......ODDCCCIIOOSKQQO.........',
    '.OOOOOOODDCCCIIOSSKQQO........',
    'OWWWWWWWWOODCCCIOSSKQQO.......',
    '.OCCCWIWWWIIOOCCOOSSKQO.......',
    '..OOCCCCIIIIIIIOOKOSSKO.......',
    '....OODDCCCCCIIIOQKOOOO.......',
    '......ODDDDCCCCCOQKO..........',
    '.......OOODDOOOOOQKO..........',
    '.......OOWWIIIIIOSQKO.........',
    '.....OOWWWWIICCCCOQKO.........',
    '...OOWWWIIICCCCCCOSQKO........',
    '..OWCCCCCCCDDDDOIIOSQKOO......',
    '...OOOOODDDDOOOIICOOSKQQOO....',
    '........OOOOOIICCOICOOSKKO....',
    '..........OWWICCCOICCOOOO.....',
    '..........OWIICDOICCOOCCO.....',
    '.........OWICCDOICCDOICCO.....',
    '........OWWCDDOOICCOOICCO.....',
    '.......OWCCDOOOWICDOOCCDO.....',
    '......OWCOOO..OWCCOOIICO......',
    '.......OO....OWICDOOWICO......',
    '.............OWCDO.OICDO......',
    '.............OWCO..OICO.......',
    '.............OCO...OWCO.......',
    '............OWO...OWCO........',
    '.............O....OWO.........',
    '..................OWO.........',
    '...................O..........',
];

const GLOBAL_WING = [
    '......O...........................',
    '.....OMOO.........................',
    '.....OMGGO........................',
    '......OMGGO.......................',
    '......OMCWGOO.....................',
    '......OMCWWGGO....................',
    '.......OMCWWGGO...................',
    '.......OMDCIWGGO..................',
    '.......OMDCIWWWBO.................',
    '..OO....OMDCIWWWBO................',
    '.OMGOO..OMDDCIWWBBO...............',
    '.OMMGGOOOMDDCCIWIMO...............',
    '..OMCWGGOOMDDCIIIMGO..............',
    '...OMCWWGGGODDCCIMWGO.............',
    '...OMCCWWWWBBODCCMCWOO............',
    '....OMDCIWWWBBOCCMCIOGO...........',
    '....OMMDCIWWWBBOCOMCOGGO..........',
    '.....OMDDCIWIIBBOOMCOBWGO.........',
    '......OMDDCIIIIBBOMDOBWWGO........',
    '.OOOOOOMMDDCCCMGOOOMOMIWCGO.......',
    'OMGGGGGOOOOOCCOMGGGOOMCIWGO.......',
    '.OMCWWWGGGBBOOOMCIWBOLBCICBO......',
    '..OMCCWIWWWWBBOOMCIIOLMBBGBO......',
    '...OMDCCIIWWIIBOMDCCOGOOLMBO......',
    '....OMMDCCIIIIOOOOOCOGBO.OOO......',
    '.....OMMDDCCCMGGGGBOOGBO..........',
    '......OMMDDOOOMCIWWBOMGBO.........',
    '.......OOOGBBBOMCCICIOGBO.........',
    '.....OOGGGWWWIIOMDCCCOMGBBO.......',
    '...OOGGGWWWWWIIIOOOOOOOMGGBO......',
    '..OMMWWWWIIIIICCOBBBBBBOMBGBBO....',
    '...OOMMMCCCCCOOGGIICCCOOOLMBGGO...',
    '.....OOMMMDDOBMMCCCCCOBBLOOLMMO...',
    '.......OOOMOGWWOMMMOBBICLOBOOO....',
    '..........OGWWWIIOOBBICCLOCCLO....',
    '.........OGWWICCCDOGWICLOICCLO....',
    '........OGWWCCCDDOOGICMMBICDLO....',
    '.......OGWCCDDDDOBGWMMMOBCCLO.....',
    '......OMMMMMMMMMOBMMOOOBICCLO.....',
    '.......OOOOOOOOOGWICCDBBCCDLO.....',
    '...............OGWCCDOBWICMO......',
    '...............OGWCMMOBWCDMO......',
    '..............OGWCMMOOGICDMO......',
    '..............OGMMOO.OGICMO.......',
    '.............OGMMO..OGWCMO........',
    '.............OMOO...OGWMO.........',
    '..............O.....OGMMO.........',
    '....................OGMO..........',
    '....................OMO...........',
    '.....................O............',
];

const CROWN = [
    '........O........',
    '.......OGO.......',
    '..O...OGCGO...O..',
    '.OGO..OCWCO..OGO.',
    'OGWGOOGIWIGOOGWGO',
    'OBICBGDCWCDGBCIBO',
    '.OMDBOGDCDGOBDMO.',
    '.OLMBBBGDGBBBMLO.',
    '..OGGGGGGGGGGGO..',
    '..OLMMBBBBBMMLO..',
    '...OOOOOOOOOOO...',
];

function paintStamp(rows, mirror = false) {
    const canvas = document.createElement('canvas');
    const emission = document.createElement('canvas');
    canvas.width = emission.width = rows[0].length * (mirror ? 2 : 1);
    canvas.height = emission.height = rows.length;
    const ctx = canvas.getContext('2d');
    const glow = emission.getContext('2d');
    for (let y = 0; y < rows.length; y++) {
        for (let x = 0; x < canvas.width; x++) {
            const code = rows[y][mirror ? Math.min(x, canvas.width - 1 - x) : x];
            if (code === '.') continue;
            ctx.fillStyle = COLORS[code];
            ctx.fillRect(x, y, 1, 1);
            if (!EMISSION[code]) continue;
            glow.globalAlpha = Math.min(EMISSION[code], rows === PROJECT_WING ? 0.44 : 0.52);
            glow.fillStyle = COLORS[code];
            glow.fillRect(x, y, 1, 1);
        }
    }
    canvas.__cvEmissive = emission;
    return canvas;
}

export function cosCrownStamp(scope) {
    if (normalizeChiefOfStaffScope(scope) !== 'global') return null;
    const key = `${COS_CROWN_ID_PREFIX}global:1`;
    if (stampCache.has(key)) return stampCache.get(key);
    if (typeof document === 'undefined') return null;
    const canvas = paintStamp(CROWN);
    canvas.__cvPrismKey = key;
    stampCache.set(key, canvas);
    return canvas;
}

export function cosWingsStamp(scope, assets = null) {
    const tier = normalizeChiefOfStaffScope(scope);
    if (!tier) return null;
    const overlayId = cosWingsOverlayId(tier);
    const asset = assets?.get?.(overlayId);
    const fromAsset = asset?.width > 0 && asset?.height > 0 && assets.has?.(overlayId) !== false;
    const key = `${COS_WINGS_ID_PREFIX}${tier}:${fromAsset ? 'asset' : 'fallback'}`;
    let source = asset;
    let emissive;
    if (fromAsset) {
        emissive = assets?.getSidecar?.(overlayId, 'emissive')
            || assets?.getMaterialSidecar?.(overlayId, 'emissive') || null;
    } else {
        if (stampCache.has(key)) return stampCache.get(key);
        if (typeof document === 'undefined') return null;
        source = paintStamp(tier === 'global' ? GLOBAL_WING : PROJECT_WING, true);
        emissive = source.__cvEmissive;
    }
    const stamp = {
        scope: tier, overlayId, source, emissive, width: source.width, height: source.height,
        key: `${key}:${fromAsset ? assets.assetVersion || 1 : 1}`,
        materialName: 'glass-rune', fromAsset,
    };
    if (!fromAsset) stampCache.set(key, stamp);
    return stamp;
}

export function clearChiefOfStaffRegaliaCache() {
    stampCache.clear();
}
