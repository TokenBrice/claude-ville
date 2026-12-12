// Short-lived contacts on the existing ground-mark pass. The walker supplies
// only its planted frame and foot position. Rain, shelter and standing water
// come from the same fields the terrain and splash passes read.
import { WALK_FRAMES } from './SpriteSheet.js';
import { liquidPrecipitation, PRECIPITATING } from './GroundState.js';
import { GROUND_PAVING_SURFACES, groundWeatherTexel, rainReach, rainReachesGround } from './GroundWeatherField.js';
import { getFramePressureSnapshot, PRESSURE_LEVELS, resolveCalmGate } from './MarkGovernor.js';
import { worldToTile } from './Projection.js';

const FRAME_MS = 80;
const MAX_WAKES = 12;
const contacts = new WeakMap();

export function bootWakeFor(sprite) {
    return contacts.get(sprite);
}

function wetContact(host, sprite, x, y, lifted, reach, raining) {
    const field = lifted ? null : host.groundField?.weather;
    if (!rainReachesGround(field, x, y, reach, host.world?.buildings)) return null;
    const { tileX, tileY } = worldToTile(x, y);
    const material = sprite.getTileType?.(tileX, tileY);
    if (material === 'deep' || material === 'shallow') return null;
    const [code, , order, depth] = field ? groundWeatherTexel(field, x, y) : [];
    // The standing water mask is for level ground only. Never sample a
    // puddle on the street below a bridge, stair or raised terrace.
    const level = host._groundState?.puddles || 0;
    if (!lifted && level > 0.001) {
        const mask = host.groundPuddleMask;
        let water = depth;
        if (water == null && mask?.data) {
            const col = Math.floor((x - mask.x0) / mask.texelW);
            const row = Math.floor(y - mask.y0);
            if (col >= 0 && col < mask.cols && row >= 0 && row < mask.rows) water = mask.data[row * mask.cols + col];
        }
        if (water > 0 && level >= 1 - water / 255) return 'puddle';
    }
    const paving = field ? GROUND_PAVING_SURFACES.includes(code >> 4) : material === 'cobble';
    if (paving && (raining || (!lifted && (host._groundState?.wetness || 0) > 1 - order / 255))) return 'film';
    return null;
}

export function updateWetFootsteps(host, dt) {
    const atmosphere = host._lastAtmosphere;
    const weather = atmosphere?.weather;
    const rain = weather?.precipitation != null || weather?.type === 'rain' || weather?.type === 'storm'
        ? liquidPrecipitation(atmosphere) : 0;
    const raining = rain > PRECIPITATING;
    const now = host.motionTimeMs;
    const active = host._bootWakes;
    if (!host.motionScale || !host.agentSprites.size || !Number.isFinite(now)
        || atmosphere?.motion?.particleEnabled === false || host.replay?.recorded
        || (!raining && !(host._groundState?.wetness > 0.02))
        || (!raining && weather?.precipitation > PRECIPITATING)
        || getFramePressureSnapshot().level >= PRESSURE_LEVELS.WEATHER_FAUNA
        || resolveCalmGate({ weatherType: weather?.type })) {
        if (active?.size) {
            for (const sprite of active) contacts.delete(sprite);
            active.clear();
        }
        host._wetWalkFrames = null;
        host._rainSplashAccumulator = 0;
        return;
    }

    const wakes = host._bootWakes ||= new Set();
    for (const sprite of wakes) {
        const wake = contacts.get(sprite);
        wake.frame = Math.floor((now - wake.born) / FRAME_MS);
        if (wake.frame < 0 || wake.frame > 2 || !sprite.moving || sprite.isArrivalPending?.()) {
            contacts.delete(sprite);
            wakes.delete(sprite);
        }
    }

    // Preserve the old particle rate, three-spawn burst cap and 60-slot
    // reserve. A still crowd cannot bank a burst for its next walker.
    const pool = host.particleSystem;
    const rate = (0.4 + rain * 0.8) * (weather?.type === 'storm' ? 1.5 : 1) * host.motionScale;
    const frameSeconds = Math.max(0, Math.min(120, Number(dt) || 0)) / 1000;
    const reach = raining ? rainReach(weather) : 0;
    const previous = host._wetWalkFrames ||= new WeakMap();
    let walkers = 0;
    let burst = 0;
    for (const sprite of host.agentSprites.values()) {
        if (!sprite.moving || sprite.animState !== 'walk' || sprite.isArrivalPending?.()) {
            previous.delete(sprite);
            continue;
        }
        const frame = sprite.walkFrame;
        const prior = previous.get(sprite);
        previous.set(sprite, frame);
        if (!(sprite._stepLength > 0)) continue;
        walkers++;
        if (prior == null || frame === prior || (frame !== 0 && frame !== WALK_FRAMES / 2)) continue;
        if (burst >= 3 || (wakes.size >= MAX_WAKES && !wakes.has(sprite))
            || host._agentVisibleOnScreen?.(sprite) === false) continue;
        const x = Math.round(sprite.x) + (frame === 0 ? -3 : 3);
        const y = Math.round(sprite.y) + 1;
        const lift = sprite._currentBridgeLift?.() || 0;
        const kind = wetContact(host, sprite, x, y, lift > 0, reach, raining);
        if (!kind) continue;
        const footY = Math.round(y - lift);
        wakes.add(sprite);
        contacts.set(sprite, { kind, x, y: footY, frame: 0, born: now });
        burst++;
        if (raining && host._rainSplashAccumulator >= 1 && pool?.particles.length < (pool.maxParticles || 240) - 60) {
            host._rainSplashAccumulator--;
            pool.spawn('rainSplash', x, footY, 1, { spread: 2, sortY: sprite._depthSortY ?? sprite.y });
        }
    }
    host._rainSplashAccumulator = walkers && raining
        ? Math.min(3, (host._rainSplashAccumulator || 0) + rate * Math.min(walkers, 16) * frameSeconds) : 0;
}
