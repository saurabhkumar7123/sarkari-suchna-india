"use strict";

/**
 * Server-side provenance for automation work (monitoring, production runtime, workers).
 *
 * Two trusted signals, neither of which a request can produce:
 *  - an async scope entered by automation entry points (`runAsAutomation`); everything those entry
 *    points call, directly or through other services, sees `isAutomationScope() === true`;
 *  - a Symbol marker on audit contexts built by automation code (`markAutomation`). JSON bodies,
 *    query strings and headers cannot carry a Symbol key.
 *
 * Actor names and plain `automation: true` properties are not provenance. Callers may still treat
 * them as automation (that only refuses more), never as proof that a context is human.
 */

const { AsyncLocalStorage } = require("async_hooks");

const storage = new AsyncLocalStorage();
const AUTOMATION_MARK = Symbol("ssi.automationProvenance");

/**
 * Run `fn` as automation. Nested calls keep the outermost workflow name.
 * @template T
 * @param {string} workflow
 * @param {() => T} fn
 * @returns {T}
 */
function runAsAutomation(workflow, fn) {
  const current = storage.getStore();
  if (current && current.automation === true) return fn();
  return storage.run(Object.freeze({ automation: true, workflow: String(workflow || "automation") }), fn);
}

/** Wrap an async/sync function so every call runs inside the automation scope. */
function automationEntry(workflow, fn) {
  if (typeof fn !== "function") return fn;
  const wrapped = function automationScoped(...args) {
    return runAsAutomation(workflow, () => fn.apply(this, args));
  };
  Object.defineProperty(wrapped, "name", { value: fn.name || "automationScoped" });
  return wrapped;
}

function isAutomationScope() {
  const store = storage.getStore();
  return Boolean(store && store.automation === true);
}

function automationScopeWorkflow() {
  const store = storage.getStore();
  return store && store.automation === true ? store.workflow : null;
}

/** Mark an audit context object as built by automation code. Returns the same object. */
function markAutomation(ctx) {
  if (ctx && typeof ctx === "object") ctx[AUTOMATION_MARK] = true;
  return ctx;
}

function hasAutomationMark(ctx) {
  return Boolean(ctx && typeof ctx === "object" && ctx[AUTOMATION_MARK] === true);
}

module.exports = {
  AUTOMATION_MARK,
  runAsAutomation,
  automationEntry,
  isAutomationScope,
  automationScopeWorkflow,
  markAutomation,
  hasAutomationMark
};
