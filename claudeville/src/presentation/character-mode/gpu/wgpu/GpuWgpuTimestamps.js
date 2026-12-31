// Wave 10 (contract §4.3) — `timestamp-query` spans for the 0.1 ladder. A timed
// frame takes one slot of a small ring: every `world-frame` pass writes into one
// of nine named spans, the slot is resolved into its own 256-byte region and
// copied to its own mappable buffer, and the result is read on a later frame
// (`mapAsync` never blocks the loop). The whole-frame span (first begin to last
// end) is the ladder's sample; per-pass spans are diagnostics only (V2:
// isolated per-pass timestamps are not evidence on ANGLE-Metal).
//
// A span may cover several passes (two compute steps, thirteen water strips):
// its first pass writes the begin query, its last the end, and the passes
// between write nothing, so the query count never depends on the pass count.
export const WGPU_TIMED_SPANS = Object.freeze([
    'wind', 'ripples', 'scene0', 'mirror', 'water', 'overWater', 'shafts', 'bloom', 'present',
]);
const QUERIES_PER_SLOT = WGPU_TIMED_SPANS.length * 2;
const RESOLVE_STRIDE = 256;

export class GpuWgpuTimer {
    constructor(device, { slots = 6 } = {}) {
        this.device = device;
        this.slots = slots;
        this.querySet = device.createQuerySet({ type: 'timestamp', count: slots * QUERIES_PER_SLOT, label: 'world-timestamps' });
        this.resolveBuffer = device.createBuffer({
            size: slots * RESOLVE_STRIDE,
            usage: globalThis.GPUBufferUsage.QUERY_RESOLVE | globalThis.GPUBufferUsage.COPY_SRC,
            label: 'world-timestamp-resolve',
        });
        this.readback = Array.from({ length: slots }, (_, index) => device.createBuffer({
            size: QUERIES_PER_SLOT * 8,
            usage: globalThis.GPUBufferUsage.MAP_READ | globalThis.GPUBufferUsage.COPY_DST,
            label: `world-timestamp-read-${index}`,
        }));
        this.state = new Array(slots).fill(null);
        this.next = 0;
        this.errors = 0;
        this.dropped = 0;
        this._destroyed = false;
    }

    /** A free slot for this frame (`metadata` rides to the result), or -1. */
    begin(metadata = {}) {
        for (let tries = 0; tries < this.slots; tries++) {
            const slot = (this.next + tries) % this.slots;
            if (this.state[slot]) continue;
            this.next = (slot + 1) % this.slots;
            this.state[slot] = { metadata, begun: 0, ended: 0, phase: 'encoding' };
            return slot;
        }
        this.dropped++;
        return -1;
    }

    /**
     * `timestampWrites` for a pass of `span` in `slot`: `first` writes the
     * span's begin, `last` its end. Undefined when the frame is untimed or the
     * pass sits inside an open span. Call it only for a pass that really
     * begins: it records the query as written.
     */
    writes(slot, span, first = true, last = true) {
        const index = WGPU_TIMED_SPANS.indexOf(span);
        if (slot < 0 || index < 0 || !(first || last)) return undefined;
        const state = this.state[slot];
        const base = slot * QUERIES_PER_SLOT + index * 2;
        const writes = { querySet: this.querySet };
        if (first) {
            state.begun |= 1 << index;
            writes.beginningOfPassWriteIndex = base;
        }
        if (last) {
            state.ended |= 1 << index;
            writes.endOfPassWriteIndex = base + 1;
        }
        return writes;
    }

    resolve(encoder, slot) {
        if (slot < 0) return;
        encoder.resolveQuerySet(this.querySet, slot * QUERIES_PER_SLOT, QUERIES_PER_SLOT, this.resolveBuffer, slot * RESOLVE_STRIDE);
        encoder.copyBufferToBuffer(this.resolveBuffer, slot * RESOLVE_STRIDE, this.readback[slot], 0, QUERIES_PER_SLOT * 8);
    }

    /**
     * After the frame's submit: maps the slot and calls `onResult({ frameMs,
     * spans, coverage, metadata })` when the GPU is done. `spans` holds the ms
     * of each span whose begin and end were both written; `coverage` is their
     * sum over `frameMs` (null for a zero-length frame, and above 1 where a
     * driver overlaps passes).
     */
    collect(slot, onResult) {
        if (slot < 0 || this._destroyed) return;
        const state = this.state[slot];
        if (!state) return;
        state.phase = 'mapping';
        const buffer = this.readback[slot];
        buffer.mapAsync(globalThis.GPUMapMode.READ).then(() => {
            if (this._destroyed || this.state[slot] !== state) {
                try { buffer.unmap(); } catch {}
                return;
            }
            let times;
            try {
                times = new BigUint64Array(buffer.getMappedRange().slice(0));
                buffer.unmap();
            } catch {
                this.errors++;
                this.state[slot] = null;
                return;
            }
            let first = null;
            let last = null;
            let covered = 0;
            let discardedSpans = 0;
            const spans = {};
            for (let index = 0; index < WGPU_TIMED_SPANS.length; index++) {
                if (!(state.begun & state.ended & (1 << index))) continue;
                const begin = times[index * 2];
                const end = times[index * 2 + 1];
                if (end < begin) {
                    discardedSpans++;
                    continue;
                }
                const ms = Number(end - begin) / 1e6;
                spans[WGPU_TIMED_SPANS[index]] = ms;
                covered += ms;
                if (first === null || begin < first) first = begin;
                if (last === null || end > last) last = end;
            }
            if (discardedSpans > 0) this.errors += discardedSpans;
            this.state[slot] = null;
            if (first === null) return;
            const frameMs = Number(last - first) / 1e6;
            onResult({ frameMs, spans, coverage: frameMs > 0 ? covered / frameMs : null, discardedSpans, metadata: state.metadata });
        }, () => {
            // A lost device rejects every pending map; the slot dies with it.
            this.errors++;
            if (this.state[slot] === state) this.state[slot] = null;
        });
    }

    get pending() {
        return this.state.filter(Boolean).length;
    }

    destroy() {
        this._destroyed = true;
        this.state.fill(null);
        this.querySet?.destroy?.();
        this.resolveBuffer?.destroy?.();
        for (const buffer of this.readback) buffer?.destroy?.();
    }
}
