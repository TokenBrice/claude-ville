// GENERATED FROM models.json + scripts/models/resolver.template.js — DO NOT EDIT

const MODEL_REVISION = "2026-12-26";
const MODEL_REGISTRY = [
    {"accent":["#ffe3d8","#fff4cf","#cdeeff"],"color":"#ffb8a0","contextWindow":1000000,"id":"claude.mythos-5-2","label":"Claude Mythos","match":["mythos-5-2"],"modelClass":"mythos","modelTier":"mythic","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":10,"cacheRead":0.2,"input":8,"output":40},"provider":"claude","sample":"claude-mythos-5-2","shortLabel":"Mythos","spriteId":"agent.claude.mythos","trim":["#ffb8a0","#ffe7a8","#9fd8ff"]},
    {"accent":["#fff0fa","#fff4cf","#d8bcff"],"color":"#ffd6f0","contextWindow":1000000,"id":"claude.fable-5-2","label":"Claude Fable","match":["fable-5-2"],"modelClass":"fable","modelTier":"mythic","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":10,"cacheRead":0.2,"input":8,"output":40},"provider":"claude","sample":"claude-fable-5-2","shortLabel":"Fable","spriteId":"agent.claude.fable","spriteVariants":["agent.claude.fable","agent.claude.fable.b","agent.claude.fable.c"],"trim":["#ffd6f0","#ffe7a8","#c8a3ff"]},
    {"accent":["#ffe3d8","#fff4cf","#cdeeff"],"color":"#ffb8a0","contextWindow":1000000,"id":"claude.mythos-5-1","label":"Claude Mythos","match":["mythos-5-1"],"modelClass":"mythos","modelTier":"mythic","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":12.5,"cacheRead":0.25,"input":10,"output":50},"provider":"claude","sample":"claude-mythos-5-1","shortLabel":"Mythos","spriteId":"agent.claude.mythos","trim":["#ffb8a0","#ffe7a8","#9fd8ff"]},
    {"accent":["#ffe3d8","#fff4cf","#cdeeff"],"color":"#ffb8a0","contextWindow":1000000,"id":"claude.mythos-5","label":"Claude Mythos","match":["mythos-5"],"modelClass":"mythos","modelTier":"mythic","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":12.5,"cacheRead":1,"input":10,"output":50},"provider":"claude","sample":"claude-mythos-5","shortLabel":"Mythos","spriteId":"agent.claude.mythos","trim":["#ffb8a0","#ffe7a8","#9fd8ff"]},
    {"accent":["#fff0fa","#fff4cf","#d8bcff"],"color":"#ffd6f0","contextWindow":1000000,"id":"claude.fable-5-1","label":"Claude Fable","match":["fable-5-1"],"modelClass":"fable","modelTier":"mythic","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":12.5,"cacheRead":0.25,"input":10,"output":50},"provider":"claude","sample":"claude-fable-5-1","shortLabel":"Fable","spriteId":"agent.claude.fable","spriteVariants":["agent.claude.fable","agent.claude.fable.b","agent.claude.fable.c"],"trim":["#ffd6f0","#ffe7a8","#c8a3ff"]},
    {"accent":["#fff0fa","#fff4cf","#d8bcff"],"color":"#ffd6f0","contextWindow":1000000,"id":"claude.fable-5","label":"Claude Fable","match":["fable-5"],"modelClass":"fable","modelTier":"mythic","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":12.5,"cacheRead":1,"input":10,"output":50},"provider":"claude","sample":"claude-fable-5","shortLabel":"Fable","spriteId":"agent.claude.fable","spriteVariants":["agent.claude.fable","agent.claude.fable.b","agent.claude.fable.c"],"trim":["#ffd6f0","#ffe7a8","#c8a3ff"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":1000000,"id":"claude.opus-5-6","label":"Claude Opus","match":["opus-5-6"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":5,"cacheRead":0.2,"input":4,"output":20},"provider":"claude","sample":"claude-opus-5-6","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":1000000,"id":"claude.opus-5-5","label":"Claude Opus","match":["opus-5-5"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":5,"cacheRead":0.2,"input":4,"output":20},"provider":"claude","sample":"claude-opus-5-5","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":1000000,"id":"claude.opus-5","label":"Claude Opus","match":["opus-5"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":6.25,"cacheRead":0.5,"input":5,"output":25},"provider":"claude","sample":"claude-opus-5","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":1000000,"id":"claude.opus-4-8","label":"Claude Opus","match":["opus-4-8"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":6.25,"cacheRead":0.5,"input":5,"output":25},"provider":"claude","sample":"claude-opus-4-8","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":1000000,"id":"claude.opus-4-7","label":"Claude Opus","match":["opus-4-7"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":6.25,"cacheRead":0.5,"input":5,"output":25},"provider":"claude","sample":"claude-opus-4-7","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":1000000,"id":"claude.opus-4-6","label":"Claude Opus","match":["opus-4-6"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":6.25,"cacheRead":0.5,"input":5,"output":25},"provider":"claude","sample":"claude-opus-4-6","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":200000,"id":"claude.opus-4-5","label":"Claude Opus","match":["opus-4-5"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":6.25,"cacheRead":0.5,"input":5,"output":25},"provider":"claude","sample":"claude-opus-4-5","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":1000000,"id":"claude.sonnet-5-6","label":"Claude Sonnet","match":["sonnet-5-6"],"modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":2.5,"cacheRead":0.1,"input":2,"output":10},"provider":"claude","sample":"claude-sonnet-5-6","shortLabel":"Sonnet","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":1000000,"id":"claude.sonnet-5-5","label":"Claude Sonnet","match":["sonnet-5-5"],"modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":2.5,"cacheRead":0.1,"input":2,"output":10},"provider":"claude","sample":"claude-sonnet-5-5","shortLabel":"Sonnet","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":1000000,"id":"claude.sonnet-5","label":"Claude Sonnet","match":["sonnet-5"],"modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":2.5,"cacheRead":0.2,"input":2,"output":10},"provider":"claude","sample":"claude-sonnet-5","shortLabel":"Sonnet","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":1000000,"id":"claude.sonnet-4-6","label":"Claude Sonnet","match":["sonnet-4-6"],"modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":3.75,"cacheRead":0.3,"input":3,"output":15},"provider":"claude","sample":"claude-sonnet-4-6","shortLabel":"Sonnet","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    {"accent":["#fff1c2","#ffe39a","#ffcc7a"],"color":"#ffd47a","contextWindow":1000000,"id":"claude.haiku-5-5","label":"Claude Haiku","match":["haiku-5-5"],"modelClass":"haiku","modelTier":"light","mood":"quick","paletteKey":"claude","pricing":{"cacheCreate":0.125,"cacheRead":0.01,"input":0.1,"output":0.5},"provider":"claude","sample":"claude-haiku-5-5","shortLabel":"Haiku","spriteId":"agent.claude.haiku","trim":["#ffd47a","#ffe39a","#f6c25c"]},
    {"accent":["#fff1c2","#ffe39a","#ffcc7a"],"color":"#ffd47a","contextWindow":200000,"id":"claude.haiku-4-5","label":"Claude Haiku","match":["haiku-4-5"],"modelClass":"haiku","modelTier":"light","mood":"quick","paletteKey":"claude","pricing":{"cacheCreate":1.25,"cacheRead":0.1,"input":1,"output":5},"provider":"claude","sample":"claude-haiku-4-5","shortLabel":"Haiku","spriteId":"agent.claude.haiku","trim":["#ffd47a","#ffe39a","#f6c25c"]},
    {"accent":["#fff4cf","#d8bcff","#ffca7a"],"color":"#ffe7a8","contextWindow":200000,"id":"claude.opus","label":"Claude Opus","match":["opus"],"modelClass":"opus","modelTier":"apex","mood":"deliberate","paletteKey":"claude","pricing":{"cacheCreate":18.75,"cacheRead":1.5,"input":15,"output":75},"provider":"claude","sample":"claude-opus-4-1","shortLabel":"Opus","spriteId":"agent.claude.opus","spriteVariants":["agent.claude.opus","agent.claude.opus.b"],"trim":["#ffe7a8","#c8a3ff","#f4b15f"]},
    {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":200000,"id":"claude.sonnet","label":"Claude Sonnet","match":["sonnet"],"modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":3.75,"cacheRead":0.3,"input":3,"output":15},"provider":"claude","sample":"claude-sonnet-4-5","shortLabel":"Sonnet","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    {"accent":["#fff1c2","#ffe39a","#ffcc7a"],"color":"#ffd47a","contextWindow":200000,"id":"claude.haiku","label":"Claude Haiku","match":["haiku"],"modelClass":"haiku","modelTier":"light","mood":"quick","paletteKey":"claude","pricing":{"cacheCreate":1,"cacheRead":0.08,"input":0.8,"output":4},"provider":"claude","sample":"claude-haiku-3-5","shortLabel":"Haiku","spriteId":"agent.claude.haiku","trim":["#ffd47a","#ffe39a","#f6c25c"]},
    {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":1000000,"id":"claude.claude-5","label":"Claude Sonnet","match":["claude-5"],"modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":3.75,"cacheRead":0.3,"input":3,"output":15},"provider":"claude","sample":"claude-5","shortLabel":"Claude","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    {"accent":["#f3eaff","#c6efff","#bff7ee"],"color":"#d8bcff","contextWindow":1050000,"id":"codex.gpt-6-3-astra","label":"GPT-6.3 Astra","match":["gpt-6-3-astra"],"modelClass":"gpt6astra","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":10,"cacheRead":0.4,"input":8,"output":40},"provider":"codex","sample":"gpt-6.3-astra","shortLabel":"6.3 Astra","spriteId":"agent.codex.gpt6astra","spriteVariants":["agent.codex.gpt6astra","agent.codex.gpt6astra.b","agent.codex.gpt6astra.c"],"trim":["#d8bcff","#e6f1ff","#8be9f5"]},
    {"accent":["#f3eaff","#c6efff","#bff7ee"],"color":"#d8bcff","contextWindow":1050000,"id":"codex.gpt-6-2-astra","label":"GPT-6.2 Astra","match":["gpt-6-2-astra"],"modelClass":"gpt6astra","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":10,"cacheRead":0.4,"input":8,"output":40},"provider":"codex","sample":"gpt-6.2-astra","shortLabel":"6.2 Astra","spriteId":"agent.codex.gpt6astra","spriteVariants":["agent.codex.gpt6astra","agent.codex.gpt6astra.b","agent.codex.gpt6astra.c"],"trim":["#d8bcff","#e6f1ff","#8be9f5"]},
    {"accent":["#fff6d8","#ffd76a","#bff7ee"],"color":"#ffd76a","contextWindow":1050000,"id":"codex.gpt-6-2-sol","label":"GPT-6.2 Sol","match":["gpt-6-2-sol"],"modelClass":"gpt56sol","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":2.5,"cacheRead":0.1,"input":2,"output":10},"provider":"codex","sample":"gpt-6.2-sol","shortLabel":"6.2 Sol","spriteId":"agent.codex.gpt56sol","spriteVariants":["agent.codex.gpt56sol","agent.codex.gpt56sol.b","agent.codex.gpt56sol.c"],"trim":["#ffd76a","#ffedb3","#7be3d7"]},
    {"accent":["#f3eaff","#c6efff","#bff7ee"],"color":"#d8bcff","contextWindow":1050000,"id":"codex.gpt-6-astra","label":"GPT-6 Astra","match":["gpt-6-astra"],"modelClass":"gpt6astra","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":12.5,"cacheRead":1,"input":10,"output":50},"provider":"codex","sample":"gpt-6-astra","shortLabel":"6 Astra","spriteId":"agent.codex.gpt6astra","spriteVariants":["agent.codex.gpt6astra","agent.codex.gpt6astra.b","agent.codex.gpt6astra.c"],"trim":["#d8bcff","#e6f1ff","#8be9f5"]},
    {"accent":["#fff6d8","#ffd76a","#bff7ee"],"color":"#ffd76a","contextWindow":1050000,"id":"codex.gpt-6-1-sol","label":"GPT-6.1 Sol","match":["gpt-6-1-sol"],"modelClass":"gpt56sol","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":2.5,"cacheRead":0.1,"input":2,"output":10},"provider":"codex","sample":"gpt-6.1-sol","shortLabel":"6.1 Sol","spriteId":"agent.codex.gpt56sol","spriteVariants":["agent.codex.gpt56sol","agent.codex.gpt56sol.b","agent.codex.gpt56sol.c"],"trim":["#ffd76a","#ffedb3","#7be3d7"]},
    {"accent":["#f0c896","#c8e8a0","#bff7ee"],"color":"#d9a066","contextWindow":1050000,"id":"codex.gpt-6-1-terra","label":"GPT-6.1 Terra","match":["gpt-6-1-terra"],"modelClass":"gpt56terra","modelTier":"apex","mood":"balanced","paletteKey":"codex","pricing":{"cacheCreate":1.25,"cacheRead":0.05,"input":1,"output":5},"provider":"codex","sample":"gpt-6.1-terra","shortLabel":"6.1 Terra","spriteId":"agent.codex.gpt56terra","trim":["#d9a066","#9fce6e","#7be3d7"]},
    {"accent":["#fff6d8","#ffd76a","#bff7ee"],"color":"#ffd76a","contextWindow":1050000,"id":"codex.gpt-6-sol","label":"GPT-6 Sol","match":["gpt-6-sol"],"modelClass":"gpt56sol","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":2.5,"cacheRead":0.2,"input":2,"output":10},"provider":"codex","sample":"gpt-6-sol","shortLabel":"6 Sol","spriteId":"agent.codex.gpt56sol","spriteVariants":["agent.codex.gpt56sol","agent.codex.gpt56sol.b","agent.codex.gpt56sol.c"],"trim":["#ffd76a","#ffedb3","#7be3d7"]},
    {"accent":["#f0f7ff","#cfe4ff","#bff7ee"],"color":"#cfe4ff","contextWindow":1050000,"id":"codex.gpt-6-luna","label":"GPT-6 Luna","match":["gpt-6-luna"],"modelClass":"gpt56luna","modelTier":"balanced","mood":"quick","paletteKey":"codex","pricing":{"cacheCreate":0.125,"cacheRead":0.01,"input":0.1,"output":0.5},"provider":"codex","sample":"gpt-6-luna","shortLabel":"6 Luna","spriteId":"agent.codex.gpt56luna","spriteVariants":["agent.codex.gpt56luna","agent.codex.gpt56luna.b"],"trim":["#cfe4ff","#9db8d9","#7be3d7"]},
    {"accent":["#fff6d8","#ffd76a","#bff7ee"],"color":"#ffd76a","contextWindow":1050000,"id":"codex.gpt-5-6-sol","label":"GPT-5.6 Sol","match":["gpt-5-6-sol"],"modelClass":"gpt56sol","modelTier":"mythic","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":6.25,"cacheRead":0.5,"input":5,"output":30},"provider":"codex","sample":"gpt-5.6-sol","shortLabel":"5.6 Sol","spriteId":"agent.codex.gpt56sol","spriteVariants":["agent.codex.gpt56sol","agent.codex.gpt56sol.b","agent.codex.gpt56sol.c"],"trim":["#ffd76a","#ffedb3","#7be3d7"]},
    {"accent":["#f0c896","#c8e8a0","#bff7ee"],"color":"#d9a066","contextWindow":1050000,"id":"codex.gpt-5-6-terra","label":"GPT-5.6 Terra","match":["gpt-5-6-terra"],"modelClass":"gpt56terra","modelTier":"apex","mood":"balanced","paletteKey":"codex","pricing":{"cacheCreate":3.125,"cacheRead":0.25,"input":2.5,"output":15},"provider":"codex","sample":"gpt-5.6-terra","shortLabel":"5.6 Terra","spriteId":"agent.codex.gpt56terra","trim":["#d9a066","#9fce6e","#7be3d7"]},
    {"accent":["#f0f7ff","#cfe4ff","#bff7ee"],"color":"#cfe4ff","contextWindow":1050000,"id":"codex.gpt-5-6-luna","label":"GPT-5.6 Luna","match":["gpt-5-6-luna"],"modelClass":"gpt56luna","modelTier":"balanced","mood":"quick","paletteKey":"codex","pricing":{"cacheCreate":1.25,"cacheRead":0.1,"input":1,"output":6},"provider":"codex","sample":"gpt-5.6-luna","shortLabel":"5.6 Luna","spriteId":"agent.codex.gpt56luna","spriteVariants":["agent.codex.gpt56luna","agent.codex.gpt56luna.b"],"trim":["#cfe4ff","#9db8d9","#7be3d7"]},
    {"accent":["#f0c896","#c8e8a0","#bff7ee"],"color":"#d9a066","contextWindow":1050000,"id":"codex.gpt-5-6","label":"GPT-5.6 Terra","match":["gpt-5-6"],"modelClass":"gpt56terra","modelTier":"apex","mood":"balanced","paletteKey":"codex","pricing":{"cacheCreate":3.125,"cacheRead":0.25,"input":2.5,"output":15},"provider":"codex","sample":"gpt-5.6","shortLabel":"5.6 Terra","spriteId":"agent.codex.gpt56terra","trim":["#d9a066","#9fce6e","#7be3d7"]},
    {"accent":["#ffffff","#bff7ee","#ffd98a"],"color":"#fff1b8","contextWindow":1050000,"id":"codex.gpt-5-5","label":"GPT-5.5","match":["gpt-5-5"],"modelClass":"gpt55","modelTier":"apex","mood":"deliberate","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":1.5,"input":15,"output":120},"provider":"codex","sample":"gpt-5.5","shortLabel":"5.5","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#fff1b8","#7be3d7","#f8c45f"]},
    {"accent":["#d5f4ff","#95f0df","#d3dcff"],"color":"#8bd6ff","contextWindow":1050000,"id":"codex.gpt-5-4","label":"GPT-5.4","match":["gpt-5-4"],"modelClass":"gpt54","modelTier":"senior","mood":"balanced","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":1,"input":10,"output":80},"provider":"codex","sample":"gpt-5.4","shortLabel":"5.4","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#8bd6ff","#7be3d7","#a9b7ff"]},
    {"accent":["#fff6a3","#55e7ff","#b8ff5c"],"color":"#f8e36f","contextWindow":128000,"id":"codex.gpt-5-3-spark","label":"GPT-5.3 Codex Spark","match":["gpt-5-3-codex-spark"],"modelClass":"spark","modelTier":"swift","mood":"quick","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":5,"output":40},"provider":"codex","sample":"gpt-5.3-codex-spark","shortLabel":"5.3 Spark","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#f8e36f","#87f7ff","#c5ff72"]},
    {"accent":["#fff6a3","#55e7ff","#b8ff5c"],"color":"#f8e36f","contextWindow":400000,"id":"codex.gpt-5-3-codex","label":"GPT-5.3 Codex","match":["gpt-5-3-codex"],"modelClass":"spark","modelTier":"swift","mood":"quick","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":5,"output":40},"provider":"codex","sample":"gpt-5.3-codex","shortLabel":"5.3","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#f8e36f","#87f7ff","#c5ff72"]},
    {"accent":["#bff7ee","#6ee7d8","#5ad6ff"],"color":"#7be3d7","contextWindow":400000,"id":"codex.gpt-5-3","label":"Codex","match":["gpt-5-3"],"modelClass":"codex","modelTier":null,"mood":"quick","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":5,"output":40},"provider":"codex","sample":"gpt-5.3","shortLabel":"Codex","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#7be3d7","#55c7f0","#8ee88e"]},
    {"accent":["#bff7ee","#6ee7d8","#5ad6ff"],"color":"#7be3d7","contextWindow":400000,"id":"codex.gpt-5","label":"Codex","match":["gpt-5"],"modelClass":"codex","modelTier":null,"mood":"balanced","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":0.125,"input":1.25,"output":10},"provider":"codex","sample":"gpt-5.2","shortLabel":"Codex","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#7be3d7","#55c7f0","#8ee88e"]},
    {"accent":["#ffeff3","#ff8da8","#f5c36a"],"color":"#ff8da8","contextWindow":1000000,"id":"kimi.k3-1-pro","label":"Kimi K3.1 Pro","match":["kimi-k3-1-pro"],"modelClass":"kimi","modelTier":"apex","mood":"deliberate","paletteKey":"kimi","pricing":{"cacheCreate":2,"cacheRead":0.2,"input":2,"output":10},"provider":"kimi","sample":"kimi-k3.1-pro","shortLabel":"Kimi K3.1","spriteId":"agent.kimi.base","trim":["#f5c36a","#ff8da8","#ffeff3"]},
    {"accent":["#ffeff3","#ff8da8","#f5c36a"],"color":"#ff8da8","contextWindow":1000000,"id":"kimi.k3","label":"Kimi K3","match":["kimi-k3"],"modelClass":"kimi","modelTier":"apex","mood":"deliberate","paletteKey":"kimi","pricing":{"cacheCreate":3,"cacheRead":0.3,"input":3,"output":15},"provider":"kimi","sample":"kimi-k3","shortLabel":"Kimi K3","spriteId":"agent.kimi.base","trim":["#f5c36a","#ff8da8","#ffeff3"]},
    {"accent":["#ffeff3","#ff8da8","#f5c36a"],"color":"#ff8da8","contextWindow":262144,"id":"kimi.coding","label":"Kimi","match":["kimi-for-coding"],"modelClass":"kimi","modelTier":"balanced","mood":"balanced","paletteKey":"kimi","pricing":{"cacheCreate":0,"cacheRead":0.3,"input":3,"output":12},"provider":"kimi","sample":"kimi-code/kimi-for-coding","shortLabel":"Kimi","spriteId":"agent.kimi.base","trim":["#f5c36a","#ff8da8","#ffeff3"]},
    {"accent":["#d8fff4","#7cf4c8","#6dd7ff"],"color":"#7cf4c8","contextWindow":1000000,"id":"deepseek.flash","label":"DeepSeek V4.1 Flash","match":["deepseek-flash"],"modelClass":"flash","modelTier":"swift","mood":"quick","paletteKey":"deepseek","pricing":{"cacheCreate":0,"cacheRead":0.006,"input":0.3,"output":1.2},"provider":"deepseek","sample":"deepseek/deepseek-flash","shortLabel":"DS Flash","spriteId":"agent.deepseek.flash","spriteVariants":["agent.deepseek.flash","agent.deepseek.flash.b","agent.deepseek.flash.c"],"trim":["#7cf4c8","#45dca8","#c8fff0"]},
    {"accent":["#e5fbff","#9ee7ff","#76b8ff"],"color":"#9ee7ff","contextWindow":1000000,"id":"deepseek.v4-pro","label":"DeepSeek V4 Pro","match":["deepseek-v4-pro","v4-pro"],"modelClass":"v4-pro","modelTier":"long-context","mood":"deliberate","paletteKey":"deepseek","pricing":{"cacheCreate":0,"cacheRead":0.006,"input":0.3,"output":1.2},"provider":"deepseek","sample":"deepseek/deepseek-v4-pro","shortLabel":"DS V4 Pro","spriteId":"agent.deepseek.pro","spriteVariants":["agent.deepseek.pro","agent.deepseek.pro.b"],"trim":["#9ee7ff","#6dd7ff","#d9f7ff"]},
    {"accent":["#d8fff4","#7cf4c8","#6dd7ff"],"color":"#7cf4c8","contextWindow":1000000,"id":"deepseek.v4-flash","label":"DeepSeek V4 Flash","match":["deepseek-v4-flash","v4-flash"],"modelClass":"v4-flash","modelTier":"swift","mood":"quick","paletteKey":"deepseek","pricing":{"cacheCreate":0,"cacheRead":0.006,"input":0.3,"output":1.2},"provider":"deepseek","sample":"deepseek/deepseek-v4-flash","shortLabel":"DS Flash","spriteId":"agent.deepseek.flash","spriteVariants":["agent.deepseek.flash","agent.deepseek.flash.b","agent.deepseek.flash.c"],"trim":["#7cf4c8","#45dca8","#c8fff0"]},
    {"accent":["#d8fff4","#7cf4c8","#6dd7ff"],"color":"#7cf4c8","contextWindow":128000,"id":"deepseek.reasoner","label":"DeepSeek Reasoner","match":["deepseek-reasoner","reasoner"],"modelClass":"reasoner","modelTier":"balanced","mood":"deliberate","paletteKey":"deepseek","pricing":{"cacheCreate":0,"cacheRead":0.006,"input":0.3,"output":1.2},"provider":"deepseek","sample":"deepseek/deepseek-reasoner","shortLabel":"DS Reasoner","spriteId":"agent.deepseek.flash","spriteVariants":["agent.deepseek.flash","agent.deepseek.flash.b","agent.deepseek.flash.c"],"trim":["#7cf4c8","#45dca8","#c8fff0"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":500000,"id":"grok.4-7","label":"Grok 4.7","match":["grok-4-7"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":2,"output":6},"provider":"grok","sample":"grok-4.7","shortLabel":"Grok 4.7","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":500000,"id":"grok.4-6","label":"Grok 4.6","match":["grok-4-6"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":2,"output":6},"provider":"grok","sample":"grok-4.6","shortLabel":"Grok 4.6","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":500000,"id":"grok.4-5","label":"Grok","match":["grok-4-5"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":2,"output":6},"provider":"grok","sample":"grok-4.5","shortLabel":"Grok 4.5","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#ecfeff","#a5f3fc","#67e8f9"],"color":"#a5f3fc","contextWindow":256000,"id":"grok.composer","label":"Grok Composer","match":["composer"],"modelClass":"composer","modelTier":"swift","mood":"quick","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.05,"input":0.2,"output":0.5},"provider":"grok","sample":"grok-code-fast-1-composer","shortLabel":"Composer","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#a5f3fc","#67e8f9","#e0f2fe"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":1000000,"id":"grok.4-3","label":"Grok","match":["grok-4-3"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.2,"input":1.25,"output":2.5},"provider":"grok","sample":"grok-4.3","shortLabel":"Grok","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":2000000,"id":"grok.4-20-beta","label":"Grok 4.20","match":["grok-4-20-beta","grok-4-20-multi-agent"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.2,"input":1.25,"output":2.5},"provider":"grok","sample":"grok-4.20-beta-latest-reasoning","shortLabel":"Grok 4.20","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":1000000,"id":"grok.4-20","label":"Grok 4.20","match":["grok-4-20"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.2,"input":1.25,"output":2.5},"provider":"grok","sample":"grok-4.20-0309-reasoning","shortLabel":"Grok 4.20","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":2000000,"id":"grok.4-fast","label":"Grok 4 Fast","match":["grok-4-1-fast","grok-4-fast"],"modelClass":"base","modelTier":"swift","mood":"quick","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.05,"input":0.2,"output":0.5},"provider":"grok","sample":"grok-4-fast","shortLabel":"Grok Fast","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":256000,"id":"grok.4","label":"Grok","match":["grok-4"],"modelClass":"base","modelTier":"apex","mood":"deliberate","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.75,"input":3,"output":15},"provider":"grok","sample":"grok-4","shortLabel":"Grok","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    {"accent":["#fff1e8","#ff8c5f","#ffd6a5"],"color":"#ff8c5f","contextWindow":1000000,"id":"zai.glm-5-4","label":"GLM 5.4","match":["glm-5-4"],"modelClass":"glm","modelTier":"apex","mood":"deliberate","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.26,"input":1.4,"output":4.4},"provider":"zai","sample":"zai/glm-5.4","shortLabel":"GLM 5.4","spriteId":"agent.zai.glm","spriteVariants":["agent.zai.glm","agent.zai.glm.b"],"trim":["#ff8c5f","#ffb28c","#ffe0cf"]},
    {"accent":["#fff1e8","#ffb28c","#ff8c5f"],"color":"#ffb28c","contextWindow":1000000,"id":"zai.glm-5-3-flash","label":"GLM 5.3 Flash","match":["glm-5-3-flash"],"modelClass":"glm-flash","modelTier":"swift","mood":"quick","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.03,"input":0.15,"output":0.5},"provider":"zai","sample":"zai/glm-5.3-flash","shortLabel":"GLM Flash","spriteId":"agent.zai.flash","trim":["#ffb28c","#ff8c5f","#ffe0cf"]},
    {"accent":["#fff1e8","#ff8c5f","#ffd6a5"],"color":"#ff8c5f","contextWindow":1000000,"id":"zai.glm-5-3","label":"GLM 5.3","match":["glm-5-3"],"modelClass":"glm","modelTier":"apex","mood":"deliberate","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.26,"input":1.4,"output":4.4},"provider":"zai","sample":"zai/glm-5.3","shortLabel":"GLM","spriteId":"agent.zai.glm","spriteVariants":["agent.zai.glm","agent.zai.glm.b"],"trim":["#ff8c5f","#ffb28c","#ffe0cf"]},
    {"accent":["#fff1e8","#ff8c5f","#ffd6a5"],"color":"#ff8c5f","contextWindow":1000000,"id":"zai.glm-5-2","label":"GLM 5.2","match":["glm-5-2"],"modelClass":"glm","modelTier":"apex","mood":"deliberate","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.26,"input":1.4,"output":4.4},"provider":"zai","sample":"zai/glm-5.2","shortLabel":"GLM 5.2","spriteId":"agent.zai.glm","spriteVariants":["agent.zai.glm","agent.zai.glm.b"],"trim":["#ff8c5f","#ffb28c","#ffe0cf"]},
    {"accent":["#fff1e8","#ff8c5f","#ffd6a5"],"color":"#ff8c5f","contextWindow":200000,"id":"zai.glm-5-1","label":"GLM 5.1","match":["glm-5-1"],"modelClass":"glm","modelTier":"apex","mood":"deliberate","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.26,"input":1.4,"output":4.4},"provider":"zai","sample":"zai/glm-5.1","shortLabel":"GLM 5.1","spriteId":"agent.zai.glm","spriteVariants":["agent.zai.glm","agent.zai.glm.b"],"trim":["#ff8c5f","#ffb28c","#ffe0cf"]},
    {"accent":["#fff1e8","#ffb28c","#ff8c5f"],"color":"#ffb28c","contextWindow":200000,"id":"zai.glm-5-turbo","label":"GLM 5 Turbo","match":["glm-5-turbo","glm-5v-turbo"],"modelClass":"glm-flash","modelTier":"swift","mood":"quick","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.24,"input":1.2,"output":4},"provider":"zai","sample":"zai/glm-5-turbo","shortLabel":"GLM Turbo","spriteId":"agent.zai.flash","trim":["#ffb28c","#ff8c5f","#ffe0cf"]},
    {"accent":["#fff1e8","#ff8c5f","#ffd6a5"],"color":"#ff8c5f","contextWindow":200000,"id":"zai.glm-4-7","label":"GLM 4.7","match":["glm-4-7","glm-4-6"],"modelClass":"glm","modelTier":"balanced","mood":"balanced","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.11,"input":0.6,"output":2.2},"provider":"zai","sample":"zai/glm-4.7","shortLabel":"GLM 4.7","spriteId":"agent.zai.glm","spriteVariants":["agent.zai.glm","agent.zai.glm.b"],"trim":["#ff8c5f","#ffb28c","#ffe0cf"]},
    {"accent":["#d8fbff","#72e8ff","#f6d27a"],"color":"#72e8ff","contextWindow":1000000,"id":"gemini.orchestrator-carbon","label":"Carbon Orchestrator","match":["orchestrator-carbon"],"modelClass":"carbon","modelTier":"mythic","mood":"deliberate","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.2,"input":4,"output":20},"provider":"gemini","sample":"gemini-pro-orchestrator-carbon","shortLabel":"Orch·Carbon","spriteId":"agent.gemini.carbon","spriteVariants":["agent.gemini.carbon","agent.gemini.carbon.b"],"trim":["#72e8ff","#d4b068","#a8f5ff"]},
    {"accent":["#efe8ff","#b69cff","#e2e8f5"],"color":"#b69cff","contextWindow":1000000,"id":"gemini.orchestrator-argon","label":"Argon Orchestrator","match":["orchestrator-argon"],"modelClass":"argon","modelTier":"apex","mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.2,"input":4,"output":20},"provider":"gemini","sample":"gemini-pro-orchestrator-argon","shortLabel":"Orch·Argon","spriteId":"agent.gemini.argon","spriteVariants":["agent.gemini.argon","agent.gemini.argon.b"],"trim":["#b69cff","#c8d0e6","#d8c7ff"]},
    {"accent":["#eefbff","#4fd8ff","#b8dcff"],"color":"#4fd8ff","contextWindow":1000000,"id":"gemini.orchestrator-neon","label":"Neon Orchestrator","match":["orchestrator-neon"],"modelClass":"neon","modelTier":"apex","mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.15,"input":3,"output":15},"provider":"gemini","sample":"gemini-pro-orchestrator-neon","shortLabel":"Orch·Neon","spriteId":"agent.gemini.neon","spriteVariants":["agent.gemini.neon","agent.gemini.neon.b","agent.gemini.neon.c"],"trim":["#4fd8ff","#d8e6f5","#7ce8ff"]},
    {"accent":["#fff2cc","#f5c45e","#9ad7ff"],"color":"#f5c45e","contextWindow":1000000,"id":"gemini.flash-worker","label":"Gemini Flash Worker","match":["gemini-flash-worker","flash-worker"],"modelClass":"gemini-flash","modelTier":"swift","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.15,"input":1.5,"output":7.5},"provider":"gemini","sample":"gemini-flash-worker-agy","shortLabel":"Flash Worker","spriteId":"agent.gemini.flash","trim":["#f5c45e","#7ec8ff","#ffe19c"]},
    {"accent":["#d8fbff","#72e8ff","#f6d27a"],"color":"#72e8ff","contextWindow":1000000,"id":"gemini.4-carbon","label":"Gemini 4 Carbon","match":["gemini-4-carbon","4-carbon"],"modelClass":"carbon","modelTier":"mythic","mood":"deliberate","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.2,"input":4,"output":20},"provider":"gemini","sample":"gemini-4-carbon","shortLabel":"Carbon","spriteId":"agent.gemini.carbon","spriteVariants":["agent.gemini.carbon","agent.gemini.carbon.b"],"trim":["#72e8ff","#d4b068","#a8f5ff"]},
    {"accent":["#efe8ff","#b69cff","#e2e8f5"],"color":"#b69cff","contextWindow":1000000,"id":"gemini.4-argon","label":"Gemini 4 Argon","match":["gemini-4-argon","4-argon"],"modelClass":"argon","modelTier":"apex","mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.2,"input":4,"output":20},"provider":"gemini","sample":"gemini-4-argon","shortLabel":"Argon","spriteId":"agent.gemini.argon","spriteVariants":["agent.gemini.argon","agent.gemini.argon.b"],"trim":["#b69cff","#c8d0e6","#d8c7ff"]},
    {"accent":["#eefbff","#4fd8ff","#b8dcff"],"color":"#4fd8ff","contextWindow":1000000,"id":"gemini.4-neon","label":"Gemini 4 Neon","match":["gemini-4-neon","4-neon"],"modelClass":"neon","modelTier":"apex","mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.15,"input":3,"output":15},"provider":"gemini","sample":"gemini-4-neon","shortLabel":"Neon","spriteId":"agent.gemini.neon","spriteVariants":["agent.gemini.neon","agent.gemini.neon.b","agent.gemini.neon.c"],"trim":["#4fd8ff","#d8e6f5","#7ce8ff"]},
    {"accent":["#fff6df","#ffd98a","#bfefff"],"color":"#ffd98a","contextWindow":1000000,"id":"gemini.helium","label":"Gemini Helium","match":["gemini-helium","gemini-4-helium","4-helium"],"modelClass":"helium","modelTier":"swift","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.075,"input":1.5,"output":7.5},"provider":"gemini","sample":"gemini-helium","shortLabel":"Helium","spriteId":"agent.gemini.helium","trim":["#ffd98a","#a6e6ff","#ffe9b8"]},
    {"accent":["#ebf7ff","#8cd4ff","#a9ddff"],"color":"#8cd4ff","contextWindow":1000000,"id":"gemini.4-hydrogen","label":"Gemini 4 Hydrogen","match":["gemini-4-hydrogen","4-hydrogen"],"modelClass":"hydrogen","modelTier":"swift","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.075,"input":1.5,"output":7.5},"provider":"gemini","sample":"gemini-4-hydrogen","shortLabel":"Hydrogen","spriteId":"agent.gemini.hydrogen","spriteVariants":["agent.gemini.hydrogen","agent.gemini.hydrogen.b"],"trim":["#8cd4ff","#cfeaff","#5eb8f0"]},
    {"accent":["#fff2cc","#f5c45e","#9ad7ff"],"color":"#f5c45e","contextWindow":1000000,"id":"gemini.3-8-flash","label":"Gemini 3.8 Flash","match":["gemini-3-8-flash","gemini-3-7-flash","gemini-3-6-flash"],"modelClass":"gemini-flash","modelTier":"light","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.15,"input":1.5,"output":7.5},"provider":"gemini","sample":"gemini-3.8-flash","shortLabel":"3.8 Flash","spriteId":"agent.gemini.flash","trim":["#f5c45e","#7ec8ff","#ffe19c"]},
    {"accent":["#fff2cc","#f5c45e","#9ad7ff"],"color":"#f5c45e","contextWindow":1000000,"id":"gemini.3-5-flash","label":"Gemini 3.5 Flash","match":["gemini-3-5-flash"],"modelClass":"gemini-flash","modelTier":"swift","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.15,"input":1.5,"output":9},"provider":"gemini","sample":"gemini-3.5-flash","shortLabel":"3.5 Flash","spriteId":"agent.gemini.flash","trim":["#f5c45e","#7ec8ff","#ffe19c"]},
    {"accent":["#e3f3ff","#9ad7ff","#c8bdff"],"color":"#9ad7ff","contextWindow":1000000,"id":"gemini.3-1-pro","label":"Gemini 3.1 Pro","match":["gemini-3-1-pro"],"modelClass":"standard","modelTier":"balanced","mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.2,"input":2,"output":12},"provider":"gemini","sample":"gemini-3.1-pro","shortLabel":"3.1 Pro","spriteId":"agent.gemini.base","trim":["#9ad7ff","#b8a8ff","#d4edff"]},
    {"accent":["#fff2cc","#f5c45e","#9ad7ff"],"color":"#f5c45e","contextWindow":1000000,"id":"gemini.3-1-flash-lite","label":"Gemini 3.1 Flash Lite","match":["gemini-3-1-flash-lite"],"modelClass":"gemini-flash","modelTier":"light","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.025,"input":0.25,"output":1.5},"provider":"gemini","sample":"gemini-3.1-flash-lite","shortLabel":"3.1 Lite","spriteId":"agent.gemini.flash","trim":["#f5c45e","#7ec8ff","#ffe19c"]},
    {"accent":["#e3f3ff","#9ad7ff","#c8bdff"],"color":"#9ad7ff","contextWindow":1000000,"id":"gemini.3-pro","label":"Gemini 3 Pro","match":["gemini-3-pro"],"modelClass":"standard","modelTier":"balanced","mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.2,"input":2,"output":12},"provider":"gemini","sample":"gemini-3-pro","shortLabel":"3 Pro","spriteId":"agent.gemini.base","trim":["#9ad7ff","#b8a8ff","#d4edff"]},
    {"accent":["#fff2cc","#f5c45e","#9ad7ff"],"color":"#f5c45e","contextWindow":1000000,"id":"gemini.3-flash","label":"Gemini 3 Flash","match":["gemini-3-flash"],"modelClass":"gemini-flash","modelTier":"swift","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.05,"input":0.5,"output":3},"provider":"gemini","sample":"gemini-3-flash","shortLabel":"3 Flash","spriteId":"agent.gemini.flash","trim":["#f5c45e","#7ec8ff","#ffe19c"]},
    {"accent":["#e3f3ff","#9ad7ff","#c8bdff"],"color":"#9ad7ff","contextWindow":1000000,"id":"gemini.2-5-pro","label":"Gemini 2.5 Pro","match":["gemini-2-5-pro"],"modelClass":"standard","modelTier":null,"mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0,"cacheRead":0.125,"input":1.25,"output":10},"provider":"gemini","sample":"gemini-2.5-pro","shortLabel":"2.5 Pro","spriteId":"agent.gemini.base","trim":["#9ad7ff","#b8a8ff","#d4edff"]},
    {"accent":["#fff2cc","#f5c45e","#9ad7ff"],"color":"#f5c45e","contextWindow":1000000,"id":"gemini.2-5-flash","label":"Gemini 2.5 Flash","match":["gemini-2-5-flash"],"modelClass":"gemini-flash","modelTier":"swift","mood":"quick","paletteKey":"gemini","pricing":{"cacheCreate":0,"cacheRead":0.03,"input":0.3,"output":2.5},"provider":"gemini","sample":"gemini-2.5-flash","shortLabel":"2.5 Flash","spriteId":"agent.gemini.flash","trim":["#f5c45e","#7ec8ff","#ffe19c"]}
];
const MODEL_DEFAULTS = {
    "claude": {"accent":["#ffe39a","#dfe8ff","#f7bf6d"],"color":"#f2d36b","contextWindow":200000,"label":"Claude Sonnet","modelClass":"sonnet","modelTier":"balanced","mood":"balanced","paletteKey":"claude","pricing":{"cacheCreate":3.75,"cacheRead":0.3,"input":3,"output":15},"pricingKey":"claude","shortLabel":"Claude","spriteId":"agent.claude.sonnet","trim":["#f2d36b","#b7ccff","#e9b85f"]},
    "codex": {"accent":["#bff7ee","#6ee7d8","#5ad6ff"],"color":"#7be3d7","contextWindow":258400,"label":"Codex","modelClass":"codex","modelTier":null,"mood":"balanced","paletteKey":"codex","pricing":{"cacheCreate":0,"cacheRead":0.125,"input":1.25,"output":10},"pricingKey":"openai","shortLabel":"Codex","spriteId":"agent.codex.default","spriteVariants":["agent.codex.default","agent.codex.default.b"],"trim":["#7be3d7","#55c7f0","#8ee88e"]},
    "deepseek": {"accent":["#d8fff4","#7cf4c8","#6dd7ff"],"color":"#7cf4c8","contextWindow":1000000,"label":"DeepSeek","modelClass":"deepseek","modelTier":null,"mood":"balanced","paletteKey":"deepseek","pricing":{"cacheCreate":0,"cacheRead":0.006,"input":0.3,"output":1.2},"pricingKey":"deepseek","shortLabel":"DeepSeek","spriteId":"agent.deepseek.flash","spriteVariants":["agent.deepseek.flash","agent.deepseek.flash.b","agent.deepseek.flash.c"],"trim":["#7cf4c8","#45dca8","#c8fff0"]},
    "gemini": {"accent":["#e3f3ff","#9ad7ff","#c8bdff"],"color":"#9ad7ff","contextWindow":1000000,"label":"Gemini","modelClass":"standard","modelTier":null,"mood":"balanced","paletteKey":"gemini","pricing":{"cacheCreate":0.5,"cacheRead":0.05,"input":0.5,"output":3},"pricingKey":"gemini","shortLabel":"Gemini","spriteId":"agent.gemini.base","trim":["#9ad7ff","#b8a8ff","#d4edff"]},
    "grok": {"accent":["#f0fdff","#7df9ff","#38bdf8"],"color":"#7df9ff","contextWindow":500000,"label":"Grok","modelClass":"base","modelTier":"apex","mood":"balanced","paletteKey":"grok","pricing":{"cacheCreate":0,"cacheRead":0.5,"input":2,"output":6},"pricingKey":"grok","shortLabel":"Grok","spriteId":"agent.grok.base","spriteVariants":["agent.grok.base","agent.grok.base.b"],"trim":["#7df9ff","#e8f7ff","#22d3ee"]},
    "kimi": {"accent":["#ffeff3","#ff8da8","#f5c36a"],"color":"#ff8da8","contextWindow":262144,"label":"Kimi","modelClass":"kimi","modelTier":"balanced","mood":"balanced","paletteKey":"kimi","pricing":{"cacheCreate":0,"cacheRead":0.3,"input":3,"output":12},"pricingKey":"kimi","shortLabel":"Kimi","spriteId":"agent.kimi.base","trim":["#f5c36a","#ff8da8","#ffeff3"]},
    "zai": {"accent":["#fff1e8","#ff8c5f","#ffd6a5"],"color":"#ff8c5f","contextWindow":1000000,"label":"GLM","modelClass":"glm","modelTier":"balanced","mood":"balanced","paletteKey":"zai","pricing":{"cacheCreate":0,"cacheRead":0.26,"input":1.4,"output":4.4},"pricingKey":"zai","shortLabel":"GLM","spriteId":"agent.zai.glm","spriteVariants":["agent.zai.glm","agent.zai.glm.b"],"trim":["#ff8c5f","#ffb28c","#ffe0cf"]}
};

function normalizeModel(model) {
    return String(model || '')
        .toLowerCase()
        .replace(/[._]/g, '-')
        .replace(/\s+/g, '-');
}

function pricingModelCandidates(model) {
    const normalized = normalizeModel(model);
    return normalized ? [normalized] : [];
}

function registryProvider(provider) {
    const normalized = String(provider || '').toLowerCase();
    return normalized === 'openai' ? 'codex' : normalized;
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Guard version/decimal boundaries for all aliases with leading or trailing digits
// so longer versions like `glm-5.10` or `gpt-5.45` never match `glm-5-1` / `gpt-5-4`.
const versionedAliasPatterns = new Map(MODEL_REGISTRY.flatMap(row => row.match)
    .filter(alias => /^\d|\d$/.test(alias))
    .map(alias => [alias, new RegExp(
        `${/^\d/.test(alias) ? '(?<![a-z0-9])' : ''}${escapeRegExp(alias)}${/\d$/.test(alias) ? '(?![a-z0-9])' : ''}`,
    )]));

function matchingRow(model, provider) {
    const candidate = normalizeModel(model);
    const providerKey = registryProvider(provider);
    for (const row of MODEL_REGISTRY) {
        if (providerKey && row.provider !== providerKey) continue;
        const match = row.match.find(alias => versionedAliasPatterns.get(alias)?.test(candidate) ?? candidate.includes(alias));
        if (match) return { row, match };
    }
    return null;
}

function findModelRow(model, provider = '') {
    const providerKey = registryProvider(provider);
    const matched = matchingRow(model, providerKey);
    if (matched) return { row: matched.row, isDefault: false, match: matched.match };
    const row = providerKey ? MODEL_DEFAULTS[providerKey] || null : null;
    const pricingKey = row?.pricingKey || providerKey || 'unknown';
    return { row, isDefault: true, match: `default:${pricingKey}` };
}

function versionAfter(text, alias) {
    const pattern = versionedAliasPatterns.get(alias);
    const matchIndex = pattern ? text.search(pattern) : text.indexOf(alias);
    if (matchIndex < 0) return [];
    // A release date (-MM-DD) and a context tag (-1m) are not versions.
    const suffix = text.slice(matchIndex + alias.length).replace(/-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?=-|$)/, '');
    const [tail = ''] = suffix.match(/^(?:-\d{1,3}(?![a-z0-9]))+/) || [];
    return tail.split('-').filter(Boolean).map(Number);
}

// `opus-5` also matches a later `opus-5-7` that has no row of its own. The
// match gives it a body, but its price is only the older version's.
function isNewerThanRow(model, row, alias) {
    const seen = versionAfter(normalizeModel(model), alias);
    const known = versionAfter(normalizeModel(row.sample), alias);
    return isLaterVersion(seen, known);
}

function versionTokens(text) {
    const [run = ''] = text.match(/(?<![a-z0-9])\d{1,3}(?:-\d{1,3}(?![a-z0-9]))*(?![a-z0-9])/) || [];
    return run.split('-').filter(Boolean).map(Number);
}

function isLaterVersion(seen, known) {
    for (let i = 0; i < seen.length; i++) {
        if (seen[i] !== known[i]) return seen[i] > (known[i] ?? -1);
    }
    return false;
}

// A family is an alias without its version numbers: `opus`, `gpt-sol`, `glm-flash`.
// `claude-5` is a catch-all, not a family.
const versionedRows = MODEL_REGISTRY.map(row => ({
    row,
    words: row.match[0].split('-').filter(word => !/^\d+$/.test(word)),
    version: versionTokens(row.match[0]),
})).filter(entry => entry.version.length && entry.words.join('-') !== 'claude');

// The newest versioned row of the model's family (the registry lists a family
// newest first), most specific family first.
function newestInFamily(model, providerKey) {
    const words = new Set(normalizeModel(model).split(/[^a-z0-9]+/));
    let best = null;
    for (const entry of versionedRows) {
        if (entry.row.provider !== providerKey || !entry.words.every(word => words.has(word))) continue;
        if (!best || entry.words.length > best.words.length) best = entry;
    }
    return best;
}

export function inferModelProvider(model, provider = '') {
    const normalizedModel = normalizeModel(model);
    if (normalizedModel.includes('kimi')) return 'kimi';
    if (normalizedModel.includes('deepseek')) return 'deepseek';
    if (normalizedModel.includes('glm')) return 'zai';
    if (normalizedModel.includes('grok')) return 'grok';
    if (normalizedModel.includes('gemini')) return 'gemini';
    if (normalizedModel.includes('codex') || normalizedModel.includes('gpt')) return 'codex';
    if (normalizedModel.includes('claude')) return 'claude';
    const normalizedProvider = registryProvider(provider);
    if (normalizedProvider.includes('deepseek')) return 'deepseek';
    if (normalizedProvider.includes('zai') || normalizedProvider.includes('zhipu') || normalizedProvider.includes('glm')) return 'zai';
    if (normalizedProvider.includes('gemini') || normalizedProvider.includes('antigravity') || normalizedProvider === 'agy') return 'gemini';
    if (normalizedProvider.includes('codex')) return 'codex';
    if (normalizedProvider.includes('claude')) return 'claude';
    if (normalizedProvider.includes('kimi')) return 'kimi';
    if (normalizedProvider.includes('grok')) return 'grok';
    return normalizedProvider && MODEL_DEFAULTS[normalizedProvider] ? normalizedProvider : null;
}

function siblingForVersion(model, provider, selected, newerThanRow) {
    if (!newerThanRow && !selected.isDefault) return null;
    const sibling = newestInFamily(model, provider);
    if (sibling && (newerThanRow || isLaterVersion(versionTokens(normalizeModel(model)), sibling.version))) {
        return sibling.row;
    }
    return null;
}

function ratesForModel(model, provider = '') {
    const providerKey = registryProvider(provider);
    const inferredProvider = inferModelProvider(model, providerKey);
    const pricingKey = inferredProvider || 'claude';
    let selected = inferredProvider ? findModelRow(model, inferredProvider) : findModelRow(model);
    if (selected.isDefault && inferredProvider) {
        const agnostic = findModelRow(model);
        if (!agnostic.isDefault) selected = agnostic;
    }
    if (selected.isDefault && !selected.row) {
        selected = findModelRow(model, pricingKey);
    }
    const effectiveProvider = selected.row?.provider || pricingKey;
    const newerThanRow = !selected.isDefault && isNewerThanRow(model, selected.row, selected.match);
    // A model without a row of its own is priced like its newest known sibling.
    const sibling = siblingForVersion(model, effectiveProvider, selected, newerThanRow);
    if (sibling) {
        const match = sibling.match[0];
        return { rate: { match, ...sibling.pricing }, match, isDefault: selected.isDefault, isGuess: true };
    }
    if (selected.isDefault && !inferredProvider && (providerKey === 'omp' || providerKey === 'opencode')) {
        return { rate: null, match: selected.match, isDefault: true };
    }
    return {
        rate: selected.row?.pricing && !selected.isDefault
            ? { match: selected.match, ...selected.row.pricing }
            : selected.row?.pricing || null,
        match: selected.match,
        isDefault: selected.isDefault,
        ...(newerThanRow ? { isGuess: true } : {}),
    };
}

function contextWindowForModel(model, provider = '') {
    const direct = findModelRow(model, provider);
    const selected = direct.isDefault ? findModelRow(model) : direct;
    const key = selected.row?.provider || inferModelProvider(model, provider);
    const newerThanRow = !selected.isDefault && isNewerThanRow(model, selected.row, selected.match);
    const sibling = siblingForVersion(model, key, selected, newerThanRow);
    return (sibling || selected.row || MODEL_DEFAULTS[key] || direct.row)?.contextWindow ?? null;
}

export { MODEL_REVISION, MODEL_REGISTRY, MODEL_DEFAULTS, normalizeModel, pricingModelCandidates, findModelRow, contextWindowForModel, ratesForModel };
