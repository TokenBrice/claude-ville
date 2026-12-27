import assert from 'node:assert/strict';
import test from 'node:test';
import { COAST_FIELD_FLAGS, MAX_CONTACT_GAP } from '../../claudeville/src/presentation/character-mode/CoastBake.js';
import { BAND_HEIGHT, GroundCueRecorder, insertGroundCueRecords, SWATCH_X } from '../../claudeville/src/presentation/character-mode/GroundCueRecords.js';
import { GPU_RECORD_FLAGS } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';
import { insertBodyReflectionRecords } from '../../claudeville/src/presentation/character-mode/WaterReflections.js';

// A document whose canvases remember only the swatch column: row -> colour.
function installCanvas(t) {
    const previous = globalThis.document;
    t.after(() => { globalThis.document = previous; });
    const log = { canvases: 0, clears: 0 };
    globalThis.document = {
        createElement() {
            log.canvases++;
            let width = 0;
            let height = 0;
            const swatches = new Map();
            const clear = () => { log.clears++; swatches.clear(); };
            const ctx = {
                fillStyle: '',
                fillRect(x, y) { if (x === SWATCH_X) swatches.set(y, this.fillStyle); },
                clearRect: clear,
            };
            return {
                swatches,
                get width() { return width; },
                set width(value) { width = value; clear(); },
                get height() { return height; },
                set height(value) { height = value; clear(); },
                getContext: () => ctx,
            };
        },
    };
    return log;
}

// Distinct colours that survive the 5-bit snap unchanged.
const snapped = five => (five << 3) | (five >> 2);
const colorAt = index => '#' + [index & 31, (index >> 5) & 31, (index >> 10) & 31]
    .map(five => snapped(five).toString(16).padStart(2, '0')).join('');

function drawFrame(recorder, first, count) {
    recorder.begin(null);
    for (let i = 0; i < count; i++) {
        recorder.fillStyle = colorAt(first + i);
        recorder.fillRect(i * 40, 0, 8, 8);
    }
    return recorder.end();
}

const swatchOf = record => record.source.swatches.get(Math.floor(record.sy));

test('the cue atlas holds 256 colours in one frame and never moves a band mid-frame', t => {
    installCanvas(t);
    const recorder = new GroundCueRecorder();
    const records = drawFrame(recorder, 0, 256);
    assert.equal(records.length, 256);
    records.forEach((record, i) => assert.equal(swatchOf(record), colorAt(i), `record ${i} keeps its own colour`));
    assert.equal(recorder.atlas.canvas.height, 256 * BAND_HEIGHT);
    assert.ok(records.every(record => record.sourceHeight === 256 * BAND_HEIGHT
        && record.textureRevision === recorder.atlas.revision), 'every record carries the final atlas');

    const { revision } = recorder.atlas;
    drawFrame(recorder, 0, 256);
    assert.equal(recorder.atlas.revision, revision, 'a settled palette uploads nothing');
});

test('colours past a full atlas take the nearest band and leave the others alone', t => {
    const log = installCanvas(t);
    const recorder = new GroundCueRecorder();
    const records = drawFrame(recorder, 0, 300);
    assert.equal(records.length, 300);
    for (let i = 0; i < 256; i++) assert.equal(swatchOf(records[i]), colorAt(i));
    const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
    for (let i = 256; i < 300; i++) {
        const [r, g, b] = rgb(colorAt(i));
        const [r2, g2, b2] = rgb(swatchOf(records[i]));
        // Colour i is one 5-bit green step from colour i - 32.
        assert.ok(Math.abs(r - r2) + Math.abs(g - g2) + Math.abs(b - b2) <= 24, `${colorAt(i)} drew as ${swatchOf(records[i])}`);
    }
    // All 256 bands are live, so no later frame repaints or re-uploads.
    const { revision } = recorder.atlas;
    const { clears } = log;
    for (let frame = 0; frame < 5; frame++) drawFrame(recorder, 0, 300);
    assert.equal(recorder.atlas.revision, revision);
    assert.equal(log.clears, clears);
});

test('a full atlas drops unused bands at the next begin, at most once per cooldown', t => {
    const log = installCanvas(t);
    const recorder = new GroundCueRecorder();
    drawFrame(recorder, 0, 256);
    // Ten live colours and one the full atlas cannot take.
    const live = () => {
        recorder.fillStyle = colorAt(5000);
        recorder.fillRect(0, 100, 8, 8);
    };
    recorder.begin(null);
    for (let i = 0; i < 10; i++) {
        recorder.fillStyle = colorAt(i);
        recorder.fillRect(i * 40, 0, 8, 8);
    }
    const { revision } = recorder.atlas;
    live();
    recorder.end();
    assert.equal(recorder.atlas.revision, revision, 'the overflowing frame itself resets nothing');

    recorder.begin(null);
    assert.deepEqual([...recorder.atlas.canvas.swatches.values()], Array.from({ length: 10 }, (_, i) => colorAt(i)));
    assert.ok(recorder.atlas.revision > revision);
    live();
    const [record] = recorder.end();
    assert.equal(swatchOf(record), colorAt(5000), 'the turned-away colour gets its own band');

    // A palette that churns 260 new colours a frame cannot thrash the atlas.
    for (let frame = 0; frame < 3; frame++) drawFrame(recorder, 6000 + frame * 260, 260);
    const settled = log.clears;
    const churned = recorder.atlas.revision;
    for (let frame = 3; frame < 60; frame++) drawFrame(recorder, 6000 + frame * 260, 260);
    assert.equal(log.clears, settled);
    assert.equal(recorder.atlas.revision, churned);
});

test('dots join runs across all 256 atlas bands via 8-bit w0 packing and respect maxTextureSize', t => {
    installCanvas(t);
    const recorder = new GroundCueRecorder();
    // Fill 80 retired colours first, then draw active dots on high bands past 63.
    drawFrame(recorder, 0, 256);
    for (const index of [0, 63, 64, 127, 128, 255]) {
        recorder.begin(null);
        recorder.fillStyle = colorAt(index);
        for (let i = 0; i < 6; i++) recorder.fillRect(i * 2, 0, 1, 1);
        const records = recorder.end();
        assert.equal(records.length, 1, `band ${index} joins a single dot run`);
        assert.equal(Boolean(records[0].flags & GPU_RECORD_FLAGS.cueRun), true);
        const head = records[0].sx;
        assert.ok(head >= 0 && head < 2 ** 24, 'w0 stays exact in float32');
        const decodedBand = (head & 63) | (((head >> 22) & 3) << 6);
        assert.equal(decodedBand, index, `band ${index} decodes identically`);
    }

    // A 4096-texel GPU caps the atlas at 128 bands and falls back cleanly.
    const smallGpu = new GroundCueRecorder({ maxTextureSize: 4096 });
    const records = drawFrame(smallGpu, 0, 160);
    assert.equal(records.length, 160);
    assert.equal(smallGpu.atlas.maxBands, 128);
    assert.equal(smallGpu.atlas.canvas.height, 128 * BAND_HEIGHT);
});

test('saved states and subpaths recycle, and a rotated rect keeps the open path', t => {
    installCanvas(t);
    const recorder = new GroundCueRecorder();
    const frame = () => {
        recorder.begin(null);
        recorder.save();
        recorder.translate(10, 20);
        recorder.setLineDash([4, 2]);
        recorder.save();
        recorder.scale(2, 2);
        recorder.setLineDash([]);
        recorder.restore();
        assert.deepEqual([...recorder._t], [1, 0, 0, 1, 10, 20]);
        assert.deepEqual(recorder.getLineDash(), [4, 2]);
        recorder.restore();
        recorder.restore();
        assert.deepEqual([...recorder._t], [1, 0, 0, 1, 0, 0]);
        assert.deepEqual(recorder.getLineDash(), []);
        recorder.beginPath();
        recorder.moveTo(0.5, 0.5);
        recorder.lineTo(32.5, 0.5);
        recorder.save();
        recorder.rotate(0.5);
        recorder.fillRect(50, 50, 6, 6);
        recorder.strokeRect(50, 50, 6, 6);
        recorder.restore();
        const before = recorder.records.length;
        recorder.stroke();
        assert.ok(recorder.records.slice(before).every(record => record.y === 0 && record.height === 1));
        return recorder.end().map(({ x, y, width, height, sx, sy }) => [x, y, width, height, sx, sy]);
    };
    const first = frame();
    const states = recorder._stack.slice();
    const held = () => new Set([...recorder._spare, ...recorder._subpaths, ...recorder._rectPath]);
    const paths = held();
    for (let i = 0; i < 20; i++) assert.deepEqual(frame(), first);
    assert.deepEqual(recorder._stack.map((state, i) => state === states[i]), states.map(() => true));
    assert.equal(held().size, paths.size);
});

test('the record pool shrinks after a sustained quiet spell only', t => {
    installCanvas(t);
    const recorder = new GroundCueRecorder();
    const draw = count => {
        recorder.begin(null);
        recorder.fillStyle = '#ffffff';
        for (let i = 0; i < count; i++) recorder.fillRect(i * 40, 0, 8, 8);
        recorder.end();
    };
    draw(4000);
    for (let i = 0; i < 300; i++) draw(10);
    assert.equal(recorder._pool.length, 4000);
    for (let i = 0; i < 1200; i++) draw(10);
    assert.equal(recorder._pool.length, 256);
    draw(300);
    assert.equal(recorder.records.length, 300);
});

test('ground cues merge after the terrain band without touching the source list', () => {
    const ordered = ['terrain:static', 'ground:offshore:a', 'ground:semantics', 'ground:shadow', 'agent:a'].map(id => ({ id }));
    const source = ordered.slice();
    const cues = [{ id: 'ground:cue', n: 0 }, { id: 'ground:cue', n: 1 }];
    const merged = insertGroundCueRecords(ordered, cues);
    assert.deepEqual(merged, [...source.slice(0, 3), ...cues, ...source.slice(3)]);
    assert.deepEqual(ordered, source);
    assert.equal(insertGroundCueRecords(ordered, []), ordered);
    assert.equal(insertGroundCueRecords(ordered, null), ordered);
});

// --- reflections -------------------------------------------------------

const { water, covered } = COAST_FIELD_FLAGS;

// The pre-optimization algorithm, kept as the parity reference.
function referenceReflections(renderer, records) {
    const agentIdOf = record => {
        const id = String(record.id || '');
        return id.startsWith('agent:') ? record.stableKey || id.split(':')[1] || null : null;
    };
    const field = renderer._coastBake?.waterFields;
    const candidates = [];
    const seen = new Set();
    for (const record of records) {
        const agentId = agentIdOf(record);
        if (!agentId || seen.has(agentId)) continue;
        seen.add(agentId);
        const sprite = renderer.agentSprites.get(agentId);
        if (!sprite || !Number.isFinite(sprite.x) || !Number.isFinite(sprite.y)) continue;
        let gap = 0;
        for (; gap <= MAX_CONTACT_GAP; gap++) {
            const x = sprite.x, y = sprite.y + gap;
            if (field) {
                const col = Math.floor((x - field.x) / 2), row = Math.floor((y - field.y) / 2);
                if (col >= 0 && row >= 0 && col < field.cols && row < field.rows
                    && (field.coastField[(row * field.cols + col) * 2 + 1] & (water | covered)) === water) break;
            } else if (renderer._coastField.signedDistanceAtWorld(x, y) > 0) break;
        }
        if (gap <= MAX_CONTACT_GAP) candidates.push({ agentId, sprite, gap, distance: Math.hypot(sprite.x - renderer.camera.x, sprite.y - renderer.camera.y) });
    }
    candidates.sort((a, b) => a.distance - b.distance);
    const chosen = new Map(candidates.slice(0, 12).map(candidate => [candidate.agentId, candidate]));
    const twins = [];
    for (const record of records) {
        const candidate = chosen.get(agentIdOf(record));
        if (!candidate || !(record.height > 0) || !(record.sh > 0)) continue;
        const { sprite, gap } = candidate;
        const lift = Math.round(Math.max(0, Number(sprite._currentBridgeLift?.()) || 0));
        const height = Math.max(1, Math.min(record.height, Math.round(sprite.y - lift - record.y) + 1));
        twins.push({
            ...record,
            id: `ground:reflect:${record.id}`,
            y: 2 * gap + (record.sharedLayer ? 2 * (sprite.y + 1 - height) - record.y : record.y + 2 * lift),
            height,
            sh: record.sh * height / record.height,
            reflect: true, writesDepth: false, depthSortY: null, footY: -1, frontCornerX: 0, frontCornerY: -1,
            ownerSlot: 0, emissive: 0, occluder: 0,
            sidecarKey: record.recolorIndex ? record.sidecarKey : '',
            materialSource: record.recolorIndex ? record.materialSource : null,
            emissiveSource: null, occluderSource: null,
        });
    }
    const at = records.findIndex(({ id }) => id !== 'terrain:static' && !String(id || '').startsWith('ground:'));
    const split = at < 0 ? records.length : at;
    return [...records.slice(0, split), ...twins, ...records.slice(split)];
}

function random(seed) {
    let state = seed;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 2 ** 32;
    };
}

// N bodies over a 1200x800 world: water right of `shoreX`, a covered deck in it.
function crowd(count, { shoreX = 900, seed = 7, withField = true } = {}) {
    const next = random(seed);
    const cols = 600, rows = 400;
    const coastField = new Uint8Array(cols * rows * 2);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        if (c * 2 >= shoreX) coastField[(r * cols + c) * 2 + 1] = water | (r > 100 && r < 140 ? covered : 0);
        // Ponds too small to fill a block.
        else if (shoreX < 1200 && c % 50 === 7 && r % 40 === 3) coastField[(r * cols + c) * 2 + 1] = water;
    }
    const agentSprites = new Map();
    const records = [{ id: 'terrain:static' }, { id: 'ground:haze' }];
    const bodies = [];
    for (let i = 0; i < count; i++) {
        const id = `s${i}`;
        const x = -20 + next() * 1240, y = -20 + next() * 840;
        const sprite = { x, y, agent: { id }, _currentBridgeLift: i % 5 ? undefined : () => 6 };
        agentSprites.set(id, sprite);
        // Every ninth body is culled: a sprite with no record this frame.
        if (i % 9 === 0) continue;
        records.push({ id: `ground:shadow:${id}` });
        const body = { id: `agent:${id}`, stableKey: i % 7 ? id : undefined, x: x - 46, y: y - 80, width: 92, height: 92,
            sw: 92, sh: 92, emissive: 0.4, footY: y, sidecarKey: 'k', materialSource: { i }, recolorIndex: i % 2 === 0 };
        bodies.push(body, { ...body, id: `agent:${id}:hat`, sharedLayer: true, height: 20, sh: 20, y: y - 90 });
        if (i % 3 === 0) bodies.push({ ...body, id: `agent:mark:${id}`, stableKey: `agent:mark:${id}` });
    }
    records.push({ id: 'building:forge' }, ...bodies);
    return {
        records,
        renderer: {
            agentSprites,
            camera: { x: 700 + next() * 200, y: 400 },
            _coastField: { signedDistanceAtWorld: x => (x - shoreX) / 32 },
            _coastBake: withField ? { waterFields: { x: 0, y: 0, cols, rows, coastField } } : null,
        },
    };
}

test('reflections match the reference record for record at N=500', () => {
    for (let seed = 1; seed <= 12; seed++) {
        for (const options of [{ seed }, { seed, withField: false }, { seed, shoreX: 1190 }]) {
            const { renderer, records } = crowd(500, options);
            const expected = referenceReflections(renderer, records);
            const source = records.slice();
            assert.ok(expected.length > records.length);
            assert.deepEqual(insertBodyReflectionRecords(renderer, records), expected);
            assert.deepEqual(records, source, 'the source list is untouched');
            // A second frame on warm blocks and reused scratch agrees.
            renderer.camera.x -= 300;
            assert.deepEqual(insertBodyReflectionRecords(renderer, records), referenceReflections(renderer, records));
        }
    }
    const { renderer, records } = crowd(500, { shoreX: 1200 });
    assert.equal(insertBodyReflectionRecords(renderer, records), records, 'an inland crowd returns the list itself');
});

test('an inland crowd of 500 reads neither coast cells nor records once its blocks are known', t => {
    const { renderer, records } = crowd(500, { shoreX: 1200 });
    const { waterFields } = renderer._coastBake;
    // Bodies above the field's top edge always walk the gap into it.
    for (const sprite of renderer.agentSprites.values()) sprite.y = Math.abs(sprite.y);
    let reads = 0;
    waterFields.coastField = new Proxy(waterFields.coastField, { get(target, key) { reads++; return target[key]; } });
    assert.equal(insertBodyReflectionRecords(renderer, records), records);
    assert.ok(reads > 0, 'the first frame classifies the blocks it meets');
    reads = 0;
    const sealed = new Proxy(records, {
        get(target, key) {
            assert.equal(key, 'length', 'no record is read');
            return target[key];
        },
    });
    assert.equal(insertBodyReflectionRecords(renderer, sealed), sealed);
    assert.equal(reads, 0, 'later frames read no coast cell');

    // Timing is reported, not asserted: a loaded machine must not fail this.
    for (const [name, scene] of [['inland', crowd(500, { shoreX: 1200 })], ['coastal', crowd(500)]]) {
        const time = run => {
            for (let i = 0; i < 300; i++) run(scene.renderer, scene.records);
            const started = performance.now();
            for (let i = 0; i < 300; i++) run(scene.renderer, scene.records);
            return (performance.now() - started) / 300 * 1000;
        };
        t.diagnostic(`${name} N=500: reference ${time(referenceReflections).toFixed(1)} us, now ${time(insertBodyReflectionRecords).toFixed(1)} us`);
    }
});
