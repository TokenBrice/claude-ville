// Same GL row order as the scene and WebGL2 bloom target. Four linear
// taps cover the source footprint, then four more blur it with a separable
// [1, 2, 1] tent. Both passes need a linear, clamp-to-edge sampler.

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
  // The blur pass's input is its own size, so every uv is a texel centre and a
  // linear tap half a texel off on both axes is the mean of a 2x2 block. The
  // four blocks sum to the [1, 2, 1] x [1, 2, 1] / 16 tent.
  let d = bloom.texel * select(0.5, 0.75, bloom.blur == 0u);
  return (sampleAt(in.uv + d) + sampleAt(in.uv - d)
        + sampleAt(in.uv + vec2f(d.x, -d.y)) + sampleAt(in.uv + vec2f(-d.x, d.y))) * 0.25;
}
`;
