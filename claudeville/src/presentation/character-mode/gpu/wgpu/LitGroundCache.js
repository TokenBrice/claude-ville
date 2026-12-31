import { gpuShaderStage, objectId } from './GpuWgpuUtils.js';
import { RECORD_INSTANCE_BYTES } from '../GpuRecordLayout.js';
import { terrainMaskFor } from '../GpuSceneOptions.js';

// The lit ground at 10 Hz: the scene targets as the lone `terrain:static` draw
// left them, before any overlay or the water resolve. A hit draws them back in
// one timed pass, in place of the scene's own. It costs up to 12 bytes a
// pixel (16 in HDR), so it exists only while the GPU-duty controller sheds
// `terrainCadence` or `?terrainCache=1` asks for it.
const TERRAIN_CACHE_TICK_MS = 100;
export const TERRAIN_CACHE_MARGIN_BYTES = 4 * 1024 * 1024;
const WARM_FRAMES = 2;
const RESTORE_BINDING = { color: 0, emission: 1, depth: 2 };
// `stagePose` lanes: the camera and padding that place the FX grid, its divisor.
const FX_PHASE_LANES = new Set([4, 5, 9, 10]);
const POSE_DIVISOR = 11;
const MAX_TEXT_HASHES = 2048;

// Frame uniforms the terrain program reads whose change must not wait for the
// next tick, quantized to 1/256. Lanes that only follow the clock (cloud, mist
// and swell drift, whitecap shift, gust rows, the sun's glint column, the
// easing sea lift) are left out: they would miss on every frame.
const WHOLE_FIELDS = [
    'sun', 'gradeGain', 'gradeExposure', 'gradeLift', 'gradeSaturation', 'gradeGamma', 'gradePurkinje',
    'gradeShadow', 'gradeHighlight', 'gradeEdge', 'edgeAlpha', 'poolGain', 'fogColor', 'overcast', 'weather', 'cloudThresholds',
    'coreEnergy', 'haze', 'hazeStart', 'waterFx', 'waterMood', 'waterSky', 'seaSky', 'starlight', 'surfGlow',
    'wetness', 'wetReflectionCount', 'puddles', 'puddleSky', 'mistBurn', 'groundWeather', 'flash', 'snowLit', 'dawnShare', 'crestFlash',
    'skyFar', 'skyNear', 'faceKey', 'faceExtra', 'seaSunlit', 'seaSunBand', 'stillWater', 'grassGust',
    'mirrorBreak', 'shade', 'shadeRect', 'footprintRect', 'footprintSize', 'marchSteps', 'coastRect', 'mirrorRect',
    'puddleRect', 'lightTileGrid', 'motionScale', 'surfaceReliefStrength', 'hasPaletteLut', 'packedGeometry', 'fatPixels',
];
const LANE_FIELDS = [
    ['cloud', 2], ['cloud', 3], ['cloudLone', 2], ['cloudLone', 3], ['mist', 0], ['mist', 3],
    ['seaState', 0], ['seaState', 1], ['seaState', 3], ['glint', 1], ['glint', 2], ['basinParams', 0], ['frontier', 3],
];
const FIELD_TEXTURES = [
    'terrain:planes', 'field:footprint', 'field:shade', 'field:coast', 'field:cycle-offset',
    'ground:weather-field', 'ground:puddle-mask', 'lut:palette-ramp',
];

const primitive = value => (value !== null && typeof value === 'object' ? objectId(value) : value);
const quantize = value => Math.round((Number(value) || 0) * 256) + 0; // never -0

const textHashes = new Map();
function textHash(value) {
    const text = String(value ?? '');
    let hash = textHashes.get(text);
    if (hash === undefined) {
        hash = 0x811c9dc5;
        for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
        if (textHashes.size >= MAX_TEXT_HASHES) textHashes.clear();
        textHashes.set(text, hash);
    }
    return hash;
}

function lightHash({ id, attention, role }) {
    const kind = Math.imul(textHash(attention), 31) + Math.round(Number(role) || 0);
    const hash = Math.imul(textHash(id) ^ kind, 0x9e3779b1);
    return hash ^ (hash >>> 15);
}

// Which lights burn, never how bright. Intensity ranks the admission order, so
// a flicker can reorder the list: the signature must not depend on order.
function stageLights(out, lights) {
    let sum = 0;
    let mixed = 0;
    for (let index = 0; index < lights.length; index++) {
        const hash = lightHash(lights[index]);
        sum = (sum + hash) | 0;
        mixed ^= Math.imul(hash, hash | 1);
    }
    out.push(lights.length, sum, mixed);
}

// One texture binding: which texture, from which source, uploaded when. A patch
// or a field rewritten in place keeps its view.
function stageTexture(out, renderer, key) {
    const entry = renderer._textureEntries.get(key);
    out.push(objectId(entry?.view), objectId(entry?.source), primitive(entry?.revision), entry?.uploadGeneration);
}

/** The pose a cached ground belongs to. Sub-pixel camera drift resolves to the same one. */
function stagePose(out, renderer, camera) {
    const s = renderer._frameState;
    out.length = 0;
    out.push(objectId(renderer.device), renderer.width, renderer.height, camera.zoom,
        s.cameraXy[0], s.cameraXy[1], s.cameraScale, s.nativeResolution[0], s.nativeResolution[1],
        s.fxPad[0], s.fxPad[1], s.fxDivisor);
}

/** Everything but the pose that the terrain draw reads, as primitives. */
function stageInputs(out, renderer, feed, batch, { mask, basinVisible, quality }) {
    const s = renderer._frameState;
    const record = batch.records[0];
    const weather = feed.weather || feed.atmosphere?.weather;
    const time = Number(feed.timeMs);
    out.length = 0;
    // Before the shader clock wraps.
    out.push(Math.floor((Number.isFinite(time) ? time : Date.now()) / TERRAIN_CACHE_TICK_MS));
    out.push(mask, basinVisible, primitive(renderer._waterInputs?.bake.key), quality, renderer.surfaceReliefMode,
        objectId(renderer._display), weather?.type, primitive(weather?.seed));
    // The record exactly as the shader reads it, then the flags it packs whole.
    const { u16 } = renderer._recordStaging;
    const start = batch.instanceOffset >> 1;
    for (let half = 0; half < RECORD_INSTANCE_BYTES >> 1; half++) out.push(u16[start + half]);
    out.push(record.flags, record.supportH, record.surfaceOffset?.[0], record.surfaceOffset?.[1]);
    // The words, not the array: its owner may flip bits in place.
    for (const word of terrainMaskFor(record, true)) out.push(word);
    // The revisions `_uploadBatchTextures` uploads by.
    out.push(primitive(record.textureRevision), primitive(record.materialRevision ?? record.sidecarRevision),
        primitive(record.emissiveRevision ?? record.sidecarRevision), primitive(record.sidecarRevision),
        objectId(record.terrainPlanes), primitive(record.terrainPlanes?.revision));
    out.push(objectId(batch.albedoTexture), objectId(batch.materialTexture), objectId(batch.emissiveTexture), objectId(batch.occluderTexture));
    const sidecar = renderer._sidecarKeysFor(batch.sidecarKey || batch.textureKey);
    stageTexture(out, renderer, batch.textureKey);
    stageTexture(out, renderer, sidecar.material);
    stageTexture(out, renderer, sidecar.emissive);
    for (const key of FIELD_TEXTURES) stageTexture(out, renderer, key);
    for (const name of WHOLE_FIELDS) {
        const value = s[name];
        if (typeof value === 'object' && value !== null) for (let lane = 0; lane < value.length; lane++) out.push(quantize(value[lane]));
        else out.push(quantize(value));
    }
    for (const [name, lane] of LANE_FIELDS) out.push(quantize(s[name]?.[lane]));
    stageLights(out, renderer._lightFrame.bins.admitted);
}

function sameValues(a, b) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) if (!Object.is(a[index], b[index])) return false;
    return true;
}

// Idle drift at an integer FX scale: the same backing over the next art pixel.
function sameButFxPhase(a, b) {
    if (a.length !== b.length || !(a[POSE_DIVISOR] > 1)) return false;
    for (let index = 0; index < a.length; index++) {
        if (!FX_PHASE_LANES.has(index) && !Object.is(a[index], b[index])) return false;
    }
    return true;
}

// The attachments a restore writes, and the pipeline variant they ask for.
function formatsOf(layers) {
    const format = name => layers.find(layer => layer.name === name)?.format ?? null;
    const formats = { color: format('color'), emission: format('emission'), depth: format('depth') };
    return { ...formats, key: `${formats.color},${formats.emission},${formats.depth}` };
}

const layerBytes = layers => layers.reduce((sum, layer) => sum + layer.bytes, 0);
const sameTexture = (held, layer) => held?.format === layer.format && held.width === layer.width && held.height === layer.height;

// Texel for texel: the formats are the live targets' own, and nothing blends or
// tests, so what lands is what the copy kept.
function restoreWgsl(emission, depth) {
    return /* wgsl */ `
@group(0) @binding(0) var groundColor: texture_2d<f32>;
${emission ? '@group(0) @binding(1) var groundEmission: texture_2d<f32>;' : ''}
${depth ? '@group(0) @binding(2) var groundDepth: texture_depth_2d;' : ''}
struct Ground {
  @location(0) color: vec4f,
  ${emission ? '@location(1) emission: vec4f,' : ''}
  ${depth ? '@builtin(frag_depth) depth: f32,' : ''}
}
@vertex fn restoreVs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(f32(index & 1u) * 4.0 - 1.0, f32(index >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment fn restoreFs(@builtin(position) position: vec4f) -> Ground {
  let at = vec2i(position.xy);
  var ground: Ground;
  ground.color = textureLoad(groundColor, at, 0);
  ${emission ? 'ground.emission = textureLoad(groundEmission, at, 0);' : ''}
  ${depth ? 'ground.depth = textureLoad(groundDepth, at, 0);' : ''}
  return ground;
}`;
}

function compileRestore(device, { color, emission, depth }, program) {
    const visibility = gpuShaderStage().FRAGMENT;
    const layout = device.createBindGroupLayout({
        label: 'lit-ground-restore',
        entries: [
            { binding: RESTORE_BINDING.color, visibility, texture: { sampleType: 'float' } },
            ...(emission ? [{ binding: RESTORE_BINDING.emission, visibility, texture: { sampleType: 'float' } }] : []),
            ...(depth ? [{ binding: RESTORE_BINDING.depth, visibility, texture: { sampleType: 'depth' } }] : []),
        ],
    });
    const module = device.createShaderModule({ label: 'lit-ground-restore', code: restoreWgsl(emission, depth) });
    program.layout = layout;
    return device.createRenderPipelineAsync({
        label: 'lit-ground-restore',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: 'restoreVs' },
        primitive: { topology: 'triangle-list' },
        ...(depth ? { depthStencil: { format: depth, depthWriteEnabled: true, depthCompare: 'always' } } : {}),
        fragment: { module, entryPoint: 'restoreFs', targets: [{ format: color }, ...(emission ? [{ format: emission }] : [])] },
    }).then(pipeline => { program.pipeline = pipeline; });
}

export class LitGroundCache {
    constructor(mode = 'auto') {
        this.mode = mode;
        this.hits = 0;
        this.refreshes = 0;
        this.bypasses = 0;
        this.active = false;
        this.bytes = 0;
        // An allocation the device refused: no retry before a new size or device.
        this.failure = null;
        // name -> { format, width, height, bytes, texture, ready, valid, usedAt }
        this._layers = new Map();
        // Restore pipelines by attachment formats. They outlive the textures.
        this._programs = { device: null, byFormats: new Map() };
        this._bindGroup = null;
        this._warm = 0;
        this._pose = [];
        this._nextPose = [];
        this._inputs = [];
        this._nextInputs = [];
        this._cachedPose = [];
        this._frameLayers = [];
    }

    /** Destroys the textures; true when there were any. */
    release({ retry = false } = {}) {
        if (retry) this.failure = null;
        this.active = false;
        const held = this._layers.size > 0;
        for (const name of [...this._layers.keys()]) this._drop(name);
        return held;
    }

    _drop(name) {
        const layer = this._layers.get(name);
        this._layers.delete(name);
        this._bindGroup = null;
        this.bytes -= layer.bytes;
        layer.texture.destroy();
    }

    /** What `layers` and the held layers they leave alone take together. */
    unionBytes(layers) {
        let bytes = layerBytes(layers);
        for (const [name, held] of this._layers) if (!layers.some(layer => layer.name === name)) bytes += held.bytes;
        return bytes;
    }

    /**
     * Drops the layers `layers` replaces, and the ones it no longer needs once
     * they are `retentionMs` old or there is no `room` for them. The others
     * stay: a lone light flickering out must not cost the colour and depth.
     * True when anything went.
     */
    retain(layers, now, retentionMs, room) {
        let dropped = false;
        for (const [name, held] of [...this._layers]) {
            const layer = layers.find(candidate => candidate.name === name);
            if (layer && sameTexture(held, layer)) {
                held.usedAt = now;
                continue;
            }
            if (!layer && room && now - held.usedAt < retentionMs) continue;
            this._drop(name);
            dropped = true;
        }
        return dropped;
    }

    // Allocates the layers not held yet and compiles their restore. A refused
    // allocation arrives in an error scope, not as a throw. Its own scopes keep
    // it out of the frame's, and no command names a texture before both have
    // come back clean.
    ensure(device, layers, now, onFailure) {
        const formats = formatsOf(layers);
        if (this._programs.device !== device) this._programs = { device, byFormats: new Map() };
        const programs = this._programs.byFormats;
        const missing = layers.filter(layer => !this._layers.has(layer.name));
        if (!missing.length && programs.has(formats.key)) return;
        const u = globalThis.GPUTextureUsage;
        const created = [];
        const program = programs.has(formats.key) ? null : { layout: null, pipeline: null };
        let thrown = null;
        const fail = error => {
            if (program) programs.delete(formats.key);
            // A late refusal of textures since released concerns nobody.
            const current = thrown || created.some(layer => this._layers.get(layer.name) === layer)
                || (program && this._programs.byFormats === programs && this._layers.size > 0);
            if (!current) return;
            this.release();
            this.failure = String(error?.message || error);
            onFailure();
        };
        const settled = [];
        device.pushErrorScope('validation');
        device.pushErrorScope('out-of-memory');
        try {
            for (const layer of missing) {
                const texture = device.createTexture({ label: `lit-ground-${layer.name}`, size: [layer.width, layer.height],
                    format: layer.format, usage: u.TEXTURE_BINDING | u.COPY_DST });
                const held = { ...layer, texture, ready: false, valid: false, usedAt: now };
                created.push(held);
                this._layers.set(layer.name, held);
                this._bindGroup = null;
                this.bytes += layer.bytes;
            }
            if (program) {
                programs.set(formats.key, program);
                settled.push(compileRestore(device, formats, program));
            }
        } catch (error) {
            thrown = error;
        } finally {
            settled.push(...[device.popErrorScope(), device.popErrorScope()].map(scope =>
                scope.then(error => { if (error) throw error; })));
        }
        const done = Promise.all(settled);
        if (thrown) {
            done.catch(() => {});
            fail(thrown);
            return;
        }
        done.then(() => { for (const layer of created) layer.ready = true; }, fail);
    }

    _ready(layers) {
        return layers.every(layer => {
            const held = this._layers.get(layer.name);
            return held?.ready && sameTexture(held, layer);
        }) && Boolean(this._programs.byFormats.get(formatsOf(layers).key)?.pipeline);
    }

    /** Counts this frame's pose; true once it has held for two frames. */
    settle(renderer, camera) {
        const pose = this._nextPose;
        stagePose(pose, renderer, camera);
        // A settled cache follows one step of the drift at once: drawing the
        // ground twice before it warms up again would cost more than it saves.
        const held = sameValues(pose, this._pose)
            || (this.bytes > 0 && this._warm >= WARM_FRAMES && sameButFxPhase(pose, this._pose));
        this._warm = held ? this._warm + 1 : 1;
        this._nextPose = this._pose;
        this._pose = pose;
        return this._warm >= WARM_FRAMES;
    }

    /** 'hit' or 'refresh' for a frame that may use the cache, null until it can hold `layers`. */
    plan(renderer, feed, batch, frame, layers) {
        if (!this._ready(layers)) return null;
        this._frameLayers = layers;
        stageInputs(this._nextInputs, renderer, feed, batch, frame);
        return layers.every(({ name }) => this._layers.get(name).valid)
            && sameValues(this._cachedPose, this._pose) && sameValues(this._nextInputs, this._inputs)
            ? 'hit' : 'refresh';
    }

    /** Copies the ground the frame just drew. */
    keep(encoder, target) {
        for (const { name, width, height } of this._frameLayers) {
            encoder.copyTextureToTexture({ texture: target[name].texture }, { texture: this._layers.get(name).texture }, [width, height, 1]);
        }
    }

    /**
     * Draws the kept ground into the live targets. A render pass, not a copy:
     * only a pass can write the timestamps that open the frame, and the restore
     * is the first full-screen work of a hit.
     */
    restore(encoder, target, timestampWrites) {
        const formats = formatsOf(this._frameLayers);
        const { layout, pipeline } = this._programs.byFormats.get(formats.key);
        if (this._bindGroup?.key !== formats.key) {
            this._bindGroup = { key: formats.key, group: this._programs.device.createBindGroup({
                label: 'lit-ground-restore', layout,
                entries: this._frameLayers.map(({ name }) => ({
                    binding: RESTORE_BINDING[name], resource: this._layers.get(name).texture.createView(),
                })),
            }) };
        }
        const attachment = name => ({ view: target[name].view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' });
        const pass = encoder.beginRenderPass({
            label: 'lit-ground-restore',
            colorAttachments: ['color', ...(formats.emission ? ['emission'] : [])].map(attachment),
            ...(formats.depth ? { depthStencilAttachment: { view: target.depth.view, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } } : {}),
            timestampWrites,
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, this._bindGroup.group);
        pass.draw(3);
        pass.end();
    }

    /** After the frame's submit, so a failed one never publishes its ground. */
    commit(plan) {
        this.active = plan !== null;
        if (plan === 'hit') this.hits++;
        else if (plan === 'refresh') {
            this.refreshes++;
            const inputs = this._inputs;
            this._inputs = this._nextInputs;
            this._nextInputs = inputs;
            this._cachedPose.length = 0;
            for (const value of this._pose) this._cachedPose.push(value);
            // A layer this ground did not write still holds an older one.
            for (const [name, held] of this._layers) held.valid = this._frameLayers.some(layer => layer.name === name);
        } else this.bypasses++;
    }
}
