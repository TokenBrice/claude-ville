// Same GL row order as the scene and WebGL2 bloom target. Four linear
// taps cover the source footprint, then a separable [1, 2, 1] tent blurs it.

export const BLOOM_BINDING = Object.freeze({ input: 0, sampler: 1, params: 2 });

export const BLOOM_WGSL = /* wgsl */ `
struct BloomOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}
@vertex fn bloomVs(@builtin(vertex_index) vi: u32) -> BloomOut {
  var positions = array<vec2f, 3>(vec2f(-1.0, 1.0), vec2f(3.0, 1.0), vec2f(-1.0, -3.0));
  var uvs = array<vec2f, 3>(vec2f(0.0, 0.0), vec2f(2.0, 0.0), vec2f(0.0, 2.0));
  var out: BloomOut;
  out.position = vec4f(positions[vi], 0.0, 1.0);
  out.uv = uvs[vi];
  return out;
}
struct BloomParams {
  texel: vec2f,
  blur: u32,
  pad: u32,
}
@group(0) @binding(${BLOOM_BINDING.input}) var bloomInput: texture_2d<f32>;
@group(0) @binding(${BLOOM_BINDING.sampler}) var bloomSampler: sampler;
@group(0) @binding(${BLOOM_BINDING.params}) var<uniform> bloom: BloomParams;
fn sampleAt(uv: vec2f) -> vec4f {
  return textureSampleLevel(bloomInput, bloomSampler, clamp(uv, vec2f(0.0), vec2f(1.0)), 0.0);
}
@fragment fn bloomFs(in: BloomOut) -> @location(0) vec4f {
  if (bloom.blur == 0u) {
    let d = bloom.texel * 0.75;
    return (sampleAt(in.uv + d) + sampleAt(in.uv - d)
          + sampleAt(in.uv + vec2f(d.x, -d.y)) + sampleAt(in.uv + vec2f(-d.x, d.y))) * 0.25;
  }
  let x = vec2f(bloom.texel.x, 0.0);
  let y = vec2f(0.0, bloom.texel.y);
  let crossTaps = sampleAt(in.uv + x) + sampleAt(in.uv - x) + sampleAt(in.uv + y) + sampleAt(in.uv - y);
  let corners = sampleAt(in.uv + x + y) + sampleAt(in.uv + x - y) + sampleAt(in.uv - x + y) + sampleAt(in.uv - x - y);
  return (sampleAt(in.uv) * 4.0 + crossTaps * 2.0 + corners) / 16.0;
}
`;
