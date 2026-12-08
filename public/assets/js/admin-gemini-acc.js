(function () {
  "use strict";

  function el(id) { return document.getElementById(id); }
  const node = el("accGeminiStatus");
  if (!node || !window.fetchAdminWithCsrf) return;

  window.fetchAdminWithCsrf("/api/admin/gemini/status").then(async (response) => {
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) throw new Error(data.message || "Gemini status failed");
    const s = data.data || {};
    const connection = s.connectionStatus === "connected" ? "Connected" : s.connectionStatus === "failed" ? "Failed" : "Not tested";
    node.textContent = [
      s.apiEnabled ? "API switch: ON" : "API switch: OFF",
      "Connection: " + connection,
      "Requests sent: " + (s.callsSent || 0),
      s.keyConfigured ? "Key: saved" : "Key: not configured",
      s.autoPublishLocked ? "Auto-Publish: LOCKED" : "Auto-Publish: CHECK"
    ].join(" · ");
  }).catch((err) => {
    node.textContent = err.message || "Gemini status could not be loaded.";
  });
})();
