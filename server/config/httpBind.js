"use strict";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const PUBLIC_BIND_HOSTS = new Set(["0.0.0.0", "::"]);

/**
 * Resolve the HTTP listen address.
 * Default is loopback so Nginx (or local clients) must connect via 127.0.0.1.
 * Public binds require an explicit BIND_HOST, and in production also ALLOW_PUBLIC_BIND=1.
 */
function resolveBindHost(env = process.env) {
  const raw = String(env.BIND_HOST || "").trim();
  const nodeEnv = String(env.NODE_ENV || "").trim();
  const isProd = nodeEnv === "production";

  let host = raw;
  if (!host || host.toLowerCase() === "localhost") {
    host = "127.0.0.1";
  }

  if (PUBLIC_BIND_HOSTS.has(host)) {
    if (isProd && String(env.ALLOW_PUBLIC_BIND || "").trim() !== "1") {
      const err = new Error(
        "Refusing public bind in production; set BIND_HOST=127.0.0.1 for the Nginx reverse proxy"
      );
      err.code = "PUBLIC_BIND_REFUSED";
      throw err;
    }
    return host;
  }

  if (LOOPBACK_HOSTS.has(host.toLowerCase()) || host === "127.0.0.1" || host === "::1") {
    return host.toLowerCase() === "localhost" ? "127.0.0.1" : host;
  }

  return host;
}

module.exports = {
  LOOPBACK_HOSTS,
  PUBLIC_BIND_HOSTS,
  resolveBindHost
};
