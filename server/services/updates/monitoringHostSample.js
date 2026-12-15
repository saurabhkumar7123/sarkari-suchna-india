"use strict";

/**
 * Host readings taken while a scheduled check is already running.
 * Linux /proc only. Other platforms return null so they are not shown as production CPU or RAM.
 */

const fs = require("fs");

function readCpuJiffies() {
  if (process.platform !== "linux") return null;
  try {
    const first = fs.readFileSync("/proc/stat", "utf8").split("\n")[0];
    return cpuJiffiesFromLine(first);
  } catch {
    return null;
  }
}

function cpuJiffiesFromLine(line) {
  const parts = String(line || "")
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number);
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const idle = parts[3] + (parts[4] || 0);
  const total = parts.reduce((sum, n) => sum + n, 0);
  if (!(total > 0)) return null;
  return { idle, total };
}

function cpuPercentBetween(before, after) {
  if (!before || !after) return null;
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (!(total > 0) || idle < 0 || idle > total) return null;
  const pct = (1 - idle / total) * 100;
  if (!Number.isFinite(pct)) return null;
  return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
}

function memoryFromProc(text) {
  const kb = (name) => {
    const match = String(text || "").match(new RegExp("^" + name + ":\\s+(\\d+)", "m"));
    return match ? Number(match[1]) : null;
  };
  const available = kb("MemAvailable");
  const swapTotal = kb("SwapTotal");
  const swapFree = kb("SwapFree");
  return {
    availableRamMb: Number.isFinite(available) ? Math.round(available / 1024) : null,
    swapUsedMb:
      Number.isFinite(swapTotal) && Number.isFinite(swapFree)
        ? Math.round(Math.max(0, swapTotal - swapFree) / 1024)
        : null
  };
}

function readMemorySample() {
  if (process.platform !== "linux") return { availableRamMb: null, swapUsedMb: null };
  try {
    return memoryFromProc(fs.readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return { availableRamMb: null, swapUsedMb: null };
  }
}

module.exports = {
  readCpuJiffies,
  cpuJiffiesFromLine,
  cpuPercentBetween,
  memoryFromProc,
  readMemorySample
};
