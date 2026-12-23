"use strict";

/**
 * Dev auto-login is opt-in and development-only.
 * Production, test, and any other NODE_ENV keep the route unavailable.
 * Host / localhost checks are not used as an authorization bypass.
 */
function isDevAutoLoginEnabled(env = process.env) {
  if (String(env.NODE_ENV || "").trim() !== "development") return false;
  return String(env.ADMIN_DEV_AUTO_LOGIN || "0").trim() === "1";
}

function isDevAutoLoginRouteAvailable(env = process.env) {
  return isDevAutoLoginEnabled(env);
}

module.exports = {
  isDevAutoLoginEnabled,
  isDevAutoLoginRouteAvailable
};
