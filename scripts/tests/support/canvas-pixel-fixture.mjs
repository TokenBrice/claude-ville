// Real RGBA software 2D canvas mock so pixel-correctness assertions test
// actual compositing (`source-over`, `destination-out`, `lighter`), clipping,
// sub-rect sourcing, transforms, and `clearRect` without needing a browser.
function createPixelDocument(exactFill) {
    const parseColor = (style) => {
        if (style === '#ffffff' || style === '#fff') return [255, 255, 255, 255];
        const m = /^#([0-9a-f]{6})$/i.exec(String(style || ''));
        if (!m) return [0, 0, 0, 255];
        const n = parseInt(m[1], 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
    };

    class MockCanvas {
        constructor(width = 0, height = 0) {
            this._width = width;
            this._height = height;
            this._data = new Uint8ClampedArray(width * height * 4);
            this._ctx = null;
            this.style = {};
        }
        get width() { return this._width; }
        set width(v) {
            const n = Math.max(0, Math.floor(Number(v) || 0));
            this._width = n;
            this._data = new Uint8ClampedArray(this._width * this._height * 4);
            if (this._ctx) this._ctx._resetState();
        }
        get height() { return this._height; }
        set height(v) {
            const n = Math.max(0, Math.floor(Number(v) || 0));
            this._height = n;
            this._data = new Uint8ClampedArray(this._width * this._height * 4);
            if (this._ctx) this._ctx._resetState();
        }
        getContext(type) {
            if (type !== '2d') return null;
            if (!this._ctx) this._ctx = new MockContext2D(this);
            return this._ctx;
        }
    }

    class MockContext2D {
        constructor(canvas) {
            this.canvas = canvas;
            this._stack = [];
            this._resetState();
        }
        _resetState() {
            this.globalCompositeOperation = 'source-over';
            this.globalAlpha = 1;
            this.imageSmoothingEnabled = true;
            this.fillStyle = exactFill ? '#000000' : '#000';
            this._tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
            this._clip = null;
            this._pathRect = null;
        }
        save() {
            this._stack.push({
                globalCompositeOperation: this.globalCompositeOperation,
                globalAlpha: this.globalAlpha,
                imageSmoothingEnabled: this.imageSmoothingEnabled,
                fillStyle: this.fillStyle,
                tx: { ...this._tx },
                clip: this._clip ? { ...this._clip } : null,
            });
        }
        restore() {
            const s = this._stack.pop();
            if (!s) return;
            this.globalCompositeOperation = s.globalCompositeOperation;
            this.globalAlpha = s.globalAlpha;
            this.imageSmoothingEnabled = s.imageSmoothingEnabled;
            this.fillStyle = s.fillStyle;
            this._tx = s.tx;
            this._clip = s.clip;
        }
        setTransform(a, b, c, d, e, f) {
            this._tx = { a, b, c, d, e, f };
        }
        getTransform() {
            return { ...this._tx };
        }
        translate(x, y) {
            this._tx.e += x * this._tx.a;
            this._tx.f += y * this._tx.d;
        }
        scale(sx, sy) {
            this._tx.a *= sx;
            this._tx.d *= sy;
        }
        beginPath() {
            this._pathRect = null;
        }
        rect(x, y, w, h) {
            const x0 = Math.round(x * this._tx.a + this._tx.e);
            const y0 = Math.round(y * this._tx.d + this._tx.f);
            const x1 = Math.round((x + w) * this._tx.a + this._tx.e);
            const y1 = Math.round((y + h) * this._tx.d + this._tx.f);
            this._pathRect = {
                x0: Math.min(x0, x1),
                y0: Math.min(y0, y1),
                x1: Math.max(x0, x1),
                y1: Math.max(y0, y1),
            };
        }
        clip() {
            if (!this._pathRect) return;
            if (!this._clip) {
                this._clip = { ...this._pathRect };
            } else {
                this._clip = {
                    x0: Math.max(this._clip.x0, this._pathRect.x0),
                    y0: Math.max(this._clip.y0, this._pathRect.y0),
                    x1: Math.min(this._clip.x1, this._pathRect.x1),
                    y1: Math.min(this._clip.y1, this._pathRect.y1),
                };
            }
        }
        createImageData(w, h) {
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        }
        getImageData(x, y, w, h) {
            const out = new Uint8ClampedArray(w * h * 4);
            const cw = this.canvas._width;
            const ch = this.canvas._height;
            const src = this.canvas._data;
            for (let row = 0; row < h; row++) {
                const sy = y + row;
                if (sy < 0 || sy >= ch) continue;
                for (let col = 0; col < w; col++) {
                    const sx = x + col;
                    if (sx < 0 || sx >= cw) continue;
                    const si = (sy * cw + sx) * 4;
                    const di = (row * w + col) * 4;
                    out[di] = src[si];
                    out[di + 1] = src[si + 1];
                    out[di + 2] = src[si + 2];
                    out[di + 3] = src[si + 3];
                }
            }
            return { width: w, height: h, data: out };
        }
        putImageData(image, dx, dy) {
            const cw = this.canvas._width;
            const ch = this.canvas._height;
            const dst = this.canvas._data;
            const src = image.data;
            for (let row = 0; row < image.height; row++) {
                const ty = dy + row;
                if (ty < 0 || ty >= ch) continue;
                for (let col = 0; col < image.width; col++) {
                    const tx = dx + col;
                    if (tx < 0 || tx >= cw) continue;
                    const si = (row * image.width + col) * 4;
                    const di = (ty * cw + tx) * 4;
                    dst[di] = src[si];
                    dst[di + 1] = src[si + 1];
                    dst[di + 2] = src[si + 2];
                    dst[di + 3] = src[si + 3];
                }
            }
        }
        _bounds(x, y, w, h) {
            const x0 = Math.floor(x * this._tx.a + this._tx.e);
            const y0 = Math.floor(y * this._tx.d + this._tx.f);
            const x1 = Math.ceil((x + w) * this._tx.a + this._tx.e);
            const y1 = Math.ceil((y + h) * this._tx.d + this._tx.f);
            let bx0 = Math.max(0, Math.min(x0, x1));
            let by0 = Math.max(0, Math.min(y0, y1));
            let bx1 = Math.min(this.canvas._width, Math.max(x0, x1));
            let by1 = Math.min(this.canvas._height, Math.max(y0, y1));
            if (this._clip) {
                bx0 = Math.max(bx0, this._clip.x0);
                by0 = Math.max(by0, this._clip.y0);
                bx1 = Math.min(bx1, this._clip.x1);
                by1 = Math.min(by1, this._clip.y1);
            }
            return { bx0, by0, bx1, by1 };
        }
        clearRect(x, y, w, h) {
            const { bx0, by0, bx1, by1 } = this._bounds(x, y, w, h);
            const cw = this.canvas._width;
            const dst = this.canvas._data;
            for (let py = by0; py < by1; py++) {
                for (let px = bx0; px < bx1; px++) {
                    const di = (py * cw + px) * 4;
                    dst[di] = 0;
                    dst[di + 1] = 0;
                    dst[di + 2] = 0;
                    dst[di + 3] = 0;
                }
            }
        }
        fillRect(x, y, w, h) {
            const { bx0, by0, bx1, by1 } = this._bounds(x, y, w, h);
            const cw = this.canvas._width;
            const dst = this.canvas._data;
            const op = this.globalCompositeOperation;
            const alpha = Math.max(0, Math.min(1, this.globalAlpha));
            const [r, g, b] = exactFill ? parseColor(this.fillStyle) : [0, 0, 0];
            for (let py = by0; py < by1; py++) {
                for (let px = bx0; px < bx1; px++) {
                    const di = (py * cw + px) * 4;
                    if (op === 'destination-out') {
                        dst[di + 3] = Math.round(dst[di + 3] * (1 - alpha));
                        if (dst[di + 3] === 0) dst[di] = dst[di + 1] = dst[di + 2] = 0;
                    } else if (exactFill) {
                        const da = dst[di + 3] / 255;
                        const outA = alpha + da * (1 - alpha);
                        if (outA <= 0) {
                            dst[di] = dst[di + 1] = dst[di + 2] = dst[di + 3] = 0;
                        } else {
                            dst[di] = Math.round((r * alpha + dst[di] * da * (1 - alpha)) / outA);
                            dst[di + 1] = Math.round((g * alpha + dst[di + 1] * da * (1 - alpha)) / outA);
                            dst[di + 2] = Math.round((b * alpha + dst[di + 2] * da * (1 - alpha)) / outA);
                            dst[di + 3] = Math.round(outA * 255);
                        }
                    } else {
                        dst[di] = 0;
                        dst[di + 1] = 0;
                        dst[di + 2] = 0;
                        dst[di + 3] = Math.round(255 * alpha);
                    }
                }
            }
        }
        drawImage(img, ...args) {
            if (!img || !img._data || !img._width || !img._height) return;
            let sx = 0, sy = 0, sw = img._width, sh = img._height;
            let dx = 0, dy = 0, dw = sw, dh = sh;
            if (args.length === 2) {
                [dx, dy] = args;
            } else if (args.length === 4) {
                [dx, dy, dw, dh] = args;
            } else if (args.length === 8) {
                [sx, sy, sw, sh, dx, dy, dw, dh] = args;
            }
            if (!(sw > 0) || !(sh > 0) || !(dw > 0) || !(dh > 0)) return;
            const dstX0 = dx * this._tx.a + this._tx.e;
            const dstY0 = dy * this._tx.d + this._tx.f;
            const dstW = dw * this._tx.a;
            const dstH = dh * this._tx.d;
            let bx0 = Math.max(0, Math.floor(dstX0));
            let by0 = Math.max(0, Math.floor(dstY0));
            let bx1 = Math.min(this.canvas._width, Math.ceil(dstX0 + dstW));
            let by1 = Math.min(this.canvas._height, Math.ceil(dstY0 + dstH));
            if (this._clip) {
                bx0 = Math.max(bx0, this._clip.x0);
                by0 = Math.max(by0, this._clip.y0);
                bx1 = Math.min(bx1, this._clip.x1);
                by1 = Math.min(by1, this._clip.y1);
            }
            const cw = this.canvas._width;
            const dst = this.canvas._data;
            const src = img._data;
            const op = this.globalCompositeOperation;
            const gAlpha = Math.max(0, Math.min(1, this.globalAlpha));
            for (let py = by0; py < by1; py++) {
                const uY = (py + 0.5 - dstY0) / dstH;
                if (uY < 0 || uY >= 1) continue;
                const srcY = Math.floor(sy + uY * sh);
                if (srcY < 0 || srcY >= img._height) continue;
                for (let px = bx0; px < bx1; px++) {
                    const uX = (px + 0.5 - dstX0) / dstW;
                    if (uX < 0 || uX >= 1) continue;
                    const srcX = Math.floor(sx + uX * sw);
                    if (srcX < 0 || srcX >= img._width) continue;
                    const si = (srcY * img._width + srcX) * 4;
                    const sa = (src[si + 3] / 255) * gAlpha;
                    if (sa <= 0) continue;
                    const di = (py * cw + px) * 4;
                    if (op === 'destination-out') {
                        const remain = 1 - sa;
                        dst[di + 3] = Math.round(dst[di + 3] * remain);
                        if (dst[di + 3] === 0) dst[di] = dst[di + 1] = dst[di + 2] = 0;
                    } else if (op === 'destination-in') {
                        dst[di + 3] = Math.round(dst[di + 3] * sa);
                        if (dst[di + 3] === 0) dst[di] = dst[di + 1] = dst[di + 2] = 0;
                    } else if (op === 'lighter') {
                        dst[di] = Math.min(255, Math.round(dst[di] + src[si] * sa));
                        dst[di + 1] = Math.min(255, Math.round(dst[di + 1] + src[si + 1] * sa));
                        dst[di + 2] = Math.min(255, Math.round(dst[di + 2] + src[si + 2] * sa));
                        dst[di + 3] = Math.min(255, Math.round(dst[di + 3] + 255 * sa));
                    } else {
                        const da = dst[di + 3] / 255;
                        const outA = sa + da * (1 - sa);
                        if (outA <= 0) {
                            dst[di] = dst[di + 1] = dst[di + 2] = dst[di + 3] = 0;
                        } else {
                            dst[di] = Math.round((src[si] * sa + dst[di] * da * (1 - sa)) / outA);
                            dst[di + 1] = Math.round((src[si + 1] * sa + dst[di + 1] * da * (1 - sa)) / outA);
                            dst[di + 2] = Math.round((src[si + 2] * sa + dst[di + 2] * da * (1 - sa)) / outA);
                            dst[di + 3] = Math.round(outA * 255);
                        }
                    }
                }
            }
        }
    }

    return {
        createElement(tag) {
            if (tag === 'canvas') return new MockCanvas(0, 0);
            return {};
        },
        makeSprite(w, h, paintFn) {
            const c = new MockCanvas(w, h);
            const img = c.getContext('2d').createImageData(w, h);
            paintFn(img.data, w, h);
            c.getContext('2d').putImageData(img, 0, 0);
            return c;
        },
    };
}

export function withPixelDocument(fn, { exactFill = false } = {}) {
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const doc = createPixelDocument(exactFill);
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: doc });
    try {
        return fn(doc);
    } finally {
        if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
        else delete globalThis.document;
    }
}
