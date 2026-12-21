/* Old footer targets → the canonical pages served now. */
const FOOTER_LINK_FIXES = {
  "/privacy-policy.html": "/privacy-policy",
  "/terms-and-conditions.html": "/terms-and-conditions",
  "/disclaimer.html": "/disclaimer",
  "/disclaimer-policy": "/disclaimer",
  "/content-policy.html": "/content-policy",
  "/contact-us.html": "/contact-us",
  "/about-us.html": "/about-us",
  "/about": "/about-us",
  "/about.html": "/about-us",
  "https://www.sarkarisuchnaindia.com/": "/",
  "https://www.sarkarisuchnaindia.com": "/",
  "http://www.sarkarisuchnaindia.com/": "/",
  "http://www.sarkarisuchnaindia.com": "/"
};

function fixFooterLinks(root) {
  if (!root) return;
  root.querySelectorAll("a[href]").forEach((anchor) => {
    const href = anchor.getAttribute("href");
    const next = FOOTER_LINK_FIXES[href];
    if (next) anchor.setAttribute("href", next);
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const foot = document.getElementById("footer") || document.querySelector("footer.main-footer");
  if (!foot) return;

  const setYear = () => {
    const year = document.getElementById("year");
    if (year) year.textContent = new Date().getFullYear();
  };

  if (foot.innerHTML.trim()) {
    fixFooterLinks(foot);
    setYear();
    return;
  }

  fetch("/static/footer.html", { cache: "no-store" })
    .then((response) => response.text())
    .then((data) => {
      foot.innerHTML = window.DOMPurify ? window.DOMPurify.sanitize(data) : data;
      fixFooterLinks(foot);
      setYear();
    })
    .catch((error) => console.error("Footer load error:", error));
});
