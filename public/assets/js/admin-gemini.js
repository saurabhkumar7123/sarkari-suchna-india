(function () {
  "use strict";

  function el(id) {
    return document.getElementById(id);
  }

  function message(text, kind) {
    const node = el("geminiMessage");
    if (!node) return;
    node.textContent = text || "";
    node.dataset.kind = kind || "";
  }

  function detailsFromForm() {
    const file = el("geminiFile").files && el("geminiFile").files[0];
    return {
      kind: el("geminiKind").value,
      fileName: file ? file.name : "",
      label: el("geminiLabel").value
    };
  }

  function renderPrompt() {
    const builder = window.GeminiExternalPrompt && window.GeminiExternalPrompt.buildPrompt;
    if (typeof builder !== "function") {
      message("The prompt could not be built.", "error");
      return "";
    }
    const details = detailsFromForm();
    const prompt = builder(details);
    el("geminiPrompt").value = prompt;
    el("geminiFileName").textContent = details.fileName
      ? "Selected file stays on this computer and is not uploaded: " + details.fileName
      : "No file selected. Attach the same PDF or image in the Gemini App or Web.";
    return prompt;
  }

  function copyWithEvent(text) {
    let copied = false;
    function onCopy(event) {
      event.preventDefault();
      if (event.clipboardData) {
        event.clipboardData.setData("text/plain", text);
        copied = true;
      }
    }
    document.addEventListener("copy", onCopy);
    const box = el("geminiPrompt");
    box.focus();
    box.select();
    try {
      document.execCommand("copy");
    } catch (err) {
      copied = false;
    }
    document.removeEventListener("copy", onCopy);
    return copied;
  }

  el("geminiForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const prompt = renderPrompt();
    if (prompt) message("Prompt is ready. Use Copy Prompt, then paste it into the Gemini App or Web with the recruitment PDF or image.", "ok");
  });

  el("geminiKind").addEventListener("change", () => {
    renderPrompt();
    message("");
  });
  el("geminiFile").addEventListener("change", () => {
    renderPrompt();
    message("");
  });
  el("geminiLabel").addEventListener("input", () => {
    renderPrompt();
    message("");
  });

  el("geminiCopyPrompt").addEventListener("click", async () => {
    const text = el("geminiPrompt").value;
    if (!text) {
      message("Generate the prompt first.", "error");
      return;
    }
    if (copyWithEvent(text)) {
      message("Prompt copied.", "ok");
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        message("Prompt copied.", "ok");
        return;
      }
    } catch (err) {
      /* the prompt is already selected for a manual copy */
    }
    message("Select the prompt and copy it manually.", "error");
  });

  if (typeof URLSearchParams === "function" && window.location && typeof window.location.search === "string" && document.createElement && document.querySelector) {
  const reviewParams = new URLSearchParams(window.location.search);
  const reviewId = reviewParams.get("reviewId");
  if (reviewId && /^[1-9]\d{0,11}$/.test(reviewId)) {
    const back = document.createElement("p");
    back.className = "gemini-file-name";
    const link = document.createElement("a");
    link.href = `/admin/recruitment-review-queue?id=${encodeURIComponent(reviewId)}`;
    link.textContent = `Return to Review #${reviewId} and paste the Gemini reply there`;
    back.append(
      document.createTextNode("This prompt is for Review #" + reviewId + ". The file stays on this computer. "),
      link,
      document.createTextNode(". Nothing is sent to the Gemini API.")
    );
    const layout = document.querySelector(".gemini-layout");
    if (layout && layout.parentNode) layout.parentNode.insertBefore(back, layout);
  }
  }

  renderPrompt();
})();
