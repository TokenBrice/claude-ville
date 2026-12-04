import { MarkGovernor } from '../../../claudeville/src/presentation/character-mode/MarkGovernor.js';

export class RecordingContext {
    constructor(canvas = { width: 320, height: 200 }) {
        this.canvas = canvas;
        this.calls = [];
        this.globalAlpha = 1;
        this.globalCompositeOperation = 'source-over';
    }

    fillText(...args) { this.calls.push(['fillText', ...args]); }
    strokeText(...args) { this.calls.push(['strokeText', ...args]); }
    drawImage(...args) { this.calls.push(['drawImage', this.globalCompositeOperation, this.globalAlpha, ...args]); }
    fillRect(...args) { this.calls.push(['fillRect', this.globalCompositeOperation, this.fillStyle, ...args]); }
    clearRect(...args) { this.calls.push(['clearRect', ...args]); }
    set filter(value) { this.calls.push(['filter', value]); }
    measureText(text) {
        const width = String(text).length * 6;
        return { width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 };
    }
    createLinearGradient() { return { addColorStop() {} }; }
    createRadialGradient() { return { addColorStop() {} }; }
    createPattern() { return {}; }
    createImageData(width, height) { return { data: new Uint8ClampedArray(width * height * 4), width, height }; }
    putImageData(image) { this.image = image; }
    save() {}
    restore() {}
    setTransform() {}
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; }
    scale() {}
    translate() {}
    rotate() {}
    strokeRect() {}
    beginPath() {}
    closePath() {}
    moveTo() {}
    lineTo() {}
    arc() {}
    ellipse() {}
    rect() {}
    roundRect() {}
    clip() {}
    fill() {}
    stroke() {}
}

export function recordingCanvas(width = 320, height = 200) {
    const canvas = { width, height };
    const ctx = new RecordingContext(canvas);
    canvas.getContext = () => ctx;
    return canvas;
}

export function frameFixture({ atmosphere, backend } = {}) {
    const canvas = recordingCanvas();
    const ctx = canvas.getContext();
    const overlay = recordingCanvas().getContext();
    const feeds = [];
    const scene = [];
    const renderer = {
        canvas, ctx, overlayCtx: overlay,
        _motionClock: { elapsedMs: 0 }, motionTimeMs: 0, motionScale: 1, waterFrame: 0,
        atmosphereState: { update: () => atmosphere ?? {
            clock: { minuteOfDay: 1320, hour: 22 },
            weather: { type: 'clear', intensity: 0, precipitation: 0, fog: 0 },
            lighting: { ambientLight: 0.2, sunDirIso: { x: 0.5, y: 0.5 } },
            grade: { name: 'night', ambient: 0.25 }, reactions: {},
        } },
        camera: {
            x: 100, y: 120, zoom: 1, renderOffsetX: 0, renderOffsetY: 0,
            applyTransform() {}, latchGpuFrame() {},
            worldToScreen: (x, y) => ({ x, y }),
            screenToWorld: (x, y) => ({ x, y }),
            getViewportWorldBounds: () => ({ left: -200, top: -200, right: 600, bottom: 600 }),
        },
        markGovernor: new MarkGovernor(),
        agentSprites: new Map(),
        skyRenderer: { draw() {}, farSeaLayers: () => null },
        buildingRenderer: {
            buildings: [], setLightingState() {}, enumerateDrawables: () => [],
            drawShadows() {}, drawLabels() {},
        },
        _drawables: [],
        _screenViewport: () => ({ width: canvas.width, height: canvas.height }),
        _screenDpr: () => 1,
        _resetScreenTransform() {},
        _computeFrameLightSources: () => ({ ambient: [], wet: [] }),
        _drawDistantSeaHorizon() {},
        _drawTerrain() {},
        _getTerrainCache: () => ({ canvas, bounds: { x: 0, y: 0, w: canvas.width, h: canvas.height } }),
        _drawSkyCanopy() {},
        _drawAtmosphere() {},
        _snapshotSortedSprites() { return [...this.agentSprites.values()]; },
        _enumeratePropDrawables: () => [],
        _assignAgentOverlaySlots() {},
        _collectAgentLabelHitRects: () => [],
        _harborPendingReposSignature: () => '',
        getReadMode: () => false,
    };
    if (backend) renderer.gpuWorld = {
        backend, width: canvas.width, height: canvas.height,
        isActive: () => true, prepareFrame(feed) { feeds.push({ ...feed }); },
        render(frame) {
            scene.push({ ...frame, records: frame.records.map(record => ({ ...record })), marks: frame.marks?.map(mark => ({ ...mark })) });
            this.markRecords = frame.marks?.length || 0;
            return true;
        },
    };
    return { renderer, ctx, overlay, feeds, scene };
}

export function frameFogLayer({ landShare = 1, waterDelta = false } = {}) {
    return {
        canvas: recordingCanvas(16, 16), key: 'banks',
        ...(waterDelta && { waterDeltaCanvas: recordingCanvas(16, 16), waterKey: 'delta' }),
        texel: 2, width: 32, height: 32, x: 0, y: 0, top: 0, landShare,
    };
}

export function installFrameCanvas(t) {
    const previous = new Map();
    for (const [name, value] of Object.entries({
        document: { createElement: () => recordingCanvas(0, 0) },
        CanvasRenderingContext2D: RecordingContext,
        DOMMatrix: class {},
        requestIdleCallback: () => 1,
        cancelIdleCallback() {},
        ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } },
    })) {
        previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    }
    t.after(() => {
        for (const [name, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
    });
}
