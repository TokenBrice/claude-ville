---
name: ClaudeVille
description: A torchlit medieval-keep HUD wrapped around a living pixel-art village of AI coding agents.
colors:
  bg-0: "#0b0908"
  bg-1: "#15100d"
  bg-2: "#1d1612"
  bg-3: "#2a2019"
  line-1: "#3a2c20"
  line-2: "#5a4330"
  seam: "#000"
  brass: "#b8893f"
  cv-attn-fill-needs-you: "#372f17"
  cv-attn-fill-error: "#351f19"
  cv-attn-fill-limit: "#381e2f"
  ink-1: "#eee3cb"
  ink-2: "#bfae8f"
  ink-3: "#a8987e"
  ink-4: "#6e604f"
  gold: "#f2c75c"
  gold-hi: "#ffe08a"
  harbor-teal: "#7ac8d8"
  status-working: "#79d975"
  status-idle: "#86bfe0"
  status-waiting: "#df8c3f"
  status-rate-limited: "#f06ae0"
  status-errored: "#e06c5b"
  status-waiting-user: "#e8d44d"
  status-completed: "#d5cbb6"
typography:
  display:
    fontFamily: "'Press Start 2P', monospace"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: "16px"
  label:
    fontFamily: "'Press Start 2P', monospace"
    fontSize: "8px"
    fontWeight: 400
    lineHeight: "8px"
    letterSpacing: "1px"
  body:
    fontFamily: "'Departure Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: "16px"
  numeral:
    fontFamily: "'Departure Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "22px"
    fontWeight: 400
    lineHeight: "22px"
rounded:
  none: "0px"
spacing:
  1: "4px"
  2: "8px"
  3: "12px"
  4: "16px"
  5: "24px"
components:
  topbar:
    backgroundColor: "{colors.bg-1}"
    height: "44px"
  sidebar:
    backgroundColor: "{colors.bg-1}"
    width: "216px"
  icon-button:
    backgroundColor: "transparent"
    textColor: "{colors.ink-3}"
    size: "28px"
  icon-button-engaged:
    backgroundColor: "{colors.bg-3}"
    textColor: "{colors.gold-hi}"
  well:
    backgroundColor: "{colors.bg-0}"
    textColor: "{colors.ink-3}"
    height: "28px"
  button-mode-active:
    backgroundColor: "{colors.gold}"
    textColor: "#241812"
  tooltip:
    backgroundColor: "{colors.bg-2}"
    textColor: "{colors.ink-1}"
    padding: "3px 5px"
  modal:
    backgroundColor: "{colors.bg-1}"
    textColor: "{colors.ink-2}"
    padding: "16px"
  toast:
    backgroundColor: "{colors.bg-2}"
    textColor: "{colors.ink-1}"
    padding: "6px 12px"
---

# Design System: ClaudeVille

## 1. Overview

**Creative North Star: "The Keep at Night"** *(the chrome only)*

The DOM frame is the inside of a darkened keep. Dark walnut, brass and parchment lettering surround a window onto the village. The frame stays quiet until a villager needs attention. Broad panels meet at a 1px lit bevel and a 1px black seam. Smaller framed surfaces carry the walnut grain and brass details.

The village follows the local clock, from bright water at noon to torchlight after dark. Weather is modeled by default. The frame stays dark at every hour.

One shell serves three layouts. Keep the village in focus and the controls quiet.

- **Desktop `/`** assumes a viewport at least 1280px wide. Keep the full World and Dashboard layout without breakpoints or responsive shrinking.
- **Mobile `/m/`** uses `claudeville/css/mobile.css` under `:root[data-cv-profile="mobile"]`. The roster opens as a drawer and the activity panel becomes a bottom sheet in portrait.
- **Village Strip `/strip/`** is a compact desktop companion. `claudeville/css/strip.css` under `:root[data-cv-profile="strip"]` gives the World the full width above an 18px rail for connection, working count, attention, sound and **Open Full**. The top bar, sidebar, dock, activity panel and Dashboard stay hidden.

This spec documents the DOM chrome only. The canvas village's own visual system (terrain and water palette, the nine buildings, sprite identity, and a real-time atmosphere engine for day/dusk/night, weather, and seasons) is canonical in `claudeville/src/config/artPalette.js` (the master palette and value ladder), `claudeville/src/config/theme.js`, the [World mode README](claudeville/src/presentation/character-mode/README.md) (grade, pixel grid, effect language, and label tiers), `docs/visual-experience-crafting.md`, `docs/motion-budget.md`, and `docs/world-visual-qa-checklist.md`. Treat those as the reference for anything drawn on canvas. The two systems share the type grid (Press Start 2P 8/16, Departure Mono 11/22, no bold) and the rule that saturated colour belongs to status.

It explicitly rejects the look of a **generic SaaS dashboard** (cool grays, Inter, chart-card grids), **neon cyberpunk / synthwave** (glowing neon grids, purple-and-cyan), **corporate gamification** (badges, points, XP bars bolted onto a business app), and **mobile / casual-game UI** (bubbly buttons, candy gradients, juicy CTAs). It is a game world, hand-pixelled, not a gamified spreadsheet and not an App Store toy.

**Key Characteristics:**
- A two-face type system on the glyph grid: `Press Start 2P` at 8/16px, `Departure Mono` at 11/22px.
- Parchment ink on warm near-black; gold is light, reserved for four things (wordmark, selected, active tab, focus).
- The top bar, sidebar and activity panel each have a flat face, a 1px `--seam-brass` bevel and a 1px `--seam` edge. Floating and lit surfaces use the hand-drawn nine-slice frame kit.
- Saturated color reserved for agent status and provider identity, never decoration.
- Square corners.
- Calm at rest; motion is a status signal, with a reduced-motion fallback everywhere.
- The canvas village is a separate, real-time visual system (day/night, weather); it is documented in `theme.js` and the world docs, not in this spec.

## 2. Colors

The top bar, sidebar, activity panel and Dashboard share the walnut surfaces and parchment ink from [reset.css](claudeville/css/reset.css). Use the same ramp for framed surfaces in [frame-kit.css](claudeville/css/frame-kit.css).

### Surfaces and lines
- **`--bg-0` #0b0908**: void, inputs, tab wells.
- **`--bg-1` #15100d**: panel body (top bar, sidebar, activity panel, modals, mobile drawer).
- **`--bg-2` #1d1612**: hover row, toasts, popovers.
- **`--bg-3` #2a2019**: selected row, engaged icon plate.
- **`--line-1` #3a2c20**: internal dividers and hairlines.
- **`--line-2` #5a4330** defines the stronger border on controls and the base of the brass bevel.
- **`--seam-brass`** uses `color-mix(in srgb, var(--brass) 50%, var(--line-2))` for the 1px lit edge.
- **`--seam` #000** draws the 1px black edge against the World.
- **`--brass` #b8893f**: metal accents (an engaged switch rim), never text.

### Ink (text)
- **`--ink-1` #eee3cb**: primary text; the default for the whole document.
- **`--ink-2` #bfae8f**: secondary text and counts.
- **`--ink-3` #a8987e** keeps labels, captions and metadata at ≥ 4.5:1 on every `--bg-*`, including the selected-row `--bg-3`.
- **`--ink-4` #6e604f** is reserved for nonessential zeros, dashes and disabled controls.

### Light
- **`--gold` #f2c75c** and **`--gold-hi` #ffe08a**: the wordmark, a selected row or name, the active mode tab, the focus ring, and an engaged toggle's glyph.

### Status (the fenced spectrum)
Canonical in `STATUS_VISUALS` (`claudeville/src/config/theme.js`), stamped onto `--cv-status-*` at boot: working #79d975, idle #86bfe0, waiting #df8c3f, rate-limited #f06ae0, errored #e06c5b, waiting on user #e8d44d, completed #d5cbb6. Completed (a closed turn, counted with idle) is a parchment stone, warm and desaturated at OKLab ΔE 0.12 from the needs-you beacon and 0.10 from `--gold`, so a quiet fleet never paints the chrome gold. Rate-limited is a magenta orchid (HSL hue 307, 7.4:1 on `--bg-0`): it sits in the widest gap of the repo pennant palette, 105° from idle, and at OKLab ΔE ≥ 0.09 from every tool, accent and pennant hue, so a quota stop never reads as idle or as a repo. The World's incident colours (`INCIDENT_COLORS_RGB` quota and `rate_limited`) use the same orchid. Tool-category colours are canonical in `TOOL_CATEGORY_COLORS` (same file) and mirrored as `--cv-tool-*`: status-free hues (teal, rose, violet, plum, azure) so a tool chip never reads as a status.

### Named Rules
**The Ink-and-Light Rule.** Text is ink, not gold. Parchment ink (`--ink-1..4`) carries every word and number; gold appears only on the wordmark, the selected item, the active tab and focus. A zero or an unknown recedes to `--ink-4`; an unknown count is shown as `–`, never as a fabricated `0`.

**The Status-Only Color Rule.** The saturated spectrum (green, blue, orange, red, yellow, orchid) is reserved for agent status and provider identity. It never decorates. If red means "errored," nothing else may be red for flavor. In notices the status colour lives on a 3px rail, not on the text.

**The Warm-Frame Rule.** Keep the top bar and both side panels on the same `--bg-1` walnut face with `--ink-1` primary text. World lighting and weather never tint the chrome.

## 3. Typography

**Display / Label Font:** `Press Start 2P` (with `monospace` fallback)
**Body / Data / Numeral Font:** `Departure Mono` (with system monospace fallbacks)

**Character:** ClaudeVille uses exactly two local faces, and both are bitmap fonts on fixed grids: `Press Start 2P` is 8px per em, `Departure Mono` is 11px per em. `Press Start 2P` carries the wordmark, titles, eyebrows, captions and short controls; `Departure Mono` carries everything readable: prose, paths, names, timestamps, inputs and numbers. Do not introduce a third face.

### Hierarchy (tokens in `reset.css`)
- **Display** `--fs-display` (PS2P 16px / 16px): the `ClaudeVille` wordmark, the activity-panel agent name, modal titles.
- **Label** `--fs-label` (PS2P 8px / 8px, letter-spacing 1px, UPPERCASE): eyebrows, section titles, Chronicle KPI captions, mode tabs, short buttons.
- **Body** `--fs-body` (DM 11px / 16px): prose, data, paths, names, toasts, inputs. Desktop top-bar KPI captions use the same face at 11px with a 12px line-height.
- **Numeral** `--fs-numeral` (DM 22px / 22px, tabular): hero numbers only (top-bar KPIs, token and cost totals, Chronicle stats).

### Named Rules
**The Whole-Pixel Rule.** Every text size is an integer multiple of its face's glyph grid: Press Start 2P at 8, 16 or 24px; Departure Mono at 11, 22 or 33px. Line-heights are integer pixels. Whole pixels are not enough: a 10, 12 or 13px bitmap face drops or doubles glyph rows and columns. Font smoothing is turned off once, on `body`; never fluid `clamp()` sizing.

**The No-Bold Rule.** Each face ships one weight. Never set `font-weight: 700` (or `bold`) on either face; the browser would smear a synthesized bold. `font-synthesis: none` is set on `body` as a backstop. Emphasis is ink (`--ink-1` over `--ink-2/3`), never weight.

**The Breathing-Label Rule.** Small labels get `letter-spacing: 1px` and uppercase so the heavy glyphs have air. Uppercase is for short labels only (a few words), never for sentences or messages.

## 4. Elevation

Each broad panel carries a 1px `--seam-brass` inset and a 1px black `--seam` facing the World. Recess wells to `--bg-0` and lift plates to `--bg-2` on hover or `--bg-3` when selected.

### Shadow Vocabulary
- **Bevel.** The top bar uses `--bevel-bottom` (`inset 0 -1px 0 var(--seam-brass), 0 1px 0 var(--seam)`). The sidebar puts the pair on its right edge. The activity panel uses a left inset and includes the black border in its width.
- **Well**: the frame kit's recessed `well` slice (below) around segmented tab groups; inputs keep a `--bg-0` fill with a 1px `--line-1` inset.
- **Plate** (`--bg-2` on hover, `--bg-3` when engaged): ghost buttons have no plate at rest.

### Frame kit (plan 9.5)
[frame-kit.css](claudeville/css/frame-kit.css) applies seven hand-drawn PNGs from [the UI assets](claudeville/assets/ui/) as nine-slice borders. Six tiles are 15×15px. The recessed well is 9×9px. Start with `cv-frame` and add the modifier below. The transparent border reserves the frame width, `fill` paints the face and `image-rendering: pixelated` keeps the edges crisp.

| Modifier | Tile | Slice / width / repeat | Use |
| --- | --- | --- | --- |
| `cv-frame--walnut` | `walnut.png` | `3 fill / 3px / 0 repeat` | World dock, agent portrait, Illuminated Chronicle drawer |
| `cv-frame--bg2` | `bg2.png` | `3 fill / 3px / 0 repeat` | Popovers, first-run hint, tooltip |
| `cv-frame--attn`, `cv-frame--attn-error`, `cv-frame--attn-limit` | `attn.png`, `attn-error.png`, `attn-limit.png` | `3 fill / 3px / 0 repeat` | Needs You, Error and Limit slots, call cards, attention shelf and toasts |
| `cv-frame--ornate` | `walnut-ornate.png` | `5 fill / 5px / 0 repeat` | Double bevel and brass corner studs on modals, Building Sheet crests and Harbor Fleet Card medallions |
| `cv-frame--well` | `well.png` | `2 fill / 2px / 0 stretch` | Mode and camera wells, Building Sheet KPI strip |

A status frame paired with `cv-frame--ornate` keeps its 3px attention tile and hue. The active mode tab has a separate rule in `topbar.css`. It repeats the 3px walnut rim without `fill` so the gold face shows through.

### Named Rules
**The Single-Bevel Rule.** The three big columns carry one 1px lit bevel plus one 1px black seam per edge, nothing more. No soft drop shadows, no glows, no radial highlights, no texture stripes, no inset double frames; they blur the pixel grid and make the three columns read as different objects.

**The Hand-Drawn Frame Rule.** A floating, hanging or lit surface is framed by a kit slice, never by stacked box-shadows, `corner-shape` or a scaled image. Draw new tiles on the chrome palette with upper-left light and match the slice to the border width. Match adjacent surfaces to the baked attention faces with `--cv-attn-fill-needs-you` (#372f17), `--cv-attn-fill-error` (#351f19) and `--cv-attn-fill-limit` (#381e2f).

## 5. Components

Affordances are consistent across the keep: the same surfaces, the same bevel, the same `:focus-visible` gold outline (2px `--gold-hi`, 2px offset).

### Top bar
- The 44px desktop bar uses `--bg-1` and `--bevel-bottom`. A 32px gate stamp sits beside the wordmark and village clock. Connection, version and FPS share the line below. The connection chip says `SYNCING` while the village starts or syncs (never a green `LIVE` before the first snapshot) and `DEGRADED` when a source is unreadable. A lost or silent link outranks `DEGRADED`: it reads `RECONNECTING n` or `STALE / last seen Ns ago`, and the empty sidebar says `SERVER UNREACHABLE`.
- The centre stacks 22px figures over 11px Departure Mono captions. Zeroes and unknowns recede. The attention slot groups non-zero **NEEDS YOU**, **ERROR** and **LIMIT** counts inside the first active bucket’s frame. `TOKENS SEEN TODAY` counts new tokens observed in this browser, with `TOKENS SINCE 18:45` when coverage began late. Account quota lives on the World’s Runic Tide-Terrace and the Dashboard quota rail.
- Right: ghost 28px icon buttons (Chronicle, desktop alerts, sound and its chevron, settings), then the `WORLD | DASHBOARD` well. The bar has one shape in both modes: every control keeps its x when the mode changes.
- A static 1px red strip on the bevel shows the errored share of the fleet; there is no decorative rail.

### World dock
The World's own camera controls hang from the bar's seam at the world's top-right (12px in from its edge), a 36px walnut tab open at the top, inside `#characterMode` so it follows the world's edge when the activity panel opens and disappears with the world in Dashboard. It holds the `FREE | AUTO | AMBIENT` well (one segment pressed: the camera's owner; a revoked Ambient waits as a hollow gold pip on `AMBIENT`, and the operator's Ambient is a standing choice that returns after a reload or a Dashboard trip), the `READ` hold with its `B` key, and the World-controls compass. It publishes its rect as the reserved rect `world-dock` (`shared/ReservedRects.js`): T1 plates never sit under it.

### Tooltip
One pixel tooltip for the chrome (`#cvTip`, `shared/ChromeTooltip.js`): any `[data-tip]` control in the top bar, the dock, the sidebar or the activity panel shows it 400 ms after hover or keyboard focus (at once while another tip closed within 300 ms), with an optional `<kbd>` shortcut from `data-tip-key`. DM 11/16 `--ink-1` in the `bg2` slice, hung from the control's left edge by CSS anchor positioning and flipped to its right edge or above it at the viewport's edge; no animation, no native `title` on converted controls; Escape or a press hides it.

### Buttons
- **Shape:** square.
- **Ghost button (icons, short text controls):** no plate at rest, `--ink-3` glyph; hover `--bg-2` plate + `--ink-1`; engaged/pressed `--bg-3` plate + `--gold-hi` glyph.
- **Well tab (inactive):** 8px label in `--ink-3` inside the kit's `well` slice.
- **Mode tab (active):** the lit state, a raised key in the well: the `walnut` slice as its rim around a stepped gold face (1px `#fff0b0` highlight, `--gold` upper half, `#d6a951` lower half, 1px `#9c6732` foot) with near-black text (#241812). Gold as a fill is permitted *only* here, on the single active mode tab.
- **Bordered chip (modal actions, date navigation):** `--bg-0` with a 1px `--line-2` inset, 8px label in `--ink-2`.

### Toasts
Bottom-right of the viewport (16px in from the edge and the bottom), moving left of the activity panel while it is open, so bottom-left stays free for the World's lower-third caption. A plain toast is `--bg-2`, 1px `--line-2` border, 11px `--ink-1` text and a 3px status rail; an attention, summons or reminder toast wears the attn slice of its status instead of the border and rail (`Toast.js` `ATTENTION_FRAME`). The stack grows upward and steps in and out in four opacity steps. In Dashboard mode, attention and summons toasts are hidden visually (the bell lane already shows those agents) and stay in the live region. Joins stay silent until the first snapshot has been applied, departures use the info rail, and switching modes raises no toast.

### Chips & Badges
- **Count chips** (sidebar count, section count): plain `--ink-3` tabular numerals; a zero recedes to `--ink-4`.
- **Provider / model badges:** plain `--ink-2` text; identity colour lives on rails and swatches, not on badge fills. Team badges take their colour inline from `TeamColor.js`.
- **Stale badge:** a 1px `--line-2` border around 11px DM text in the waiting status colour.

### Dashboard rows and call cards
- **Corner Style:** square.
- **Background:** rows sit flat on one `--bg-1` section panel separated by `--line-1` hairlines; no per-row gradient, shadow, radial highlight, scanline texture or hover lift.
- **Status spine:** a 5px left spine in the agent's status colour whose *shape* also encodes the status (solid working, dashed waiting, long-dash waiting on you, double rule rate-limited, notched errored), so the spine never relies on hue alone. This is a functional status encoding, not decorative trim (see the rule below). Idle rows and aged quiet rows dim only the portrait niche (62%) and the name (`--ink-2`), so the facts beside them stay at full strength (a silent working row is raised by its `silent 18m` mark instead); the selected row carries a static 1px gold rim. A bell-lane call card has no spine: it wears the attn slice of its status (one ask, one frame), which is its border and face.
- **Portrait.** A row crops the face to a 44×40px niche. Call cards and selected details give the 64×64px portrait a 68×68px slot with 2px padding. Each of the 46 characters has a reactive trio, for 138 portraits in total. `portrait` is the default, `portrait.alert` signals a request or error, and `portrait.celebrate` marks completion or celebration. Expressions change without a walk cycle.
- **Internal Padding:** on the 4/8px rhythm.
- **Ground:** the Dashboard sits on flat `--bg-0` at every hour; it takes no time-of-day tint and no hearth glow from the world.

### Panels (Guild Ledger & Quest Log)
- The **216px sidebar** and **321px activity panel** share the walnut `--bg-1` face. The panel width includes its 1px left seam. Each has a single bevel facing the World.
- The activity panel enters in stepped motion and opacity. Reduced motion removes the animation.
- A selected row uses `--bg-3` with a 3px gold rail and a `--gold-hi` name.

**Building Sheets.** Select any of the nine World landmarks to open its sheet in the activity panel. An ornate walnut medallion holds the building portrait, with the district crest as fallback, beside the name and tagline. A recessed KPI strip has three columns, or two at the Token Mine. The roster and domain cards share one scroller. Harbor shows recent shipments, while the Mine shows spend and a live 60-second assay. Linked KPIs and roster rows select the relevant villager.

### Modals (Settings, Chronicle, Changelog)
Modals use an ornate walnut frame and a 16px PS2P title in `--ink-1`. Sections carry an 8px PS2P eyebrow in `--ink-3` and `--line-1` dividers. Chronicle stats use 22px numerals over 8px captions. Settings selects use a stepped 8×4px chevron. Sliders use an 88px control, a 2px track, a gold fill ending on a whole pixel and a square 8px thumb. Keep tabular readouts on one line.

**Chronicle.** Stack date navigation above the wrapping action row with a 10px gap. Keep the date itself on one line between **Previous** and **Next**, followed by **Today**. The second row groups **Watch this day** when available, **Illuminate Day** or **Illuminate Release**, and the export buttons. **Hall of Lives** has its own tab.

**Illuminated Chronicle.** The Illuminate button opens a walnut-framed drawer. Choose a style and either **Personalized Day** or **Strict Zero-PII**. Personalized Day adds an optional note of up to 120 characters. Show the story preview, privacy text and expandable prompt before **Paint Plate**. Saved plates appear below for the selected day.

**World display settings.** **HDR highlights** offers `Off | Subtle | Full`. **Surface Relief** offers `Off | Subtle | Rich`. Both default to **Subtle**. WebGPU with Frontier surface depth supports full Surface Relief. WebGL2 with Frontier applies it only to the ground. Canvas leaves it off. Keep the disabled control focusable and explain availability in the detail line. These settings affect the World only. See the [World mode README](claudeville/src/presentation/character-mode/README.md) for rendering details.

### First-run hint and World popovers
The first-run hint and the World-controls popover wear the `bg2` slice and hang under the dock's compass (CSS anchor positioning); the pressed READ state, the world-empty card and the boot action use the same surfaces, lines, gold, bevel and seam as the rest of the chrome: no blur shadows, gradients or raw hex. The hint appears once, in World mode, after the village is usable; it sits at z-index 90 (below modals), points at the compass with a hand-drawn 14×10 stepped arrow that continues the frame's own pixels (seam on both slopes, lit left slope, shaded right slope), and folds away while a modal, the World-controls popover or an agent panel is open. Its × or opening the World controls dismisses it for good. While an empty-state card shows, the failure banner is hidden and the card carries the failure detail and `TRY AGAIN`.

### Inputs / Fields
Use recessed wells for sidebar search, the masked Gemini API key in Settings and the optional Chronicle note. Both Illuminated Chronicle fields use a `--bg-0` face, 1px `--line-2` inset, 11px Departure Mono in `--ink-1` and a minimum height of 28px. Keep the key field in Settings, separate from the story and prompt.

### Progress Meters
- **Session context** measures tokens used against that session’s context window. The activity panel uses a 4px track. A rate-limited Dashboard call card shows a 12-segment context gauge and used/max token counts when the window maximum is known.
- **Account quota** shows remaining allowance for Claude, Codex, GLM and Antigravity. The World’s Runic Tide-Terrace gives each provider a pillar. Select one to open the Quota Ledger. The Dashboard quota rail uses 12-segment gauges and a percentage left. Show the weekly or binding window, with five-hour limits and reset details where available. Keep unknown readings distinct from exhausted quotas.

### Status Dots & Skeletons
- **Status dot:** a small square mark in its status hue, no glow. Only waiting-on-you and errored dots blink, on a stepped 1.6s cadence with a static reduced-motion fallback; every other status is still.
- **Skeleton:** static `--bg-2` bars for first-fetch loading, in place of spinners; no shimmer.

## 6. Do's and Don'ts

### Do:
- **Do** size every glyph on its face's grid (PS2P 8/16/24, DM 11/22/33) with integer line-heights; smoothing off once on `body`.
- **Do** write text in parchment ink and keep gold for the wordmark, selected, active tab and focus. Solid gold fill is allowed only on the active mode tab.
- **Do** reserve the saturated spectrum for agent status and provider identity, and pair every status color with a second cue (a dot, a label, a position), never color alone.
- **Do** separate the three big columns with the single bevel (1px `--seam-brass` plus 1px `--seam`), and frame everything else with a frame-kit slice.
- **Do** keep corners square.
- **Do** ship a `@media (prefers-reduced-motion: reduce)` fallback for every animation (attention-dot blink, toast and modal steps, panel fade-in, the World reveal fade), and keep chrome motion stepped (`steps()`), never smooth loops.

### Don't:
- **Don't** let it read as a **generic SaaS dashboard**: no cool grays, no Inter, no chart-card grids, no analytics-tool look.
- **Don't** drift toward **neon cyberpunk / synthwave**: no glowing neon grids, no purple-and-cyan techno sheen.
- **Don't** add **corporate gamification**: no XP bars, points, streaks, or achievement badges bolted on. The quota and context bars are usage gauges, not scores; keep them so.
- **Don't** adopt **mobile / casual-game UI**: no bubbly rounded buttons, candy gradients, big juicy CTAs, or freemium sheen.
- **Don't** introduce a third typeface or set either face bold.
- **Don't** apply fluid `clamp()` sizing or off-grid sizes (10, 12, 13, 14px) to either face.
- **Don't** flood a surface with solid gold, or use gold as a text colour for ordinary content.
- **Don't** add radial highlights, glows, texture stripes or soft drop shadows to the chrome.
- **Don't** reuse the left status spine (5px on Dashboard rows) or the 3px rail (sidebar, toasts, selected row) as decorative trim. They mean status or selection, nothing else.
