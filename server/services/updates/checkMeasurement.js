"use strict";

/**
 * Passive timings for one in-flight site check.
 * Stored off the result object so check decisions and return fields stay the same.
 * No-ops when a check is not running inside runMeasured().
 */

const { AsyncLocalStorage } = require("async_hooks");

const storage = new AsyncLocalStorage();
const readings = new WeakMap();

function bag() {
  return storage.getStore() || null;
}

function addHttp(ms) {
  const current = bag();
  if (!current || !Number.isFinite(ms) || ms < 0) return;
  current.httpMs += ms;
  current.httpCalls += 1;
}

function addParse(ms) {
  const current = bag();
  if (!current || !Number.isFinite(ms) || ms < 0) return;
  current.parseMs += ms;
  current.parseCalls += 1;
}

function snapshot() {
  const current = bag();
  if (!current) return { httpMs: null, parseMs: null };
  return {
    httpMs: current.httpCalls > 0 ? current.httpMs : null,
    parseMs: current.parseCalls > 0 ? current.parseMs : null
  };
}

function remember(result, measurement) {
  if (!result || typeof result !== "object" || !measurement) return;
  readings.set(result, {
    httpMs: Number.isFinite(measurement.httpMs) ? measurement.httpMs : null,
    parseMs: Number.isFinite(measurement.parseMs) ? measurement.parseMs : null
  });
}

function readMeasurement(result) {
  if (!result || typeof result !== "object") return null;
  return readings.get(result) || null;
}

function runMeasured(fn) {
  return storage.run({ httpMs: 0, httpCalls: 0, parseMs: 0, parseCalls: 0 }, fn);
}

async function timeHttp(fn) {
  const started = Date.now();
  try {
    return await fn();
  } finally {
    addHttp(Date.now() - started);
  }
}

async function timeParse(fn) {
  const started = Date.now();
  try {
    return await fn();
  } finally {
    addParse(Date.now() - started);
  }
}

module.exports = {
  runMeasured,
  timeHttp,
  timeParse,
  addHttp,
  addParse,
  snapshot,
  remember,
  readMeasurement
};
