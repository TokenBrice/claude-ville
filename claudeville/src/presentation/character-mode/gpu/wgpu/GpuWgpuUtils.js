// Test hosts may supply only part of the WebGPU globals.
export function gpuTextureUsage() {
    return globalThis.GPUTextureUsage || {
        COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
    };
}

export function gpuBufferUsage() {
    return globalThis.GPUBufferUsage || { COPY_DST: 8, VERTEX: 32, UNIFORM: 64, STORAGE: 128 };
}

export function gpuShaderStage() {
    return globalThis.GPUShaderStage || { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
}

export function gpuUsage(name, fallback) {
    return globalThis.GPUBufferUsage?.[name] ?? fallback;
}

export function texUsage(name, fallback) {
    return globalThis.GPUTextureUsage?.[name] ?? fallback;
}

// Stable numbers for GPU objects, so a set of them compares as primitives.
const objectIds = new WeakMap();
let lastObjectId = 0;
export function objectId(object) {
    if (!object) return 0;
    let id = objectIds.get(object);
    if (!id) objectIds.set(object, id = ++lastObjectId);
    return id;
}

export async function compileWgslModule(device, code, label, kind = '', compact = false) {
    const module = device.createShaderModule({ label, code });
    const info = await module.getCompilationInfo?.();
    const errors = (info?.messages || []).filter(message => message.type === 'error');
    if (errors.length) {
        const lines = compact ? null : code.split('\n');
        const detail = errors.slice(0, compact ? 6 : 8).map(({ lineNum, linePos, message }) => {
            const location = `${label}:${lineNum}:${linePos} ${message}`;
            return compact ? location : `${location}\n    ${lines[lineNum - 1]?.trim() ?? ''}`;
        }).join('\n');
        throw new Error(`WGSL${kind} compilation failed (${errors.length} errors)\n${detail}`);
    }
    return module;
}
