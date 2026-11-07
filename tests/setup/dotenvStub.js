"use strict";

/**
 * Jest maps `dotenv` here so no test loads the repository `.env` (secrets, real Redis/DB settings).
 * `parse` is the real, pure parser; `config` loads nothing.
 */
const path = require("path");

const realDotenv = require(path.join(__dirname, "..", "..", "node_modules", "dotenv", "lib", "main.js"));

function config() {
  return { parsed: {} };
}

module.exports = {
  config,
  configDotenv: config,
  parse: realDotenv.parse,
  populate: realDotenv.populate
};
