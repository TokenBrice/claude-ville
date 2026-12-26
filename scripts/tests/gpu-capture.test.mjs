import assert from 'node:assert/strict';
import test from 'node:test';

import { GpuWorldRenderer } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';
import { GpuWorldRendererWebGPU } from '../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';

async function checkCapture(world, reads) {
    const full = await world.debugCaptureTargets();
    assert.equal(reads.length, 3);
    assert.ok(full.scene && full.emission);
    assert.deepEqual([...full.composite], [1, 2, 3, 4]);
    for (const compositeOnly of [false, 1, 'true']) {
        reads.length = 0;
        assert.deepEqual(await world.debugCaptureTargets({ compositeOnly }), full);
        assert.equal(reads.length, 3);
    }
    for (const includeAttribution of [false, true]) {
        reads.length = 0;
        const capture = await world.debugCaptureTargets({ compositeOnly: true, includeAttribution });
        assert.deepEqual(reads, ['composite']);
        assert.deepEqual(capture.composite, full.composite);
        assert.equal(capture.scene, null);
        assert.equal(capture.emission, null);
        assert.equal(capture.attribution, null);
        if (capture.formats) assert.deepEqual(capture.formats, { composite: 'bgra8unorm' });
    }
}

test('WebGL2 composite-only captures read BACK once and leave the default framebuffer bound', async () => {
    const reads = [];
    let bound;
    const gl = {
        BACK: 'composite', COLOR_ATTACHMENT0: 'scene', COLOR_ATTACHMENT1: 'emission',
        bindFramebuffer(target, framebuffer) { bound = framebuffer; },
        readBuffer(attachment) {
            assert.equal(bound === null, attachment === this.BACK);
            this.attachment = attachment;
        },
        readPixels(x, y, w, h, format, type, bytes) {
            reads.push(this.attachment);
            bytes.set([1, 2, 3, 4]);
        },
    };
    const world = Object.assign(Object.create(GpuWorldRenderer.prototype), {
        gl, width: 1, height: 1, ensureFreshOutput: () => true,
        sceneTarget: { framebuffer: {}, attachments: 2 },
    });
    await checkCapture(world, reads);
    assert.equal(bound, null);
});

test('WebGPU composite-only captures allocate and map a single staging buffer, including HDR', async t => {
    for (const [key, value] of Object.entries({ GPUBufferUsage: { MAP_READ: 1, COPY_DST: 8 }, GPUMapMode: { READ: 1 } })) {
        if (globalThis[key]) continue;
        globalThis[key] = value;
        t.after(() => { delete globalThis[key]; });
    }
    const reads = [];
    let buffers = 0, maps = 0, destroyed = 0;
    const device = {
        pushErrorScope() {}, popErrorScope() {}, queue: { submit() {} },
        createCommandEncoder: () => ({
            copyTextureToBuffer({ texture }) { reads.push(texture); },
            finish() {},
        }),
        createBuffer({ size }) {
            buffers++;
            const data = new Uint8Array(size);
            data.set([3, 2, 1, 4]);
            return {
                async mapAsync() { maps++; },
                getMappedRange: () => data.buffer, unmap() {}, destroy() { destroyed++; },
            };
        },
    };
    const world = Object.assign(Object.create(GpuWorldRendererWebGPU.prototype), {
        device, width: 1, height: 1, ensureFreshOutput: () => true, isActive: () => true,
        presentFormat: 'bgra8unorm', _lastCanvasTexture: 'composite',
        sceneTarget: { color: { texture: 'scene' }, emission: { texture: 'emission' }, emissionFormat: 'rgba8unorm' },
    });
    await checkCapture(world, reads);
    world.presentFormat = 'rgba16float';
    const before = buffers;
    const hdr = await world.debugCaptureTargets({ compositeOnly: true });
    assert.ok(hdr.composite instanceof Float32Array);
    assert.deepEqual(hdr.formats, { composite: 'rgba16float' });
    assert.equal(buffers, before + 1);
    assert.equal(maps, buffers);
    assert.equal(destroyed, buffers);
    assert.equal(world._readbackPending, 0);
});
