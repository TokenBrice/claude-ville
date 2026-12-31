// Both resident renderers and Canvas use these same shoulder and head stamps.
// The mirrored half-wings cover the interval before the authored pair decodes.
import { ART_RAMPS } from '../../config/artPalette.js';
import { fnv1aHash } from '../../domain/utils/ColorMath.js';
import { effortHeadDelta, effortHeadOffsetX } from './ProviderEffortRegalia.js';

export const COS_WINGS_ID_PREFIX = 'cos-wings:';
export const COS_CROWN_ID_PREFIX = 'cos-crown:';
export const COS_UPDRAFT_ID_PREFIX = 'cos-updraft:';
export const GLOBAL_COS_LEVITATION_BASE_PX = 7;
export const COS_CROWN_GAP = 2;
export const COS_WINGS_OVERLAY_IDS = Object.freeze({
    project: 'overlay.cos.neon.wings.project',
    global: 'overlay.cos.neon.wings.global',
});

const HOVER_PERIOD_MS = 2600;
const UPDRAFT_STEP_MS = 520;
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

export function cosGlobalLevitationLift(agentId, motionTimeMs = 0, animated = true) {
    // The regalia offset is signed in screen coordinates. Lift is a height.
    return GLOBAL_COS_LEVITATION_BASE_PX - cosRegaliaHoverLift(agentId, motionTimeMs, animated);
}

export function cosUpdraftFrame(agentId, motionTimeMs = 0, animated = true) {
    if (!(animated > 0) || !Number.isFinite(motionTimeMs)) return 0;
    const step = Math.floor((motionTimeMs + fnv1aHash(agentId)) / UPDRAFT_STEP_MS);
    return ((step % 3) + 3) % 3;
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
    V: '#fff8e6', A: '#ffb347', H: '#ffcf7a',
    S: '#9eb8cc', K: '#d0e8f8', Q: '#eef8ff',
    D: '#208ab8', C: '#54deff', I: '#a6f4ff', W: '#f2feff',
};
// The ink, silver mounts and shadowed gold stay dark on the sidecar.
const EMISSION = { D: 0.20, B: 0.22, G: 0.30, C: 0.34, I: 0.40, W: 0.52, V: 0.46, A: 0.26, H: 0.36 };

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

// The inner arcs frame the head and stop above the hollow torso.
const GLOBAL_WING = [
    '.....O................................',
    '....OVO...............................',
    '....OBVO..............................',
    '....OBVGO.......O.....................',
    '....OBVVO......OBO....................',
    '....OMVVGO.....OGO....................',
    '....OMGVVGO...OGVGO...................',
    '....OMBVVVGO...OGO.......O............',
    '....OMBVVVGO...OBO......OBO...........',
    '.....OBGVVVGO...O.......OGBO..........',
    '.....OMBVVVVGO...........OVGO.........',
    '.O...OMBGVVVGO...........OBVGO........',
    'OVO..OMBGVVVVGO.O.........OGVBO.......',
    'OBVO..OMBGVVVVGOBO........OMVGO..OOOOO',
    'OMVVO.OMBGVVVVGOMVOOO......OGVBOOBBBBB',
    'OMVVVOOMBBGVVVVOLBVOBOO....OMVGBBVVVLL',
    '.OBVVVGOMGGVVVVOLMGVOGBOO..OLGVGVLLLLL',
    '.OBVVVGGOBGGVVVOLMGVVOGVBO.OBBVGLLGGGG',
    '.OMGVVVGGOGGVVVVOMBGVOOGVGOOBBGLGGOOOO',
    '.OMBVVVVGGOMMVVVOLMGGVOLGVGBVLLGOO....',
    '..OBGVVVVGGOMMVVOLMBGVVOMGVVGLGO......',
    '..OMBGVVVVGGOOMVOLMBGGVOOLMGGGO.......',
    '..OMBBVVVVVVOBOGMOLMBGVVOBVLBGO.......',
    '.O.OMBGVVVVVOMVOMOLMBGBBOBVLGO........',
    'OVOOMMBGVVVVOLGVOOLMMGGBOBVLGO........',
    '.OVGOOBGGVVVOLBGVOOOOOGBOBLLGO........',
    '.OVVGGOBGGMVOLMGGVOBGGVVVVGGGO........',
    '.OBVVVGOOGMMVOMBGVVOOOBBBVVGGO........',
    '.OMGVVVGGOOMMOLMBGVBOMOOBVLLGO........',
    '..OBVVVVVGGOOOLMMBGBBOMGOBVLGO........',
    '..OMBVVVVVVGGOOLMMBGBBOBOBVLGO........',
    '...OBGVVVVVVOBVOOOOBGBBOOBVLLGO.......',
    '...OMBGVVVVVVOGGVVVOOOBOGOBVLGO.......',
    '....OMBGGVVVOOMBGGVVBBOOOOBVLLGO......',
    '.....OMBOOOOMMOMBGGGGBBBOOOBVLLGO.....',
    '.....OOOMMMMBBOLMMBBGOOOLOOOBVLLGO....',
    '...OOMMBBBBBBGMOLMMOOLLMOBOOBBVLO.....',
    '..OVVGGGVVVVVVVVOOOLLMMOLBOOOOBVO.....',
    '...OGVVVVVVVVVVVOLLMMBGOMBBOO.OO......',
    '....OOGVVVVVVVVOLMMBBGOLMGBOO.........',
    '......OOGGGGGGOBGGGGGVOLMGBOO.........',
    '........OOOOOOMOOVVVVOLMBGBOGO........',
    '...........OMMBGMOOOOOLMBGVOGO........',
    '.........OOMMGBGVVOLLOMBGVVOGO........',
    '........OMMBBGVVVVOLMOMGVVOVGO........',
    '......OOMBBGVVVVVOMGOLBVOOVVGO........',
    '.....OMBBGVVVVVVOMBGOBOOGVVVGO........',
    '....OMBGVVVVVVVVOMBGVOMGGVVVGO........',
    '...OVVVVVVVVVGGOMBGVVOMBVVVVO.........',
    '....OOOOOGGGOOOMBGVVVOMGVVVGO.........',
    '.........OOO..OBGVVVOMBGVVVO..........',
    '....O........OMGVVVVOMBVVVGO..........',
    '...OBO......OMGVVVVGOMGVVGO...........',
    '...OGO......OGVVGGOOOBVVGO............',
    '..OGVGO....OVGOOOO..OGVGO.............',
    '...OGO......OO.....OMVGO..............',
    '...OBO.............OVOO...............',
    '....O...............O.................',
];

const CROWN = [
    '........O........',
    '.......OGO.......',
    '..O...OGVGO...O..',
    '.OGO..OBHBO..OGO.',
    'OGVGOOGAVAGOOGVGO',
    'OBHAMLGHVHGLMAHBO',
    '.OMABOLBABLOBAMO.',
    '.OLMBGGLMLGGBMLO.',
    '..OGGGGVVVGGGGO..',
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

export function cosUpdraftStamp(frameIndex = 0) {
    const frame = frameIndex === 1 || frameIndex === 2 ? frameIndex : 0;
    const key = `${COS_UPDRAFT_ID_PREFIX}${frame}`;
    if (stampCache.has(key)) return stampCache.get(key);
    if (typeof document === 'undefined') return null;

    // Each mirrored pair has a fixed foot on the dais. The bright tips
    // and the small diamonds between the shafts climb two texels per step.
    const rows = Array.from({ length: 20 }, () => Array(14).fill('.'));
    const rise = frame * 2;
    for (let y = 6 - rise; y < rows.length; y++) {
        rows[y][1] = 'VGGGBB'[(y + rise) % 6];
        if (y >= 12 - rise) rows[y][7] = 'VGGBBG'[(y + rise) % 6];
    }
    rows[19][1] = rows[19][7] = 'V';
    rows[5 - rise][4] = 'G';
    rows[12 - rise][4] = 'V';
    rows[13 - rise][4] = 'B';
    rows[16 - rise][11] = rows[18 - rise][11] = 'G';
    rows[17 - rise][10] = rows[17 - rise][12] = 'B';
    rows[17 - rise][11] = 'V';

    const canvas = paintStamp(rows, true);
    canvas.__cvUpdraftKey = key;
    canvas.__anchorX = canvas.width >> 1;
    canvas.__anchorY = canvas.height - 1;
    stampCache.set(key, canvas);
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
