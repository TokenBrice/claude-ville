export const BLOOM_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp int;
in vec2 v_uv;
layout(location = 0) out vec4 outColor;
uniform sampler2D u_input;
uniform vec2 u_texel;
uniform bool u_blur;
vec4 sampleAt(vec2 uv) { return texture(u_input, clamp(uv, vec2(0.0), vec2(1.0))); }
void main() {
    if (!u_blur) {
        vec2 d = u_texel * 0.75;
        outColor = (sampleAt(v_uv + d) + sampleAt(v_uv - d)
                    + sampleAt(v_uv + vec2(d.x, -d.y)) + sampleAt(v_uv + vec2(-d.x, d.y))) * 0.25;
        return;
    }
    vec2 x = vec2(u_texel.x, 0.0);
    vec2 y = vec2(0.0, u_texel.y);
    vec4 crossTaps = sampleAt(v_uv + x) + sampleAt(v_uv - x) + sampleAt(v_uv + y) + sampleAt(v_uv - y);
    vec4 corners = sampleAt(v_uv + x + y) + sampleAt(v_uv + x - y) + sampleAt(v_uv - x + y) + sampleAt(v_uv - x - y);
    outColor = (sampleAt(v_uv) * 4.0 + crossTaps * 2.0 + corners) / 16.0;
}`;
