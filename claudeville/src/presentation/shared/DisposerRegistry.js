export class DisposerRegistry {
    #owner;
    #callbacks = [];
    #pending;

    constructor(owner) {
        this.#owner = owner;
    }

    add(...callbacks) {
        this.#callbacks.push(...callbacks);
        return this;
    }

    listen(target, type, listener, options) {
        if (!target?.addEventListener) return;
        target.addEventListener(type, listener, options);
        this.add(() => target.removeEventListener(type, listener, options));
    }

    // Start callbacks in registration order. The caller decides where to wait for a phase.
    dispose() {
        if (!this.#callbacks) return this.#pending;
        const callbacks = this.#callbacks;
        this.#callbacks = null;
        const pending = [];
        const warn = error => console.warn(`[${this.#owner}] Cleanup failed:`, error);
        for (const callback of callbacks) {
            try {
                const result = callback();
                if (typeof result?.then === 'function') pending.push(Promise.resolve(result).catch(warn));
            } catch (error) {
                warn(error);
            }
        }
        if (pending.length) this.#pending = Promise.all(pending);
        return this.#pending;
    }
}
