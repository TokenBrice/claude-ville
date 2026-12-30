// ── Candlemas Waltz ── the feast of candles, danced slowly in a warm room: a
// 16-bar waltz in A minor. The tune opens a fifth, or a sixth, on the second
// beat and swirls back down in eighths; the first strain turns through i–VI
// and III–VII to a G♯ cadence, the second opens in C, crests on the high A
// over iv and settles home. The lute sings it over a bowed counter and the
// harp's waltz; the whistle joins in the second strain only.

import { cadenceKit, piece } from '../ScoreKit.js';

const KEY = { tonic: 'A', mode: 'minor' };
const { tag, deceptive } = cadenceKit(KEY, 3);

export default piece({
    name: 'candlemasWaltz', title: 'Candlemas Waltz', family: 'night', bpm: 92, beatsPerBar: 3, engine: 'waltz',
    key: KEY, phases: ['night'], energy: [1, 2], feel: 'straight',
    arrangement: { lead: ['lute', 0, { trimDb: -2.2 }], counter: ['fiddle'], engine: ['harp', 0, { trimDb: -2.2 }], descant: ['whistle', 0, { trimDb: -1.0 }] },
    chords: [
        'Am', 'F', 'C', 'G', 'Am', 'F', 'E', 'Am',
        'C', 'G', 'Dm', 'Am', 'F', 'C', 'E', 'Am',
    ],
    melody: [
        [0, 1], [7, 1.5], [5, 0.5],
        [3, 0.5], [2, 0.5], [3, 0.5], [5, 0.5], [0, 1],
        [-2, 1], [7, 1.5], [3, 0.5],
        [5, 0.5], [7, 0.5], [5, 0.5], [2, 0.5], [-2, 1],
        [0, 1], [7, 1.5], [5, 0.5],
        [3, 0.5], [2, 0.5], [3, 0.5], [5, 0.5], [0, 1],
        [2, 0.5], [3, 0.5], [5, 0.5], [2, 0.5], [-1, 1],
        [0, 2], [null, 1],
        [3, 0.5], [7, 0.5], [10, 1.5], [7, 0.5],
        [5, 1], [2, 0.5], [5, 0.5], [10, 1],
        [12, 1.5], [10, 0.5], [8, 0.5], [5, 0.5],
        [7, 2], [3, 1],
        [8, 1.5], [7, 0.5], [5, 0.5], [3, 0.5],
        [7, 1], [3, 1], [-2, 1],
        [-1, 0.5], [2, 0.5], [7, 1], [5, 0.5], [2, 0.5],
        [0, 3],
    ],
    counterNotes: [
        [-9, 3], [-12, 3],
        [-9, 3], [-10, 2], [-7, 1],
        [-9, 3], [-12, 3],
        [-13, 2], [-10, 1], [-9, 3],
        [-5, 3], [-10, 1], [-7, 2],
        [-4, 2], [-7, 1], [-9, 3],
        [-9, 3], [-9, 3],
        [-10, 1], [-13, 2], [-9, 3],
    ],
    bass: [
        [-24, 3], [-28, 2], [-33, 1],
        [-33, 2], [-26, 1], [-26, 3],
        [-24, 3], [-28, 2], [-33, 1],
        [-29, 2], [-22, 1], [-24, 2], [-17, 1],
        [-21, 3], [-26, 2], [-19, 1],
        [-31, 2], [-24, 1], [-24, 3],
        [-28, 1], [-21, 2], [-21, 3],
        [-29, 2], [-25, 1], [-24, 2], [-17, 1],
    ],
    descantNotes: [
        [null, 3], [null, 3],
        [null, 3], [null, 3],
        [null, 3], [null, 3],
        [null, 3], [null, 3],
        [19, 2], [null, 1], [null, 1], [17, 2],
        [17, 3], [15, 2], [19, 1],
        [12, 2], [null, 1], [15, 1], [19, 2],
        [14, 2], [null, 1], [15, 2], [null, 1],
    ],
    grammar: ['a1', 'a2', 'a1', 'a3', 'b1', 'b2', 'b3', 'close'],
    variations: {
        a1: [
            { kind: 'swirl', melody: [[0, 0.5], [2, 0.5], [3, 1], [7, 1], [5, 0.5], [3, 0.5], [2, 0.5], [3, 0.5], [0, 1]] },
            {
                kind: 'breath', melody: [[0, 1], [7, 2], [3, 1.5], [5, 0.5], [0, 1]],
                bass: [[-24, 3], [-28, 2], [-21, 1]],
                counterNotes: [[-5, 2], [-9, 1], [-12, 1], [-9, 2]],
            },
        ],
        a2: [
            { kind: 'climb', melody: [[-2, 0.5], [3, 0.5], [7, 1.5], [5, 0.5], [2, 0.5], [5, 0.5], [10, 1], [5, 1]] },
            { kind: 'breath', melody: [[-2, 1], [7, 2], [5, 1.5], [3, 0.5], [2, 1]] },
        ],
        a3: [
            { kind: 'rise', melody: [[-5, 0.5], [-1, 0.5], [2, 1], [5, 1], [3, 0.5], [2, 0.5], [0, 2]] },
            { kind: 'sigh', melody: [[2, 1], [7, 1.5], [5, 0.5], [3, 1.5], [2, 0.5], [0, 1]] },
        ],
        b1: [
            { kind: 'turn', melody: [[7, 1], [10, 1.5], [7, 0.5], [5, 0.5], [7, 0.5], [5, 0.5], [2, 0.5], [10, 1]] },
            { kind: 'seventh', melody: [[3, 1], [10, 2], [8, 1.5], [5, 0.5], [2, 1]] },
        ],
        b2: [
            { kind: 'climb', melody: [[8, 1.5], [10, 0.5], [12, 1], [7, 0.5], [5, 0.5], [3, 0.5], [5, 0.5], [7, 1]] },
            {
                kind: 'breath', melody: [[12, 2], [8, 1], [7, 1.5], [3, 0.5], [0, 1]],
                bass: [[-31, 2], [-24, 1], [-24, 2], [-21, 1]],
                counterNotes: [[-4, 3], [-5, 1], [-9, 2]],
            },
        ],
        b3: [
            { kind: 'leap', melody: [[0, 0.5], [3, 0.5], [8, 1.5], [3, 0.5], [7, 0.5], [5, 0.5], [3, 1], [-2, 1]] },
            { kind: 'breath', melody: [[8, 2], [3, 1], [7, 1.5], [5, 0.5], [3, 1]] },
        ],
        close: [
            { kind: 'low', melody: [[-5, 0.5], [-1, 0.5], [2, 1], [5, 0.5], [2, 0.5], [0, 2], [null, 1]] },
            { kind: 'fall', melody: [[7, 1.5], [5, 0.5], [2, 0.5], [-1, 0.5], [0, 3]] },
        ],
    },
    phraseEnds: [{ bar: 7, ...deceptive }, { bar: 15, ...deceptive }],
    interlude: {
        chords: ['C', 'G', 'Dm', 'Am', 'F', 'C', 'E', 'Am'],
        melody: [
            [7, 2], [10, 1], [5, 3],
            [8, 2], [12, 1], [7, 3],
            [3, 2], [8, 1], [7, 2], [3, 1],
            [2, 2], [-1, 1], [0, 3],
        ],
        counterNotes: [
            [-9, 3], [-10, 3], [-12, 3], [-9, 3],
            [-12, 3], [-14, 3], [-13, 3], [-9, 3],
        ],
        bass: [
            [-21, 3], [-26, 3], [-31, 2], [-24, 1], [-24, 2], [-29, 1],
            [-28, 3], [-33, 3], [-29, 2], [-22, 1], [-24, 3],
        ],
    },
    tag,
    colour: { add9: null, borrowedIv: null, sixth: null },
    percussion: {
        forge: [0.24, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        archive: [0, 0, 0, 0, 0.28, 0, 0, 0, 0.28, 0, 0, 0],
        mine: [0.42, 0, 0, 0, 0, 0, 0, 0, 0.22, 0, 0, 0],
        taskboard: [0, 0, 0, 0, 0, 0, 0, 0, 0.24, 0, 0, 0],
        portal: [0.36, 0, 0, 0, 0.24, 0, 0, 0, 0.3, 0, 0, 0],
        command: [0.34, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        harbor: [0.3, 0, 0, 0, 0, 0, 0.24, 0, 0, 0, 0, 0],
    },
});
