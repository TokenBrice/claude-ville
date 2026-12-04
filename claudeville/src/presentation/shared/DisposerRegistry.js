export class DisposerRegistry {
    #owner;
    #callbacks = [];
    #pending;

    constructor(owner) {
        this.#owner = owner;
    }

    add(...callbacks) {
        if (this.#callbacks) this.#callbacks.push(...callbacks);
        else for (const callback of callbacks) this.#run(callback);
        return this;
    }

    listen(target, type, listener, options) {
        if (!this.#callbacks || !target?.addEventListener) return;
        target.addEventListener(type, listener, options);
        this.add(() => target.removeEventListener(type, listener, options));
    }

    #run(callback) {
        const warn = error => console.warn(`[${this.#owner}] Cleanup failed:`, error);
        try {
            const result = callback();
            // A disposer can return the shared drain without making it wait on itself.
            if (result !== this.#pending && typeof result?.then === 'function') {
                return Promise.resolve(result).catch(warn);
            }
        } catch (error) {
            warn(error);
        }
    }

    // Start callbacks in registration order. The caller decides where to wait for a phase.
    dispose() {
        if (!this.#callbacks) return this.#pending;
        const callbacks = this.#callbacks;
        this.#callbacks = null;
        let resolve;
        this.#pending = new Promise(done => { resolve = done; });
        const pending = [];
        for (const callback of callbacks) {
            const result = this.#run(callback);
            if (result) pending.push(result);
        }
        if (pending.length) {
            Promise.allSettled(pending).then(() => resolve());
        } else {
            resolve();
            this.#pending = undefined;
        }
        return this.#pending;
    }
}
