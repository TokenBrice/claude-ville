// One same-origin speaker across live windows, another for simulations. A
// focused window can take over immediately. When all pages go away the last
// speaker stays responsible for bells, even under minute-long timer clamps.
//
// `sync` reads (and may write) the lease now: presence changes, storage
// events and claims use it. `poll` is the 1 Hz tick's call: it answers from
// memory until the lease needs a renewal or a check, since every write by
// another window arrives as a storage event in between.
import { storageGet, storageSet } from '../SafeStorage.js';

const SPEAKER_KEY = 'claudeville.sound.speaker';
// A window in view renews every 3 s and has 3 s of ticks left to do it. The
// lease outlives a crashed speaker by at most its 6 s TTL; a focused window
// never waits for that. A hidden page renews from 45 s on, so a timer clamped
// to one tick a minute still arrives in time.
const ACTIVE = Object.freeze({ ttl: 6_000, heartbeat: 3_000 });
const AWAY = Object.freeze({ ttl: 90_000, heartbeat: 45_000 });
// The rank of a window that does not ask to be the speaker.
const STANDING_BY = -1;

function rankOf(state) {
    if (!state) return STANDING_BY;
    return state.hidden ? 0 : state.focused ? 2 : 1;
}

export class SpeakerLease {
    constructor(storage, { simulation = false } = {}) {
        this.storage = storage;
        this.key = simulation ? SPEAKER_KEY + '.simulation' : SPEAKER_KEY;
        this.id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        // The last answer: `{ rank, owned, at, checkAt }`.
        this._last = null;
    }

    _read() {
        try {
            const lease = JSON.parse(storageGet(this.storage, this.key));
            return lease?.id && lease.until > Date.now() ? lease : null;
        } catch {
            return null;
        }
    }

    _remember(rank, owned, checkAt) {
        this._last = { rank, owned, at: Date.now(), checkAt };
        return owned;
    }

    // Check again after async work, before a delayed storage event arrives.
    owns() {
        const lease = this._read();
        return !lease || lease.id === this.id;
    }

    /** `sync`, from memory while nothing can have changed unannounced. */
    poll(state) {
        const last = this._last;
        const now = Date.now();
        // A clock set back (`now < at`) makes the remembered times useless,
        // and an explicit claim always reconciles against live storage.
        if (!state?.claim && last && last.rank === rankOf(state) && now >= last.at && now < last.checkAt) return last.owned;
        return this.sync(state);
    }

    /**
     * Ask for the lease, or renew it. A null state stands by: it gives the
     * lease up and only reports whether another window holds it. Returns
     * false while another window is the speaker.
     */
    sync(state) {
        const rank = rankOf(state);
        if (!state) this.release();
        const { ttl, heartbeat } = rank === 0 ? AWAY : ACTIVE;
        const now = Date.now();
        const current = this._read();
        if (!state) return this._remember(rank, !current, Math.min(current?.until ?? Infinity, now + heartbeat));
        if (current?.id === this.id) {
            const renewAt = current.until - ttl + heartbeat;
            if (current.rank === rank && now < renewAt) return this._remember(rank, true, renewAt);
        } else if (current && (current.rank > rank || (current.rank === rank && !(state.claim && state.focused)))) {
            return this._remember(rank, false, Math.min(current.until, now + heartbeat));
        }
        const lease = { id: this.id, rank, until: now + ttl };
        const kept = storageSet(this.storage, this.key, JSON.stringify(lease));
        const owned = !kept || this.owns();
        // A write another window overtook is settled on the next tick.
        return this._remember(rank, owned, owned ? now + heartbeat : now);
    }

    release() {
        this._last = null;
        if (this._read()?.id === this.id) storageSet(this.storage, this.key, '');
    }
}
