import assert from 'node:assert/strict';
import { GpuWorldRendererWebGPU } from '../../../claudeville/src/presentation/character-mode/gpu/GpuWorldRendererWebGPU.js';
import { FRAME_UNIFORM_LAYOUT } from '../../../claudeville/src/presentation/character-mode/gpu/wgsl/common.js';
import { GpuWorldRenderer } from '../../../claudeville/src/presentation/character-mode/gpu/GpuWorldRenderer.js';

const stripComments = source => source.replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, '');
export function shaderTokens(source) {
    return stripComments(source).match(/\d+(?:\.\d+)?(?:e[-+]?\d+)?u?|[\w]+|(?:[&|=<>!+*\-]=|&&|\|\|)|[^\s]/gi) || [];
}

export function assertShaderUses(source, expression) {
    const tokens = value => shaderTokens(value).filter(token => ![';', '{', '}'].includes(token)).join(' ');
    assert.ok(` ${tokens(source)} `.includes(` ${tokens(expression)} `), expression);
}

// Scalar shader helpers have the same operators as JS. Compile their shipped
// bodies with the scalar shader builtins and explicitly supplied texture/clock inputs.
export function scalarShaderFunction(source, name, parameters, bindings = {}, translate = body => body) {
    const tokens = shaderTokens(source);
    const start = tokens.findIndex((token, i) => token === name && tokens[i + 1] === '(' && (
        ['fn', 'float', 'bool'].includes(tokens[i - 1])
    ));
    assert.ok(start >= 0, `missing shader function ${name}`);
    const open = tokens.indexOf('{', start);
    let depth = 1;
    let end = open + 1;
    while (depth && end < tokens.length) {
        if (tokens[end] === '{') depth++;
        if (tokens[end] === '}') depth--;
        end++;
    }
    assert.equal(depth, 0);
    const body = tokens.slice(open + 1, end - 1).join(' ')
        .replace(/\b(float|bool|var|vec2) (?=\w+ =)/g, 'let ')
        .replace(/\b(\d+)u\b/g, '$1')
        .replace(/, (?=\))/g, '');
    return compileScalar(translate(body), parameters, bindings);
}

export function scalarShaderExpression(source, target, parameters, bindings = {}, operator = '=', after = '') {
    const tokens = shaderTokens(source);
    const index = tokens.findIndex((token, i) => token === target && tokens[i + 1] === operator
        && (!after || tokens[i + 2] === after));
    assert.ok(index >= 0, `missing shader assignment ${target} ${operator}`);
    const end = tokens.indexOf(';', index);
    assert.ok(end > index);
    return compileScalar(`return ${tokens.slice(index + 2, end).join(' ')};`.replace(/\b(\d+)u\b/g, '$1'), parameters, bindings);
}

function compileScalar(body, parameters, bindings) {
    const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
    const mix = (a, b, t) => a + (b - a) * t;
    const mod = (a, b) => a - b * Math.floor(a / b);
    const symbols = {
        clamp, mix, mod, glslMod: mod,
        smoothstep(lo, hi, value) { const t = clamp((value - lo) / (hi - lo), 0, 1); return t * t * (3 - 2 * t); },
        select: (a, b, condition) => condition ? b : a,
        max: Math.max, min: Math.min, floor: Math.floor, abs: Math.abs, pow: Math.pow,
        ...bindings,
    };
    return new Function(...Object.keys(symbols), ...parameters, body).bind(null, ...Object.values(symbols));
}

export function captureWebGlPrograms() {
    let activeProgram;
    const gl = new Proxy({
        TEXTURE0: 33984, FRAGMENT_SHADER: 35632, VERTEX_SHADER: 35633,
        FRAMEBUFFER_COMPLETE: 36053,
        getExtension: () => null,
        getShaderParameter: () => true,
        getProgramParameter: () => true,
        checkFramebufferStatus: () => 36053,
        isContextLost: () => false,
        createShader: type => ({ type }),
        shaderSource(shader, source) { shader.source = source; },
        createProgram: () => ({ shaders: [], uniforms: new Map() }),
        attachShader(program, shader) { program.shaders.push(shader); },
        getUniformLocation(program, name) { return { program, name }; },
        useProgram(program) { activeProgram = program; },
    }, {
        get(target, property) {
            if (property in target) return target[property];
            if (property.startsWith('create')) return () => ({});
            if (property.startsWith('uniform')) return (location, ...values) => {
                assert.ok(location, `missing uniform location for ${property}`);
                if (activeProgram) assert.equal(location.program, activeProgram);
                location.program.uniforms.set(location.name, values);
            };
            if (property === property.toUpperCase()) return 0;
            return () => null;
        },
    });
    const renderer = new GpuWorldRenderer({ width: 32, height: 16, style: {}, getContext: () => gl });
    assert.ok(renderer.contextHealthy);
    const fragment = program => program.shaders.find(shader => shader.type === gl.FRAGMENT_SHADER).source;
    return {
        renderer, gl,
        scene: fragment(renderer.sceneProgram),
        composite: fragment(renderer.compositeProgram),
    };
}

// These water helpers use vec2 only for lattice coordinates. Supply their
// component-wise operations while executing the original scalar gates.
export function waterLatticeProbe(source, name, parameters, bindings = {}) {
    const vec2 = (x, y) => ({ x, y });
    return scalarShaderFunction(source, name, parameters, {
        vec2, vec2f: vec2,
        cellAt: (p, w, h) => vec2(Math.floor(p.x / w), Math.floor(p.y / h)),
        hashOffset: (cell, x, y) => bindings.waterHash12(vec2(cell.x + x, cell.y + y)),
        ...bindings,
    }, body => body
        .replace(/floor \( (?:floor \( p \)|p) \/ vec2f? \( ([^,]+), ([^)]+)\) \)/g, 'cellAt(p, $1, $2)')
        .replace(/waterHash12 \( cell \+ vec2f? \( ([^,]+), ([^)]+)\) \)/g, 'hashOffset(cell, $1, $2)'));
}

export function captureWebGpuFrame() {
    const renderer = new GpuWorldRendererWebGPU({ width: 32, height: 16 }, { enabled: false });
    renderer.uploadTypedTexture = () => null;
    renderer._uploadLightRecords = () => {};
    renderer._bindFrameGroup = () => {};
    return {
        stage(feed, camera, level) {
            renderer.qualityLadder.setOverride(level);
            renderer.prepareFrame(feed);
            renderer._resolveFrame(feed, camera, level);
        },
        readUniform(name, length = 1) {
            const { offset } = FRAME_UNIFORM_LAYOUT.fields.find(field => field.name === name);
            return renderer._frameViews.f32.slice(offset / 4, offset / 4 + length);
        },
        get seaOn() { return renderer._frameState.seaOn; },
    };
}
