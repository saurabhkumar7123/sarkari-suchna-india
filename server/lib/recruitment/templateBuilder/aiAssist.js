"use strict";

/**
 * AI assistance boundary for the Template Builder.
 *
 * The Template Builder is provider-independent: classification, extraction, grounding,
 * validation, preview and review all run deterministically. AI may only ADD candidate
 * values, through the existing document-intelligence provider (aiProvider.js: local
 * OpenAI-compatible endpoint, paid vendors hard-locked), and every AI value is grounded
 * against the PDF server-side exactly like a deterministic one.
 *
 * AI is used ONLY when both are true:
 *   TEMPLATE_BUILDER_AI_ASSIST=true             explicit opt-in for this feature
 *   resolveAiProvider() returns a local provider  (LOCAL_AI_PROVIDER / LOCAL_AI_MODEL configured)
 * Otherwise a provider stub is passed that never makes a request, and the UI shows why.
 *
 * Interface a future approved provider must implement (same as aiProvider.js):
 *   {
 *     id: string, kind: "local", paid: false, model: string, maxInputChars: number,
 *     status(): { available: boolean, reason: string|null },
 *     structuredJson({ name, schema, system, user, timeoutMs }):
 *       Promise<{ ok: boolean, data: object|null, model: string|null, usage: object|null, error?: string }>
 *   }
 * Output is normalised to the JSON schema (normalizeToSchema) and then grounded
 * (grounding.groundFacts); PDF text is passed as data inside the user message and can
 * never change the system instructions, source permissions or validation.
 */

const { resolveAiProvider, PAID_AI_HARD_LOCKED } = require("../documentIntelligence/aiProvider");

function optedIn(env) {
  return (
    String(env.TEMPLATE_BUILDER_AI_ASSIST || "")
      .trim()
      .toLowerCase() === "true"
  );
}

function disabledProvider(reason) {
  return Object.freeze({
    id: "none",
    kind: "none",
    paid: false,
    model: null,
    baseUrl: null,
    status: () => ({ available: false, reason }),
    async probe() {
      return { available: false, reason };
    },
    async structuredJson() {
      return {
        ok: false,
        skipped: "local_ai_unavailable",
        reason,
        data: null,
        model: null,
        usage: null
      };
    }
  });
}

/**
 * @param {{ env?: object, resolve?: Function }} [options]
 * @returns {{ provider: object, status: { available: boolean, reason: string|null, optedIn: boolean, providerId: string, paidLocked: boolean, mode: string } }}
 */
function templateBuilderAi(options = {}) {
  const env = options.env || process.env;
  const resolve = options.resolve || resolveAiProvider;
  const paidLocked = PAID_AI_HARD_LOCKED === true;
  if (!optedIn(env)) {
    const reason = "template_builder_ai_not_enabled";
    return {
      provider: disabledProvider(reason),
      status: {
        available: false,
        reason,
        optedIn: false,
        providerId: "none",
        paidLocked,
        mode: "deterministic_only"
      }
    };
  }
  const provider = resolve({ env });
  const st =
    provider && typeof provider.status === "function"
      ? provider.status()
      : { available: false, reason: "no_provider" };
  if (!provider || provider.kind !== "local" || provider.paid || !st.available) {
    const reason = st.reason || "no_local_provider_configured";
    return {
      provider: disabledProvider(reason),
      status: {
        available: false,
        reason,
        optedIn: true,
        providerId: (provider && provider.id) || "none",
        paidLocked,
        mode: "deterministic_only"
      }
    };
  }
  return {
    provider,
    status: {
      available: true,
      reason: null,
      optedIn: true,
      providerId: provider.id,
      model: provider.model,
      paidLocked,
      mode: "deterministic_plus_local_ai"
    }
  };
}

module.exports = {
  templateBuilderAi,
  disabledProvider
};
