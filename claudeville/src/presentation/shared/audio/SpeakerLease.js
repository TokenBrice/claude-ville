// One same-origin speaker across live windows, another for simulations. A
// focused window can take over immediately. When all pages go away the last
// speaker stays responsible for bells, even under minute-long timer clamps.
import { storageGet, storageSet } from '../SafeStorage.js';

export const SPEAKER_KEY = 'claudeville.sound.speaker';
const ACTIVE_MS = 6000;
const AWAY_MS = 90000;

export class SpeakerLease {
    constructor(storage, { simulation = false } = {}) {
        this.storage = storage;
        this.key = simulation ? SPEAKER_KEY + '.simulation' : SPEAKER_KEY;
        this.id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    }

    _read() {
        try {
            const lease = JSON.parse(storageGet(this.storage, this.key));
            return lease?.id && lease.until > Date.now() ? lease : null;
        } catch {
            return null;
        }
    }

    // Check again after async work, before a delayed storage event arrives.
    owns() {
        const lease = this._read();
        return !lease || lease.id === this.id;
    }

    sync({ focused, hidden, claim = false }) {
        const rank = hidden ? 0 : focused ? 2 : 1;
        const current = this._read();
        const ttl = hidden ? AWAY_MS : ACTIVE_MS;
        if (current?.id === this.id) {
            if (current.rank === rank && current.until - Date.now() > ttl / 2) return true;
        } else if (current && (current.rank > rank || (current.rank === rank && !(claim && focused)))) {
            return false;
        }
        const lease = { id: this.id, rank, until: Date.now() + ttl };
        if (!storageSet(this.storage, this.key, JSON.stringify(lease))) return true;
        return this.owns();
    }

    release() {
        if (this._read()?.id === this.id) storageSet(this.storage, this.key, '');
    }
}
