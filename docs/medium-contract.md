# The Medium Contract

ClaudeVille is pixel art from one hand. Every layer — terrain, water, cliffs,
walls, props, foliage, weather, light and chrome — obeys these nine rules.
Stars (★) identify rules with automated checks or planned coverage. The gate below measures only the listed properties.

1. **One grid.** ★ Every authored edge sits on the 1×1 world-pixel lattice.
   Iso edges are 2:1 runs (two across, one down). No 2×1 texels, no resampled
   sprites, no anti-aliased strokes, no `createLinearGradient` /
   `createRadialGradient` / `arc` / `ellipse` in world or sky rendering.
2. **Stepped colour.** ★ Every texel is a stop of `ART_RAMPS` (artPalette.js),
   including generated ground, water, weather courses and cached grade stamps.
   Ramps run cool shadow → warm light. Ordered (Bayer) dither appears only at a
   seam between two courses, never as fill.
3. **The brightest-thing rule.** ★ Tier A (linear Y > 0.70, or S > 0.65 at
   high value) belongs to status marks, the selection ring and authored
   emitters at dusk/night — plus `snow` (M9). Status hues live in theme.js
   only. Grade-time warmth (golden faces, rim, alpenglow, window glint) stays
   under the receiver ceiling (encoded luma 0.74) and, in the warm hue band
   15°–60°, at S ≤ 0.50.
4. **Ink.** Objects ≥ 12 px tall carry the selective warm-black outline;
   smaller props get a 1-px dark contact. Nothing ≥ 24 px is un-inked.
5. **Mass.** No vertical stroke a villager could touch (post, lamp, pole) is
   thinner than 3 px; rigging and rope excepted.
6. **Units, not noise.** ★ Paving is stones (NW lit lip, SE shade lip, 1-px
   mortar, ≥ 3 sizes); grass is tufts on calm macro sweeps; edges are authored
   stamps along a distance contour. Grain density stays within ±30 % of the
   Tavern's (edge texels per 32×32 sample).
7. **Ground contact.** Every landmark stands on a bake-owned footing (dais,
   terrace, quay or rock); sprites never bake a generic slab. Every prop has a
   1-texel contact plus AO.
8. **Water contact.** ★ Water lies below the land: every non-beach bank shows
   a 4–10 px face. Every object in water has a 1–2 px foam collar, a wet-dark
   lower course and a reflection attached at its own waterline (contact gap ≤
   10 px) — or no reflection at all.
9. **Light by face, time by palette.** Daylight colours by surface facing
   (up, SW, SE, roof), never by albedo brightness alone. Extreme hours and
   seasons swap ramps (dormant turf, marcescent leaves, snow) rather than
   filtering. Night (22:00–04:30) belongs to the moonlit indigo key; nothing
   new may brighten or recolour it except authored light.

Irregularity: every procedural generator (walls, paving, cliffs, banks) adds
at least two kinds of local irregularity (size choice, patching, weathering by
face). A metronome is a defect.

## `art:gate` Checks for Starred (★) Rules

`art:gate` checks for the ★ rules: `scripts/sprites/art-analyze.mjs --gate` compares measured assets with `scripts/sprites/art-budget.json` (per-asset legacy limits can override the defaults below).

### Enforced today by `npm run art:gate`
- **Grid (1).** Check missing and unreadable assets, integer display scales and a 0.2% semi-alpha cap outside atmosphere. For present `.surface.png` companions, check dimensions, zero height and clear validity outside albedo alpha, and normal IDs ≤ 63 on valid pixels.
- **Stepped colour (2).** Apply per-class colour caps. Terrain defaults to ≥ 97% on-ramp (OKLab ΔE ≤ 0.04) and ≥ 99% continuous edge comparisons (ΔE ≤ 0.03). The 4×4 Wang sheets use cell borders. The seven `terrain.grain.*` plates use only the outer toroidal seams, right to left and bottom to top. When water exceeds 5% of an asset, check its median water saturation (default cap 0.50). Check seasonal ramps and canopy remaps. For each of the four seasons, check the baked ground for median turf saturation, opaque land and colour variation between adjacent paving pixels on roads and plazas.
- **Brightest-thing rule (3).** Cap the Tier-A share of each asset at 5% outside reserved status, emissive and snow roles, subject to legacy limits. Each portrait expression (default, alert or celebration) has its own Tier-A cap.
- **Grain (6).** Only props, vegetation, bridges and terrain are gated. Count interior texels whose mean four-neighbour OKLab ΔE reaches 0.14, normalized to 32×32. A ratio requires at least 64 interior texels. The default range is 0.70–1.30 times the Tavern benchmark. Building grain is reported for comparison.
- **Character strip alignment (V7).** `art:gate` runs `scripts/sprites/feet-audit.mjs` across all eight directions (`s,se,e,ne,n,nw,w,sw`) by default and ratchets legacy failures by group.
- **Forbidden Canvas calls (1).** `npm run verify:architecture` (`scripts/smoke/architecture.mjs`) rejects `createLinearGradient`, `createRadialGradient`, `arc`, and `ellipse` in world and sky rendering source.

### Manual review targets

These checks remain manual review targets; a passing `art:gate` supplies no evidence for them.

- **Grid (1).** Inspect alpha edges for off-lattice work.
- **Terrain bake (2).** Check rendered texels against ramp stops (target OKLab ΔE ≤ 0.02).
- **Paving (6).** Review individual stone shapes and target ≥ 85% stone-ID coverage in a bake export.
- **Water contact (8).** Target ≥ 90% bank-face coverage outside beaches and zero detached mirror runs more than 10 px from their source.
