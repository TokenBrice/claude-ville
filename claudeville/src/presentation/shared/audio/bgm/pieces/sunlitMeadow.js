// ── Sunlit Meadow ── the first warm hour over the grass, a slow waltz in D.
// The hook opens like a gate: a sixth up from the low A to F♯5, then steps
// back down; its echo reaches a fourth, its answer climbs to G5 and comes
// home. The B strain murmurs low in lilted eighths (G, then Em a third
// under it) until a rising A chord hands the hook back. The harp answers in
// the tune's breaths; the whistle waits for the B strain. Lute, harp and the
// marimba's waltz, lilted.

import { cadenceKit, piece } from '../ScoreKit.js';

const KEY = { tonic: 'D', mode: 'major' };
const { tag, deceptive } = cadenceKit(KEY, 3);

export default piece({
    name: 'sunlitMeadow', title: 'Sunlit Meadow', family: 'day', bpm: 78, beatsPerBar: 3, engine: 'waltz',
    key: KEY, phases: ['dawn', 'day', 'dusk'], energy: [0, 1], feel: 'lilt',
    arrangement: { lead: ['lute'], counter: ['harp'], engine: ['marimba'], descant: ['whistle'] },
    pickup: [[-7, 0.5], [-3, 0.5]],
    chords: [
        'D', 'G', 'D', 'A', 'Bm', 'G', 'A', 'D',
        'G', 'D', 'Em', 'A', 'D', 'G', 'A', 'D',
    ],
    melody: [
        [0, 1], [9, 1.5], [7, 0.5],
        [5, 1.5], [4, 0.5], [2, 1],
        [0, 1], [5, 1.5], [4, 0.5],
        [7, 2], [null, 1],
        [2, 1], [9, 1.5], [7, 0.5],
        [5, 1], [10, 1.5], [9, 0.5],
        [7, 1.5], [5, 0.5], [4, 1],
        [5, 2], [null, 1],
        [2, 0.5], [4, 0.5], [5, 1], [2, 1],
        [0, 2], [-3, 1],
        [-2, 0.5], [0, 0.5], [2, 1], [-2, 1],
        [0, 1], [4, 1], [7, 1],
        [0, 1], [9, 1.5], [7, 0.5],
        [5, 1.5], [4, 0.5], [2, 1],
        [0, 1], [7, 1.5], [4, 0.5],
        [5, 2], [null, 1],
    ],
    counterNotes: [
        [-3, 3], [-2, 3],
        [-3, 3], [-5, 1], [-8, 1], [-5, 1],
        [-7, 3], [-2, 3],
        [-5, 3], [-3, 1], [-2, 1], [0, 1],
        [-2, 3], [-7, 3],
        [-5, 3], [-8, 2], [-5, 1],
        [-3, 3], [-2, 3],
        [-5, 3], [-3, 3],
    ],
    bass: [
        [-19, 1], [-24, 2], [-26, 2], [-22, 1],
        [-19, 2], [-12, 1], [-24, 3],
        [-22, 3], [-26, 2], [-22, 1],
        [-24, 2], [-17, 1], [-19, 2], [-24, 1],
        [-26, 2], [-19, 1], [-31, 2], [-27, 1],
        [-29, 3], [-24, 2], [-20, 1],
        [-19, 1], [-24, 2], [-26, 2], [-22, 1],
        [-20, 2], [-24, 1], [-19, 3],
    ],
    descantNotes: [
        [null, 3], [null, 3],
        [null, 3], [null, 3],
        [null, 3], [null, 3],
        [null, 3], [null, 3],
        [10, 3], [9, 2], [12, 1],
        [10, 2], [7, 1], [12, 3],
        [null, 1], [12, 2], [14, 2], [10, 1],
        [12, 2], [10, 1], [9, 2], [null, 1],
    ],
    grammar: ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'a1', 'close'],
    variations: {
        a1: [
            { kind: 'passing', melody: [[0, 0.5], [5, 0.5], [9, 1.5], [7, 0.5], [5, 1], [4, 0.5], [5, 0.5], [2, 1]] },
            { kind: 'turn', melody: [[0, 1], [9, 1], [7, 0.5], [9, 0.5], [5, 1.5], [4, 0.5], [2, 1]] },
        ],
        a2: [
            { kind: 'turn', melody: [[0, 1], [5, 1], [4, 0.5], [5, 0.5], [7, 2], [null, 1]], bass: [[-31, 2], [-24, 1], [-24, 2], [-29, 1]] },
            { kind: 'reach', melody: [[0, 0.5], [2, 0.5], [5, 1.5], [4, 0.5], [7, 1], [12, 1], [null, 1]] },
        ],
        a3: [
            { kind: 'turn', melody: [[2, 1], [9, 1], [7, 0.5], [9, 0.5], [5, 1], [10, 1.5], [9, 0.5]] },
            { kind: 'climb', melody: [[2, 0.5], [5, 0.5], [9, 1.5], [7, 0.5], [5, 0.5], [7, 0.5], [10, 1.5], [9, 0.5]] },
        ],
        a4: [
            { kind: 'settle', melody: [[7, 1.5], [5, 0.5], [4, 1], [5, 1], [0, 1], [-3, 1]], counterNotes: [[-5, 3], [-7, 3]] },
            { kind: 'turn', melody: [[7, 0.5], [9, 0.5], [7, 0.5], [5, 0.5], [4, 1], [5, 2], [null, 1]] },
        ],
        b1: [
            { kind: 'turn', melody: [[2, 1], [4, 0.5], [5, 0.5], [2, 1], [0, 2], [-3, 1]] },
            { kind: 'murmur', melody: [[2, 0.5], [4, 0.5], [5, 0.5], [4, 0.5], [2, 1], [0, 1], [-2, 0.5], [0, 0.5], [-3, 1]] },
        ],
        b2: [
            { kind: 'turn', melody: [[-2, 0.5], [0, 0.5], [2, 0.5], [0, 0.5], [-2, 1], [0, 1], [4, 1], [7, 1]] },
            { kind: 'run', melody: [[-2, 1], [2, 1.5], [-2, 0.5], [0, 0.5], [2, 0.5], [4, 1], [7, 1]], bass: [[-29, 2], [-26, 1], [-24, 3]] },
        ],
        close: [
            { kind: 'passing', melody: [[0, 1], [7, 1], [5, 0.5], [4, 0.5], [5, 2], [null, 1]] },
            { kind: 'low', melody: [[0, 1], [4, 1.5], [7, 0.5], [5, 3]] },
        ],
    },
    phraseEnds: [{ bar: 7, ...deceptive }, { bar: 15, ...deceptive }],
    interlude: {
        chords: [
            'G', 'D', 'Em', 'A', 'D', 'G', 'A', 'D',
        ],
        melody: [
            [5, 3],
            [0, 3],
            [-2, 2], [2, 1],
            [4, 3],
            [9, 3],
            [5, 2], [2, 1],
            [7, 3],
            [5, 3],
        ],
        counterNotes: [
            [-2, 3], [-3, 3], [-5, 3], [-5, 3],
            [-3, 3], [-2, 3], [-8, 3], [-3, 3],
        ],
        bass: [
            [-26, 3], [-27, 3], [-29, 3], [-24, 3],
            [-19, 3], [-22, 3], [-24, 3], [-31, 3],
        ],
    },
    tag,
    // No borrowed iv: the close is V–I, with no IV to darken.
    colour: { add9: { chords: ['A', 'Dadd9'] }, borrowedIv: null, sixth: { chords: ['A', 'D6'] } },
    percussion: {
        forge: [0, 0, 0, 0, 0, 0, 0, 0, 0.2, 0, 0, 0],
        archive: [0.3, 0, 0, 0, 0, 0, 0, 0, 0.2, 0, 0, 0],
        mine: [0.35, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        taskboard: [0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0, 0, 0],
        portal: [0, 0, 0, 0, 0.35, 0, 0.15, 0, 0.35, 0, 0, 0],
        command: [0.25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        harbor: [0, 0, 0, 0, 0.3, 0, 0, 0, 0.3, 0, 0, 0],
    },
});
