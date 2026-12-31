import { sceneOptions } from './gpu/GpuSceneOptions.js';

const MAX_SEMANTIC_DIRTY_RECTS = 16;
const SEMANTIC_MERGE_GAP = 12;
const DENSE_RECHECK_FRAMES = 60;
const FULL_FRAMES_TO_BACK_OFF = 2;

export function mergeSemanticRect(extent, box) {
    if (extent.full) return;
    const { rects } = extent;
    for (let i = 0; i < rects.length;) {
        const rect = rects[i];
        if (box.x0 > rect.x1 + SEMANTIC_MERGE_GAP || rect.x0 > box.x1 + SEMANTIC_MERGE_GAP
            || box.y0 > rect.y1 + SEMANTIC_MERGE_GAP || rect.y0 > box.y1 + SEMANTIC_MERGE_GAP) {
            i++;
            continue;
        }
        if (box.x0 >= rect.x0 && box.x1 <= rect.x1 && box.y0 >= rect.y0 && box.y1 <= rect.y1) return;
        box = unionExtent(box, rect);
        rects.splice(i, 1);
        i = 0; // The enlarged box may now bridge a previously separate cluster.
    }
    if (rects.length === MAX_SEMANTIC_DIRTY_RECTS) extent.full = true;
    else rects.push(box);
}

export function semanticRects(extent, width, height) {
    const area = extent.rects.reduce((sum, r) => sum + (r.x1 - r.x0) * (r.y1 - r.y0), 0);
    if (area >= width * height * 0.75) extent.full = true;
    return extent.full ? [{ empty: false, x0: 0, y0: 0, x1: width, y1: height }] : extent.rects;
}

export function unionExtent(a, b) {
    if (!b || b.empty) return a;
    if (!a || a.empty) return b;
    return { empty: false, x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

// Composite modes that change pixels outside the drawn shape.
const UNBOUNDED_COMPOSITES = new Set(['copy', 'source-in', 'source-out', 'destination-in', 'destination-atop']);

// Style setters that decide how far a paint reaches past its shape.
const REACH_KEYS = ['globalCompositeOperation', 'filter', 'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY'];

// B.2 — a 2D context wrapper that forwards every call and grows `extent`
// (device px) by the conservative bounds of each paint: path control points
// (a curve lies in their hull), stroke width, text metrics, image and rect
// destinations, each with its shadow's offset and blur. Path2D arguments and
// unbounded composites mark the whole canvas, as do filters that can paint
// outside the shape. The transform is followed here, since every call passes
// through: reading it back allocates a DOMMatrix per paint.
export function paintBoundsContext(ctx) {
    let extent, width, height;
    let a = 1, b = 0, c = 0, d = 1, e = 0, f = 0;
    const saved = [];
    // Path bounds in device px. Empty while x0 > x1.
    let pathX0 = Infinity, pathY0 = Infinity, pathX1 = -Infinity, pathY1 = -Infinity;
    // How the current style spreads a paint. Read back lazily, after a setter
    // above ran or a restore may have undone one.
    let reachDirty = true, reachTouched = false;
    let unbounded = false, spreadLeft = 0, spreadTop = 0, spreadRight = 0, spreadBottom = 0;

    const readTransform = () => {
        const m = ctx.getTransform?.();
        if (m) ({ a, b, c, d, e, f } = m);
        else extent.full = true;
    };
    const readReach = () => {
        reachDirty = false;
        const filter = ctx.filter;
        unbounded = UNBOUNDED_COMPOSITES.has(ctx.globalCompositeOperation)
            || Boolean(filter && filter !== 'none' && /blur|shadow|url/.test(filter));
        spreadLeft = spreadTop = spreadRight = spreadBottom = 0;
        // Shadow offset and blur are backing pixels whatever the transform.
        const blur = ctx.shadowBlur || 0, x = ctx.shadowOffsetX || 0, y = ctx.shadowOffsetY || 0;
        if (!(blur > 0 || x || y) || ctx.shadowColor === 'rgba(0, 0, 0, 0)') return;
        if (!Number.isFinite(blur + x + y)) unbounded = true;
        // The blur's deviation is half `shadowBlur`; three of them hold its ink.
        const reach = Math.ceil(blur * 1.5);
        spreadLeft = Math.max(0, reach - x);
        spreadRight = Math.max(0, reach + x);
        spreadTop = Math.max(0, reach - y);
        spreadBottom = Math.max(0, reach + y);
    };
    const clearPath = () => { pathX0 = pathY0 = Infinity; pathX1 = pathY1 = -Infinity; };

    const grow = (left, top, right, bottom, pad) => {
        // Pad for antialiasing once, before combining backing texel bounds.
        const x0 = Math.max(0, Math.floor(left - pad) - 2);
        const y0 = Math.max(0, Math.floor(top - pad) - 2);
        const x1 = Math.min(width, Math.ceil(right + pad) + 2);
        const y1 = Math.min(height, Math.ceil(bottom + pad) + 2);
        if (!Number.isFinite(x0 + y0 + x1 + y1) || (x0 === 0 && y0 === 0 && x1 === width && y1 === height)) {
            extent.full = true;
        } else if (x1 > x0 && y1 > y0) {
            for (const r of extent.rects) if (x0 >= r.x0 && x1 <= r.x1 && y0 >= r.y0 && y1 <= r.y1) return;
            mergeSemanticRect(extent, { empty: false, x0, y0, x1, y1 });
        }
    };
    const paint = (left, top, right, bottom, pad) => {
        if (reachDirty) readReach();
        if (unbounded) extent.full = true;
        else grow(left - spreadLeft, top - spreadTop, right + spreadRight, bottom + spreadBottom, pad);
    };
    // `reaches`: whether style applies (clearRect ignores it).
    const paintBox = (x, y, w, h, pad, reaches = true) => {
        if (extent.full) return;
        const ax = a * w, ay = b * w, bx = c * h, by = d * h;
        const ox = a * x + c * y + e, oy = b * x + d * y + f;
        const left = ox + Math.min(0, ax) + Math.min(0, bx), right = ox + Math.max(0, ax) + Math.max(0, bx);
        const top = oy + Math.min(0, ay) + Math.min(0, by), bottom = oy + Math.max(0, ay) + Math.max(0, by);
        if (reaches) paint(left, top, right, bottom, pad);
        else grow(left, top, right, bottom, pad);
    };
    const paintPath = (pad) => {
        if (!extent.full && pathX0 <= pathX1) paint(pathX0, pathY0, pathX1, pathY1, pad);
    };
    // Path calls stop costing anything once the frame is known to be full.
    const addPoint = (x, y) => {
        if (extent.full) return;
        const px = a * x + c * y + e, py = b * x + d * y + f;
        if (px < pathX0) pathX0 = px;
        if (px > pathX1) pathX1 = px;
        if (py < pathY0) pathY0 = py;
        if (py > pathY1) pathY1 = py;
    };
    const addBox = (x, y, w, h) => {
        if (extent.full) return;
        addPoint(x, y);
        addPoint(x + w, y + h);
        if (!b && !c) return;
        addPoint(x + w, y);
        addPoint(x, y + h);
    };
    const strokePad = () => {
        if (extent.full) return 0;
        const join = ctx.lineJoin === 'miter' ? Math.max(1, ctx.miterLimit) : 1;
        return (Number(ctx.lineWidth) || 1) * Math.hypot(a, b, c, d) * Math.max(join, 1.42) * 0.5 + 1;
    };
    const paintText = (text, x, y, pad) => {
        if (extent.full) return;
        const m = ctx.measureText(String(text ?? ''));
        // maxWidth can condense towards the alignment point (including RTL).
        const left = Math.max(0, m.actualBoundingBoxLeft), right = Math.max(0, m.actualBoundingBoxRight);
        paintBox(x - left, y - m.actualBoundingBoxAscent, left + right, m.actualBoundingBoxAscent + m.actualBoundingBoxDescent, pad);
    };
    const wrap = {
        save: () => { saved.push(a, b, c, d, e, f); ctx.save(); },
        restore: () => {
            ctx.restore();
            reachDirty ||= reachTouched;
            // A frame that pops an outer save lands on a transform never seen here.
            if (!saved.length) return readTransform();
            f = saved.pop(); e = saved.pop(); d = saved.pop(); c = saved.pop(); b = saved.pop(); a = saved.pop();
        },
        translate: (x, y) => {
            ctx.translate(x, y);
            if (!Number.isFinite(x + y)) return;
            e += a * x + c * y;
            f += b * x + d * y;
        },
        scale: (x, y) => {
            ctx.scale(x, y);
            if (!Number.isFinite(x + y)) return;
            a *= x; b *= x; c *= y; d *= y;
        },
        rotate: (angle) => { ctx.rotate(angle); readTransform(); },
        transform: (...m) => { ctx.transform(...m); readTransform(); },
        resetTransform: () => { ctx.resetTransform(); readTransform(); },
        setTransform: (na, nb, nc, nd, ne, nf) => {
            if (nf === undefined) ctx.setTransform(na);
            else ctx.setTransform(na, nb, nc, nd, ne, nf);
            if (!Number.isFinite(na + nb + nc + nd + ne + nf)) return readTransform();
            a = na; b = nb; c = nc; d = nd; e = ne; f = nf;
        },
        reset: () => { extent.full = true; ctx.reset(); saved.length = 0; clearPath(); readTransform(); reachDirty = true; },
        beginPath: () => { clearPath(); ctx.beginPath(); },
        moveTo: (x, y) => { addPoint(x, y); ctx.moveTo(x, y); },
        lineTo: (x, y) => { addPoint(x, y); ctx.lineTo(x, y); },
        quadraticCurveTo: (cx, cy, x, y) => { addPoint(cx, cy); addPoint(x, y); ctx.quadraticCurveTo(cx, cy, x, y); },
        bezierCurveTo: (cx, cy, dx, dy, x, y) => {
            addPoint(cx, cy); addPoint(dx, dy); addPoint(x, y);
            ctx.bezierCurveTo(cx, cy, dx, dy, x, y);
        },
        // An acute tangent can extend arbitrarily far past the control points.
        arcTo: (...args) => { extent.full = true; ctx.arcTo(...args); },
        rect: (x, y, w, h) => { addBox(x, y, w, h); ctx.rect(x, y, w, h); },
        roundRect: (x, y, w, h, r) => { addBox(x, y, w, h); ctx.roundRect(x, y, w, h, r); },
        arc: (x, y, r, ...a) => { addBox(x - r, y - r, 2 * r, 2 * r); ctx.arc(x, y, r, ...a); },
        ellipse: (x, y, rx, ry, ...a) => {
            const r = Math.max(rx, ry);
            addBox(x - r, y - r, 2 * r, 2 * r);
            ctx.ellipse(x, y, rx, ry, ...a);
        },
        fill: (...args) => {
            if (typeof args[0] === 'object' && args[0]) extent.full = true;
            else paintPath(1);
            ctx.fill(...args);
        },
        stroke: (...args) => {
            if (typeof args[0] === 'object' && args[0]) extent.full = true;
            else paintPath(strokePad());
            ctx.stroke(...args);
        },
        fillRect: (x, y, w, h) => { paintBox(x, y, w, h, 1); ctx.fillRect(x, y, w, h); },
        strokeRect: (x, y, w, h) => { paintBox(x, y, w, h, strokePad()); ctx.strokeRect(x, y, w, h); },
        clearRect: (x, y, w, h) => { paintBox(x, y, w, h, 1, false); ctx.clearRect(x, y, w, h); },
        fillText: (text, x, y, maxWidth) => { paintText(text, x, y, 2); ctx.fillText(text, x, y, maxWidth); },
        strokeText: (text, x, y, maxWidth) => { paintText(text, x, y, strokePad() + 2); ctx.strokeText(text, x, y, maxWidth); },
        drawImage: (image, ...args) => {
            if (!extent.full) {
                const at = args.length >= 8 ? 4 : 0;
                const sized = args.length >= 4;
                paintBox(args[at], args[at + 1],
                    sized ? args[at + 2] : image?.naturalWidth || image?.videoWidth || image?.width,
                    sized ? args[at + 3] : image?.naturalHeight || image?.videoHeight || image?.height, 1);
            }
            ctx.drawImage(image, ...args);
        },
        putImageData: (data, dx, dy, ...args) => { extent.full = true; ctx.putImageData(data, dx, dy, ...args); },
    };
    for (const key of Object.keys(wrap)) if (typeof ctx[key] !== 'function') delete wrap[key];
    for (const key of REACH_KEYS) Object.defineProperty(wrap, key, {
        get: () => ctx[key],
        set: value => { ctx[key] = value; reachDirty = reachTouched = true; },
    });
    // Bind once per backing context. Native canvas getters and P3 ink setters
    // need the original receiver, even when inherited from the prototype.
    const keys = new Set(['fillStyle', 'strokeStyle', 'globalAlpha', 'font', 'lineWidth']);
    for (let obj = ctx; obj && obj !== Object.prototype; obj = Object.getPrototypeOf(obj)) {
        for (const key of Object.getOwnPropertyNames(obj)) keys.add(key);
    }
    for (const key of keys) {
        if (key === 'constructor' || Object.hasOwn(wrap, key)) continue;
        if (typeof ctx[key] === 'function') wrap[key] = ctx[key].bind(ctx);
        else Object.defineProperty(wrap, key, {
            get: () => ctx[key],
            set: value => { ctx[key] = value; },
        });
    }
    return {
        ctx: wrap,
        begin(nextExtent, nextWidth, nextHeight) {
            extent = nextExtent;
            width = nextWidth;
            height = nextHeight;
            saved.length = 0;
            clearPath();
            readTransform();
            reachDirty = true;
            reachTouched = false;
            ctx.beginPath?.();
        },
    };
}

// Previous damage is in backing pixels. A null list means unknown/full,
// an empty list means transparent. An interrupted begin never publishes a list.
export class OverlayDirtyTracker {
    constructor(enabled = sceneOptions.overlayDirty) {
        this.enabled = enabled;
        // The context a frame put on the renderer. `reset` leaves it alone: a
        // context lost mid-frame must not hide what the frame has to undo.
        this.installed = null;
        this.onLost = () => this.reset();
        this.reset();
    }

    reset() {
        this.raw?.canvas?.removeEventListener?.('contextlost', this.onLost);
        this.raw = this.ctx = this.bounds = this.extent = this.previous = null;
        this.denseFrames = this.fullFrames = 0;
    }

    begin(ctx, w, h) {
        const width = ctx.canvas?.width || w;
        const height = ctx.canvas?.height || h;
        const dpr = ctx.canvas?._claudeVilleDpr ?? ctx.getTransform?.()?.a ?? 1;
        if (ctx !== this.raw || width !== this.width || height !== this.height
            || w !== this.w || h !== this.h || dpr !== this.dpr) {
            this.reset();
            this.raw = ctx;
            ctx.canvas?.addEventListener?.('contextlost', this.onLost);
            this.width = width;
            this.height = height;
            this.w = w;
            this.h = h;
            this.dpr = dpr;
        }
        const previous = this.previous;
        this.previous = this.extent = null;
        this.ctx = ctx;
        if (!this.enabled || !ctx.getTransform || !ctx.setTransform || !ctx.save || !ctx.restore || ctx.isContextLost?.()) {
            ctx.clearRect(0, 0, w, h);
            return;
        }
        // The renderer enters with the screen transform. A full clear on an
        // exact CSS-to-backing mapping can stay on that fast path.
        if (!previous && w * dpr === width && h * dpr === height) {
            ctx.clearRect(0, 0, w, h);
        } else if (!previous || previous.length) {
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (!previous) ctx.clearRect(0, 0, width, height);
            else for (const r of previous) ctx.clearRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
            ctx.restore();
        }
        // A scene that keeps filling the canvas gains nothing from tracking.
        // Use the native context for a stretch, then sample one frame again.
        if (this.denseFrames > 0) {
            this.denseFrames--;
            return;
        }
        this.bounds ||= paintBoundsContext(ctx);
        this.extent = { rects: [], full: false };
        this.bounds.begin(this.extent, width, height);
        this.ctx = this.bounds.ctx;
    }

    markFull() {
        if (this.extent) this.extent.full = true;
    }

    finish() {
        const extent = this.extent;
        if (!extent) return;
        const rects = semanticRects(extent, this.width, this.height);
        this.extent = null;
        if (!extent.full) {
            this.previous = rects;
            this.fullFrames = 0;
            return;
        }
        // One full frame may be a flash. The count outlives the stretch, so a
        // recheck that is still full backs off again at once.
        if (++this.fullFrames >= FULL_FRAMES_TO_BACK_OFF) this.denseFrames = DENSE_RECHECK_FRAMES - 1;
    }
}
