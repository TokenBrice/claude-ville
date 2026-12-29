# Product

## Register

brand

## Users

ClaudeVille is for a solo developer running several AI coding CLIs at once. They code on one screen and glance at the village on another. Who is waiting for approval? Which session is burning tokens? Did the push land? Those questions should be easy to answer with a few sessions or a 100-agent swarm.

The full desktop at `/` assumes 1280px or wider. The compact **Village Strip** at `/strip/` keeps the World and a thin status rail in view beside other desktop work. The **mobile profile** at `/m/` puts the village and its controls within reach on a phone.

## Product Purpose

ClaudeVille turns local agent activity into a place worth leaving open. In the **World**, each session becomes an adventurer in an isometric pixel-art village. The 46-character roster has 138 reactive portraits, three per villager. A familiar face can call for help or celebrate a finished turn. The **Dashboard** puts the same sessions in rows for reading exact state, token counts and requests.

Watch smiths work under the Forge arches and villagers rest at the Tavern bar. Select any of nine landmarks at any zoom to open its interactive **Building Sheet** and choose a villager from the roster. The Token Mine shows what the work costs. The Harbor fleet carries commits and pushes, with PR cutters for open pull requests. Return to the **Chronicle** to replay a recorded day in **The Day Retold** or follow a villager across sessions in the **Hall of Lives**.

The zero-build Node server runs locally on port 4000. It has read-only access to provider logs and the orchestration databases used by T3 Code and Hobotnica. Hobotnica can also push live updates through an authenticated loopback bridge.

The village follows the local clock and models weather by default. Network features are optional. With credentials available, ClaudeVille can check Claude, GLM and Antigravity account quotas online. Codex quota comes from local session data. Opt into **Real sky** to use Open-Meteo forecasts for your timezone’s city, with modeled weather as the fallback if the forecast is unavailable or over three hours old. The opt-in **Illuminated Chronicle** studio uses your own Gemini API key (BYOK) to paint a plate from the day’s story.

The canvas village's visual system (its terrain and water palette, its nine buildings, sprite identity, and the real-time atmosphere engine for day/dusk/night, weather, and seasons) is the brand's center, but it is not captured in DESIGN.md, which documents the DOM chrome only. The canonical references for anything drawn on canvas are `claudeville/src/config/artPalette.js`, `claudeville/src/config/theme.js`, `docs/medium-contract.md`, `docs/building-style-contract.md`, `docs/motion-budget.md`, and `docs/world-visual-qa-checklist.md`.

## Brand Personality

Whimsical, characterful, and lovingly hand-crafted. Mostly playful fantasy: agents are adventurers with their own identity and motion, and the world has the warmth of a town you would want to visit. Underneath the whimsy is genuine retro reverence — constrained pixel-art craft, the `Press Start 2P` typeface, torchlight on near-black, strong outlines, tiny props that carry meaning. 8/16-bit nostalgia done with care, not applied as a filter.

Voice (UI copy): in-world and characterful, leaning on the village/RPG framing, playful without being cute for its own sake. Warm, a little mythic, never corporate. This applies to *our* copy — labels, empty states, chrome. It never applies to villager speech: what an agent says over its head is the model's own words, attributed and unedited (see `claudeville/adapters/dialogue.js`). A villager with nothing attributable to say stays silent rather than reciting flavor text.

Emotional goal: calm delight. A place that is nice to keep in the corner of your eye: alive and shifting with the time of day, rewarding a closer look, and never nagging.

## Anti-references

Explicitly NOT:

- **Generic SaaS dashboard.** Cool grays, Inter, chart-card grids, the analytics-tool look. This is the exact thing the village exists to escape.
- **Neon cyberpunk / synthwave.** Glowing neon grids, purple-and-cyan "techy game" cliche. The obvious second-order reflex for a dev tool; avoid it.
- **Corporate gamification.** Badges, points, XP bars, streaks bolted onto a business app. ClaudeVille is a game world, not a gamified spreadsheet.
- **Mobile / casual-game UI.** Bubbly rounded buttons, candy gradients, big juicy CTAs, freemium sheen. Crafted retro, not App Store casual.

## Design Principles

1. **The place is the point.** Judge every addition by whether it makes the world feel more alive and more glanceable, not merely more informative. ClaudeVille is a village worth leaving open, not a dashboard wearing a costume.

2. **Built for the corner of the eye.** It lives on a second monitor while the user works elsewhere. State should resolve in a peripheral glance and stay calm by default; it should only get loud when something genuinely needs a person.

3. **Agents are characters, not rows.** Sessions are little adventurers with identity, status, and motion. Variation is deterministic from stable identity, so the same agent reads as the same character across reloads.

4. **A grammar you learn once.** Building, color, glow, and motion each mean one thing and keep meaning it. Delight rides on top of a stable visual language; whimsy never makes "what is stuck" or "what changed" harder to read.

5. **Craft over volume.** The retro reverence is in restraint: a tight palette, strong outlines, torchlight, and tiny props that carry meaning. One well-tuned detail beats five effects competing for the eye.

## Accessibility & Inclusion

Keep the DOM readable across desktop, Strip and mobile. Preserve reduced-motion support on every surface. Follow [the motion budget](docs/motion-budget.md) for pulse bands and static fallbacks. Pair status colors with a label or shape where practical. The project targets basic legibility without claiming a formal WCAG level, full keyboard navigation or screen-reader parity.
