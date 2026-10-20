"use strict";

/**
 * Source identity validation + template selection.
 *
 *   1. document type → document family (lifecycle template key)
 *   2. source identity: a URL typed by an admin is NOT trusted; a source is "authorized"
 *      only when its host matches a configured monitored_sites row
 *   3. active source profile for (family, authorized host) → else active universal
 *      template for the family → else the built-in universal template
 *   4. more than one active candidate at a level, or no template at all → configuration error
 */

const {
  extractHostname,
  isApprovedOfficialMonitoringUrl,
  isKnownMirrorHost,
  hostMatches
} = require("../../contentIntelligence/sourceIntelligence/officialDomains");
const { familyForDocumentType } = require("./fieldRegistry");
const { SCOPES, systemTemplateFor } = require("./templateDefinition");

function httpHost(url) {
  if (!url) return null;
  try {
    const u = new URL(String(url).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

/**
 * @param {{ sourceUrl?: string|null, monitoredSites?: Array<{ id: number, name?: string, url?: string }> }} input
 * @returns {{ host: string|null, authorized: boolean, officialDomain: boolean, mirror: boolean, monitoredSiteId: number|null, siteName: string|null, reason: string|null }}
 */
function resolveSourceIdentity(input = {}) {
  const host = httpHost(input.sourceUrl);
  if (!host) {
    return {
      host: null,
      authorized: false,
      officialDomain: false,
      mirror: false,
      monitoredSiteId: null,
      siteName: null,
      reason: input.sourceUrl ? "source_url_invalid" : "source_url_missing"
    };
  }
  const mirror = isKnownMirrorHost(host) === true;
  const officialDomain = !mirror && isApprovedOfficialMonitoringUrl(`https://${host}/`) === true;
  const site = (input.monitoredSites || []).find((s) => {
    const siteHost = extractHostname(s && s.url);
    return siteHost && (hostMatches(host, siteHost) || hostMatches(siteHost, host));
  });
  if (mirror)
    return {
      host,
      authorized: false,
      officialDomain: false,
      mirror: true,
      monitoredSiteId: null,
      siteName: null,
      reason: "known_mirror_host"
    };
  if (!site) {
    return {
      host,
      authorized: false,
      officialDomain,
      mirror: false,
      monitoredSiteId: null,
      siteName: null,
      reason: "not_a_configured_official_source"
    };
  }
  return {
    host,
    authorized: true,
    officialDomain,
    mirror: false,
    monitoredSiteId: Number(site.id),
    siteName: site.name || null,
    reason: null
  };
}

function sameHost(a, b) {
  const x = String(a || "")
    .toLowerCase()
    .replace(/^www\./, "");
  const y = String(b || "")
    .toLowerCase()
    .replace(/^www\./, "");
  return Boolean(x) && x === y;
}

/**
 * @param {{
 *   documentType: string,
 *   source: ReturnType<typeof resolveSourceIdentity>,
 *   activeTemplates: Array<{ id, ref, scope, documentFamily, sourceHost, status, version }>
 * }} input
 * @returns {{ ok: boolean, family: string|null, template: object|null, level: string|null, reason: string, configurationError: string|null, considered: object[] }}
 */
function selectTemplate(input = {}) {
  const family = familyForDocumentType(input.documentType);
  const considered = [];
  if (!family) {
    return {
      ok: false,
      family: null,
      template: null,
      level: null,
      reason: "no_template_family",
      configurationError: `No template applies to document type "${input.documentType || "UNKNOWN"}". Choose the document type manually or review the PDF.`,
      considered
    };
  }
  const active = (input.activeTemplates || []).filter(
    (t) => t && t.status === "active" && t.documentFamily === family && t.version
  );
  const source = input.source || {};
  const profiles = active.filter(
    (t) => t.scope === SCOPES.SOURCE_PROFILE && sameHost(t.sourceHost, source.host)
  );
  considered.push(...profiles.map((t) => ({ ref: t.ref, level: "source_profile" })));
  if (profiles.length && source.authorized) {
    if (profiles.length > 1) {
      return {
        ok: false,
        family,
        template: null,
        level: "source_profile",
        reason: "ambiguous_active_profiles",
        configurationError: `More than one active source profile for ${family} on ${source.host}. Disable all but one.`,
        considered
      };
    }
    return {
      ok: true,
      family,
      template: profiles[0],
      level: "source_profile",
      reason: "active_source_profile",
      configurationError: null,
      considered
    };
  }
  const universal = active.filter((t) => t.scope === SCOPES.UNIVERSAL);
  considered.push(...universal.map((t) => ({ ref: t.ref, level: "universal" })));
  if (universal.length > 1) {
    return {
      ok: false,
      family,
      template: null,
      level: "universal",
      reason: "ambiguous_active_universal",
      configurationError: `More than one active universal template for ${family}. Disable all but one.`,
      considered
    };
  }
  const profileSkipReason =
    profiles.length && !source.authorized ? "source_profile_skipped_unauthorized_source" : null;
  if (universal.length === 1) {
    return {
      ok: true,
      family,
      template: universal[0],
      level: "universal",
      reason: profileSkipReason || "active_universal",
      configurationError: null,
      considered
    };
  }
  const builtIn = systemTemplateFor(family);
  if (builtIn) {
    considered.push({ ref: builtIn.ref, level: "built_in" });
    return {
      ok: true,
      family,
      template: builtIn,
      level: "built_in",
      reason: profileSkipReason || "built_in_universal",
      configurationError: null,
      considered
    };
  }
  return {
    ok: false,
    family,
    template: null,
    level: null,
    reason: "no_universal_template",
    configurationError: `No universal template is configured for ${family}.`,
    considered
  };
}

module.exports = {
  httpHost,
  resolveSourceIdentity,
  selectTemplate
};
