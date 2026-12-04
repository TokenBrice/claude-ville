export function installFolioGlobals(t, globals, cleanup) {
    const entries = Object.entries(globals);
    const saved = entries.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    t.after(() => {
        try {
            cleanup?.();
        } finally {
            for (const [key, descriptor] of saved) {
                if (descriptor) Object.defineProperty(globalThis, key, descriptor);
                else delete globalThis[key];
            }
        }
    });
    for (const [key, value] of entries) {
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
}

class MiniClassList {
    constructor(el) {
        this._el = el;
    }
    _set() {
        return new Set(String(this._el.className || '').split(/\s+/).filter(Boolean));
    }
    _write(set) {
        this._el.className = [...set].join(' ');
    }
    add(...names) {
        const set = this._set();
        for (const n of names) if (n) set.add(n);
        this._write(set);
    }
    remove(...names) {
        const set = this._set();
        for (const n of names) set.delete(n);
        this._write(set);
    }
    contains(name) {
        return this._set().has(name);
    }
    toggle(name, force) {
        const set = this._set();
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name);
        else set.delete(name);
        this._write(set);
        return next;
    }
}

class MiniStyle {
    constructor() {
        this._props = new Map();
        return new Proxy(this, {
            get(target, prop) {
                if (prop in target) return target[prop];
                return target._props.get(prop) ?? '';
            },
            set(target, prop, value) {
                if (prop in target) { target[prop] = value; return true; }
                target._props.set(prop, value == null ? '' : String(value));
                return true;
            },
        });
    }
    setProperty(name, value) {
        this._props.set(name, value == null ? '' : String(value));
    }
    getPropertyValue(name) {
        return this._props.get(name) ?? '';
    }
    removeProperty(name) {
        this._props.delete(name);
    }
}

function matchesSimpleSelector(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    const trimmed = selector.trim();
    if (trimmed.includes(',')) {
        return trimmed.split(',').some(part => matchesSimpleSelector(el, part));
    }
    const attrMatch = /^\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(trimmed);
    if (attrMatch) {
        const [, attr, expected] = attrMatch;
        const val = attr.startsWith('data-')
            ? el.dataset[attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
            : el.getAttribute(attr);
        return expected === undefined ? val != null : String(val) === expected;
    }
    if (trimmed.startsWith('.')) {
        return el.classList.contains(trimmed.slice(1));
    }
    if (trimmed.startsWith('#')) {
        return el.id === trimmed.slice(1);
    }
    return el.tagName === trimmed.toUpperCase();
}

export class MiniElement {
    constructor(tag = 'div') {
        this.nodeType = 1;
        this.tagName = String(tag).toUpperCase();
        this.id = '';
        this.className = '';
        this.classList = new MiniClassList(this);
        this.dataset = {};
        this.style = new MiniStyle();
        this.attributes = new Map();
        this.children = [];
        this.parentNode = null;
        this.hidden = false;
        this.open = false;
        this.tabIndex = 0;
        this.scrollTop = 0;
        this._textContent = '';
        this._listeners = new Map();
    }
    get childNodes() { return this.children; }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
    get isConnected() { return Boolean(this.parentNode) || this.tagName === 'BODY'; }
    get textContent() {
        if (this.children.length === 0) return this._textContent;
        return this.children.map(child => child.textContent ?? '').join('');
    }
    set textContent(value) {
        this.children = [];
        this._textContent = value == null ? '' : String(value);
    }
    setAttribute(name, value) {
        this.attributes.set(name, String(value));
        if (name === 'class') this.className = String(value);
        if (name === 'id') this.id = String(value);
        if (name === 'hidden') this.hidden = true;
    }
    getAttribute(name) {
        if (name === 'id' && this.id) return this.id;
        return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
        this.attributes.delete(name);
        if (name === 'hidden') this.hidden = false;
    }
    toggleAttribute(name, force) {
        const has = this.attributes.has(name);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.attributes.set(name, '');
        else this.attributes.delete(name);
    }
    appendChild(child) {
        if (!child) return child;
        if (child.parentNode && child.parentNode !== this) child.remove?.();
        const existing = this.children.indexOf(child);
        if (existing >= 0) this.children.splice(existing, 1);
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    insertBefore(node, ref) {
        if (!ref) return this.appendChild(node);
        if (node.parentNode && node.parentNode !== this) node.remove?.();
        const existing = this.children.indexOf(node);
        if (existing >= 0) this.children.splice(existing, 1);
        const idx = this.children.indexOf(ref);
        node.parentNode = this;
        if (idx < 0) this.children.push(node);
        else this.children.splice(idx, 0, node);
        return node;
    }
    append(...nodes) {
        for (const n of nodes) {
            if (typeof n === 'string') {
                this.appendChild({ nodeType: 3, textContent: n, parentNode: this, remove() {} });
            } else if (n) {
                this.appendChild(n);
            }
        }
    }
    after(...nodes) {
        const parent = this.parentNode;
        if (!parent) return;
        const ref = this.nextSibling;
        for (const n of nodes) parent.insertBefore(n, ref);
    }
    replaceChildren(...nodes) {
        for (const child of this.children) if (child) child.parentNode = null;
        this.children = [];
        this._textContent = '';
        this.append(...nodes);
    }
    remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
    }
    removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        if (child) child.parentNode = null;
        return child;
    }
    contains(node) {
        let cur = node;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }
    closest(selector) {
        let cur = this;
        while (cur) {
            if (matchesSimpleSelector(cur, selector)) return cur;
            cur = cur.parentNode;
        }
        return null;
    }
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
            for (const child of node.children || []) {
                if (child.nodeType !== 1) continue;
                if (matchesSimpleSelector(child, selector)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }
    addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
        this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
        for (const fn of this._listeners.get(event.type) || []) fn(event);
        return true;
    }
    click() {
        this.dispatchEvent({ type: 'click', target: this, stopPropagation() {}, preventDefault() {} });
    }
    focus() {
        if (globalThis.document) globalThis.document.activeElement = this;
    }
}

export class FolioLayoutElement extends MiniElement {
    rect = { left: 0, top: 0, right: 648, bottom: 36, width: 648, height: 36 };

    get clientWidth() { return this.rect.width; }
    get clientHeight() { return this.rect.height; }
    getBoundingClientRect() { return { ...this.rect }; }
    getClientRects() { return (this.hidden || this.style.display === 'none') ? [] : [{ ...this.rect }]; }
    get isConnected() {
        let cur = this;
        while (cur) {
            if (cur.tagName === 'BODY') return true;
            cur = cur.parentNode;
        }
        return false;
    }
}

export function raster(width, height, { record = false } = {}) {
    const px = Array.from({ length: height }, () => new Array(width).fill(null));
    const ops = [];
    const noop = () => {};
    return {
        px,
        ops,
        ctx: {
            fillStyle: null,
            strokeStyle: null,
            globalAlpha: 1,
            lineWidth: 1,
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            imageSmoothingEnabled: false,
            clearRect(x, y, w, h) {
                if (!record) return;
                for (let row = Math.max(0, y); row < Math.min(height, y + h); row++) {
                    for (let col = Math.max(0, x); col < Math.min(width, x + w); col++) {
                        px[row][col] = null;
                    }
                }
            },
            save: noop,
            restore: noop,
            translate: noop,
            scale: noop,
            rotate: noop,
            setTransform: noop,
            beginPath: noop,
            closePath: noop,
            moveTo: noop,
            lineTo: noop,
            arc: noop,
            ellipse: noop,
            roundRect: noop,
            rect: noop,
            fill: noop,
            stroke: noop,
            clip: noop,
            drawImage(...args) { if (record) ops.push(['drawImage', ...args]); },
            fillText(text, x, y) { if (record) ops.push(['fillText', text, x, y]); },
            strokeRect: noop,
            createLinearGradient: () => ({ addColorStop: noop }),
            createRadialGradient: () => ({ addColorStop: noop }),
            fillRect(x, y, w, h) {
                if (record) ops.push(['fillRect', x, y, w, h, this.fillStyle]);
                for (let row = y; row < y + h; row++) {
                    for (let col = x; col < x + w; col++) {
                        if (row >= 0 && row < height && col >= 0 && col < width) px[row][col] = this.fillStyle;
                    }
                }
            },
        },
    };
}
