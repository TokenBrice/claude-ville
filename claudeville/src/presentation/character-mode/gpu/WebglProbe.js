const SOFTWARE_RASTER_PATTERN = /\b(swiftshader|llvmpipe|softpipe|lavapipe|software rasterizer|microsoft basic render)\b/i;

export function isSoftwareRasterizer(rendererString) {
    return SOFTWARE_RASTER_PATTERN.test(String(rendererString || ''));
}

// Fence a resident or hybrid WebGL2 frame without ever waiting on the CPU.
// The caller snapshots the drawing buffer in this task, then reads its tiny
// Canvas composite after completion; cancellation owns the fence and RAF.
export function snapshotWebglFence(gl) {
    if (!gl || gl.isContextLost() || typeof requestAnimationFrame !== 'function') return null;
    let sync;
    try {
        sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (!sync) return null;
        gl.flush();
    } catch {
        if (sync) gl.deleteSync(sync);
        return null;
    }
    let frame = null;
    let settled = false;
    let complete;
    const ready = new Promise(resolve => { complete = resolve; });
    const finish = available => {
        if (settled) return;
        settled = true;
        if (frame !== null) cancelAnimationFrame(frame);
        try { gl.deleteSync(sync); } catch {}
        complete(available);
    };
    const poll = () => {
        frame = null;
        try {
            if (gl.isContextLost()) {
                finish(false);
                return;
            }
            const status = gl.clientWaitSync(sync, 0, 0);
            if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
                finish(true);
            } else if (status === gl.TIMEOUT_EXPIRED) {
                frame = requestAnimationFrame(poll);
            } else {
                finish(false);
            }
        } catch {
            finish(false);
        }
    };
    frame = requestAnimationFrame(poll);
    return { ready, cancel: () => finish(false) };
}

// The browser's WebGL2 rasterizer, probed once per page on throwaway
// canvases (the World's own canvases keep their first context type). A
// software rasterizer is one the browser flags with a major performance
// caveat, or whose renderer string names one (headless Chromium's
// SwiftShader passes the caveat check). `RENDERER` is unmasked in Firefox and
// Safari; Chromium masks it, so its debug extension names the driver.
let rasterProbe = null;

export function probeWebgl2Raster() {
    if (rasterProbe) return rasterProbe;
    rasterProbe = { webgl2: false, softwareRaster: false, renderer: null };
    if (typeof document === 'undefined') return rasterProbe;
    const contexts = [];
    try {
        const strict = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
        if (strict) contexts.push(strict);
        const gl = strict || document.createElement('canvas').getContext('webgl2');
        if (!gl) return rasterProbe;
        if (gl !== strict) contexts.push(gl);
        let renderer = String(gl.getParameter(gl.RENDERER) || '');
        if (!renderer || /^webkit webgl$/i.test(renderer)) {
            const info = gl.getExtension('WEBGL_debug_renderer_info');
            if (info) renderer = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) || renderer);
        }
        rasterProbe = { webgl2: true, softwareRaster: !strict || isSoftwareRasterizer(renderer), renderer };
    } catch {
        // No WebGL2 at all: the Canvas world.
    } finally {
        for (const context of contexts) context.getExtension('WEBGL_lose_context')?.loseContext();
    }
    return rasterProbe;
}
