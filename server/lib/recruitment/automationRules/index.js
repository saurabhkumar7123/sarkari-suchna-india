"use strict";

const identityRules = require("./identityRules");
const stageRules = require("./stageRules");
const ruleStore = require("./ruleStore");

module.exports = {
  ...identityRules,
  ...stageRules,
  ruleStore
};
