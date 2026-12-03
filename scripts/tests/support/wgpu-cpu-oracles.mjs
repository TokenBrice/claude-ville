// Deterministic CPU references for the WebGPU pass tests.
import {
    PLANAR_MAX_SHIFT_PX,
    applyWaterReceiverGuardByte,
    bayerCollarSelect,
    collarDistance,
    computeRippleShift,
    fresnelWeightForCourse,
    linear16RgbToSrgb8,
    skyCourseAt,
    skyCourseColorLinear16,
    srgbRgbToLinear16,
    waterPixelLinear16,
} from '../../../claudeville/src/presentation/character-mode/gpu/wgpu/PlanarWaterPass.js';
import {
    WIND_EMITTER_FLAGS,
    WIND_FIELD_SIZE,
    WIND_FIXED_DT_S,
    WIND_SIM_CONSTANTS as C,
    WIND_WORLD_BOUNDS,
    normalizeEmitters,
} from '../../../claudeville/src/presentation/character-mode/gpu/wgpu/WindFieldCompute.js';
import {
    RIPPLE_DEFAULT_COURANT,
    RIPPLE_DEFAULT_DAMPING,
    RIPPLE_GRID_HEIGHT,
    RIPPLE_GRID_WIDTH,
    RIPPLE_MAX_AMPLITUDE,
    RIPPLE_MAX_COURANT,
    RIPPLE_MAX_IMPULSES,
    normalizeImpulse,
} from '../../../claudeville/src/presentation/character-mode/gpu/wgpu/WaterRippleCompute.js';
import {
    BAYER_4X4,
    SHAFT_DEPTH_INV_SPAN,
    SHAFT_DEPTH_MAX,
    SHAFT_DEPTH_MIN,
    SHAFT_DEPTH_SPAN,
    SHAFT_MAX_ALPHA,
    SHAFT_PALETTE,
    SHAFT_TERMINAL_SLICES,
    clampReceiverColor,
    computeEncodedLuma,
    computeHsv,
    computeLinearLuma,
} from '../../../claudeville/src/presentation/character-mode/gpu/wgpu/VolumetricShaftsPass.js';

function finite(value, fallback = 0) {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
}

/**
 * Full CPU reference resolve for one exposed water texel `(x, y)`.
 * Mirrors `PLANAR_WATER_RESOLVE_WGSL` bit-for-bit on integer inputs.
 */
export function resolvePlanarWaterTexel({
    x,
    y,
    exposed = true,
    bedRgb8,
    skyFarRgb8,
    skyNearRgb8 = skyFarRgb8,
    skyShare = 1,
    contactRgb8 = [0, 0, 0],
    contactAlpha = 0,
    liveSampleAt = null,
    planarRect = null,
    mirrorAvailable = true,
    basinMatch = true,
    basinId = 1,
    basinAt = null,
    occluderAt = null,
    slopeX = 0,
    contactRow = 999,
    maxShift = PLANAR_MAX_SHIFT_PX,
    reducedMotion = false,
    maxSat = 0.44,
    courseOverride = null,
    applyGuard = true,
}) {
    const bed16 = srgbRgbToLinear16(bedRgb8);
    if (!exposed || !basinMatch || collarDistance(x, y, planarRect) < 0) {
        return {
            rgb8: [bedRgb8[0], bedRgb8[1], bedRgb8[2]],
            linear16: bed16,
            emission: [0, 0, 0],
            roleAlpha: 0,
            useLive: false,
            shift: 0,
            collarDist: -1,
            course: 0,
            fresnel: 0,
        };
    }

    const d = (mirrorAvailable && basinMatch) ? collarDistance(x, y, planarRect) : -1;
    const useLive = d >= 0 && bayerCollarSelect(d, x, y);
    const shift = useLive
        ? computeRippleShift({
            slopeX,
            contactRow,
            maxShift,
            reducedMotion,
            x,
            y,
            rect: planarRect,
            basinId,
            basinAt,
            occluderAt,
        })
        : 0;

    let liveRgb8 = [0, 0, 0];
    let liveAlpha = 0;
    if (useLive && typeof liveSampleAt === 'function') {
        const sampled = liveSampleAt(Math.floor(x) + shift, Math.floor(y));
        if (sampled) {
            liveRgb8 = sampled.rgb8 || [sampled[0] || 0, sampled[1] || 0, sampled[2] || 0];
            liveAlpha = sampled.alphaByte ?? sampled[3] ?? 0;
        }
    }

    const course = courseOverride != null ? Math.max(0, Math.min(3, courseOverride)) : skyCourseAt(x, y);
    const fresnel = fresnelWeightForCourse(course);
    const horizon16 = srgbRgbToLinear16(skyFarRgb8);
    const top16 = srgbRgbToLinear16(skyNearRgb8);
    const sky16 = skyCourseColorLinear16(horizon16, top16, course);
    const skyWeight = Math.max(0, Math.min(256, Math.floor(Math.max(0, Math.min(1, Number(skyShare) || 0)) * 256 + 0.5)));

    const linear16 = waterPixelLinear16({
        bed: bed16,
        sky: sky16,
        skyWeight,
        contact: { rgb16: srgbRgbToLinear16(contactRgb8), alphaByte: contactAlpha },
        live: { rgb16: srgbRgbToLinear16(liveRgb8), alphaByte: liveAlpha },
        useLive,
        fresnel,
    });

    const rawSrgb8 = linear16RgbToSrgb8(linear16);
    if (!applyGuard) {
        return {
            rgb8: rawSrgb8,
            linear16,
            emission: [0, 0, 0],
            roleAlpha: 0,
            useLive,
            shift,
            collarDist: d,
            course,
            fresnel,
        };
    }

    const guarded = applyWaterReceiverGuardByte(rawSrgb8, maxSat);
    return {
        rgb8: guarded.rgb,
        rawRgb8: rawSrgb8,
        linear16,
        emission: guarded.emission,
        roleAlpha: guarded.roleAlpha,
        linearLuma: guarded.linearLuma,
        encodedLuma: guarded.encodedLuma,
        hsvS: guarded.hsvS,
        hsvV: guarded.hsvV,
        useLive,
        shift,
        collarDist: d,
        course,
        fresnel,
    };
}

function clampVecLen2(x, y, maxLen) {
    const lenSq = x * x + y * y;
    if (lenSq <= maxLen * maxLen || lenSq <= 1e-12) return [x, y];
    const scale = maxLen / Math.sqrt(lenSq);
    return [x * scale, y * scale];
}

/** Allocate CPU reference wind/mist simulation buffers (`128 x 128`). */
export function createWindFieldState(size = WIND_FIELD_SIZE) {
    const texels = size * size;
    return {
        size,
        current: new Float32Array(texels * 4),
        next: new Float32Array(texels * 4),
        obstacle: new Uint8Array(texels * 4),
    };
}

/**
 * Pure CPU reference stepper matching `WIND_FIELD_COMPUTE_WGSL` cell-for-cell.
 * Used by Node unit tests to verify geographic downwind gust propagation,
 * leeward building shelter damping, bounded velocity/mist over 200+ steps,
 * and reduced-motion freeze without requiring a GPU context.
 */
export function stepWindFieldCpu(prevField, nextField, obstacleField, params = {}, emitters = []) {
    const size = Math.max(1, Math.floor(finite(params.size, WIND_FIELD_SIZE)));
    const expectedLen = size * size * 4;
    if (!prevField || prevField.length < expectedLen) {
        throw new Error(`stepWindFieldCpu: prevField requires ${expectedLen} floats`);
    }
    if (!nextField || nextField.length < expectedLen) {
        throw new Error(`stepWindFieldCpu: nextField requires ${expectedLen} floats`);
    }

    const reducedMotion = Boolean(params.reducedMotion);
    if (reducedMotion) {
        nextField.set(prevField.subarray(0, expectedLen));
        let maxSpeed = 0;
        let maxGust = 0;
        let maxMist = 0;
        for (let i = 0; i < expectedLen; i += 4) {
            const spd = Math.hypot(nextField[i], nextField[i + 1]);
            if (spd > maxSpeed) maxSpeed = spd;
            if (nextField[i + 2] > maxGust) maxGust = nextField[i + 2];
            if (nextField[i + 3] > maxMist) maxMist = nextField[i + 3];
        }
        return { stepped: false, maxSpeed, maxGust, maxMist };
    }

    const dt = clamp(finite(params.dt, WIND_FIXED_DT_S), 1e-4, 0.25);
    const baseVx = clamp(finite(params.baseWindX, finite(params.baseWind?.[0], 0.55)), -C.velocityClamp, C.velocityClamp);
    const baseVy = clamp(finite(params.baseWindY, finite(params.baseWind?.[1], 0)), -C.velocityClamp, C.velocityClamp);
    const mistAmbient = clamp(finite(params.mistAmbient, 0), 0, 1);
    const advectRate = Math.max(0, finite(params.advectRate, C.advectCellsPerSec));
    const gustDecayRate = Math.max(0, finite(params.gustDecay, C.gustDecayPerSec));
    const mistDecayRate = Math.max(0, finite(params.mistDecay, C.mistDecayPerSec));
    const bounds = params.worldBounds || WIND_WORLD_BOUNDS;
    const normEmitters = normalizeEmitters(emitters, bounds, size);

    const maxC = size - 1;
    const windMag = Math.hypot(baseVx, baseVy);
    const windDirX = windMag > 1e-4 ? baseVx / windMag : 1;
    const windDirY = windMag > 1e-4 ? baseVy / windMag : 0;
    const gustDecay = Math.exp(-gustDecayRate * dt);
    const mistDecay = Math.exp(-mistDecayRate * dt);
    const mistRelax = clamp(C.mistRelaxPerSec * dt, 0, 1);

    const obsScale = obstacleField instanceof Uint8Array ? 1 / 255 : 1;
    const obsAt = (ix, iy, channel) => {
        if (!obstacleField) return 0;
        const cx = clamp(ix, 0, maxC);
        const cy = clamp(iy, 0, maxC);
        return obstacleField[(cy * size + cx) * 4 + channel] * obsScale;
    };
    const obsSolidity = (px, py) => {
        const ix = Math.floor(clamp(px, 0, maxC) + 0.5);
        const iy = Math.floor(clamp(py, 0, maxC) + 0.5);
        return obsAt(ix, iy, 0);
    };

    const samplePrev = (px, py, out) => {
        const clampedX = clamp(px, 0, maxC);
        const clampedY = clamp(py, 0, maxC);
        const x0 = Math.floor(clampedX);
        const y0 = Math.floor(clampedY);
        const x1 = Math.min(x0 + 1, maxC);
        const y1 = Math.min(y0 + 1, maxC);
        const fx = clampedX - x0;
        const fy = clampedY - y0;
        const i00 = (y0 * size + x0) * 4;
        const i10 = (y0 * size + x1) * 4;
        const i01 = (y1 * size + x0) * 4;
        const i11 = (y1 * size + x1) * 4;
        for (let ch = 0; ch < 4; ch++) {
            const top = prevField[i00 + ch] + (prevField[i10 + ch] - prevField[i00 + ch]) * fx;
            const bot = prevField[i01 + ch] + (prevField[i11 + ch] - prevField[i01 + ch]) * fx;
            out[ch] = top + (bot - top) * fy;
        }
    };

    const adv = [0, 0, 0, 0];
    let maxSpeed = 0;
    let maxGust = 0;
    let maxMist = 0;

    for (let cy = 0; cy < size; cy++) {
        for (let cx = 0; cx < size; cx++) {
            const idx = (cy * size + cx) * 4;
            const prevVx = prevField[idx];
            const prevVy = prevField[idx + 1];
            const prevMist = prevField[idx + 3];

            const solidity = obsAt(cx, cy, 0);
            const staticShelter = obsAt(cx, cy, 1);
            const dampSource = obsAt(cx, cy, 2);
            const drag = obsAt(cx, cy, 3);

            if (solidity >= 0.5) {
                const solidMist = clamp(prevMist * 0.5, 0, 1);
                nextField[idx] = 0;
                nextField[idx + 1] = 0;
                nextField[idx + 2] = 0;
                nextField[idx + 3] = solidMist;
                if (solidMist > maxMist) maxMist = solidMist;
                continue;
            }

            const s1 = obsSolidity(cx - windDirX * 1.0, cy - windDirY * 1.0);
            const s2 = obsSolidity(cx - windDirX * 2.0, cy - windDirY * 2.0);
            const s3 = obsSolidity(cx - windDirX * 3.0, cy - windDirY * 3.0);
            const wakeShelter = clamp(
                Math.max(s1 * C.wakeWeights[0], s2 * C.wakeWeights[1], s3 * C.wakeWeights[2]),
                0,
                1,
            );
            const shelter = clamp(Math.max(staticShelter, wakeShelter), 0, 1);

            const shelterFactor = 1 - C.shelterVelDamp * shelter;
            const dragFactor = 1 - C.dragVelDamp * drag;
            const localBaseX = baseVx * shelterFactor * dragFactor;
            const localBaseY = baseVy * shelterFactor * dragFactor;

            const [traceX, traceY] = clampVecLen2(
                localBaseX + (prevVx - localBaseX) * 0.5,
                localBaseY + (prevVy - localBaseY) * 0.5,
                C.maxTraceSpeed,
            );
            const [dispX, dispY] = clampVecLen2(
                traceX * dt * advectRate,
                traceY * dt * advectRate,
                C.maxAdvectCells,
            );
            samplePrev(cx - dispX, cy - dispY, adv);

            let emitGust = 0;
            let emitMist = 0;
            let emitVelX = 0;
            let emitVelY = 0;
            for (let e = 0; e < normEmitters.length; e++) {
                const em = normEmitters[e];
                const dist = Math.hypot(cx - em.cellX, cy - em.cellY);
                if (dist <= em.radius) {
                    const w = 1 - dist / Math.max(em.radius, 0.001);
                    if ((em.flags & WIND_EMITTER_FLAGS.gust) !== 0) {
                        const g = em.gustStrength * w;
                        if (g > emitGust) emitGust = g;
                        emitVelX += em.dirX * g;
                        emitVelY += em.dirY * g;
                    }
                    const m = em.mistStrength * w;
                    if (m > emitMist) emitMist = m;
                }
            }

            const advectedGust = adv[2] * gustDecay * (1 - C.shelterGustDamp * shelter);
            const nextGust = clamp(Math.max(advectedGust, emitGust), 0, 1);

            const targetVx = localBaseX * (1 + C.gustGain * nextGust) + emitVelX * shelterFactor;
            const targetVy = localBaseY * (1 + C.gustGain * nextGust) + emitVelY * shelterFactor;
            const velRelax = clamp(C.velRelaxPerSec * dt * (1 + shelter), 0, 1);
            const blendVx = adv[0] + (targetVx - adv[0]) * velRelax;
            const blendVy = adv[1] + (targetVy - adv[1]) * velRelax;
            const [nextVx, nextVy] = clampVecLen2(
                blendVx * (1 - 0.08 * drag),
                blendVy * (1 - 0.08 * drag),
                C.velocityClamp,
            );

            const baseMistForcing = mistAmbient * (0.25 + 0.75 * dampSource);
            const mistTarget = clamp(Math.max(baseMistForcing, emitMist), 0, 1);
            const nextMist = clamp(
                (adv[3] * mistDecay) + (mistTarget - adv[3] * mistDecay) * mistRelax + emitMist * 0.35,
                0,
                1,
            );

            nextField[idx] = nextVx;
            nextField[idx + 1] = nextVy;
            nextField[idx + 2] = nextGust;
            nextField[idx + 3] = nextMist;

            const spd = Math.hypot(nextVx, nextVy);
            if (spd > maxSpeed) maxSpeed = spd;
            if (nextGust > maxGust) maxGust = nextGust;
            if (nextMist > maxMist) maxMist = nextMist;
        }
    }

    return { stepped: true, maxSpeed, maxGust, maxMist };
}

function emberHashCpu(v) {
    let x = v >>> 0;
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d) >>> 0;
    x ^= x >>> 15;
    x = Math.imul(x, 0x846ca68b) >>> 0;
    x ^= x >>> 16;
    return (x >>> 8) / 16777216;
}

/** Convert continuous grid cell coordinates `(cellX, cellY)` back to world art coordinates. */
function windCellToWorld(cellX, cellY, bounds = WIND_WORLD_BOUNDS, size = WIND_FIELD_SIZE) {
    return {
        x: bounds.originX + (finite(cellX) / Math.max(1, size)) * bounds.width,
        y: bounds.originY + (finite(cellY) / Math.max(1, size)) * bounds.height,
    };
}

/**
 * Pure CPU reference stepper for GPU decorative embers (32 B = 8 floats/ember).
 * Strictly decorative — carries zero gameplay/truth state.
 */
export function stepEmbersCpu(embers, windField, params = {}, emitters = []) {
    const count = Math.floor(embers.length / 8);
    if (params.reducedMotion) return { stepped: false, activeCount: count };
    const size = Math.max(1, Math.floor(finite(params.size, WIND_FIELD_SIZE)));
    const dt = clamp(finite(params.dt, WIND_FIXED_DT_S), 1e-4, 0.25);
    const stepIndex = Math.max(0, Math.floor(finite(params.stepIndex, 0))) >>> 0;
    const bounds = params.worldBounds || WIND_WORLD_BOUNDS;
    const normEmitters = normalizeEmitters(emitters, bounds, size);
    const maxC = size - 1;
    let activeCount = 0;

    for (let idx = 0; idx < count; idx++) {
        const off = idx * 8;
        let x = embers[off];
        let y = embers[off + 1];
        let vx = embers[off + 2];
        let vy = embers[off + 3];
        let age = embers[off + 4] + dt;
        let life = Math.max(embers[off + 5], 0.5);
        let heat = embers[off + 6];

        if (age >= life || heat <= 0.01) {
            let hearth = null;
            let found = 0;
            for (let i = 0; i < normEmitters.length; i++) {
                const em = normEmitters[i];
                if ((em.flags & WIND_EMITTER_FLAGS.hearth) !== 0 && em.gustStrength > 0.05) {
                    if (found === (idx % Math.max(1, normEmitters.length)) || !hearth) hearth = em;
                    found++;
                }
            }
            const births = Math.max(1, normEmitters.length);
            if (hearth && Math.floor(idx / births) === stepIndex % Math.ceil(count / births)) {
                const h0 = emberHashCpu(Math.imul(idx + 1, 73856093) ^ Math.imul(stepIndex, 19349663));
                const h1 = emberHashCpu(Math.imul(idx + 1, 83492791) ^ Math.imul(stepIndex, 2971215073));
                const origin = windCellToWorld(hearth.cellX, hearth.cellY, bounds, size);
                x = origin.x + (h0 - 0.5) * 3;
                y = origin.y + (h1 - 0.5) * 3;
                embers[off + 7] = origin.y + hearth.height16 / 16;
                vx = (h0 - 0.5) * 8;
                vy = -14 - h1 * 12;
                age = 0;
                life = 0.9 + h0 * 1.4;
                heat = clamp(hearth.gustStrength, 0.2, 1);
            } else {
                heat = 0;
                age = life;
            }
        } else {
            const u = clamp((x - bounds.originX) / Math.max(1, bounds.width), 0, 1);
            const v = clamp((y - bounds.originY) / Math.max(1, bounds.height), 0, 1);
            const cx = clamp(Math.floor(u * size), 0, maxC);
            const cy = clamp(Math.floor(v * size), 0, maxC);
            const fIdx = (cy * size + cx) * 4;
            const fx = windField ? windField[fIdx] : 0;
            const fy = windField ? windField[fIdx + 1] : 0;
            const fg = windField ? windField[fIdx + 2] : 0;
            const pushX = fx * (26 + 18 * fg);
            const pushY = fy * (26 + 18 * fg) - 10 * heat;
            const k = clamp(3 * dt, 0, 1);
            vx = clamp(vx + (pushX - vx) * k, -96, 96);
            vy = clamp(vy + (pushY - vy) * k, -96, 96);
            x += vx * dt;
            y += vy * dt;
            heat = clamp(1 - age / life, 0, 1);
        }

        embers[off] = x;
        embers[off + 1] = y;
        embers[off + 2] = vx;
        embers[off + 3] = vy;
        embers[off + 4] = age;
        embers[off + 5] = life;
        embers[off + 6] = heat;
        if (heat > 0.01) activeCount++;
    }
    return { stepped: true, activeCount };
}

/**
 * Allocates a pure-JS ripple simulation field matching the GPU ping-pong
 * `rgba16float` pair and `rgba8unorm` boundary/flow grid.
 * Boundary defaults to open water (R=255), zero flow (G=128, B=128), full
 * open damping weight (A=255).
 */
export function createRippleFieldCpu(width = RIPPLE_GRID_WIDTH, height = RIPPLE_GRID_HEIGHT) {
    const count = width * height;
    const prev = new Float32Array(count * 4);
    const next = new Float32Array(count * 4);
    const boundary = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
        const o = i * 4;
        boundary[o] = 255;     // water mask (>= 128 = water, < 128 = solid wall)
        boundary[o + 1] = 128; // flow X = 0
        boundary[o + 2] = 128; // flow Y = 0
        boundary[o + 3] = 255; // local damping weight = 1.0
    }
    return {
        width,
        height,
        prev,
        next,
        boundary,
        stepCount: 0,
    };
}

/**
 * Computes total discrete wave energy, max |h|, and NaN presence on a CPU field.
 */
export function computeRippleEnergyCpu(field, courant = RIPPLE_DEFAULT_COURANT) {
    const { width, height, prev, boundary } = field;
    const c = Math.max(0, Math.min(RIPPLE_MAX_COURANT, Number(courant) || 0));
    const c2 = c * c;
    let energy = 0;
    let maxAbsHeight = 0;
    let hasNaN = false;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            if (boundary[o] < 128) continue;
            const hC = prev[o];
            const hP = prev[o + 1];
            const dhDx = prev[o + 2];
            const dhDy = prev[o + 3];
            if (!Number.isFinite(hC) || !Number.isFinite(hP) || !Number.isFinite(dhDx) || !Number.isFinite(dhDy)) {
                hasNaN = true;
                continue;
            }
            const absH = Math.abs(hC);
            if (absH > maxAbsHeight) maxAbsHeight = absH;
            const vel = hC - hP;
            energy += 0.5 * (vel * vel + c2 * (dhDx * dhDx + dhDy * dhDy));
        }
    }
    return { energy, maxAbsHeight, hasNaN };
}

/**
 * Pure-JS reference wave stepper matching `WATER_RIPPLE_COMPUTE_WGSL`
 * equation-for-equation:
 *   - Enforces Courant <= 0.5 (`c^2 <= 0.25`)
 *   - Enforces zero normal flow across solid walls & borders (Neumann BC)
 *   - Freezes displacement under `reducedMotion` (0 steps, state untouched)
 *   - Ping-pongs `field.prev` and `field.next` after each step
 */
export function stepRippleFieldCpu(field, {
    impulses = [],
    courant = RIPPLE_DEFAULT_COURANT,
    damping = RIPPLE_DEFAULT_DAMPING,
    maxAmplitude = RIPPLE_MAX_AMPLITUDE,
    flowScale = 0,
    reducedMotion = false,
} = {}) {
    if (reducedMotion) {
        const stats = computeRippleEnergyCpu(field, courant);
        return { stepped: false, ...stats };
    }

    const { width, height, prev, next, boundary } = field;
    const c = Math.max(0, Math.min(RIPPLE_MAX_COURANT, Number.isFinite(courant) ? courant : RIPPLE_DEFAULT_COURANT));
    const c2 = c * c;
    const baseDamp = Math.max(0, Math.min(1, Number.isFinite(damping) ? damping : RIPPLE_DEFAULT_DAMPING));
    const amp = Math.max(0.01, Number.isFinite(maxAmplitude) ? maxAmplitude : RIPPLE_MAX_AMPLITUDE);
    const fScale = Math.max(0, Math.min(0.15, Number.isFinite(flowScale) ? flowScale : 0));

    const validImpulses = [];
    if (Array.isArray(impulses)) {
        for (let i = 0; i < impulses.length && validImpulses.length < RIPPLE_MAX_IMPULSES; i++) {
            const norm = normalizeImpulse(impulses[i]);
            if (norm) validImpulses.push(norm);
        }
    }

    const isWater = (nx, ny) => (
        nx >= 0 && ny >= 0 && nx < width && ny < height && boundary[(ny * width + nx) * 4] >= 128
    );

    let maxAbsHeight = 0;
    let hasNaN = false;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            if (boundary[o] < 128) {
                next[o] = 0;
                next[o + 1] = 0;
                next[o + 2] = 0;
                next[o + 3] = 0;
                continue;
            }
            const hC = prev[o];
            const hP = prev[o + 1];
            const hL = isWater(x - 1, y) ? prev[(y * width + (x - 1)) * 4] : hC;
            const hR = isWater(x + 1, y) ? prev[(y * width + (x + 1)) * 4] : hC;
            const hU = isWater(x, y - 1) ? prev[((y - 1) * width + x) * 4] : hC;
            const hD = isWater(x, y + 1) ? prev[((y + 1) * width + x) * 4] : hC;

            const lap = (hL + hR + hU + hD) - 4 * hC;
            let advection = 0;
            if (fScale > 0) {
                const fx = ((boundary[o + 1] / 255) * 2 - 1) * fScale;
                const fy = ((boundary[o + 2] / 255) * 2 - 1) * fScale;
                const advX = fx >= 0 ? (hC - hL) : (hR - hC);
                const advY = fy >= 0 ? (hC - hU) : (hD - hC);
                advection = -(fx * advX + fy * advY);
            }

            const localDamp = Math.max(0, Math.min(1, baseDamp * (0.92 + 0.08 * (boundary[o + 3] / 255))));
            let hNext = (2 * hC - hP + c2 * lap + advection) * localDamp;

            if (validImpulses.length > 0) {
                const px = x + 0.5;
                const py = y + 0.5;
                for (let k = 0; k < validImpulses.length; k++) {
                    const imp = validImpulses[k];
                    const dx = px - imp.x;
                    const dy = py - imp.y;
                    const dist2 = dx * dx + dy * dy;
                    const r2 = imp.radius * imp.radius;
                    if (dist2 < r2) {
                        const falloff = 1 - dist2 / r2;
                        hNext += imp.strength * falloff * falloff;
                    }
                }
            }

            if (!Number.isFinite(hNext)) {
                hasNaN = true;
                hNext = 0;
            } else {
                hNext = Math.max(-amp, Math.min(amp, hNext));
            }
            const dhDx = 0.5 * (hR - hL);
            const dhDy = 0.5 * (hD - hU);

            next[o] = hNext;
            next[o + 1] = hC;
            next[o + 2] = dhDx;
            next[o + 3] = dhDy;

            const absH = Math.abs(hNext);
            if (absH > maxAbsHeight) maxAbsHeight = absH;
        }
    }

    // Strict ping-pong swap
    field.prev = next;
    field.next = prev;
    field.stepCount++;

    const stats = computeRippleEnergyCpu(field, c);
    return {
        stepped: true,
        energy: stats.energy,
        maxAbsHeight: Math.max(maxAbsHeight, stats.maxAbsHeight),
        hasNaN: hasNaN || stats.hasNaN,
    };
}

/** Encode near-order depth `D` into `[0, 1]` using specs/01 `depthRange` (`d = (6144 - D) / 8192`). */
export function encodeShaftDepth(depthD) {
    return clamp((SHAFT_DEPTH_MAX - finite(depthD, SHAFT_DEPTH_MIN)) * SHAFT_DEPTH_INV_SPAN, 0, 1);
}

/** Decode normalized `[0, 1]` depth back to near-order `D`. */
export function decodeShaftDepth(ndcZ) {
    return SHAFT_DEPTH_MAX - clamp(finite(ndcZ, 1), 0, 1) * SHAFT_DEPTH_SPAN;
}

/** Return the 4x4 Bayer rank (0..15) and normalized threshold `(rank + 0.5) / 16` at integer world texel `(tx, ty)`. */
export function bayer4At(texelX, texelY) {
    const bx = Math.floor(texelX) & 3;
    const by = Math.floor(texelY) & 3;
    const rank = BAYER_4X4[(by << 2) | bx];
    return { rank, threshold: (rank + 0.5) / 16 };
}

/**
 * Pure CPU reference evaluator mirroring `VOLUMETRIC_SHAFTS_WGSL` texel-for-texel.
 * Verifies:
 * - Integer world-texel snapping (`Math.floor(worldX), Math.floor(worldY)`).
 * - Exact slit prism clipping.
 * - Depth-tested lintel / foreground occlusion (`D_lintel > D_shaft` -> occluded).
 * - 8-slice Bayer 4x4 quantization (0/1/2 air courses, zero smooth gradients).
 * - Strict role-0 receiver luminance/saturation ceiling & zero emission.
 */
export function evaluateShaftPixelCpu(shaft, worldX, worldY, {
    sceneDepthD = undefined,
    sceneDepthNdc = undefined,
    mistDensity = 0,
} = {}) {
    const texelX = Math.floor(finite(worldX, 0));
    const texelY = Math.floor(finite(worldY, 0));
    const { rank: bayerRank, threshold: bayerThreshold } = bayer4At(texelX, texelY);

    const makeEmpty = ({ occluded = false, clipped = false, sliceIndex = -1, shaftDepthD = SHAFT_DEPTH_MIN } = {}) => ({
        visible: false,
        occluded,
        clipped,
        texelX,
        texelY,
        sliceIndex,
        quantizedLevel: 0,
        airCourse: 0,
        bayerRank,
        shaftDepthD,
        shaftDepthNdc: encodeShaftDepth(shaftDepthD),
        color: [0, 0, 0],
        alpha: 0,
        emission: [0, 0, 0, 0],
        role: 0,
        linearLuma: 0,
        encodedLuma: 0,
        hsvSaturation: 0,
        hsvValue: 0,
    });

    if (!shaft || !(shaft.intensity > 0.001)) {
        return makeEmpty({ clipped: true });
    }

    const relX = texelX - shaft.originX;
    const relY = texelY - shaft.originY;
    const reachX = finite(shaft.reachX, 0);
    const reachY = finite(shaft.reachY, 1);
    const lenSq = Math.max(reachX * reachX + reachY * reachY, 1);
    const reachLen = Math.sqrt(lenSq);
    const u = (relX * reachX + relY * reachY) / lenSq;
    const v = (-relX * reachY + relY * reachX) / reachLen;
    const halfW = finite(shaft.apertureHalfW, 4) + finite(shaft.spread, 6) * u;

    if (u < 0 || u >= 1 || Math.abs(v) > halfW) {
        return makeEmpty({ clipped: true });
    }

    const sliceIndex = Math.min(SHAFT_TERMINAL_SLICES - 1, Math.max(0, Math.floor(u * SHAFT_TERMINAL_SLICES)));
    const sliceCenter = (sliceIndex + 0.5) / SHAFT_TERMINAL_SLICES;
    const shaftDepthD = shaft.depthOriginD + (shaft.depthEndD - shaft.depthOriginD) * sliceCenter;
    const shaftDepthNdc = encodeShaftDepth(shaftDepthD);

    // Resolve scene occluder depth (lintel, pier, foreground character).
    let resolvedSceneNdc = 1.0;
    if (Number.isFinite(Number(sceneDepthD))) {
        resolvedSceneNdc = encodeShaftDepth(Number(sceneDepthD));
    } else if (Number.isFinite(Number(sceneDepthNdc))) {
        resolvedSceneNdc = clamp(Number(sceneDepthNdc), 0, 1);
    }

    // Closer occluder has larger D -> smaller NDC depth -> clips the shaft cleanly.
    if (resolvedSceneNdc < shaftDepthNdc) {
        return makeEmpty({ occluded: true, clipped: false, sliceIndex, shaftDepthD });
    }

    const longAtten = 1 - sliceIndex / SHAFT_TERMINAL_SLICES;
    const edgeRatio = clamp(1 - Math.abs(v) / Math.max(halfW, 0.5), 0, 1);
    const mistGain = finite(shaft.mistGain, 0.25);
    const mistBoost = 1 + mistGain * clamp(finite(mistDensity, 0), 0, 1);
    const rawEnergy = clamp(shaft.intensity * longAtten * (0.45 + 0.55 * edgeRatio) * mistBoost, 0, 1);

    const quantizedLevel = Math.min(
        SHAFT_TERMINAL_SLICES,
        Math.max(0, Math.floor(rawEnergy * SHAFT_TERMINAL_SLICES + bayerThreshold)),
    );
    if (quantizedLevel === 0) {
        return makeEmpty({ occluded: false, clipped: false, sliceIndex, shaftDepthD });
    }

    const airCourse = quantizedLevel >= 5 ? 2 : 1;
    const courseGain = airCourse === 2 ? 1.0 : 0.84;
    const baseColor = shaft.color || SHAFT_PALETTE.archiveNoon;
    const color = clampReceiverColor([
        baseColor[0] * courseGain,
        baseColor[1] * courseGain,
        baseColor[2] * courseGain,
    ]);
    const alpha = (quantizedLevel / SHAFT_TERMINAL_SLICES) * clamp(finite(shaft.maxAlpha, 0.30), 0, SHAFT_MAX_ALPHA);
    const { s: hsvSaturation, v: hsvValue } = computeHsv(color);

    return {
        visible: true,
        occluded: false,
        clipped: false,
        texelX,
        texelY,
        sliceIndex,
        quantizedLevel,
        airCourse,
        bayerRank,
        shaftDepthD,
        shaftDepthNdc,
        color,
        alpha,
        emission: [0, 0, 0, 0],
        role: 0,
        linearLuma: computeLinearLuma(color),
        encodedLuma: computeEncodedLuma(color),
        hsvSaturation,
        hsvValue,
    };
}
