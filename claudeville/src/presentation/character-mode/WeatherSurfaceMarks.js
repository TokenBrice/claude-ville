import { TILE_WIDTH, TILE_HEIGHT, MAP_SIZE } from '../../config/constants.js';
import { VILLAGE_WALL_ROUTES } from '../../config/townPlan.js';
import { SpriteRenderer } from './SpriteRenderer.js';
import { collectDampMarks, isoFromTileKey, isoFromTile } from './WorldFrameRenderer.js';

const STATIC_WATER_SHIMMER = 0.08;

const ATMOSPHERE_EFFECT_ASSETS = Object.freeze({
    rainSplash: 'atmosphere.rain.splash',
});

export const weatherSurfaceMarks = {
    // Weather→agent response: while rain or storm is active, tiny splash
    // particles pop at agent feet. Atmospheric only — accumulator-rate spawns
    // capped per frame, skipped when the shared particle pool is near its
    // budget, and switched off entirely under reduced motion (motionScale 0).
    _updateRainSplashes(dt = 16) {
        if (!this.motionScale || this.agentSprites.size === 0) {
            this._rainSplashAccumulator = 0;
            return;
        }
        const weather = this._lastAtmosphere?.weather || null;
        const raining = weather && (weather.type === 'rain' || weather.type === 'storm');
        if (!raining) {
            this._rainSplashAccumulator = 0;
            return;
        }

        const maxParticles = this.particleSystem.maxParticles || 240;
        if ((this.particleSystem.particles.length || 0) > maxParticles - 60) return;

        const intensity = Math.max(0, Math.min(1, Number(weather.intensity) || 0));
        const stormBoost = weather.type === 'storm' ? 1.5 : 1;
        const agentWeight = Math.min(this.agentSprites.size, 16);
        const splashesPerSecond = (0.4 + intensity * 0.8) * stormBoost * agentWeight * this.motionScale;
        const frameDt = Math.max(0, Math.min(120, Number(dt) || 0));
        this._rainSplashAccumulator += splashesPerSecond * (frameDt / 1000);

        const spawns = Math.min(3, Math.floor(this._rainSplashAccumulator));
        if (spawns <= 0) return;
        this._rainSplashAccumulator -= spawns;

        const sprites = Array.from(this.agentSprites.values());
        for (let i = 0; i < spawns; i++) {
            const sprite = sprites[Math.floor(Math.random() * sprites.length)];
            if (!sprite || sprite.isArrivalPending?.()) continue;
            // Feet sit ~7px below the sprite anchor (matches footstep dust).
            this.particleSystem.spawn('rainSplash', sprite.x, sprite.y + 7, 1, {
                spread: 5,
                sortY: sprite._depthSortY ?? sprite.y,
            });
        }
    },

    _drawWeatherPuddles(ctx) {
        const reactions = this._atmosphereReactions || {};
        const alphaBase = reactions.puddleAlpha || 0;
        if (alphaBase <= 0.025) return;
        const { startX, endX, startY, endY } = this._getVisibleTileBounds(2);
        const pulseFrame = this.motionScale ? this.waterFrame : STATIC_WATER_SHIMMER;
        ctx.save();
        ctx.globalCompositeOperation = 'screen';
        for (let y = startY; y <= endY; y++) {
            for (let x = startX; x <= endX; x++) {
                if ((x + y) % 2 !== 0) continue;
                const key = `${x},${y}`;
                const eligible = this.townSquareTiles?.has(key)
                    || this.mainAvenueTiles?.has(key)
                    || this.pathTiles?.has(key)
                    || this.dirtPathTiles?.has(key);
                if (!eligible || this._isVisualWaterTile(x, y, key) || this.bridgeTiles?.has(key)) continue;
                const seed = this.terrainSeed[y * MAP_SIZE + x] || 0;
                if (seed < 0.58) continue;
                const screenX = (x - y) * TILE_WIDTH / 2;
                const screenY = (x + y) * TILE_HEIGHT / 2;
                const pulse = this.motionScale ? (Math.sin(pulseFrame * 1.4 + seed * 7.1) + 1) / 2 : 0.55;
                const warm = reactions.warmGlint || 0;
                const alpha = Math.min(0.18, alphaBase * (0.18 + seed * 0.22 + pulse * 0.12));
                ctx.fillStyle = warm > 0.12
                    ? `rgba(255, 214, 148, ${alpha * 0.72})`
                    : `rgba(180, 230, 235, ${alpha})`;
                ctx.beginPath();
                ctx.ellipse(
                    Math.round(screenX + (seed - 0.5) * 18),
                    Math.round(screenY + 2 + (seed - 0.5) * 5),
                    7 + seed * 8,
                    2.4 + seed * 2.2,
                    -0.18 + seed * 0.32,
                    0,
                    Math.PI * 2,
                );
                ctx.fill();
                if (seed > 0.74) {
                    this._drawAtmosphereEffectSprite(ctx, ATMOSPHERE_EFFECT_ASSETS.rainSplash, {
                        x: screenX + (seed - 0.5) * 18,
                        y: screenY - 1 + (seed - 0.5) * 5,
                        alpha: Math.min(0.22, alphaBase * (0.22 + pulse * 0.18)),
                        scale: 0.58 + seed * 0.28,
                        rotation: -0.18 + seed * 0.34,
                    });
                }
            }
        }
        this._drawShorePuddles(ctx, reactions, alphaBase, pulseFrame);
        ctx.restore();
    },

    // Wet-cobble shore sheen: after rain the low shore tiles glisten with a
    // cool puddle film that warms toward gold at dawn/dusk. Tiles come from the
    // deterministic SceneryEngine subset so the sheen never strobes; per-frame
    // cost is only the pulse, and `STATIC_WATER_SHIMMER` carries the reduced-
    // motion path with a steady sheen.
    _drawShorePuddles(ctx, reactions, alphaBase, pulseFrame) {
        if (!this.wetShoreTiles?.size) return;
        const { startX, endX, startY, endY } = this._getVisibleTileBounds(2);
        const warm = reactions.warmGlint || 0;
        const night = reactions.nightReflection || 0;
        for (let y = startY; y <= endY; y++) {
            for (let x = startX; x <= endX; x++) {
                const key = `${x},${y}`;
                if (!this.wetShoreTiles.has(key)) continue;
                if (this._isVisualWaterTile(x, y, key) || this.bridgeTiles?.has(key)) continue;
                const seed = this.terrainSeed[y * MAP_SIZE + x] || 0;
                const screenX = (x - y) * TILE_WIDTH / 2;
                const screenY = (x + y) * TILE_HEIGHT / 2;
                const pulse = this.motionScale ? (Math.sin(pulseFrame * 1.2 + seed * 6.3) + 1) / 2 : 0.55;
                const alpha = Math.min(0.16, alphaBase * (0.14 + seed * 0.2 + pulse * 0.1) * (1 + night * 0.2));
                ctx.fillStyle = warm > 0.12
                    ? `rgba(255, 208, 142, ${alpha * 0.7})`
                    : `rgba(168, 222, 230, ${alpha})`;
                ctx.beginPath();
                ctx.ellipse(
                    Math.round(screenX + (seed - 0.5) * 16),
                    Math.round(screenY + 3 + (seed - 0.5) * 4),
                    6 + seed * 7,
                    2.1 + seed * 1.8,
                    -0.16 + seed * 0.3,
                    0,
                    Math.PI * 2,
                );
                ctx.fill();
            }
        }
    },

    _drawSurfaceWetnessMarks(ctx, layer = 'ground') {
        const wetness = this._atmosphereReactions?.surfaceWetness || 0;
        if (wetness <= 0.03) return;

        const sparseTiles = (tiles, stride, salt) => {
            const points = [];
            if (!tiles) return points;
            let index = 0;
            for (const key of tiles) {
                if ((index++ % stride) !== 0) continue;
                const iso = isoFromTileKey(key);
                if (!iso) continue;
                points.push({
                    x: iso.x,
                    y: iso.y,
                    seed: ((iso.tileX * 13 + iso.tileY * 7 + salt) % 10) / 10,
                });
            }
            return points;
        };

        const docks = [];
        if (this.bridgeTiles?.size && (layer === 'ground' || layer === 'all')) {
            for (const [key, info] of this.bridgeTiles) {
                if (info?.kind !== 'dock') continue;
                const iso = isoFromTileKey(key);
                if (!iso) continue;
                docks.push({
                    x: iso.x,
                    y: iso.y,
                    seed: ((iso.tileX * 17 + iso.tileY * 5) % 10) / 10,
                });
            }
        }

        const roofs = [];
        if ((layer === 'roofs' || layer === 'all') && this.world?.buildings) {
            for (const building of this.world.buildings.values()) {
                const type = String(building?.type || '');
                if (type === 'watchfire') continue;
                const pos = building.position;
                if (!pos || !Number.isFinite(pos.tileX) || !Number.isFinite(pos.tileY)) continue;
                const iso = isoFromTile(
                    pos.tileX + (Number(building.width) || 1) / 2,
                    pos.tileY + (Number(building.height) || 1) / 2,
                );
                if (!iso) continue;
                roofs.push({
                    x: iso.x,
                    y: iso.y - 22,
                    seed: ((iso.tileX * 11 + iso.tileY * 3) % 10) / 10,
                });
            }
        }

        const footings = [];
        if (layer === 'ground' || layer === 'all') {
            for (const route of VILLAGE_WALL_ROUTES) {
                for (const point of route.points) {
                    const iso = isoFromTile(point.tileX, point.tileY);
                    if (!iso) continue;
                    footings.push({
                        x: iso.x,
                        y: iso.y + 10,
                        seed: 0.62,
                    });
                }
            }
        }

        const marks = collectDampMarks({
            roads: layer === 'roofs' ? [] : sparseTiles(this.pathTiles, 7, 2),
            docks: layer === 'roofs' ? [] : docks,
            roofs,
            footings: layer === 'roofs' ? [] : footings,
            wetness,
            layer,
        });
        if (!marks.length) return;

        ctx.save();
        SpriteRenderer.disableSmoothing(ctx);
        ctx.globalCompositeOperation = 'screen';
        for (const mark of marks) {
            if (mark.alpha <= 0.01) continue;
            // 3.2 — one instrument per fact: where an admitted source lays its
            // own coloured reflection, the anonymous damp fleck steps aside
            // instead of competing with it.
            if (this._wetReflectionCovers(mark.x, mark.y)) continue;
            const cool = mark.material === 'dock' || mark.material === 'stone';
            ctx.fillStyle = cool
                ? `rgba(168, 214, 224, ${mark.alpha})`
                : `rgba(196, 220, 228, ${mark.alpha})`;
            const x = Math.round(mark.x);
            const y = Math.round(mark.y);
            ctx.fillRect(x - 2, y, 5, 1);
            if (mark.seed > 0.55) ctx.fillRect(x, y - 1, 1, 2);
        }
        ctx.restore();
    },

    _getAtmosphereEffectSprite(id) {
        if (!id || !this.assets?.has?.(id)) return null;
        const cached = this._atmosphereEffectSpriteCache.get(id);
        if (cached) return cached;
        const img = this.assets.get(id);
        if (!img) return null;
        const dims = this.assets.getDims(id) || { w: img.width, h: img.height };
        const sprite = { img, dims };
        this._atmosphereEffectSpriteCache.set(id, sprite);
        return sprite;
    },

    _drawAtmosphereEffectSprite(ctx, id, {
        x,
        y,
        alpha = 1,
        scale = 1,
        scaleX = null,
        scaleY = null,
        rotation = 0,
        flipX = false,
    } = {}) {
        const sprite = this._getAtmosphereEffectSprite(id);
        if (!sprite || alpha <= 0.005) return false;
        const sx = (scaleX ?? scale) * (flipX ? -1 : 1);
        const sy = scaleY ?? scale;
        ctx.save();
        ctx.globalAlpha *= alpha;
        ctx.translate(Math.round(x), Math.round(y));
        if (rotation) ctx.rotate(rotation);
        ctx.scale(sx, sy);
        ctx.drawImage(sprite.img, Math.round(-sprite.dims.w / 2), Math.round(-sprite.dims.h / 2));
        ctx.restore();
        return true;
    },
};
