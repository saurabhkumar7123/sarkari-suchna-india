module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests"],
  testMatch: ["**/*.test.js"],
  // *.e2e.test.js downloads live PDFs and writes into tests/fixtures; it needs network access and is not run here.
  testPathIgnorePatterns: ["/node_modules/", "\\.e2e\\.test\\.js$"],
  clearMocks: true,
  // Test isolation: temp data/upload/log dirs, no real .env, no MySQL/Redis/network, no repo writes.
  globalSetup: "<rootDir>/tests/setup/globalSetup.js",
  globalTeardown: "<rootDir>/tests/setup/globalTeardown.js",
  setupFiles: ["<rootDir>/tests/setup/isolateLocalState.js"],
  setupFilesAfterEnv: ["<rootDir>/tests/setup/failOnForbiddenAccess.js"],
  moduleNameMapper: {
    "^dotenv$": "<rootDir>/tests/setup/dotenvStub.js"
  },
  // Some modules open Redis/BullMQ clients at require time; with every socket blocked they retry forever.
  forceExit: true
};
