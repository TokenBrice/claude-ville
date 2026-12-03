import { FULL_TILE_POLY, tileIndex } from '../../../claudeville/src/presentation/character-mode/SurfaceProjection.js';

/**
 * Single-terrace (+8 px) + 8px stair flight + overlapping deck slab +
 * raised lagoon (+7 px) to lower canal (-1 px) spillway pilot terrain preset.
 *
 * Strictly valid under `createSurfaceRegistry()` and D5.
 */
export function createE2PilotTerrain() {
    const full = FULL_TILE_POLY.map((pt) => [...pt]);
    const tApproach = tileIndex(9, 10);  // 409: flat approach road
    const tStair = tileIndex(10, 10);    // 410: +0 -> +8 px stair climbing east (+a)
    const tTerraceW = tileIndex(11, 10); // 411: +8 px terrace landing
    const tTerraceE = tileIndex(12, 10); // 412: +8 px terrace keep pad (Command footing)
    const tOverlap = tileIndex(9, 11);   // 449: ground [0] + raised slab [96..128]
    const tQuay = tileIndex(10, 12);     // 490: lower quay lip beside canal
    const tLagoon = tileIndex(11, 11);   // 451: raised lagoon (+7 px, h16 = +112)
    const tCanal = tileIndex(11, 12);    // 491: lower canal (-1 px, h16 = -16, 8 px head drop)

    return {
        version: 1,
        revision: 'e2-pilot-terrace-stair-spillway-1',
        pools: [
            { id: 1, h16: -16, flow: [0, 1] },
            { id: 2, h16: 112, flow: [0, 1] },
        ],
        tiles: [
            {
                tile: tApproach,
                surfaces: [
                    {
                        id: 0,
                        kind: 'floor',
                        poly: full,
                        plane16: [0, 0, 0],
                        underside16: null,
                        material: 'road',
                        walk: true,
                        basin: null,
                        route: 'ground',
                        legacy: true,
                    },
                ],
            },
            {
                tile: tStair,
                surfaces: [
                    {
                        id: 3,
                        kind: 'stair',
                        poly: full,
                        plane16: [0, 128, 0],
                        underside16: null,
                        material: 'ashlar',
                        walk: true,
                        basin: null,
                        route: 'terrace-stair',
                    },
                ],
            },
            {
                tile: tTerraceW,
                surfaces: [
                    {
                        id: 2,
                        kind: 'floor',
                        poly: full,
                        plane16: [128, 0, 0],
                        underside16: null,
                        material: 'plaza',
                        walk: true,
                        basin: null,
                        route: 'terrace',
                    },
                ],
            },
            {
                tile: tTerraceE,
                surfaces: [
                    {
                        id: 2,
                        kind: 'floor',
                        poly: full,
                        plane16: [128, 0, 0],
                        underside16: null,
                        material: 'plaza',
                        walk: true,
                        basin: null,
                        route: 'terrace',
                    },
                ],
            },
            {
                tile: tOverlap,
                surfaces: [
                    {
                        id: 0,
                        kind: 'floor',
                        poly: full,
                        plane16: [0, 0, 0],
                        underside16: null,
                        material: 'road',
                        walk: true,
                        basin: null,
                        route: 'ground',
                        legacy: true,
                    },
                    {
                        id: 2,
                        kind: 'floor',
                        poly: full,
                        plane16: [128, 0, 0],
                        underside16: 96,
                        material: 'timber',
                        walk: true,
                        basin: null,
                        route: 'bridge',
                    },
                ],
            },
            {
                tile: tQuay,
                surfaces: [
                    {
                        id: 0,
                        kind: 'floor',
                        poly: full,
                        plane16: [0, 0, 0],
                        underside16: null,
                        material: 'ashlar',
                        walk: true,
                        basin: null,
                        route: 'ground',
                        legacy: true,
                    },
                ],
            },
            {
                tile: tLagoon,
                surfaces: [
                    {
                        id: 1,
                        kind: 'water',
                        poly: full,
                        plane16: [112, 0, 0],
                        underside16: null,
                        material: 'shallowWater',
                        walk: false,
                        basin: 2,
                    },
                ],
            },
            {
                tile: tCanal,
                surfaces: [
                    {
                        id: 1,
                        kind: 'water',
                        poly: full,
                        plane16: [-16, 0, 0],
                        underside16: null,
                        material: 'shallowWater',
                        walk: false,
                        basin: 1,
                    },
                ],
            },
        ],
        banks: [
            {
                top: [tTerraceW, 2],
                water: [tLagoon, 1],
                edge: [[0, 256], [256, 256]],
                lip16: 128,
                material: 'ashlar',
                style: 'terrace-sluice',
                foam: false,
            },
            {
                top: [tQuay, 0],
                water: [tCanal, 1],
                edge: [[256, 0], [256, 256]],
                lip16: 64,
                material: 'ashlar',
                style: 'forge-moss',
                foam: true,
            },
        ],
        footings: [
            {
                landmark: 'command',
                support: [tTerraceE, 2],
                poly: [[0, 0], [192, 0], [192, 128], [0, 128]],
                courses16: [16, 32],
                material: 'ashlar',
                orientation: 'SE',
            },
        ],
        links: [
            // Approach road (9,10) edge 1 (east) <-> stair (10,10) edge 3 (west), both H=0
            { from: [tApproach, 0], to: [tStair, 3], fromEdge: 1, toEdge: 3, bidirectional: true },
            // Stair (10,10) edge 1 (east) <-> terrace landing (11,10) edge 3 (west), both H=+8
            { from: [tStair, 3], to: [tTerraceW, 2], fromEdge: 1, toEdge: 3, bidirectional: true },
            // Terrace landing (11,10) edge 1 <-> keep pad (12,10) edge 3, both H=+8
            { from: [tTerraceW, 2], to: [tTerraceE, 2], fromEdge: 1, toEdge: 3, bidirectional: true },
            // Approach road (9,10) edge 2 (south) <-> underpass ground (9,11) edge 0 (north), both H=0
            { from: [tApproach, 0], to: [tOverlap, 0], fromEdge: 2, toEdge: 0, bidirectional: true },
        ],
        spills: [
            {
                id: 'lagoon-canal-spillway',
                upper: [tLagoon, 1],
                lower: [tCanal, 1],
                edge: [[0, 256], [256, 256]],
                frames: 4,
            },
        ],
    };
}
