// ─── a tiny DOM, enough for the fleet card and the Harbor Log ──────────────
export class FakeNode {
    constructor(tagName = 'div') {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.dataset = {};
        this.attributes = {};
        this.listeners = {};
        this._text = '';
        this.className = '';
        const style = {};
        style.setProperty = (name, value) => { style[name] = value; };
        style.removeProperty = (name) => { delete style[name]; };
        this.style = style;
        const self = this;
        this.classList = {
            add: (...names) => { self.className = [...new Set([...self.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
            remove: (...names) => { self.className = self.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); },
            toggle: (name, on) => { (on ?? !self.classList.contains(name)) ? self.classList.add(name) : self.classList.remove(name); },
            contains: (name) => self.className.split(/\s+/).includes(name),
        };
    }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.children = []; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(item => item !== fn); }
    append(...nodes) {
        for (const node of nodes) {
            const child = node instanceof FakeNode ? node : Object.assign(new FakeNode('#text'), { _text: String(node) });
            child.parentNode = this;
            this.children.push(child);
        }
    }
    appendChild(node) { this.append(node); return node; }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; }
    contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
    *walk() { for (const child of this.children) { yield child; yield* child.walk(); } }
    matches(selector) {
        const focus = selector.match(/^\[data-focus-key="(.*)"\]$/);
        if (focus) return this.dataset.focusKey === focus[1];
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        return this.tagName === selector.toUpperCase();
    }
    querySelector(selector) { for (const node of this.walk()) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) { return [...this.walk()].filter(node => node.matches(selector)); }
    closest(selector) { for (let n = this; n; n = n.parentNode) if (n.matches?.(selector)) return n; return null; }
    focus() { globalThis.document.activeElement = this; }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.hostWidth ?? 800, height: 600, right: this.hostWidth ?? 800, bottom: 600 }; }
    get offsetWidth() { return 300; }
    get offsetHeight() { return 200; }
}

export function installHarborDom() {
    const globals = {
        Node: FakeNode,
        HTMLElement: FakeNode,
        document: {
            activeElement: null,
            documentElement: new FakeNode('html'),
            createElement: tag => new FakeNode(tag),
            createTextNode: text => Object.assign(new FakeNode('#text'), { _text: String(text) }),
        },
    };
    const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    const restore = () => {
        for (const [key, descriptor] of saved) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
    };
    try {
        for (const [key, value] of Object.entries(globals)) {
            Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
        }
    } catch (error) {
        restore();
        throw error;
    }
    return restore;
}
