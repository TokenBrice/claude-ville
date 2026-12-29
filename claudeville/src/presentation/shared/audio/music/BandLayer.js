// Shared seat graph and persistent players for the Town band and Evensong.
import { BaseLayer } from '../layers/BaseLayer.js';
import { createInstrument } from './Instruments.js';

export const TOWN_BAND_TRIM = 0.536;
export const EVENSONG_BREATH_SEC = 1.4;

export function withinRange(semi, range) {
    if (!range) return semi;
    let s = semi;
    while (s > range[1]) s -= 12;
    while (s < range[0]) s += 12;
    return s > range[1] ? null : s;
}

export class BandLayer extends BaseLayer {
    constructor(engine, options) {
        super(engine, options);
        this._seats = null;
        this._players = new Map();
    }

    _buildSeats(ctx, names, output) {
        this._seats = {};
        for (const name of names) {
            const bus = ctx.createGain();
            bus.gain.value = 0;
            let pan = bus;
            if (ctx.createStereoPanner) {
                pan = ctx.createStereoPanner();
                bus.connect(pan);
            }
            pan.connect(output);
            const air = this.airSend(0, pan);
            this.track(bus, pan);
            this._seats[name] = { bus, pan, air, spec: null };
        }
    }

    _player(seatName, instrument) {
        const key = `${seatName}|${instrument}`;
        let player = this._players.get(key);
        if (!player) {
            const seat = this._seats?.[seatName];
            if (!seat) return null;
            player = createInstrument(this.engine, instrument, { dest: seat.bus, rng: this._perform });
            if (!player) return null;
            this._players.set(key, player);
        }
        return player;
    }

    prepareWindow(from) {
        const ctx = this.engine.context;
        if (!this.running || !ctx) return;
        for (const player of this._players.values()) player.prepareLane?.(ctx, from);
    }

    stop() {
        const silentAt = super.stop() ?? this.engine.now();
        for (const player of this._players.values()) player.dispose?.(silentAt);
        this._players.clear();
        this._seats = null;
        return silentAt;
    }
}
