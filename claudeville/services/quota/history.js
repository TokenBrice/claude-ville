const fs = require('fs');
const path = require('path');

const STATS_TTL = 30_000;         // 30 seconds
const HISTORY_TAIL_CHUNK_BYTES = 64 * 1024;
const HISTORY_MAX_LINE_BYTES = 4 * 1024 * 1024;

function aggregateHistoryFile(filePath, todayStart, weekStart) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    let todayMessages = 0;
    let weekMessages = 0;
    const todaySessions = new Set();
    const weekSessions = new Set();
    let position = stat.size;
    let carry = Buffer.alloc(0);
    let skippingOversizedLine = false;
    let reachedBoundary = false;

    const consumeLine = (line) => {
      if (line.length === 0 || line.length > HISTORY_MAX_LINE_BYTES) return true;
      try {
        const entry = JSON.parse(line.toString('utf8'));
        const rawTimestamp = entry.timestamp;
        const timestamp = Number.isFinite(Number(rawTimestamp))
          ? Number(rawTimestamp)
          : Date.parse(rawTimestamp);
        if (!Number.isFinite(timestamp)) return true;
        if (timestamp < weekStart) {
          reachedBoundary = true;
          return false;
        }
        weekMessages++;
        if (entry.sessionId) weekSessions.add(entry.sessionId);
        if (timestamp >= todayStart) {
          todayMessages++;
          if (entry.sessionId) todaySessions.add(entry.sessionId);
        }
      } catch { /* ignore malformed lines */ }
      return true;
    };

    while (position > 0 && !reachedBoundary) {
      const bytesToRead = Math.min(HISTORY_TAIL_CHUNK_BYTES, position);
      position -= bytesToRead;
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, position);
      if (bytesRead <= 0) break;

      let combined = buffer.subarray(0, bytesRead);
      if (skippingOversizedLine) {
        const boundary = combined.lastIndexOf(0x0a);
        if (boundary === -1) continue;
        combined = combined.subarray(0, boundary);
        skippingOversizedLine = false;
      } else if (carry.length > 0) {
        combined = Buffer.concat([combined, carry], combined.length + carry.length);
      }

      let lineEnd = combined.length;
      for (let index = combined.length - 1; index >= 0; index--) {
        if (combined[index] !== 0x0a) continue;
        if (!consumeLine(combined.subarray(index + 1, lineEnd))) break;
        lineEnd = index;
      }
      if (reachedBoundary) break;

      const fragment = combined.subarray(0, lineEnd);
      if (fragment.length > HISTORY_MAX_LINE_BYTES) {
        carry = Buffer.alloc(0);
        skippingOversizedLine = true;
      } else {
        carry = Buffer.from(fragment);
      }
    }

    if (!reachedBoundary && position === 0 && !skippingOversizedLine && carry.length > 0) {
      consumeLine(carry);
    }

    return {
      today: { messages: todayMessages, sessions: todaySessions.size },
      thisWeek: { messages: weekMessages, sessions: weekSessions.size },
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Calculate today/this-week message and session counts directly from history.jsonl
 * Read the file from the end and stop outside the date range (performance optimization)
 */
function readHistoryLive(filePath, now) {
  const empty = {
    today: { messages: 0, sessions: 0 },
    thisWeek: { messages: 0, sessions: 0 },
  };

  try {
    const nowDate = new Date(now);
    const today = new Date(nowDate);
    today.setHours(0, 0, 0, 0);
    const todayStart = today.getTime();

    // This Monday at 00:00
    const dayOfWeek = nowDate.getDay();
    const mondayOffset = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const monday = new Date(nowDate);
    monday.setDate(monday.getDate() - mondayOffset);
    monday.setHours(0, 0, 0, 0);
    const weekStart = monday.getTime();

    return aggregateHistoryFile(filePath, todayStart, weekStart);
  } catch {
    return empty;
  }
}

function createHistory(claudeHomeDir) {
  let stats = null;

  function readStats(now) {
    const filePath = path.join(claudeHomeDir(), 'history.jsonl');
    if (stats?.filePath === filePath && now - stats.ts < STATS_TTL) {
      return stats.data;
    }

    const result = readHistoryLive(filePath, now);
    stats = { filePath, data: result, ts: now };
    return result;
  }

  return {
    readStats,
    reset() { stats = null; },
  };
}

module.exports = { createHistory };
