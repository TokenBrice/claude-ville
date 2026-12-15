import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { AgentGpuOverlayRenderer } from '../../claudeville/src/presentation/character-mode/AgentGpuOverlayRenderer.js';
import { contactShadowStamp, resolveGroundMarks } from '../../claudeville/src/presentation/character-mode/AgentGroundMarks.js';
import {
    lampSilhouetteFor, pointCastFor, setFrameCastLighting, setFramePointCastLights, setLampSilhouetteMode,
} from '../../claudeville/src/presentation/character-mode/RakingLight.js';
import { GpuAlbedoPage } from '../../claudeville/src/presentation/character-mode/gpu/GpuAlbedoPage.js';
import { buildStableGpuBatches, gpuRecordPageable } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldPolicy.js';

const night = { key: 'night', rake: 0 };
const lamp = (id, x, y, radius = 200) => ({ id, x, y, radius, intensity: 1, role: 'fixture' });
const originalDocument = globalThis.document;
let canvases = 0;
let writes = 0;
function makeCanvas() {
    canvases++;
    const canvas = {};
    const ctx = {
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        getImageData() { assert.fail('unexpected canvas readback'); },
        putImageData(image, x, y) {
            assert.equal(x, 0);
            assert.equal(y, 0);
            assert.equal(image.data.length, canvas.width * canvas.height * 4);
            writes++;
            canvas.data = image.data;
        },
    };
    canvas.getContext = () => ctx;
    return canvas;
}

before(() => { globalThis.document = { createElement: makeCanvas }; });
after(() => {
    if (originalDocument) globalThis.document = originalDocument;
    else delete globalThis.document;
});
afterEach(() => {
    setLampSilhouetteMode(false);
    setFrameCastLighting(null);
    setFramePointCastLights([], 0);
});

function pixel(canvas, x, y) {
    x += canvas.__anchorX ?? 0;
    y += canvas.__anchorY ?? 0;
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return [0, 0, 0, 0];
    const i = 4 * (y * canvas.width + x);
    return canvas.data.subarray(i, i + 4);
}

// Include rounding after the first draw over every possible terrain byte.
function checkBackgrounds(under, over, target) {
    const blend = (src, channel, dst) => Math.round(src[channel] * src[3] / 255)
        + Math.round(dst * (1 - src[3] / 255));
    for (let c = 0; c < 3; c++) {
        for (let bg = 0; bg < 256; bg++) {
            const two = blend(over, c, blend(under, c, bg));
            assert.ok(Math.abs(two - blend(target, c, bg)) <= 1);
        }
    }
}

test('two lamp layers reproduce the stronger course in straight and premultiplied RGBA8 without readbacks', () => {
    const overlaps = new Set();
    let ties = 0;
    let dense = 0;
    for (let w = 14; w <= 40; w += 2) {
        const bare = contactShadowStamp(w, night);
        for (const d of [10, 65, 95, 158]) {
            for (const angle of [0, 0.6, 1.57, 2.4, -1.2, -2.9]) {
                setFramePointCastLights([lamp('l', -d * Math.cos(angle), -d * Math.sin(angle) / 2)], 1);
                const point = pointCastFor({}, 0, 0, w, night);
                const merged = contactShadowStamp(w, night, point);
                const marks = resolveGroundMarks({ x: 0, y: -1, contentWidth: w / 0.84 });
                assert.deepEqual(marks.map(m => m.kind), ['shadow', 'cast']);
                for (const mark of marks) {
                    assert.equal(mark.x, -mark.stamp.__anchorX);
                    assert.equal(mark.y, -mark.stamp.__anchorY);
                }
                const [base, top] = marks.map(m => m.stamp);
                for (let y = -merged.__anchorY; y < merged.height - merged.__anchorY; y++) {
                    for (let x = -merged.__anchorX; x < merged.width - merged.__anchorX; x++) {
                        const contact = pixel(bare, x, y);
                        const trail = pixel(point.canvas, x - point.offsetX, y - point.offsetY);
                        const target = trail[3] >= contact[3] ? trail : contact;
                        if (contact[3] === 96 && trail[3] === 96) ties++;
                        if (contact[3] === 188 && trail[3] === 191) dense++;
                        const under = pixel(base, x, y);
                        const over = pixel(top, x, y);
                        const actual = pixel(merged, x, y);
                        const keep = 1 - over[3] / 255;
                        const alpha = over[3] + under[3] * keep;
                        assert.equal(actual[3], target[3]);
                        assert.equal(Math.round(alpha), target[3]);
                        if (!alpha) continue;
                        if (under[3] && !overlaps.has(over[3] * 256 + over[0])) {
                            overlaps.add(over[3] * 256 + over[0]);
                            checkBackgrounds(under, over, target);
                        }
                        for (let c = 0; c < 3; c++) {
                            assert.equal(actual[c], target[c]);
                            const straight = (over[c] * over[3] + under[c] * under[3] * keep) / alpha;
                            assert.equal(Math.round(straight), target[c]);
                            const premul = Math.round(over[c] * over[3] / 255) + Math.round(under[c] * under[3] / 255) * keep;
                            assert.equal(Math.round(premul), Math.round(target[c] * target[3] / 255));
                        }
                    }
                }
            }
        }
    }
    assert.ok(ties > 0 && dense > 0);
    assert.equal(overlaps.size, 7);
});

test('clipped and merged sun stamps require no canvas readback', () => {
    const sun = { key: 'sun', clip: true, base: night, rake: 1, angle: 0.3, color: [34, 21, 42] };
    setFrameCastLighting(sun);
    assert.equal(resolveGroundMarks({ x: 0, y: 0, contentWidth: 30 })[1].sunCast, true);
    assert.ok(contactShadowStamp(24, sun));
});

test('500 angle and reach changes reuse at most 32 textures and upload one contact to the page', () => {
    const host = { moving: true, agent: { id: 'a' }, gpuWorldEnabled: true, _gpuFrameRecord: {} };
    const overlay = new AgentGpuOverlayRenderer(host);
    const gl = new Proxy({}, { get: () => () => ({}) });
    const page = new GpuAlbedoPage(gl, 14);
    const pager = record => gpuRecordPageable(record, 1022) ? page.place(record) : null;
    const slots = new Map();
    const start = canvases;
    for (let frame = 0; frame < 500; frame++) {
        const angle = (frame % 90) / 16;
        const d = 6 + 25 * Math.floor(frame / 90);
        const lights = [lamp('lamp', -d * Math.cos(angle), -d * Math.sin(angle) / 2)];
        const options = { x: 0, y: -1, contentWidth: 28, owner: host };
        setFramePointCastLights(lights, 1);
        host._groundMarks = resolveGroundMarks(options);
        const records = overlay.getGroundRecords();
        const cast = records[1];
        assert.equal(host._groundMarks[1].pageable, false);
        assert.equal(cast.pageable, false);
        assert.equal(cast.sunSelf, false);
        assert.match(cast.textureKey, /^agent-ground:pc-slot:\d+$/);
        assert.equal(cast.textureRevision, cast.source.__cvRevision);
        const prior = slots.get(cast.textureKey);
        if (prior) {
            assert.equal(prior.source, cast.source);
            assert.equal(prior.revision + 1, cast.textureRevision);
        }
        slots.set(cast.textureKey, { source: cast.source, revision: cast.textureRevision });
        page.beginFrame(frame);
        const batch = () => buildStableGpuBatches(records, [], [], pager);
        batch();
        if (page.repackIfOverflowed()) batch();
        page.flushUploads();
        const before = writes;
        setFramePointCastLights(lights, 1);
        assert.equal(resolveGroundMarks(options)[1].stamp, cast.source);
        assert.equal(cast.source.__cvRevision, cast.textureRevision);
        assert.equal(writes, before);
    }
    assert.equal(slots.size, 32);
    assert.ok(canvases - start <= 33);
    assert.equal(page.entries.size, 1);
    assert.equal(page.uploads, 1);
    assert.equal(page.repacks, 1);
    // The overlay reuses the cast record for the next frame's ring.
    setFramePointCastLights([], 0);
    host._groundMarks = resolveGroundMarks({ x: 0, y: -1, contentWidth: 28, selected: true, owner: host });
    const ring = overlay.getGroundRecords()[1];
    assert.equal(ring.pageable, true);
    assert.equal(ring.textureRevision, null);
});

test('a burst beyond the lagged crowd cap never overwrites a live slot', () => {
    setFramePointCastLights([lamp('lamp', 0, 0)], 1);
    const seen = new Map();
    for (let i = 0; i < 40; i++) {
        const marks = resolveGroundMarks({ x: 20 * Math.cos(i / 16), y: 10 * Math.sin(i / 16) - 1, contentWidth: 28 });
        if (marks[1]) seen.set(marks[1].stamp, marks[1].stamp.__cvRevision);
    }
    assert.equal(seen.size, 32);
    for (const [stamp, revision] of seen) assert.equal(stamp.__cvRevision, revision);
});

test('grid matches an ordered full scan across cell edges, ties, hysteresis, windows and crowd ranking', () => {
    const lights = Array.from({ length: 25 }, (_, i) => lamp(i, (i % 5 - 2) * 121, (Math.floor(i / 5) - 2) * 69));
    lights[12].role = 'aperture';
    lights[12].height = 62;
    function run(list) {
        const bodies = Array.from({ length: 48 }, (_, i) => ({ moving: i % 2 === 0, gpuWorldEnabled: true }));
        setFramePointCastLights([], 0);
        setLampSilhouetteMode(true);
        const results = [];
        for (let frame = 0; frame < 12; frame++) {
            setFramePointCastLights(list, 1, { x: 3 * frame, y: 0 });
            bodies.forEach((owner, i) => {
                const x = (i % 8 - 4) * 64 + frame * 5;
                const y = (Math.floor(i / 8) - 3) * 64 - frame;
                const cast = pointCastFor(owner, x, y, 20, night);
                results.push([cast?.key, lampSilhouetteFor(owner)]);
            });
        }
        return results;
    }
    // An unreachable, oversized lamp selects the full-scan fallback.
    const reference = run([...lights, lamp('far', 1e6, 1e6, 5000)]);
    assert.ok(reference.some(([key]) => key) && reference.some(([, pick]) => pick));
    assert.deepEqual(run(lights), reference);
});

test('sprite memo refreshes silhouette picks and invalidates on movement, rings and lamp changes', () => {
    const body = {
        agent: { status: 'idle' }, gpuWorldEnabled: true, _placeX: 20, _placeY: 0,
        _routineStatusGate: () => null,
    };
    setLampSilhouetteMode(true);
    const layout = (x = 0) => {
        setFramePointCastLights([lamp('lamp', x, 0)], 1);
        return AgentSprite.prototype._layoutGroundMarks.call(body, 28);
    };
    const original = layout();
    assert.equal(layout(2), original);
    assert.equal(lampSilhouetteFor(body).lightX, 2);
    body.moving = true;
    const walking = layout();
    assert.equal(walking[1].kind, 'cast');
    assert.equal(lampSilhouetteFor(body), null);
    assert.equal(layout(), walking);
    assert.notEqual(layout(60), walking);
    body.selected = true;
    assert.equal(layout(60).at(-1).kind, 'selected');
    body._placeX++;
    assert.notEqual(layout()[0].x, original[0].x);
});

test('memo hits still contribute to the next frame’s nearest-24 cutoff', () => {
    const bodies = Array.from({ length: 27 }, (_, i) => ({
        agent: { status: 'idle' }, gpuWorldEnabled: true, _placeX: i + 5, _placeY: -1,
        _routineStatusGate: () => null,
    }));
    setLampSilhouetteMode(true);
    for (let frame = 0; frame < 4; frame++) {
        setFramePointCastLights([lamp('lamp', 0, 0)], 1);
        for (const body of bodies) AgentSprite.prototype._layoutGroundMarks.call(body, 28);
        assert.equal(bodies.filter(lampSilhouetteFor).length, frame ? 24 : 27);
    }
});

test('routine alpha changes reuse a bucket and still-work gets its own arc', () => {
    const body = { agent: { status: 'working' }, _placeX: 2, _placeY: 3 };
    const layout = (alpha, unconditional = false) => {
        body._routineStatusGate = () => ({ alpha, unconditional });
        return AgentSprite.prototype._layoutGroundMarks.call(body, 28);
    };
    const regular = layout(0.79);
    assert.equal(layout(0.78), regular);
    assert.notEqual(layout(0.78, true)[1].stamp, regular[1].stamp);
    assert.notEqual(layout(0.48)[1].stamp, regular[1].stamp);
});
