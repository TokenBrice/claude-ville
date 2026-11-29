const PORTRAIT_MOODS = new Set(['working', 'reviewing', 'blocked', 'paused', 'done']);

function normalizePortraitMood(value) {
  return PORTRAIT_MOODS.has(value) ? value : null;
}

module.exports = { normalizePortraitMood };
