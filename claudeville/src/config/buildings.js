const visitTile = (tileX, tileY, facingPoint, metadata = {}) => ({
    tileX,
    tileY,
    facingPoint,
    ...metadata,
});

const workSlot = (tileX, tileY, facingPoint, metadata = {}) => visitTile(tileX, tileY, facingPoint, {
    role: 'work',
    stance: 'front',
    priority: 100,
    capacityWeight: 1,
    ...metadata,
});

const queueSlot = (tileX, tileY, facingPoint, metadata = {}) => visitTile(tileX, tileY, facingPoint, {
    role: 'queue',
    stance: 'waiting',
    priority: 60,
    capacityWeight: 0.65,
    overflow: true,
    ...metadata,
});

const scenicSlot = (tileX, tileY, facingPoint, metadata = {}) => visitTile(tileX, tileY, facingPoint, {
    role: 'ambient',
    stance: 'observe',
    priority: 30,
    capacityWeight: 0.35,
    scenic: true,
    ...metadata,
});

export const normalizeBuildingType = (type) => {
    const value = String(type || '').trim();
    if (!value) return null;
    return value === 'lighthouse' ? 'watchtower' : value;
};

// W4.2 / PL-P14 — each landmark's ranked outer ring: where its working
// visitors stand once the building is full and its approach file
// (`APPROACH_FILES`, townPlan.js) is too, nearest rank first, one body per
// place (VisitTileAllocator `_lineSlot`). Never a scored visit slot.
export const VISIT_OVERFLOW_TILES = Object.freeze({
    archive: [
        { tileX: 9, tileY: 19, overflow: true, reason: 'archive-walk' },
        { tileX: 8, tileY: 20, overflow: true, reason: 'reading-alcove' },
        { tileX: 9, tileY: 20, overflow: true, reason: 'reading-alcove' },
        { tileX: 3, tileY: 21, overflow: true, reason: 'archive-bank' },
        { tileX: 5, tileY: 22, overflow: true, reason: 'archive-bank' },
        { tileX: 4, tileY: 22, overflow: true, reason: 'archive-bank' },
    ],
    // CM-1 — the east-arm pair stands on the arm between Command's east
    // corner and the Tavern's standing room (21,18 and 22,18 are its stands).
    command: [
        { tileX: 14, tileY: 20, overflow: true, reason: 'plaza' },
        { tileX: 11, tileY: 16, overflow: true, reason: 'west-wing' },
        { tileX: 11, tileY: 17, overflow: true, reason: 'west-wing' },
    ],
    forge: [
        { tileX: 29, tileY: 31, overflow: true, reason: 'forge-shore' },
        { tileX: 29, tileY: 32, overflow: true, reason: 'forge-shore' },
        { tileX: 30, tileY: 32, overflow: true, reason: 'forge-shore' },
        { tileX: 28, tileY: 31, overflow: true, reason: 'forge-yard' },
        { tileX: 22, tileY: 28, overflow: true, reason: 'forge-yard' },
        { tileX: 24, tileY: 27, overflow: true, reason: 'forge-yard' },
    ],
    taskboard: [
        { tileX: 30, tileY: 34, overflow: true, reason: 'review' },
        { tileX: 29, tileY: 36, overflow: true, reason: 'review' },
        { tileX: 29, tileY: 37, overflow: true, reason: 'review' },
        { tileX: 29, tileY: 35, overflow: true, reason: 'review' },
        { tileX: 30, tileY: 36, overflow: true, reason: 'review' },
        { tileX: 30, tileY: 35, overflow: true, reason: 'review' },
    ],
    mine: [
        { tileX: 16, tileY: 34, overflow: true, reason: 'ore-sort' },
        { tileX: 17, tileY: 36, overflow: true, reason: 'ore-sort' },
        { tileX: 17, tileY: 35, overflow: true, reason: 'ore-sort' },
        { tileX: 13, tileY: 37, overflow: true, reason: 'cart-path' },
        { tileX: 11, tileY: 37, overflow: true, reason: 'cart-path' },
        { tileX: 18, tileY: 36, overflow: true, reason: 'ore-sort' },
    ],
    portal: [
        { tileX: 8, tileY: 33, overflow: true, reason: 'portal-lawn' },
        { tileX: 1, tileY: 35, overflow: true, reason: 'portal-court' },
        { tileX: 3, tileY: 36, overflow: true, reason: 'portal-court' },
        { tileX: 1, tileY: 33, overflow: true, reason: 'portal-court' },
        { tileX: 8, tileY: 34, overflow: true, reason: 'portal-lawn' },
    ],
    tavern: [
        { tileX: 20, tileY: 19, overflow: true, reason: 'tavern-lawn' },
        { tileX: 23, tileY: 12, overflow: true, reason: 'tavern-lawn' },
        { tileX: 22, tileY: 11, overflow: true, reason: 'tavern-lawn' },
    ],
    watchtower: [
        { tileX: 23, tileY: 11, overflow: true, reason: 'lookout' },
        { tileX: 24, tileY: 10, overflow: true, reason: 'lookout' },
        { tileX: 23, tileY: 10, overflow: true, reason: 'lookout' },
    ],
    harbor: [
        { tileX: 28, tileY: 19, overflow: true, reason: 'quay' },
        { tileX: 26, tileY: 19, overflow: true, reason: 'quay' },
        { tileX: 26, tileY: 17, overflow: true, reason: 'quay' },
    ],
});

export const BUILDING_DEFS = [
    {
        type: 'command',
        // CM-1 (Q9) — two rows back toward the lake (y 16 → 14), with its
        // slots, so the central bridge's north landing (16-18, 22) opens onto
        // an open forecourt, not onto the briefing and the petitioners' line.
        x: 13,
        y: 14,
        width: 5,
        height: 4,
        label: 'COMMAND CENTER',
        shortLabel: 'COMMAND',
        icon: 'C',
        description: 'Roll-call: who needs you, errors, limits and crews',
        district: 'civic',
        capacity: { work: 5, ambient: 3, overflow: 3 },
        visualTier: 'hero',
        labelPriority: 'landmark',
        entrance: { tileX: 15, tileY: 19 },
        visitTiles: [
            workSlot(15, 19, { x: 15.5, y: 16.0 }, { queueGroup: 'command-briefing', stance: 'briefing' }),
            workSlot(14, 19, { x: 15.5, y: 16.0 }, { queueGroup: 'command-briefing', stance: 'briefing' }),
            workSlot(17, 19, { x: 15.5, y: 16.0 }, { queueGroup: 'command-briefing', stance: 'briefing' }),
            queueSlot(15, 20, { x: 15.5, y: 16.0 }, { queueGroup: 'command-plaza', reason: 'plaza' }),
            queueSlot(18, 20, { x: 15.5, y: 16.0 }, { queueGroup: 'command-plaza', reason: 'plaza' }),
            scenicSlot(12, 17, { x: 15.5, y: 16.0 }, { queueGroup: 'command-wing', stance: 'watch' }),
            scenicSlot(19, 17, { x: 15.5, y: 16.0 }, { queueGroup: 'command-wing', stance: 'watch' }),
            scenicSlot(20, 18, { x: 15.5, y: 16.0 }, { queueGroup: 'command-wing', stance: 'watch' }),
        ],
        walkExclusion: [
            { dx: 0, dy: 4, width: 5, height: 1 },
            { dx: 5, dy: 0, width: 1, height: 5 },
            { dx: -1, dy: 2, width: 1, height: 1 },
        ],
        scenery: {
            excludePadding: { x: 2, y: 2 },
            sightline: { x0: 10.5, y0: 10.5, x1: 20.5, y1: 20.5 },
            tallPropClearance: 2,
        },
    },
    {
        type: 'taskboard',
        x: 23,
        y: 33,
        width: 4,
        height: 3,
        label: 'TASK BOARD',
        shortLabel: 'TASKS',
        icon: 'B',
        description: 'Reported todo plans from live sessions',
        district: 'civic',
        capacity: { work: 4, ambient: 2, overflow: 2 },
        visualTier: 'hero',
        labelPriority: 'landmark',
        entrance: { tileX: 25, tileY: 37 },
        visitTiles: [
            workSlot(25, 37, { x: 25.0, y: 35.5 }, { queueGroup: 'task-review', stance: 'review' }),
            workSlot(23, 37, { x: 25.0, y: 35.5 }, { queueGroup: 'task-review', stance: 'review' }),
            workSlot(27, 37, { x: 25.0, y: 35.5 }, { queueGroup: 'task-review', stance: 'review' }),
            queueSlot(22, 37, { x: 25.0, y: 35.5 }, { queueGroup: 'task-review', reason: 'review' }),
            queueSlot(28, 37, { x: 25.0, y: 35.5 }, { queueGroup: 'task-review', reason: 'review' }),
            scenicSlot(22, 34, { x: 25.0, y: 35.5 }, { queueGroup: 'task-observe', stance: 'read' }),
            scenicSlot(22, 35, { x: 25.0, y: 35.5 }, { queueGroup: 'task-observe', stance: 'read' }),
            scenicSlot(28, 35, { x: 25.0, y: 35.5 }, { queueGroup: 'task-observe', stance: 'read' }),
            scenicSlot(28, 36, { x: 25.0, y: 35.5 }, { queueGroup: 'task-observe', stance: 'read' }),
        ],
        walkExclusion: [
            { dx: 0, dy: 3, width: 4, height: 1 },
            { dx: 4, dy: 0, width: 1, height: 4 },
        ],
        scenery: {
            excludePadding: { x: 1, y: 1 },
            sightline: { x0: 21.5, y0: 30.5, x1: 28.5, y1: 37.5 },
            tallPropClearance: 1,
        },
    },
    {
        type: 'forge',
        x: 26,
        y: 26,
        width: 4,
        height: 3,
        label: 'CODE FORGE',
        shortLabel: 'FORGE',
        icon: 'F',
        description: 'File edits and patches are hammered out here',
        district: 'workshop',
        capacity: { work: 4, ambient: 2, overflow: 2 },
        visualTier: 'major',
        labelPriority: 'landmark',
        entrance: { tileX: 25, tileY: 30 },
        visitTiles: [
            workSlot(25, 30, { x: 27.5, y: 27.5 }, { queueGroup: 'forge-anvil', stance: 'hammer' }),
            // W5 Fix-B (D6) — the smithy arcade's two bays on the open floor
            // (row 29, under the arches): the right arch's recessed hearth and
            // the left arch's oak-mounted anvil, each smith facing into the
            // bay (OpenFront FORGE_OPEN_FRONT_PROFILE bays).
            workSlot(28, 29, { x: 26.8, y: 27.8 }, { queueGroup: 'forge-bay', stance: 'hammer', reason: 'forge-hearth' }),
            workSlot(27, 29, { x: 27.2, y: 28.3 }, { queueGroup: 'forge-bay', stance: 'hammer', reason: 'forge-anvil' }),
            // The yard anvil on its stone block, worked from the yard.
            workSlot(29, 30, { x: 29.0, y: 29.4 }, { queueGroup: 'forge-anvil', stance: 'hammer' }),
            queueSlot(25, 31, { x: 27.5, y: 27.5 }, { queueGroup: 'forge-yard', reason: 'forge-yard' }),
            queueSlot(27, 31, { x: 27.5, y: 27.5 }, { queueGroup: 'forge-yard', reason: 'forge-yard' }),
            queueSlot(30, 31, { x: 27.5, y: 27.5 }, { queueGroup: 'forge-yard', reason: 'forge-yard' }),
            scenicSlot(24, 28, { x: 27.5, y: 27.5 }, { queueGroup: 'forge-watch', stance: 'warm-hands' }),
            scenicSlot(26, 30, { x: 27.5, y: 27.5 }, { queueGroup: 'forge-watch', stance: 'warm-hands' }),
        ],
        // Row 29 stays closed under the quench trough's corner (25-26) and the
        // yard anvil (29); the two bays between them are the open floor.
        walkExclusion: [
            { dx: -1, dy: 3, width: 2, height: 1 },
            { dx: 3, dy: 3, width: 1, height: 1 },
            { dx: 4, dy: 0, width: 1, height: 4 },
        ],
        // The smithy arcade's floor under the two arches: walkable, and a
        // body there paints inside the Forge, behind its piers and lintel
        // (OpenFront `forge`, BuildingSprite's arch drawables).
        openFloor: [{ dx: 1, dy: 3, width: 2, height: 1 }],
        scenery: {
            excludePadding: { x: 1, y: 1 },
            sightline: { x0: 23.5, y0: 24.5, x1: 31.5, y1: 30.5 },
            tallPropClearance: 1,
        },
    },
    {
        type: 'mine',
        x: 11,
        y: 31,
        width: 4,
        height: 3,
        label: 'TOKEN MINE',
        shortLabel: 'MINE',
        icon: 'T',
        description: 'Today\'s token burn, spend rate and live assay',
        district: 'resource',
        capacity: { work: 3, ambient: 2, overflow: 2 },
        visualTier: 'major',
        labelPriority: 'landmark',
        entrance: { tileX: 13, tileY: 35 },
        visitTiles: [
            workSlot(13, 35, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-mouth', stance: 'inspect' }),
            workSlot(11, 35, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-mouth', stance: 'inspect' }),
            workSlot(15, 35, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-mouth', stance: 'inspect' }),
            queueSlot(12, 36, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-cart', reason: 'cart-path' }),
            queueSlot(14, 36, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-cart', reason: 'cart-path' }),
            scenicSlot(10, 33, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-yard', stance: 'sort', reason: 'ore-sort' }),
            scenicSlot(16, 33, { x: 13.0, y: 32.5 }, { queueGroup: 'mine-yard', stance: 'sort', reason: 'ore-sort' }),
        ],
        walkExclusion: [
            { dx: 0, dy: 3, width: 4, height: 1 },
            { dx: 4, dy: 0, width: 1, height: 4 },
        ],
        scenery: {
            excludePadding: { x: 1, y: 1 },
            sightline: { x0: 9.5, y0: 29.5, x1: 16.5, y1: 35.5 },
            tallPropClearance: 1,
        },
    },
    {
        type: 'archive',
        x: 3,
        y: 15,
        width: 5,
        height: 3,
        label: 'GRAND LORE ARCHIVE',
        shortLabel: 'ARCHIVE',
        icon: 'A',
        description: 'Reads, searches and documentation edits',
        district: 'knowledge',
        capacity: { work: 4, ambient: 2, overflow: 6 },
        visualTier: 'hero',
        labelPriority: 'landmark',
        entrance: { tileX: 9, tileY: 17 },
        visitTiles: [
            workSlot(9, 17, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-desk', stance: 'read' }),
            workSlot(9, 16, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-desk', stance: 'read' }),
            workSlot(9, 18, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-desk', stance: 'read' }),
            workSlot(10, 17, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-desk', stance: 'search' }),
            queueSlot(8, 19, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-aisle', stance: 'browse', reason: 'archive-walk' }),
            scenicSlot(9, 15, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-alcove', stance: 'browse', reason: 'reading-alcove' }),
            scenicSlot(10, 16, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-alcove', stance: 'browse', reason: 'reading-alcove' }),
            scenicSlot(10, 15, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-alcove', stance: 'browse', reason: 'reading-alcove' }),
            scenicSlot(10, 18, { x: 5.5, y: 16.5 }, { queueGroup: 'archive-aisle', stance: 'browse', reason: 'archive-walk' }),
        ],
        walkExclusion: [
            { dx: 0, dy: 3, width: 5, height: 1 },
            { dx: 5, dy: 0, width: 1, height: 4 },
        ],
        scenery: {
            excludePadding: { x: 2, y: 2 },
            sightline: { x0: 1.0, y0: 11.0, x1: 10.2, y1: 20.5 },
            tallPropClearance: 2,
        },
    },
    {
        type: 'tavern',
        x: 21,
        y: 14,
        width: 4,
        height: 4,
        label: 'THE TAVERN',
        shortLabel: 'TAVERN',
        icon: 'T',
        description: 'Idle villagers rest here between turns',
        district: 'civic',
        // No tool works here: the Tavern is a rest place. Idle and finished
        // villagers sit at its beer-garden tables (REST_SEATS, townPlan.js);
        // its visit tiles only hold ambient loiterers at the door.
        capacity: { work: 0, ambient: 3, overflow: 2 },
        visualTier: 'hero',
        labelPriority: 'landmark',
        // The open veranda's middle bay, between its front posts.
        entrance: { tileX: 23, tileY: 18 },
        visitTiles: [
            scenicSlot(23, 18, { x: 23.0, y: 16.0 }, { queueGroup: 'tavern-bar', stance: 'watch' }),
            scenicSlot(20, 20, { x: 23.0, y: 16.0 }, { queueGroup: 'tavern-bar', stance: 'watch' }),
            scenicSlot(22, 20, { x: 23.0, y: 16.0 }, { queueGroup: 'tavern-lawn', stance: 'watch' }),
        ],
        walkExclusion: [{ dx: 4, dy: 0, width: 1, height: 5 }],
        // The open veranda under the arches and the bar floor behind the beam:
        // walkable, and a body there paints inside the Tavern (the Tavern arcade).
        openFloor: [{ dx: 0, dy: 2, width: 3, height: 2 }],
        scenery: {
            excludePadding: { x: 2, y: 1 },
            sightline: { x0: 19.2, y0: 6.8, x1: 28.8, y1: 19.4 },
            tallPropClearance: 2,
        },
    },
    {
        type: 'portal',
        x: 2,
        y: 29,
        width: 4,
        height: 4,
        label: 'PORTAL GATE',
        shortLabel: 'PORTAL',
        icon: 'O',
        description: 'Web, browser and remote calls leave town here',
        district: 'arcane',
        capacity: { work: 4, ambient: 2, overflow: 2 },
        visualTier: 'hero',
        labelPriority: 'landmark',
        entrance: { tileX: 6, tileY: 34 },
        visitTiles: [
            workSlot(6, 34, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-threshold', stance: 'summon' }),
            workSlot(2, 34, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-threshold', stance: 'summon' }),
            workSlot(4, 34, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-threshold', stance: 'summon' }),
            queueSlot(3, 35, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-court', reason: 'portal-court' }),
            queueSlot(5, 35, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-court', reason: 'portal-court' }),
            scenicSlot(7, 30, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-runes', stance: 'ward' }),
            scenicSlot(7, 29, { x: 3.5, y: 31.0 }, { queueGroup: 'portal-runes', stance: 'ward' }),
        ],
        walkExclusion: [
            { dx: 0, dy: 4, width: 5, height: 1 },
            { dx: 4, dy: 0, width: 1, height: 4 },
        ],
        scenery: {
            excludePadding: { x: 1, y: 1 },
            sightline: { x0: 0.5, y0: 27.0, x1: 7.5, y1: 34.5 },
            tallPropClearance: 1,
        },
    },
    {
        type: 'watchtower',
        x: 27,
        y: 8,
        width: 3,
        height: 5,
        label: 'PHAROS LIGHTHOUSE',
        shortLabel: 'LIGHTHOUSE',
        icon: 'L',
        description: 'Watches CI, errors, limits and failed pushes',
        district: 'harbor',
        capacity: { work: 2, ambient: 1, overflow: 1 },
        visualTier: 'hero',
        labelPriority: 'landmark',
        entrance: { tileX: 26, tileY: 13 },
        visitTiles: [
            // VQ-2 — the work slot stands at 26,11, beside the keeper's
            // cottage and ahead of the approach file's head (26,12), where the
            // camera sees a Monitor wait or a distress pose whole: the Harbor
            // clock tower hides tiles south of the cottage (28,14).
            workSlot(26, 11, { x: 28.0, y: 10.5 }, { queueGroup: 'watchtower-beacon', stance: 'signal' }),
            // The lookouts stand north-west of the door, where the default
            // camera sees them whole: the Harbor house (29-31, 17-19) hides
            // the tiles south of the door (27,14 / 27,15 / 28,16 / 28,14).
            queueSlot(26, 13, { x: 28.0, y: 10.5 }, { queueGroup: 'watchtower-lookout', reason: 'lookout' }),
            scenicSlot(25, 13, { x: 28.0, y: 10.5 }, { queueGroup: 'watchtower-lookout', stance: 'scan', reason: 'lookout' }),
            queueSlot(24, 13, { x: 28.0, y: 10.5 }, { queueGroup: 'watchtower-lookout', reason: 'lookout' }),
        ],
        walkExclusion: [
            { dx: 0, dy: 5, width: 3, height: 1 },
            { dx: 3, dy: 0, width: 1, height: 6 },
        ],
        scenery: {
            excludePadding: { x: 2, y: 2 },
            sightline: { x0: 24.5, y0: 4.5, x1: 32.0, y1: 15.5 },
            tallPropClearance: 2,
        },
    },
    {
        type: 'harbor',
        // 5.A (2026-10-15) — the Painted Isle re-author: the house's stone
        // quay is the footprint, its west face on the shore (x 28), so the
        // house stands on the island's edge; the three timber piers reach east
        // into the basin outside it. The quay's front apron (row 20, where the
        // lantern and the crane stand) is the causeway visitors step onto from
        // the shore (HARBOR_DOCK_TILES), in front of the door.
        x: 29,
        y: 17,
        width: 3,
        height: 3,
        label: 'HARBOR MASTER',
        shortLabel: 'HARBOR',
        icon: 'H',
        description: 'Commits dock here until they are pushed',
        district: 'harbor',
        capacity: { work: 4, ambient: 3, overflow: 3 },
        visualTier: 'major',
        labelPriority: 'landmark',
        entrance: { tileX: 28, tileY: 20 },
        visitTiles: [
            workSlot(30, 20, { x: 34.0, y: 19.0 }, { queueGroup: 'harbor-ledger', stance: 'dispatch' }),
            workSlot(29, 20, { x: 34.0, y: 19.0 }, { queueGroup: 'harbor-ledger', stance: 'dispatch' }),
            workSlot(28, 20, { x: 34.0, y: 19.0 }, { queueGroup: 'harbor-ledger', stance: 'dispatch' }),
            queueSlot(27, 21, { x: 34.0, y: 19.0 }, { queueGroup: 'harbor-pier', reason: 'pier' }),
            scenicSlot(26, 21, { x: 34.0, y: 19.0 }, { queueGroup: 'harbor-pier', stance: 'watch', reason: 'pier' }),
        ],
        walkExclusion: [],
        scenery: {
            excludePadding: { x: 2, y: 1 },
            sightline: { x0: 28.5, y0: 14.5, x1: 36.5, y1: 21.5 },
            tallPropClearance: 2,
        },
    },
];

const BUILDING_DEF_BY_TYPE = new Map(BUILDING_DEFS.map((def) => [def.type, def]));

export function getBuildingLabelPriority(type, fallback = 'normal') {
    const normalized = normalizeBuildingType(type);
    return (normalized && BUILDING_DEF_BY_TYPE.get(normalized)?.labelPriority) || fallback;
}
