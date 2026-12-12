// Small physical props in the body's depth slot. One art pixel per world
// texel, on both renderers. Only the conductor can add a spark or a light.
import { ART_RAMPS } from '../../config/artPalette.js';
import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import { isWaitingOnCrew } from '../../domain/services/StatusResolver.js';
import { gradeTone } from './EffectStamps.js';
import { tileWorldX, tileWorldY } from './Projection.js';
import { workStripGroup } from './RitualConductor.js';
import { DIRECTIONS } from './SpriteSheet.js';
import anchors from '../../../assets/sprites/characters/anchors.json' with { type: 'json' };

const { ashlar, timber, trimGold, clothCrimson, roofSlate, sand, wetSlate, blossomIvory } = ART_RAMPS;
const ink = ashlar[1];
const colors = {
    '#': ink, b: timber[1], o: timber[2], O: timber[3], a: trimGold[0], g: trimGold[1], G: trimGold[2],
    s: roofSlate[1], t: roofSlate[3], u: roofSlate[5], v: wetSlate[3], w: blossomIvory[3],
    r: clothCrimson[0], R: clothCrimson[1], e: sand[0], p: sand[3], P: sand[4],
};

function paint(ctx, rows, x, y, grade = null) {
    for (let j = 0; j < rows.length; j++) {
        const row = rows[j];
        for (let i = 0; i < row.length;) {
            const tone = row[i];
            const start = i++;
            while (row[i] === tone) i++;
            if (tone === '.') continue;
            ctx.fillStyle = gradeTone(colors[tone], grade);
            ctx.fillRect(x + start, y + j, i - start, 1);
        }
    }
}

// The upper corner hangs from the near hand. The small hollow wax ring
// stays empty for the entire wait. A seal belongs only to the exit beat.
const requests = {
    approval: [
        '..###########..',
        '.#ewwwPPPPPPe#.',
        '#P#PPPe###pepP#',
        '#e#ppee#p#eeeP#',
        '.#eeeee###ee#e#',
        '..###########R.',
        '............rR.',
    ],
    question: [
        '.###########.',
        '#ewwwwwwwwwP#',
        '##PPPPPPPPe##',
        '.#PbbooobPp#.',
        '.#PPPPPPPPp#.',
        '.#PbbboPPPp#.',
        '.#PPPPPPPPp#.',
        '.#ppppppppe#.',
        '#ewwwwwwPPPP#',
        '.###########.',
    ],
    plan_review: [
        '.##...........##.',
        '#wP###########wP#',
        '#wPwwwwwwwwwwPwP#',
        '#PPpbbbbbPPPPpPP#',
        '#PPpPPPPRPbbPpPP#',
        '#PPpbbPPPPRPPpPP#',
        '#PPpPPPPPPPbbpPP#',
        '#pppeeeeeeeeeppp#',
        '#ee###########ee#',
        '.##...........##.',
    ],
    sealed: [
        '.##########.',
        '#PwwPPPPPPp#',
        '#pepoPPrrpp#',
        '#ppppprRRrp#',
        '#eeeeerRRre#',
        '.######rr##.',
    ],
};

// Most overhead fists clear the head and are the apex of the strip.
// Some profiles track only the crown, or wave to the other side of a staff.
// Those grips are registered directly on the 92 px cells, by facing and
// group-relative frame. A third wait frame repeats the second when omitted.
const raisedGrips = {
    'agent.claude.fable.b': {
        wait: { se: [[61, 10], [51, 8]], e: [[53, 10], [41, 8]], w: [[31, 8], [42, 7]], sw: [[41, 7], [50, 6]] },
        strike: { se: [[50, 11], [45, 12]], e: [[42, 12], [34, 12]], w: [[44, 10], [53, 9]], sw: [[50, 11], [57, 10]] },
    },
    'agent.claude.mythos': {
        wait: { se: [[48, 9], [39, 9]], e: [[58, 9], [47, 8]], w: [[42, 9], [51, 8]], sw: [[47, 6], [55, 6]] },
        strike: { se: [[39, 13], [34, 11]], e: [[46, 12], [40, 13]], w: [[51, 12], [57, 12]], sw: [[55, 8], [63, 8]] },
    },
    'agent.codex.gpt6astra.b': {
        wait: { se: [[65, 3], [56, 1]], e: [[59, 3], [46, 1]], w: [[32, 3], [43, 2]], sw: [[24, 0], [34, 0]] },
        strike: { se: [[36, 5], [30, 6]], e: [[43, 5], [36, 5]], w: [[43, 5], [51, 5]], sw: [[33, 3], [41, 3]] },
    },
    'agent.claude.sonnet': { wait: { se: [[22, 26]] } },
    'agent.claude.opus.b': { wait: { e: [[31, 22]] } },
    'agent.deepseek.flash': { wait: { sw: [[67, 13]] } },
    'agent.deepseek.flash.high': { wait: { se: [[28, 16]] } },
    'agent.deepseek.flash.xhigh': { wait: { se: [[62, 15]], sw: [[28, 15]] } },
    'agent.gemini.hydrogen.b': {
        strike: { se: [[40, 52], [40, 47]], e: [[41, 52], [40, 48]], w: [[51, 52], [52, 48]], sw: [[36, 52], [26, 30]] },
    },
};

function raisedHand(spriteId, group, dir, index) {
    const track = raisedGrips[spriteId]?.[group]?.[dir];
    if (track) return track[Math.min(index, track.length - 1)];
    const apex = anchors.models[spriteId]?.headApex;
    const point = apex?.[group]?.[dir]?.[index];
    const idle = apex?.idle?.[dir]?.[0];
    return point && idle && point[1] < idle[1] - 2 ? point : null;
}

export function observedRequest(sprite) {
    const { agent } = sprite;
    if (agent?.status !== AgentStatus.WAITING_ON_USER || agent.signalCertainty !== 'observed'
        || sprite.observation?.state !== 'fresh' || agent.isDeparted || isWaitingOnCrew(agent)) return null;
    const reason = agent.waitReason;
    return reason === 'approval' || reason === 'question' || reason === 'plan_review' ? reason : null;
}

export function drawRequest(ctx, sprite, geometry, sealed) {
    const { agent, observation } = sprite;
    if (geometry?.lod || sprite.moving || sprite.chatting || agent?.isDeparted || sprite.leaving
        || observation?.state !== 'fresh' || isWaitingOnCrew(agent)) return;
    const waiting = agent?.status === AgentStatus.WAITING_ON_USER;
    const reason = waiting ? observedRequest(sprite) : sealed ? 'sealed' : null;
    if (!reason) return;
    const { dx, dy, bounds, markPose } = geometry || {};
    if (!bounds || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (markPose && markPose.group !== 'wait') return;
    const dir = DIRECTIONS[sprite.direction];
    const rows = requests[reason];
    const hand = markPose?.group === 'wait'
        ? raisedHand(sprite._spriteIdentity?.spriteId, 'wait', dir, markPose.frameIndex) : null;
    // Hang away from the face, including sheets with a raised far hand.
    const fromCenter = hand ? hand[0] - 46 : 0;
    const side = Math.abs(fromCenter) > 4 ? Math.sign(fromCenter) : /w$/.test(dir) ? -1 : 1;
    const { minX, maxX, minY, maxY } = bounds;
    const x = hand ? hand[0] : (minX + maxX) / 2 + side * (maxX - minX) * 0.23;
    const y = hand ? hand[1] + 2 : minY + (maxY - minY) * 0.55;
    ctx.save();
    paint(ctx, rows, Math.round(dx + x) - (side < 0 ? rows[0].length - 2 : 2), Math.round(dy + y), sprite._lightGrade);
    ctx.restore();
}

// No painted book here. The read strip owns the volume, including the leaf.
// The brass reading rail crosses a sloped board over a carved oak trestle.
const desk = [
    '........####...........',
    '......##OOOo##.........',
    '....##OOoobbOo##.......',
    '..##OooobbOOooOo##.....',
    '##gOooobOOoooOobbo##...',
    '#boGgOooOoooOobbOooo##.',
    '.#bboGgOoobbooOooooogG#',
    '..##oboGgOooOooobogGab#',
    '...#a#booGgOooobgGab##.',
    '...#O###booGgogGab###..',
    '...#o#..##booGab##bo#..',
    '...#o#....##ab##.#bo#..',
    '...#b#....#Ob#...#bo#..',
    '...#b##...#Ob#...#bb#..',
    '...#boo##.#ob#..##bb#..',
    '...#b##oo##ob###ob#b#..',
    '...#g#.##o#ob#ob###a#..',
    '...###...##ob###..###..',
    '..........#Ob#.........',
    '..........#gb#.........',
    '..........####.........',
];

const anvil = [
    '..#######ggGGg########.',
    '.#vvvvvvvvvvvvvvvvvuut#',
    '#uuuuuuuuttttttttssss#.',
    '#ttttttttsuuuutsss###..',
    '.##ssssssstttss###.....',
    '...###ttssssss#........',
    '.....#utttsss#.........',
    '.....#utttsss#.........',
    '....#uvtttssss#........',
    '..##uutttttssss##......',
    '.#tttttssssssssss#.....',
    '.#################.....',
];

const steel = [
    '.######.',
    '#wvvvu#.',
    '#uuuut##',
    '#tttstt#',
    '.######.',
];
const billet = [
    '..........####.',
    '........##GGgg#',
    '......##GGgOar#',
    '....##ggOarR##.',
    '..##uvaaRr##...',
    '##autssr##.....',
    'bgga####.......',
    '####...........',
];

// Tool stamps have their grip at (4, 11). The contact frame's poll lands
// eight texels forward and four down, on the very top of the billet.
// Each frame has a head position in the stamp, and a grip offset
// relative to the authored strike joint when the hand is below the apex.
const swing = [
    [3, 3, -10, -25], [1, 4, -13, -24], [10, 6, -2, -14],
    [12, 13, 0, 0], [12, 10, 0, -6], [10, 12, -4, 2],
];
const stamps = new Map();

function stamp(kind, side, variant = 0) {
    const key = `guild:${kind}:${side}:${variant}`;
    if (stamps.has(key)) return stamps.get(key);
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    const block = kind === 'anvil' || kind === 'bare';
    canvas.width = kind === 'desk' || block ? 23 : 21;
    canvas.height = block || kind === 'desk' ? variant + 1 : 21;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    if (side < 0) {
        ctx.translate(canvas.width, 0);
        ctx.scale(-1, 1);
    }
    if (kind === 'desk') {
        const rise = variant - 20;
        paint(ctx, desk.slice(0, 13), 0, 0);
        for (let y = 13; y < 13 + rise; y++) paint(ctx, [desk[12]], 0, y);
        paint(ctx, desk.slice(13), 0, 13 + rise);
    }
    if (block) {
        // The cool iron waist stays fixed. Only the hooped oak block
        // telescopes to meet the floor under different-sized workers.
        for (let y = 11; y <= variant; y++) {
            const hoop = y === 13 || y === variant - 2;
            const row = y === variant ? '################' : hoop ? '#uvutttttssssst#' : '#OooObooobbbobb#';
            paint(ctx, [row], 1, y);
        }
        paint(ctx, anvil, 0, 0);
        if (kind === 'bare') paint(ctx, ['######'], 9, 0);
    }
    if (kind === 'inspect') paint(ctx, billet, 3, 5);
    if (kind === 'hammer') {
        const [hx, hy] = swing[variant];
        for (let i = 0; i <= 8; i++) {
            const x = Math.round(4 + (hx - 4) * i / 8);
            const y = Math.round(11 + (hy - 11) * i / 8);
            ctx.fillStyle = ink;
            ctx.fillRect(x - 1, y - 1, 3, 3);
        }
        for (let i = 0; i <= 8; i++) {
            ctx.fillStyle = i < 2 ? trimGold[1] : timber[3];
            ctx.fillRect(Math.round(4 + (hx - 4) * i / 8), Math.round(11 + (hy - 11) * i / 8), 1, 1);
        }
        paint(ctx, steel, Math.max(0, hx - 3), hy - 2);
    }
    canvas.__cvGroundKey = key;
    canvas.__cvImmutable = true;
    stamps.set(key, canvas);
    return canvas;
}

function prop(kind, side, variant, x, y, pivot) {
    const source = stamp(kind, side, variant);
    if (!source) return null;
    return { kind, stamp: source, x: Math.round(x) - (side < 0 ? source.width - 1 - pivot : pivot), y: Math.round(y) };
}

// Work furniture is allowed only on an occupied work tile. In particular,
// a crew wait, an errand or a queue position has no private workstation.
export function atWorkstation(sprite) {
    const { agent, _lastVisitMeta: visit, _lastTargetTile: tile, _lastBuildingType: site } = sprite;
    if (!visit || !tile || visit.scenic || visit.overflow || visit.queueOverflow || sprite.visitRole
        || sprite.moving || sprite.chatting || sprite.leaving || agent?.isDeparted || sprite._zoom < 1
        || sprite.observation?.state !== 'fresh' || agent?.status !== AgentStatus.WORKING
        || !agent.currentTool || isWaitingOnCrew(agent) || visit.buildingType !== site) return false;
    const group = visit.queueGroup;
    const tool = workStripGroup(agent.currentTool, site);
    const working = (site === 'archive' && group === 'archive-desk' && tool === 'gaze')
        || (site === 'forge' && (group === 'forge-anvil' || group === 'forge-bay') && tool === 'strike');
    return working && Math.abs(sprite.x - tileWorldX(tile.tileX, tile.tileY)) < 1
        && Math.abs((sprite._drawBaseY ?? sprite.y) - tileWorldY(tile.tileX, tile.tileY)) < 1;
}

export function guildWork(sprite, geometry) {
    const { markPose: pose, dx, dy } = geometry;
    if (geometry.lod || (pose?.group !== 'read' && pose?.group !== 'strike') || !atWorkstation(sprite)) return null;
    const site = sprite._lastBuildingType;
    const dir = DIRECTIONS[sprite.direction];
    if (!dir) return null;
    const side = /w$/.test(dir) ? -1 : 1;
    if (site === 'archive' && pose.group === 'read') {
        const reach = dir === 's' ? 2 : dir.length === 1 ? 15 : 11;
        // A taller body needs a taller trestle. Size from the stable foot
        // line, keeping the board still as the book and shoulders move.
        const height = Math.min(34, Math.max(20, Math.round(sprite._placeY - dy) - 48));
        const bench = prop('desk', side, height, sprite._placeX + reach * side, sprite._placeY - height, 11);
        return bench && { bench };
    }
    if (site !== 'forge' || pose.group !== 'strike') return null;
    const meta = pose.strip?.meta?.groups?.strike;
    const point = meta?.contact?.[dir];
    const frame = pose.frameIndex;
    if (!point || meta.contactFrame !== 3 || meta.rows[1] - meta.rows[0] !== 5 || !swing[frame]) return null;
    const x = dx + point[0], y = dy + point[1];
    const contact = { x: x + 8 * side, y: y + 4 };
    const height = Math.round(sprite._placeY - contact.y);
    if (height < 11 || height > 42) return null;
    const bench = prop(pose.inspecting ? 'bare' : 'anvil', side, height, contact.x, contact.y, 10);
    const overhead = frame < 2 && raisedHand(sprite._spriteIdentity?.spriteId, 'strike', dir, frame);
    const [, , gripX, gripY] = swing[frame];
    const handX = overhead ? dx + overhead[0] : x + side * gripX;
    const handY = overhead ? dy + overhead[1] + 3 : y + gripY;
    const toolMark = pose.inspecting ? prop('inspect', side, 0, handX, handY - 11, 4)
        : prop('hammer', side, frame, handX, handY - 11, 4);
    return bench && toolMark && { bench, toolMark, contact };
}
