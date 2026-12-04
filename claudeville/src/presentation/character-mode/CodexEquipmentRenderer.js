import { DIRECTIONS } from './SpriteSheet.js';
import { equipmentLayer, layerRecord } from './AgentLayerRecords.js';
import { codexWeaponPose, drawCodexGauntlet } from './CodexWeaponPose.js';
import { bakeWeaponFrame, rasterWeaponSource } from './WeaponFrames.js';
import { clearDetachedCodexWrench } from './CodexEngineerGrips.js';

export const codexEquipmentCache = { frames: new Map(), pixels: 0 };
// Baked weapon frames (3.8): one per (source, flip, scale, angle), shared by
// every sprite; a full roster of weapons, gear and grips over 8 facings.
const CODEX_EQUIPMENT_CACHE_ENTRY_LIMIT = 320;
const CODEX_EQUIPMENT_CACHE_PIXEL_LIMIT = 2_000_000;

const CODEX_EQUIPMENT_BY_CLASS = Object.freeze({
    codex: 'engineerWrench',
    spark: 'multitool',
    gpt54: 'engineerWrench',
    gpt55: 'runeblade',
    gpt56sol: 'dawnblade',
    gpt56terra: 'earthbreaker',
    gpt56luna: 'crescentSaber',
    gpt6astra: 'worldsplitter',
});
// Exported so the layering invariant is testable: a weapon whose sprite is
// authored empty-handed must not be forced behind the body, or the villager
// grips air while the blade hides in its own silhouette.
export const CODEX_WEAPON_ASSETS = Object.freeze({
    worldsplitter: {
        id: 'equipment.codex.worldsplitter',
        fallback: 'polearm',
        pose: 'polearmUpright',
        anchor: [36, 68],
        scale: 0.78,
        hands: 'single',
    },
    runeblade: {
        id: 'equipment.codex.runeblade',
        fallback: 'runeblade',
        pose: 'rightHand',
        anchor: [31, 70],
        scale: 0.62,
        hands: 'single',
    },
    greatsword: {
        id: 'equipment.codex.greatsword',
        fallback: 'greatsword',
        pose: 'greatswordShoulder',
        backLayer: 'always',
        anchor: [36, 82],
        scale: 0.56,
        hands: 'single',
    },
    polearm: {
        id: 'equipment.codex.polearm',
        fallback: 'polearm',
        pose: 'polearmUpright',
        anchor: [44, 74],
        scale: 0.70,
        hands: 'double',
        handSpacing: 13,
        handVector: [-7, 12],
    },
    engineerWrench: {
        id: 'equipment.codex.engineerWrench',
        fallback: 'wrench',
        pose: 'shoulderRest',
        backPose: 'backCarry',
        anchor: [34, 70],
        scale: 0.62,
        hands: 'single',
    },
    dawnblade: {
        id: 'equipment.codex.dawnblade',
        fallback: 'greatsword',
        pose: 'greatswordShoulder',
        // No `backLayer: 'always'` here, unlike `greatsword`. That entry pairs
        // with procedural heavy armour drawn on the front layer, so its blade
        // has to sit behind the body. Sol's armour is baked into the sprite and
        // its hands are authored empty to grip a runtime greatblade, so forcing
        // the blade behind the body hid ~62% of it and left the grip holding
        // air. Falling through to the default rule keeps the blade in hand and
        // moves it behind the body only when the villager faces away.
        anchor: [36, 82],
        scale: 0.56,
        hands: 'single',
    },
    earthbreaker: {
        id: 'equipment.codex.earthbreaker',
        fallback: 'wrench',
        pose: 'shoulderRest',
        backPose: 'backCarry',
        anchor: [34, 70],
        scale: 0.62,
        hands: 'single',
    },
    crescentSaber: {
        id: 'equipment.codex.crescentSaber',
        fallback: 'runeblade',
        pose: 'rightHand',
        anchor: [31, 70],
        scale: 0.5,
        hands: 'single',
    },
});

export function equipmentRecordBuilder(body, layer, geometry) {
    const equipment = layer && !layer.sheathed && geometry && this._runtimeCodexEquipment(this._spriteIdentity);
    return side => equipment && layerRecord(body, equipmentLayer(this, this._spriteIdentity, geometry, side), 'weapon-'+side, geometry);
}

export const CodexEquipmentRenderer = {
    _shouldScrubBakedCodexWeapon(identity) {
        if (!identity) return false;
        // These sheets are empty-handed (GPT-5.4 is cleaned by Compositor
        // before placing crests). Color-key scrubbing eats their real wrists.
        if (['agent.codex.base', 'agent.codex.gpt53spark', 'agent.codex.gpt54', 'agent.codex.gpt55',
            'agent.codex.gpt55.high', 'agent.codex.gpt55.xhigh'].includes(identity.spriteId)) return false;
        // Explicit opt-out (GPT-5.6 triad): armor colors overlap the scrub
        // selectors, and the base sprites are generated empty-handed.
        if (identity.suppressBakedWeapon === false) return false;
        if (identity.suppressBakedWeapon) return true;
        const modelClass = String(identity.modelClass || '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(CODEX_EQUIPMENT_BY_CLASS, modelClass);
    },

    _clearBakedCodexSidearmPixels(ctx, width, height, modelClass = 'codex', originX = 0, originY = 0, cellSize = Math.round(width / DIRECTIONS.length) || 92) {
        const rows = Math.floor(height / cellSize);
        if (!Number.isFinite(cellSize) || cellSize <= 0 || rows <= 0) return;

        if (this._normalizedBakedWeaponClass(modelClass) === 'gpt54') {
            if (originX || originY || width === cellSize) {
                ctx.save();
                ctx.translate(-originX, -originY);
                clearDetachedCodexWrench(ctx, cellSize * DIRECTIONS.length, originY + height);
                ctx.restore();
            } else clearDetachedCodexWrench(ctx, width, height);
            return;
        }

        const image = ctx.getImageData(0, 0, width, height);
        const data = image.data;
        const marks = new Uint8Array(width * height);
        const selectors = this._bakedWeaponSelectorsForClass(modelClass);
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < width / cellSize; col++) {
                const zones = this._bakedWeaponMaskZonesForClass(modelClass, DIRECTIONS[col + originX / cellSize], cellSize);
                for (const zone of zones) {
                    this._markBakedWeaponPixels(data, marks, width, col * cellSize, row * cellSize, zone, selectors);
                }
            }
        }

        const expanded = new Uint8Array(marks.length);
        for (let y = 1; y < height - 1; y++) {
            for (let x = 1; x < width - 1; x++) {
                const idx = y * width + x;
                if (!marks[idx]) continue;
                for (let oy = -1; oy <= 1; oy++) {
                    for (let ox = -1; ox <= 1; ox++) expanded[(y + oy) * width + x + ox] = 1;
                }
            }
        }
        for (let i = 0; i < expanded.length; i++) {
            if (!expanded[i]) continue;
            data[i * 4 + 3] = 0;
        }
        ctx.putImageData(image, 0, 0);
    },

    _bakedWeaponSelectorsForClass(modelClass) {
        const normalizedClass = this._normalizedBakedWeaponClass(modelClass);
        return {
            brightBlade: (r, g, b) => r > 168 && g > 168 && b > 152,
            cyanBlade: normalizedClass === 'spark'
                ? (r, g, b) => g > 180 && b > 150 && Math.abs(g - b) < 56 && r < 170
                : (r, g, b) => g > 150 && b > 150 && Math.abs(g - b) < 56 && r < 170,
            greyMetal: (r, g, b) => r > 78 && g > 78 && b > 78 && Math.max(r, g, b) - Math.min(r, g, b) < 42,
            goldHilt: normalizedClass === 'gpt54'
                ? (r, g, b) => r > 150 && g > 95 && g < 170 && b < 95
                : normalizedClass === 'spark'
                    ? (r, g, b) => r > 165 && g > 95 && g < 190 && b < 95
                    : (r, g, b) => r > 150 && g > 95 && g < 190 && b < 95,
        };
    },

    _bakedWeaponMaskZonesForClass(modelClass, directionKey, cellSize) {
        const z = (x1, y1, x2, y2) => ({
            x1: Math.round(x1 * cellSize),
            y1: Math.round(y1 * cellSize),
            x2: Math.round(x2 * cellSize),
            y2: Math.round(y2 * cellSize),
        });
        const zones = {
            s: [z(0.08, 0.46, 0.40, 0.98), z(0.62, 0.46, 0.92, 0.98)],
            se: [z(0.42, 0.43, 0.96, 0.96)],
            e: [z(0.46, 0.40, 0.98, 0.90)],
            ne: [z(0.46, 0.36, 0.98, 0.88)],
            n: [z(0.08, 0.46, 0.38, 0.96), z(0.62, 0.46, 0.92, 0.96)],
            nw: [z(0.02, 0.36, 0.54, 0.88)],
            w: [z(0.02, 0.40, 0.54, 0.90)],
            sw: [z(0.04, 0.43, 0.58, 0.96)],
        };
        const normalizedClass = this._normalizedBakedWeaponClass(modelClass);
        if (normalizedClass === 'spark') {
            return {
                ...zones,
                s: [z(0.09, 0.50, 0.34, 0.96), z(0.66, 0.50, 0.88, 0.96)],
                se: [z(0.48, 0.46, 0.94, 0.94)],
            }[directionKey] || [];
        }
        if (normalizedClass === 'gpt54') {
            return {
                ...zones,
                nw: [z(0.00, 0.35, 0.58, 0.90)],
                w: [z(0.00, 0.39, 0.58, 0.92)],
            }[directionKey] || [];
        }
        return zones[directionKey] || [];
    },

    _normalizedBakedWeaponClass(modelClass) {
        const normalizedClass = String(modelClass || '').toLowerCase();
        return normalizedClass === 'codex' ? 'gpt54' : normalizedClass;
    },

    _markBakedWeaponPixels(data, marks, width, originX, originY, zone, selectors) {
        const x1 = Math.max(0, originX + zone.x1);
        const y1 = Math.max(0, originY + zone.y1);
        const x2 = Math.min(width - 1, originX + zone.x2);
        const y2 = Math.min(Math.floor(data.length / 4 / width) - 1, originY + zone.y2);
        for (let y = y1; y <= y2; y++) {
            for (let x = x1; x <= x2; x++) {
                const p = (y * width + x) * 4;
                const a = data[p + 3];
                if (a < 16) continue;
                const r = data[p];
                const g = data[p + 1];
                const b = data[p + 2];
                if (
                    selectors.brightBlade(r, g, b) ||
                    selectors.cyanBlade(r, g, b) ||
                    selectors.greyMetal(r, g, b) ||
                    selectors.goldHilt(r, g, b)
                ) {
                    marks[y * width + x] = 1;
                }
            }
        }
    },

    _drawCodexEquipment(ctx, identity, frameGeometry, layer = 'front', directionOverride = null) {
        const equipment = this._normalizedCodexEquipment(this._runtimeCodexEquipment(identity));
        if (!equipment) return;

        const directionKey = directionOverride || DIRECTIONS[this.direction] || 's';
        const geometry = this._codexWeaponGeometry(frameGeometry, directionKey);
        if (this.assets?.has?.(identity?.spriteId)) {
            geometry.authoredGrip = codexWeaponPose(identity.spriteId, frameGeometry, directionKey, equipment);
        }
        const heavyGearBaked = identity?.codexHeavyGearBaked && this.assets?.has?.(identity.spriteId);
        const heavyArmor = !heavyGearBaked && (equipment === 'greatsword' || equipment === 'polearm');
        const warlord = equipment === 'polearm';
        const assetDef = CODEX_WEAPON_ASSETS[equipment] || null;
        const assetDrawsBehindBody = geometry.authoredGrip
            ? geometry.authoredGrip.backLayer
            : assetDef && this._assetWeaponBackLayer(assetDef, directionKey);

        if (equipment === 'multitool' && geometry.authoredGrip) {
            if (layer === (assetDrawsBehindBody ? 'back' : 'front')) {
                this._drawWeaponAt(ctx, geometry.authoredGrip, geometry.drawScale, 'multitool', c => this._drawCodexMultitool(c));
            }
            if (layer === (geometry.authoredGrip.behindBody ? 'back' : 'front')) {
                drawCodexGauntlet(ctx, geometry.authoredGrip, geometry.drawScale);
            }
            return;
        }

        if (layer === 'back') {
            if (heavyArmor) {
                this._drawWeaponAt(ctx, geometry.torso, geometry.drawScale, `cape:${warlord ? 1 : 0}:${directionKey}`,
                    c => this._drawCodexCape(c, warlord, directionKey));
            }

            if (assetDef && assetDrawsBehindBody) {
                this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'asset');
                if (geometry.authoredGrip?.behindBody) {
                    this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'hands');
                }
            } else if (!geometry.authoredGrip && equipment === 'engineerWrench' && this._weaponBackCarryDirection(directionKey)) {
                this._drawWeaponAt(ctx, geometry.backCarry, geometry.drawScale, 'backWrench', c => this._drawCodexBackWrench(c));
            }
            return;
        }

        if (layer !== 'front') return;

        if (heavyArmor) {
            this._drawWeaponAt(ctx, geometry.torso, geometry.drawScale, `armor:${warlord ? 1 : 0}:${directionKey}`,
                c => this._drawCodexHeavyArmor(c, warlord, directionKey));
            this._drawWeaponAt(ctx, geometry.head, geometry.drawScale, `helmet:${warlord ? 1 : 0}:${directionKey}`,
                c => this._drawCodexHeavyHelmet(c, warlord, directionKey));
        }

        if (assetDef) {
            if (!assetDrawsBehindBody) this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'asset');
            if (!geometry.authoredGrip?.behindBody) this._drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, 'hands');
            return;
        }

        if (equipment === 'multitool') {
            this._drawWeaponAt(ctx, geometry.rightHand, geometry.drawScale, 'multitool+grip', c => {
                this._drawCodexMultitool(c);
                this._drawWeaponGripHand(c);
            });
        } else if (equipment === 'runeblade') {
            this._drawWeaponAt(ctx, geometry.rightHand, geometry.drawScale, 'runeblade+grip', c => {
                this._drawCodexRuneblade(c);
                this._drawWeaponGripHand(c);
            });
        } else if (equipment === 'swordShield') {
            this._drawWeaponAt(ctx, geometry.shield, geometry.drawScale, `shield:${geometry.shieldSlim ? 1 : 0}`,
                c => this._drawCodexShield(c, geometry.shieldSlim));
            this._drawWeaponAt(ctx, geometry.rightHand, geometry.drawScale, 'runeblade+grip', c => {
                this._drawCodexRuneblade(c);
                this._drawWeaponGripHand(c);
            });
        } else if (equipment === 'greatsword') {
            this._drawWeaponAt(ctx, geometry.twoHanded, geometry.drawScale, 'greatsword+grips', c => {
                this._drawCodexGreatsword(c);
                this._drawWeaponGripHands(c);
            });
        } else if (equipment === 'polearm') {
            this._drawWeaponAt(ctx, geometry.polearm, geometry.drawScale, 'polearm+grips', c => {
                this._drawCodexPolearm(c);
                this._drawWeaponGripHands(c);
            });
        } else if (equipment === 'engineerWrench') {
            this._drawWeaponAt(ctx, geometry.shoulderRest, geometry.drawScale, 'shoulderWrench+grip', c => {
                this._drawCodexShoulderWrench(c);
                this._drawWeaponGripHand(c);
            });
        }
    },

    _runtimeCodexEquipment(identity) {
        if (identity?.allowRuntimeEffortWeapon === false) return null;
        const explicitEquipment = identity?.equipment ?? identity?.codexEquipment ?? null;
        if (explicitEquipment) return explicitEquipment;
        const modelClass = String(identity?.modelClass || '').toLowerCase();
        const classEquipment = CODEX_EQUIPMENT_BY_CLASS[modelClass];
        if (classEquipment) return classEquipment;
        return identity?.effortWeapon ?? null;
    },

    _normalizedCodexEquipment(equipment) {
        const normalized = String(equipment || '').trim();
        if (!normalized) return null;
        if (normalized === 'sword') return 'runeblade';
        if (normalized === 'wrench') return 'engineerWrench';
        if (normalized === 'warlord') return 'polearm';
        return normalized;
    },

    _drawCodexAssetEquipment(ctx, assetDef, geometry, directionKey, part = 'asset') {
        const poseName = this._weaponPoseName(assetDef, directionKey);
        const pose = geometry.authoredGrip || geometry[poseName] || geometry.rightHand;
        if (!pose) return;

        if (part === 'asset') {
            // The PNG (or, until it loads, its vector fallback) is one source;
            // the asset version keys the frame so a late load re-bakes it.
            const source = this.assets?.has?.(assetDef.id) ? 'asset' : `fallback:${assetDef.fallback || '_'}`;
            this._drawWeaponAt(ctx, {
                ...pose,
                scale: (pose.scale || 1) * (assetDef.scale || 1),
            }, geometry.drawScale, `${assetDef.id}:${source}:${this.assets?.assetVersion || '_'}`,
            c => this._drawCodexWeaponAssetImage(c, assetDef));
            return;
        }

        if (geometry.authoredGrip) {
            drawCodexGauntlet(ctx, pose, geometry.drawScale);
            return;
        }
        const double = assetDef.hands === 'double';
        const handKey = double ? `grips:${assetDef.handSpacing || 11}:${assetDef.handVector || '_'}` : 'grip';
        this._drawWeaponAt(ctx, pose, geometry.drawScale, handKey, c => {
            if (double) this._drawWeaponGripHands(c, assetDef.handSpacing || 11, assetDef.handVector);
            else this._drawWeaponGripHand(c);
        });
    },

    // 3.8 — one baked frame per (source, flip, scale, angle): the unrotated
    // source rasterized at one pixel per texel, then cleanEdge-resampled
    // through the pose at one output pixel per world texel (WeaponFrames.js).
    // Shared across sprites; nothing is rotated or scaled at draw time.
    _bakedWeaponFrame(sourceKey, paint, pose, drawScale, oldestUnpinnedCacheKey, releaseSharedEntry) {
        const scale = drawScale * (pose.scale || 1);
        const angle = pose.angle || 0;
        const flipX = Boolean(pose.flipX);
        const cacheKey = `${sourceKey}|${flipX ? 1 : 0}|${scale.toFixed(4)}|${angle.toFixed(4)}`;
        const existing = codexEquipmentCache.frames.get(cacheKey);
        if (existing) return existing;

        const source = rasterWeaponSource(paint);
        if (!source) return null;
        const cached = { ...bakeWeaponFrame(source, { angle, scale, flipX }), profileKey: this._spriteProfileKey };
        codexEquipmentCache.frames.set(cacheKey, cached);
        codexEquipmentCache.pixels += cached.canvas.width * cached.canvas.height;
        while (
            codexEquipmentCache.frames.size > CODEX_EQUIPMENT_CACHE_ENTRY_LIMIT
            || codexEquipmentCache.pixels > CODEX_EQUIPMENT_CACHE_PIXEL_LIMIT
        ) {
            const oldestKey = oldestUnpinnedCacheKey(codexEquipmentCache.frames);
            if (oldestKey == null) break;
            const oldest = codexEquipmentCache.frames.get(oldestKey);
            codexEquipmentCache.frames.delete(oldestKey);
            codexEquipmentCache.pixels -= (oldest?.canvas?.width || 0) * (oldest?.canvas?.height || 0);
            releaseSharedEntry(oldest);
        }
        codexEquipmentCache.pixels = Math.max(0, codexEquipmentCache.pixels);
        return cached;
    },

    _drawCodexWeaponAssetImage(ctx, assetDef) {
        const img = this.assets?.has?.(assetDef.id) ? this.assets.get(assetDef.id) : null;
        if (img) {
            const dims = this.assets.getDims(assetDef.id) || { w: img.width, h: img.height };
            const [ax, ay] = this._codexWeaponAssetAnchor(assetDef);
            ctx.drawImage(img, Math.round(-ax), Math.round(-ay), dims.w, dims.h);
            return;
        }
        this._drawCodexWeaponFallback(ctx, assetDef.fallback);
    },

    _codexWeaponAssetAnchor(assetDef) {
        const entryAnchor = this.assets?.getEntry?.(assetDef.id)?.anchor;
        if (Array.isArray(entryAnchor) && entryAnchor.length >= 2) return entryAnchor;
        return assetDef.anchor || [0, 0];
    },

    _drawCodexWeaponFallback(ctx, fallback) {
        if (fallback === 'runeblade') this._drawCodexRuneblade(ctx);
        else if (fallback === 'greatsword') this._drawCodexGreatsword(ctx);
        else if (fallback === 'polearm') this._drawCodexPolearm(ctx);
        else if (fallback === 'wrench') this._drawCodexShoulderWrench(ctx);
    },

    _weaponPoseName(assetDef, directionKey) {
        if (assetDef.backPose && this._weaponBackCarryDirection(directionKey)) return assetDef.backPose;
        return assetDef.pose || 'rightHand';
    },

    _assetWeaponBackLayer(assetDef, directionKey) {
        if (assetDef.backLayer === 'always') return true;
        if (Array.isArray(assetDef.backLayerDirections)) return assetDef.backLayerDirections.includes(directionKey);
        if (assetDef.backPose) return this._weaponBackCarryDirection(directionKey);
        return directionKey === 'n' || directionKey === 'ne' || directionKey === 'nw';
    },

    _codexWeaponGeometry({ dx, dy, bounds, drawScale = 1 }, directionKey) {
        const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
        const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
        const centerX = dx + (bounds.minX + bounds.maxX) * drawScale / 2;
        const headY = dy + (bounds.minY + contentHeight * 0.19) * drawScale;
        const shoulderY = dy + (bounds.minY + contentHeight * 0.36) * drawScale;
        const torsoY = dy + (bounds.minY + contentHeight * 0.56) * drawScale;
        const bodyWidth = Math.max(22, Math.min(42, contentWidth));
        const sideSign = ['sw', 'w', 'nw', 'n'].includes(directionKey) ? -1 : 1;
        const handYOffset = {
            s: 4, se: 1, e: -2, ne: -7,
            n: -8, nw: -7, w: -2, sw: 1,
        }[directionKey] ?? 0;
        const rightHand = {
            x: centerX + sideSign * bodyWidth * 0.32 * drawScale,
            y: torsoY + handYOffset * drawScale,
            flipX: sideSign < 0,
            angle: this._heldWeaponLeanForDirection(directionKey),
            scale: 0.96,
        };
        const twoHanded = {
            x: centerX + sideSign * bodyWidth * 0.13 * drawScale,
            y: torsoY + (handYOffset - 2) * drawScale,
            flipX: sideSign < 0,
            angle: this._greatswordLeanForDirection(directionKey),
            scale: 1.06,
        };
        const greatswordShoulder = {
            x: centerX + sideSign * bodyWidth * 0.24 * drawScale,
            y: shoulderY + 7 * drawScale,
            flipX: sideSign < 0,
            angle: this._greatswordLeanForDirection(directionKey),
            scale: 1.00,
        };
        const polearmUpright = {
            x: centerX + sideSign * bodyWidth * 0.40 * drawScale,
            y: torsoY + (handYOffset + 4) * drawScale,
            flipX: sideSign < 0,
            angle: this._polearmLeanForDirection(directionKey),
            scale: 1.00,
        };
        const shoulderRest = {
            x: centerX + sideSign * bodyWidth * 0.30 * drawScale,
            y: shoulderY,
            flipX: sideSign < 0,
            angle: this._wrenchShoulderLeanForDirection(directionKey),
            scale: 0.94,
        };
        const shieldYOffset = {
            s: -8, se: -10, e: -11, ne: -14,
            n: -14, nw: -14, w: -11, sw: -10,
        }[directionKey] ?? -8;
        const shieldOutset = (directionKey === 'e' || directionKey === 'w')
            ? 0.56
            : ['ne', 'nw', 'se', 'sw'].includes(directionKey)
                ? 0.58
                : 0.62;
        const shield = {
            x: centerX - sideSign * bodyWidth * shieldOutset * drawScale,
            y: torsoY + shieldYOffset * drawScale,
            flipX: sideSign < 0,
            angle: sideSign * (directionKey === 'e' || directionKey === 'w' ? -0.16 : -0.06),
            scale: directionKey === 'e' || directionKey === 'w' ? 0.80 : 0.88,
        };
        const backCarry = {
            x: centerX + sideSign * bodyWidth * 0.10 * drawScale,
            y: shoulderY + 3 * drawScale,
            flipX: sideSign < 0,
            angle: directionKey === 'n' ? -0.06 : 0.04,
            scale: 0.96,
        };
        const torso = {
            x: centerX,
            y: shoulderY + 2 * drawScale,
            flipX: false,
            angle: 0,
            scale: 1,
        };
        const head = {
            x: centerX,
            y: headY,
            flipX: false,
            angle: 0,
            scale: 1,
        };
        return {
            drawScale,
            head,
            torso,
            rightHand,
            twoHanded,
            polearm: polearmUpright,
            greatswordShoulder,
            polearmUpright,
            shoulderRest,
            shield,
            backCarry,
            shieldSlim: ['e', 'w', 'ne', 'nw'].includes(directionKey),
        };
    },

    _drawWeaponAt(ctx, pose, drawScale, sourceKey, paint) {
        const frame = this._bakedWeaponFrame(sourceKey, paint, pose, drawScale);
        if (!frame) return;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(frame.canvas, Math.round(pose.x) + frame.offsetX, Math.round(pose.y) + frame.offsetY);
    },

    _weaponBackCarryDirection(directionKey) {
        return directionKey === 'n' || directionKey === 'ne' || directionKey === 'nw';
    },

    _heldWeaponLeanForDirection(directionKey) {
        // Kept shallow so a hand-held blade reads as gripped upright; the old
        // -0.34/-0.38 leans tilted long sabers diagonally across the head.
        if (directionKey === 'e' || directionKey === 'w') return -0.14;
        if (directionKey === 'ne' || directionKey === 'nw') return -0.18;
        if (directionKey === 'n') return -0.20;
        if (directionKey === 'se' || directionKey === 'sw') return -0.04;
        return 0.08;
    },

    _wrenchShoulderLeanForDirection(directionKey) {
        if (directionKey === 'e' || directionKey === 'w') return -0.45;
        if (directionKey === 'se' || directionKey === 'sw') return -0.20;
        if (directionKey === 's') return -0.05;
        return -0.30;
    },

    _greatswordLeanForDirection(directionKey) {
        if (directionKey === 'e' || directionKey === 'w') return -0.50;
        if (directionKey === 'ne' || directionKey === 'nw') return -0.54;
        if (directionKey === 'n') return -0.55;
        if (directionKey === 'se' || directionKey === 'sw') return -0.48;
        return -0.46;
    },

    _polearmLeanForDirection(directionKey) {
        if (directionKey === 'ne' || directionKey === 'nw' || directionKey === 'n') return -0.58;
        if (directionKey === 'e' || directionKey === 'w') return -0.56;
        return -0.54;
    },

    _drawCodexMultitool(ctx) {
        this._drawWeaponStroke(ctx, '#0b2430', 5, [[-6, 5], [6, -3]]);
        this._drawWeaponStroke(ctx, '#7f8f9b', 3, [[-6, 5], [6, -3]]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(3, -8, 9, 6);
        ctx.fillStyle = '#dce8ec';
        ctx.fillRect(5, -7, 5, 2);
        ctx.fillRect(9, -6, 3, 4);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(9, -4, 4, 2);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-5, 3, 8, 5);
        ctx.fillStyle = '#b47a35';
        ctx.fillRect(-4, 4, 6, 3);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-1, 4, 2, 2);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-3, 5, 1, 1);
    },

    _drawCodexRuneblade(ctx) {
        this._drawTaperedBlade(ctx, 0, -2, 10, -29, 4.0, 0.7);
        ctx.strokeStyle = '#7be3d7';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(2, -7);
        ctx.lineTo(8, -24);
        ctx.stroke();
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(4, -17, 2, 2);
        this._drawWeaponStroke(ctx, '#0b2430', 5, [[-8, 4], [8, 7]]);
        this._drawWeaponStroke(ctx, '#f8c45f', 3, [[-8, 4], [8, 7]]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-2, 5, 5, 11);
        ctx.fillStyle = '#b47a35';
        ctx.fillRect(-1, 6, 3, 9);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-4, 15, 8, 3);
    },

    _drawCodexGreatsword(ctx, ornate = false) {
        this._drawTaperedBlade(ctx, 0, 2, 14, ornate ? -54 : -48, ornate ? 6.6 : 5.7, 0.9);
        ctx.strokeStyle = ornate ? '#bff7ee' : '#7be3d7';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(2, -4);
        ctx.lineTo(12, ornate ? -43 : -38);
        ctx.stroke();
        if (ornate) {
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(7, -34, 3, 3);
            ctx.fillRect(10, -24, 2, 2);
        }
        this._drawWeaponStroke(ctx, '#0b2430', 6, [[-11, 7], [11, 10]]);
        this._drawWeaponStroke(ctx, '#f8c45f', 4, [[-11, 7], [11, 10]]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-3, 8, 7, 19);
        ctx.fillStyle = '#8a5a2a';
        ctx.fillRect(-2, 9, 5, 17);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-5, 25, 11, 4);
        if (ornate) {
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(-1, 11, 3, 12);
        }
    },

    _drawCodexPolearm(ctx) {
        this._drawWeaponStroke(ctx, '#071015', 5, [[-11, 23], [15, -38]]);
        this._drawWeaponStroke(ctx, '#2f2321', 3, [[-11, 23], [15, -38]]);
        this._drawWeaponStroke(ctx, '#d7a456', 1, [[-7, 15], [12, -31]]);
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, [[9, -42], [23, -52], [17, -31], [10, -25], [13, -37]]);
        ctx.fillStyle = '#dce8ec';
        this._fillWeaponPolygon(ctx, [[12, -40], [21, -48], [16, -33], [12, -28], [14, -37]]);
        ctx.fillStyle = '#55c7f0';
        this._fillWeaponPolygon(ctx, [[13, -38], [18, -43], [15, -35], [13, -32]]);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(8, -31, 10, 4);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(10, -30, 3, 3);
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, [[0, -36], [10, -47], [9, -34], [2, -29]]);
        ctx.fillStyle = '#a6b2b8';
        this._fillWeaponPolygon(ctx, [[2, -35], [8, -42], [8, -35], [3, -31]]);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-16, 24, 9, 4);
    },

    _drawCodexShield(ctx, slim = false, ornate = false) {
        const outline = slim
            ? [[-7, -15], [9, -11], [8, 8], [1, 18], [-7, 9]]
            : [[-13, -17], [12, -12], [10, 9], [0, 19], [-11, 9]];
        const face = slim
            ? [[-5, -13], [7, -9], [6, 7], [1, 15], [-5, 7]]
            : [[-10, -14], [9, -10], [8, 7], [0, 16], [-9, 7]];
        ctx.fillStyle = '#0b2430';
        this._fillWeaponPolygon(ctx, outline);
        ctx.fillStyle = ornate ? '#a6b2b8' : '#7f8f9b';
        this._fillWeaponPolygon(ctx, face);
        ctx.fillStyle = ornate ? '#2e5360' : '#214b5a';
        this._fillWeaponPolygon(ctx, face.map(([x, y]) => [x + (slim ? 1 : 2), y + 2]));
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(slim ? 0 : -1, -7, 3, 12);
        ctx.fillRect(slim ? -3 : -5, -2, slim ? 9 : 12, 3);
        if (ornate) {
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(slim ? 1 : 0, -11, 2, 4);
            ctx.fillRect(slim ? 1 : 0, 7, 2, 3);
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(slim ? -4 : -6, -1, slim ? 11 : 14, 1);
        }
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(slim ? 3 : 5, -5, slim ? 5 : 6, 9);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(slim ? 4 : 6, -4, slim ? 3 : 4, 7);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(slim ? 3 : 5, -1, slim ? 6 : 8, 2);
        ctx.fillStyle = 'rgba(223, 252, 255, 0.75)';
        ctx.fillRect(slim ? -3 : -7, -10, slim ? 3 : 4, 2);
    },

    _drawCodexCape(ctx, majestic = false, directionKey = 's') {
        const sideBias = ['e', 'ne', 'se'].includes(directionKey)
            ? -3
            : ['w', 'nw', 'sw'].includes(directionKey)
                ? 3
                : 0;
        const topHalf = majestic ? 22 : 17;
        const bottomHalf = majestic ? 25 : 19;
        const length = majestic ? 56 : 46;
        const lift = directionKey === 'n' ? -4 : 0;
        const cape = [
            [-topHalf + sideBias, -3 + lift],
            [topHalf + sideBias, -3 + lift],
            [bottomHalf + sideBias + 5, length],
            [0 + sideBias, length + (majestic ? 8 : 4)],
            [-bottomHalf + sideBias - 5, length],
        ];
        ctx.fillStyle = '#0b1118';
        this._fillWeaponPolygon(ctx, cape.map(([x, y]) => [x, y + 2]));
        ctx.fillStyle = majestic ? '#3e183f' : '#26364c';
        this._fillWeaponPolygon(ctx, cape);
        ctx.fillStyle = majestic ? '#64305f' : '#38536b';
        this._fillWeaponPolygon(ctx, [
            [-7 + sideBias, 0 + lift],
            [topHalf - 2 + sideBias, 0 + lift],
            [bottomHalf - 5 + sideBias, length - 2],
            [1 + sideBias, length + (majestic ? 5 : 2)],
        ]);
        ctx.strokeStyle = majestic ? '#f8c45f' : '#7be3d7';
        ctx.lineWidth = majestic ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(-topHalf + sideBias, -1 + lift);
        ctx.lineTo(-bottomHalf + sideBias - 3, length - 1);
        ctx.moveTo(topHalf + sideBias, -1 + lift);
        ctx.lineTo(bottomHalf + sideBias + 3, length - 1);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255, 241, 184, 0.62)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(sideBias, 4 + lift);
        ctx.lineTo(sideBias - 4, length - 6);
        ctx.moveTo(sideBias + 10, 7 + lift);
        ctx.lineTo(sideBias + 7, length - 13);
        ctx.stroke();
    },

    _drawCodexHeavyArmor(ctx, warlord = false, directionKey = 's') {
        const sideView = directionKey === 'e' || directionKey === 'w';
        const torsoW = sideView ? 14 : (warlord ? 22 : 18);
        const armorTop = -4;
        ctx.fillStyle = '#081218';
        ctx.fillRect(-torsoW / 2 - 3, armorTop - 1, torsoW + 6, 32);
        ctx.fillStyle = warlord ? '#233340' : '#263a43';
        this._fillWeaponPolygon(ctx, [
            [-torsoW / 2, armorTop],
            [torsoW / 2, armorTop],
            [torsoW / 2 - 3, 26],
            [0, 32],
            [-torsoW / 2 + 3, 26],
        ]);
        ctx.fillStyle = warlord ? '#526878' : '#415862';
        this._fillWeaponPolygon(ctx, [
            [-torsoW / 2 + 3, 1],
            [torsoW / 2 - 2, 0],
            [torsoW / 2 - 5, 13],
            [0, 18],
            [-torsoW / 2 + 4, 13],
        ]);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-torsoW / 2 - 2, 15, torsoW + 4, 3);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-torsoW / 2 + 1, 16, torsoW - 2, 1);
        ctx.fillRect(-2, 1, 4, 16);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-2, 7, 4, 4);

        const pauldronY = warlord ? -3 : 0;
        const shoulderReach = warlord ? 7 : 5;
        const shoulderDrop = warlord ? 6 : 5;
        const leftPauldron = [
            [-torsoW / 2, pauldronY],
            [-torsoW / 2 - shoulderReach, pauldronY + 2],
            [-torsoW / 2 - shoulderReach + 2, pauldronY + shoulderDrop],
            [-torsoW / 2 - 1, pauldronY + shoulderDrop + 1],
        ];
        const rightPauldron = leftPauldron.map(([x, y]) => [-x, y]);
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, leftPauldron);
        this._fillWeaponPolygon(ctx, rightPauldron);
        ctx.fillStyle = warlord ? '#657682' : '#4d626b';
        this._fillWeaponPolygon(ctx, leftPauldron.map(([x, y], index) => [
            x + 1,
            y + (index === 0 ? 1 : 0),
        ]));
        this._fillWeaponPolygon(ctx, rightPauldron.map(([x, y], index) => [
            x - 1,
            y + (index === 0 ? 1 : 0),
        ]));
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(Math.round(-torsoW / 2 - shoulderReach + 3), pauldronY + 2, shoulderReach - 2, 1);
        ctx.fillRect(Math.round(torsoW / 2 + 1), pauldronY + 2, shoulderReach - 2, 1);
        if (warlord) {
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(-torsoW / 2 - 5, pauldronY + 1, 3, 1);
            ctx.fillRect(torsoW / 2 + 2, pauldronY + 1, 3, 1);
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(-torsoW / 2 - 3, 7, 1, 2);
            ctx.fillRect(torsoW / 2 + 2, 7, 1, 2);
        }
    },

    _drawCodexHeavyHelmet(ctx, warlord = false, directionKey = 's') {
        const visorHidden = directionKey === 'n' || directionKey === 'nw' || directionKey === 'ne';
        ctx.fillStyle = '#071015';
        this._fillWeaponPolygon(ctx, [
            [-12, -7],
            [-9, -14],
            [0, -18],
            [9, -14],
            [12, -7],
            [9, 7],
            [-9, 7],
        ]);
        ctx.fillStyle = warlord ? '#61717b' : '#4b6068';
        this._fillWeaponPolygon(ctx, [
            [-9, -7],
            [-7, -12],
            [0, -15],
            [7, -12],
            [9, -7],
            [7, 5],
            [-7, 5],
        ]);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-8, -7, 16, 2);
        ctx.fillRect(-1, -14, 3, 20);
        if (!visorHidden) {
            ctx.fillStyle = '#091015';
            ctx.fillRect(-6, -4, 12, 4);
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(-5, -3, 10, 1);
        }
        ctx.fillStyle = '#26343c';
        ctx.fillRect(-10, -2, 3, 10);
        ctx.fillRect(7, -2, 3, 10);
        if (warlord) {
            ctx.fillStyle = '#0b1118';
            this._fillWeaponPolygon(ctx, [[-5, -15], [0, -26], [5, -15]]);
            ctx.fillStyle = '#f8c45f';
            this._fillWeaponPolygon(ctx, [[-3, -14], [0, -22], [3, -14]]);
            ctx.fillStyle = '#7be3d7';
            ctx.fillRect(-1, -19, 3, 4);
            ctx.fillStyle = '#fff1b8';
            ctx.fillRect(-12, -10, 4, 2);
            ctx.fillRect(8, -10, 4, 2);
        }
    },

    _drawCodexBackArsenal(ctx, directionKey = 's') {
        const lean = directionKey === 'e' || directionKey === 'ne' || directionKey === 'se' ? 2
            : directionKey === 'w' || directionKey === 'nw' || directionKey === 'sw' ? -2
                : 0;
        this._drawWeaponStroke(ctx, '#081015', 5, [[-22 + lean, 36], [-5 + lean, -18]]);
        this._drawWeaponStroke(ctx, '#7f8f9b', 2, [[-22 + lean, 36], [-5 + lean, -18]]);
        this._drawTaperedBlade(ctx, -5 + lean, -16, -2 + lean, -33, 3.2, 0.6);
        this._drawWeaponStroke(ctx, '#081015', 5, [[23 + lean, 37], [6 + lean, -15]]);
        this._drawWeaponStroke(ctx, '#8a5a2a', 2, [[23 + lean, 37], [6 + lean, -15]]);
        ctx.fillStyle = '#081015';
        ctx.fillRect(2 + lean, -24, 12, 8);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(4 + lean, -22, 8, 4);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(7 + lean, -21, 2, 2);
    },

    _drawCodexShoulderWrench(ctx) {
        this._drawWeaponStroke(ctx, '#0b2430', 6, [[-5, 16], [9, -13]]);
        this._drawWeaponStroke(ctx, '#8a5a2a', 3, [[-5, 16], [9, -13]]);
        this._drawWeaponStroke(ctx, '#d7a456', 1, [[-3, 10], [8, -11]]);
        this._drawCodexWrenchHead(ctx, 9, -17);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(3, -2, 2, 2);
    },

    _drawCodexBackWrench(ctx) {
        this._drawWeaponStroke(ctx, '#0b2430', 6, [[-10, 23], [13, -20]]);
        this._drawWeaponStroke(ctx, '#8a5a2a', 3, [[-10, 23], [13, -20]]);
        this._drawWeaponStroke(ctx, '#d7a456', 1, [[-7, 16], [12, -18]]);
        this._drawCodexWrenchHead(ctx, 13, -24);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(2, 0, 2, 2);
    },

    _drawCodexWrenchHead(ctx, x, y) {
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(x - 8, y - 4, 17, 10);
        ctx.fillStyle = '#7f8f9b';
        ctx.fillRect(x - 6, y - 2, 13, 6);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(x - 5, y - 1, 9, 3);
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(x + 3, y - 5, 7, 4);
        ctx.fillRect(x + 4, y + 4, 6, 4);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(x - 2, y, 2, 2);
    },

    _drawWeaponGripHand(ctx) {
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-4, -2, 8, 7);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-3, -1, 6, 5);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-1, 0, 3, 3);
    },

    _drawWeaponGripHands(ctx, spacing = 11, vector = null) {
        const secondX = Array.isArray(vector) ? vector[0] : 0;
        const secondY = Array.isArray(vector) ? vector[1] : spacing;
        ctx.fillStyle = '#0b2430';
        ctx.fillRect(-5, -2, 10, 6);
        ctx.fillRect(secondX - 5, secondY - 2, 10, 6);
        ctx.fillStyle = '#7be3d7';
        ctx.fillRect(-4, -1, 8, 4);
        ctx.fillRect(secondX - 4, secondY - 1, 8, 4);
        ctx.fillStyle = '#f8c45f';
        ctx.fillRect(-1, 0, 3, 3);
        ctx.fillRect(secondX - 1, secondY, 3, 3);
    },

    _drawWeaponStroke(ctx, color, width, points) {
        if (!points.length) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.lineCap = 'square';
        ctx.lineJoin = 'miter';
        ctx.beginPath();
        ctx.moveTo(Math.round(points[0][0]), Math.round(points[0][1]));
        for (let i = 1; i < points.length; i++) {
            ctx.lineTo(Math.round(points[i][0]), Math.round(points[i][1]));
        }
        ctx.stroke();
    },

    _drawTaperedBlade(ctx, x0, y0, x1, y1, baseHalfWidth, tipHalfWidth) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const length = Math.hypot(dx, dy) || 1;
        const px = -dy / length;
        const py = dx / length;
        const outline = this._bladePolygon(x0, y0, x1, y1, baseHalfWidth + 1.8, tipHalfWidth + 1.2, px, py);
        const blade = this._bladePolygon(x0, y0, x1, y1, baseHalfWidth, tipHalfWidth, px, py);

        ctx.fillStyle = '#0b2430';
        this._fillWeaponPolygon(ctx, outline);
        ctx.fillStyle = '#dce8ec';
        this._fillWeaponPolygon(ctx, blade);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(x0 + px * baseHalfWidth * 0.35), Math.round(y0 + py * baseHalfWidth * 0.35));
        ctx.lineTo(Math.round(x1 - dx * 0.12), Math.round(y1 - dy * 0.12));
        ctx.stroke();
        ctx.strokeStyle = '#55c7f0';
        ctx.beginPath();
        ctx.moveTo(Math.round(x0 - px * baseHalfWidth * 0.55), Math.round(y0 - py * baseHalfWidth * 0.55));
        ctx.lineTo(Math.round(x1 - dx * 0.22), Math.round(y1 - dy * 0.22));
        ctx.stroke();
    },

    _bladePolygon(x0, y0, x1, y1, baseHalfWidth, tipHalfWidth, px, py) {
        return [
            [x0 + px * baseHalfWidth, y0 + py * baseHalfWidth],
            [x1 + px * tipHalfWidth, y1 + py * tipHalfWidth],
            [x1, y1],
            [x1 - px * tipHalfWidth, y1 - py * tipHalfWidth],
            [x0 - px * baseHalfWidth, y0 - py * baseHalfWidth],
        ];
    },

    _fillWeaponPolygon(ctx, points) {
        if (!points.length) return;
        ctx.beginPath();
        ctx.moveTo(Math.round(points[0][0]), Math.round(points[0][1]));
        for (let i = 1; i < points.length; i++) {
            ctx.lineTo(Math.round(points[i][0]), Math.round(points[i][1]));
        }
        ctx.closePath();
        ctx.fill();
    },
};
