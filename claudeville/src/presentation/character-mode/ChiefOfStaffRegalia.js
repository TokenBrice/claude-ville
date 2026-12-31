// Both resident renderers and Canvas use these same shoulder and head stamps.
// The mirrored half-wings cover the interval before the authored pair decodes.
import { fnv1aHash } from '../../domain/utils/ColorMath.js';
import { effortHeadDelta, effortHeadOffsetX } from './ProviderEffortRegalia.js';

export const COS_WINGS_ID_PREFIX = 'cos-wings:';
export const COS_UPDRAFT_ID_PREFIX = 'cos-updraft:';
export const GLOBAL_COS_LEVITATION_BASE_PX = 7;
export const COS_WINGS_OVERLAY_IDS = Object.freeze({
    project: 'overlay.cos.neon.wings.project',
    global: 'overlay.cos.neon.wings.global',
    pharos: 'overlay.cos.neon.wings.pharos',
    hobotnica: 'overlay.cos.neon.wings.hobotnica',
    claudeville: 'overlay.cos.neon.wings.claudeville',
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

function wingStyle(scope, repoKey) {
    if (scope !== 'project') return scope;
    if (repoKey === 'pharos-watch') return 'pharos';
    if (repoKey === 'hobotnica') return 'hobotnica';
    if (repoKey === 'claude-ville') return 'claudeville';
    return 'project';
}

export function cosWingsOverlayId(scope, repoKey = null) {
    return COS_WINGS_OVERLAY_IDS[wingStyle(normalizeChiefOfStaffScope(scope), repoKey)] || null;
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
export function cosWingsOrigin(dx, dy, cellSize, spriteId, width, height, scope, poseGroup, direction, poseFrame = 0, repoKey = null) {
    // The taller project stamps share the original Prism-Wing top edge.
    const style = wingStyle(normalizeChiefOfStaffScope(scope), repoKey);
    const shoulderY = style === 'global' ? 31 : style === 'project' ? 33 : 35;
    const leanX = effortHeadOffsetX(spriteId, poseGroup, direction, poseFrame, cellSize);
    const leanY = effortHeadDelta(spriteId, poseGroup, direction, poseFrame, 1);
    return {
        x: Math.round(dx + cellSize / 2) + leanX - (width >> 1),
        baseY: Math.round(dy + (shoulderY + leanY) * cellSize / 92) - (height >> 1),
    };
}

const COLORS = {
    O: '#060402', u: '#4a2c14', L: '#754920', M: '#9e682c', B: '#c88c3e', G: '#e8b34e',
    H: '#fae174', F: '#ffefb8', V: '#fff8e6',
    S: '#9eb8cc', K: '#d0e8f8', Q: '#eef8ff',
    D: '#1e88b8', C: '#54deff', I: '#bdf6ff', W: '#f2feff',
    e: '#1f8a5c', E: '#52e09b', a: '#d47c24', A: '#ffbe42', p: '#7a44b8', P: '#c07eff',
    n: '#1a3456', v: '#452573',
};
// The ink, silver mounts and shadowed gold stay dark on the sidecar.
const EMISSION = {
    M: 0.14, B: 0.24, G: 0.34, H: 0.44, F: 0.48, V: 0.52,
    D: 0.34, C: 0.48, I: 0.52, W: 0.52,
    e: 0.34, E: 0.48, a: 0.38, A: 0.48, p: 0.36, P: 0.48,
};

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

// Celestial Golden Libra Scales + Sunburst Arch & Seraphic Wing-Plumes (84x64).
const GLOBAL_WING = [
    '..........................................',
    '..........................................',
    '..........................................',
    '.........................................O',
    '........................................OG',
    '........................................OG',
    '........................................OH',
    '....................................O...OF',
    '..............................O....OBO.OOF',
    '.............................OBO...OGOOBBF',
    '.............................OGBO..OBHHHGH',
    '.............................OLGGOOGHGBMMG',
    '.......OO.....................OMGFGGBMOOOB',
    '......OBFO.....................OMGHMOO..OM',
    '.......OVGO....................OGGBBO...OB',
    '.......OVVO...................OMGMOO....OG',
    '.......OFVFO.................OOGBO......OG',
    '.......OFVVFO...............OGGGMOOOOO.OGG',
    '.......OGFVVGO...............OBGOBGHHGOBGG',
    '........OHFVVGO.......O.O....OMBGHGGGGGBBH',
    '....O...OBFFVVGO.....OBOHOOOOBGHBBMMMBBMBB',
    '...OBO...OGFFVVGO..OOMGOGOMBGGBMLOOOOOOLMB',
    '...OFFOO.OMHFFVVFOOMOMBOHOGBMMBBO......OuM',
    '...OGVVBOOOBHFFVVFBG..OG.GO..OBGO.......OM',
    '...OBFVVFBOOBHFFVVBGG.OHGHO..OMBO.......OM',
    '....OGVVVVFBOGHFFFFBHOG.O.GO..OLO.......OM',
    '.....OGFFVVVFGGHHBFGGOH.G.HO...O..........',
    '.....OLGFFVVVVFGHGFGBOG.O.GO..............',
    '......OOBHFFVVVVGGHFOH..G..HO.............',
    '........OBFFFFVVVHGHOG..O..GO.............',
    '......OO.OBHFHHFHHGOH...G...HO............',
    '....OOGBOOOLGHHHGHHOG...O...GO............',
    '...OMFVVVFFGOGGGGBOH....G....HO...........',
    '....OMFVVVVVVVFGGGOGOOOOOOOOOGO...........',
    '.....OLGHFFFFFFFFGOHOIOEOAOPOHO...........',
    '......OOMBHHHHHHHGOGCCDEeAaPpGO...........',
    '........OOOMGGHGGGOHVHHVVHHHGHO...........',
    '...........OOOOGGGOOBGHHHGGBMOOO..........',
    '.........OOOOGFVVFMMOMBGGBMLOBGMO.........',
    '........OFFFVVVFFFGLMOOOBOOOLMGGBOOO......',
    '........OBFVFFFHHHGBMMGOOOLMMMMBGGBMO.....',
    '.........OBBGGGOOOOFHGBBLMBGBMMMMMBBMO....',
    '..........OOOOO.OFVVFHGGHBGBMGBMMMMMMLO...',
    '..............OOFVFFHGFFHGBGBBMBMMLMMMO...',
    '.............OGFFFHGBFFHGHHBGBBMMMMMMMO...',
    '..............OGGGBOFFHGGFBGHBGMMMLMMMO...',
    '...............OOOOOGGMOHBOGOBMOOOMMMLO...',
    '....................OOOOOO.O.OOOLMMMMLO...',
    '....................OOOGGBOOOOOBBMLMMO....',
    '...................OBGHGHHGGGGGBMMMMLO....',
    '..................OGHBMMMBBBBBMMMMMMO.....',
    '................OOGGMMMMMMMMMMMMMMMMO.....',
    '...............OMBMMBBBMBMGBBBMMBMOO......',
    '..............OOGBGBBMMGBMGMBMBMGMO.......',
    '.............OGVVHGBHMGGBBBGMBGMBO........',
    '...........OOFVVFGBHHMGBGBGHBGGOO.........',
    '..........OFVVVHGBFFGGBFHBFHOGO...........',
    '.........OFVVFGOOFVFGHHFGOVGOO............',
    '........OFFFGMOOFVFGGGVFOBFO..............',
    '.........OOOOOOGVVGOOFGMOOO...............',
    '.............OGVFBO..OOO..................',
    '.............OBOOO........................',
    '..............O...........................',
    '..........................................',
];

// Brass helm, amber lantern and signal rays.
const PHAROS_WING = [
    '......................O......O',
    '.....................OHO....OF',
    '......................OHO..OAH',
    '..................OO...O..OABH',
    '.................OAAOOO..OGFFF',
    '........OO........OOAAAOOHBGGG',
    '.......OFHO.........OOOOHHMAVV',
    '......OFHHGO.......OOHHHGGLAFV',
    '......OHGGBMO.....OHHHGGnnMAFF',
    '.......OGBMGHO...OHHGBnnBHGGHH',
    '........OMOHGBO.OHGGGVMBLLLBBB',
    '.........OHGBMLOHGGnBLLLLOOOOO',
    '..........OBMHGHGGnBBLLOO.....',
    '.....O.....OOOHGGnBLLOO.......',
    '....OAO.....OHHGnBLLO.........',
    '...OAVAO....OHGnBBLO..........',
    '....OAO....OHGnnBLGLO.........',
    '.....O.....OHBnBLOHGLO........',
    '..........OHGVMBLOOHGLO.......',
    '..........OHGLBLO..OHGLO......',
    '..........OHGnBLO...OHGLO.....',
    '.........OHGnBBLO....OHGLO....',
    '..OOOO...OHGnBLO......OHGLO...',
    '.OHGGMOOOHHGnBLOOOOOOOOOHGO...',
    'OHFHHGBBGGHGBBLHHHHHHHHHHO....',
    'OGBMMMGGBBGGVMLBBBBBBBBBBO....',
    '.OLLLOOOLLHGLBLLLLLLLLLLLO....',
    '..OOO...OOHGnBLOOOOOOOOOBGO...',
    '.........OHGnBLO......OBGHO...',
    '.........OHGnBBLO....OBGHO....',
    '..........OHGnBLO...OBGHO.....',
    '..........OHGBBLO..OBGHO......',
    '..........OHGVMBLOOBGHO.......',
    '....O......OHLnBLOBGHO........',
    '...OAO.....OHGnnBLGHO.........',
    '..OAVAO.....OHGnBBLO..........',
    '...OAO......OHHGnBLLO.........',
    '....O......OOOHGGnBLLOO.......',
    '..........OMHBGHGGnBBLLOO.....',
    '.........OBHGGHOHGGnBBLLLO....',
    '........OBGHGHO.OHGGGVMBLLO...',
    '.......OGBGGHO...OHHGLnnBBO...',
    '......OHGBMOO.....OHHHGGnnO...',
    '......OFHBO........OOHHHGGO...',
    '......OHGO...........OOOHHO...',
    '.......OO...............OO....',
    '..............................',
    '..............................',
];

// Two tapered coils per shoulder with bright cyan suckers.
const HOBOTNICA_WING = [
    '................................',
    '................................',
    '..................O.............',
    '..........O......OCO............',
    '.......OOOvOOOO...O.............',
    '......OvvppppvvO................',
    '.....OpppPPPpppvO.....O.........',
    '....OvpPPCCCPPppO....OPO........',
    '....OpPCCDDCCPICvO..OPIPO.......',
    '...OvpPCOOOODCDPpvO..OPO........',
    '...OpPCDO...OCCPpvO...O.........',
    '...OIPCO.OOOODCPppO.............',
    '...OpPCOOPIvODCPPICO............',
    '...OpPCDOODPODCPPDvO............',
    '...OvpICDDCpOOCCPpvO............',
    '....OvpPPPIvOODCPppO............',
    '.....OOpvvvO.ODCPppvO...........',
    '.......OOOO..ODCPPICO...........',
    '.............ODCPPDvO...........',
    '...O.........ODCCPppO...........',
    '..OIO.........OCCPppvO..........',
    '...O....O.....ODCPPpvO..........',
    '.......OCO....ODCPPpICOOOO......',
    '......OCWCO...ODCCPPDvODDDO.....',
    '.......OCO.....ODCPPpDDCCCDO....',
    '...O....O......ODCCPDDCCCCpvO...',
    '..OPO...........OCCDCCCPPppvO...',
    '...O............ODDCCCPPPppvO...',
    '.....OOOOO......ODCCPPPpppvO....',
    '....OvpppvO.....ODCPPPpppvvO....',
    '...OvpPIPpO....ODCCPPppvvppvO...',
    '..OvpPCCCPpO..ODCCPPppICPPppO...',
    '..OpPCDOOCPvO.ODCPPppvDCPPppO...',
    '..OpPCO.ODPvOODCCPppvODCCCppO...',
    '..OpICO.ODPvODCCPPppvOODCCCvO...',
    '.OvpPCDOPIvOODCPPppvO..ODDDO....',
    '..OpPCDOOOOODCCPPpICO...OOO.....',
    '..OppPCDOOODCCPPppDO............',
    '..OvpPPCCDDCCPPppvO.............',
    '..OvppPPCCCCPPppvO..............',
    '...OvpICPPPPPppICO..............',
    '....OODpppppppvDO...O...........',
    '......OvvvICvOOO...OPO..........',
    '.......OOODOO.....OPWPO.........',
    '..........O........OPO..........',
    '....................O...........',
    '................................',
    '................................',
];

// A fan of illuminated pages, gold notes and candle sparks.
const CLAUDEVILLE_WING = [
    '................................',
    '............O...................',
    '......OOO..OAO..................',
    '.....OAHHOOAVAO.................',
    '.....OGOGO.OAO......O...OO......',
    '.....OGOO...O...OOOOHOOOHHO.....',
    '....OOGO......OOHHHHVHHHGBO.....',
    '...OHFGO.....OHHVVVVVFFFGBO.....',
    '..OHFGO......OHVVaVVVVFFFGBO....',
    '...OGO........OHVaVVMMFFFGBO....',
    '....O.........OHVaVVMVMMFGBO....',
    '....O.........OHVVVVVMFFFGGBO...',
    '...OAO........OHVMMMMVVMMFGBO...',
    '..OAVAO........OHVVVVMMFFFGBO...',
    '...OAO.........OHVMMMVVFFFGLO...',
    '....O.OOOOO....OHVVVVVVFFFFLO...',
    '.....OHHHHHOO..OHHVVVGGGFGLHO...',
    '.....OHVVVVHHOOOOHGGGBBBGLHHO...',
    '.....OHVaaVVVHHHHHBBBBOOBOOO....',
    '.....OHVaVVVVFFFGBOOOO..O.......',
    '.....OHVaVVVVFFFGBO.............',
    '....OHVVVVMMFFFGBO..............',
    '....OHVMMMVVMMFGBO..............',
    '....OHVVVVMMFFFGBO......OOO.....',
    '....OHVMMMVVMMFGBO....OOHHGO....',
    '..O.OHVVVVMMFFFGBO...OHGGGGO....',
    '.OAOOHVVVVVVFFFGBO...OGOOOGO....',
    'OAVAOHGGGGVVFFFGLO...OGO.OGO....',
    '.OAOOHBBBBGGFFFLHO...OGOOFGO....',
    '..O..OOHHOBGGLLHHO..OFGOHGO.....',
    '.....OHHHHHBLHHHO..OHGO.OO......',
    '.....OHVVVHHOOOO....OO..........',
    '....OHHVaaVVHO..................',
    '....OHVaVVVVVHOO................',
    '...OHVVaVVVVFFHHO...............',
    '...OHVMVVMMVFFFGHO..............',
    '..OHVVVMMVVFFFFGBO......O.......',
    '..OHVMMVVMMMMFGBO......OFO......',
    '.OHVVVMMMVMFFFGBO.......O.......',
    '.OHGVVVVMMMMFGBO.....O..........',
    '.OBBGGVVVFFFGGBO....OAO.........',
    '..OBBBGGVFFFGBO....OAVAO........',
    '...OOBBBFFFGGBO.....OAO.........',
    '.....OOBGFFLLO.......O..........',
    '.....OABLLHLHO..................',
    '......OOOHHHO...................',
    '.........OOO....................',
    '................................',
];

const WING_ROWS = {
    project: PROJECT_WING, global: GLOBAL_WING,
    pharos: PHAROS_WING, hobotnica: HOBOTNICA_WING, claudeville: CLAUDEVILLE_WING,
};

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

export function cosWingsStamp(scope, assets = null, repoKey = null) {
    const tier = normalizeChiefOfStaffScope(scope);
    if (!tier) return null;
    const style = wingStyle(tier, repoKey);
    const overlayId = COS_WINGS_OVERLAY_IDS[style];
    const asset = assets?.get?.(overlayId);
    const fromAsset = asset?.width > 0 && asset?.height > 0 && assets.has?.(overlayId) !== false;
    const key = `${COS_WINGS_ID_PREFIX}${style}:${fromAsset ? 'asset' : 'fallback'}`;
    let source = asset;
    let emissive;
    if (fromAsset) {
        emissive = assets?.getSidecar?.(overlayId, 'emissive')
            || assets?.getMaterialSidecar?.(overlayId, 'emissive') || null;
    } else {
        if (stampCache.has(key)) return stampCache.get(key);
        if (typeof document === 'undefined') return null;
        source = paintStamp(WING_ROWS[style], true);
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
