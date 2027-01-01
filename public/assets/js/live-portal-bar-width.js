(function () {
  "use strict";

  var MOBILE_MAX = 767;
  var EXTRA_FIT_PX = 14;
  var WRAP_TOP_DELTA_PX = 4;
  var resizeTimer = 0;

  function isMobileViewport() {
    return window.innerWidth <= MOBILE_MAX;
  }

  function measureTextWidth(el) {
    if (!el) return 0;
    return el.getBoundingClientRect().width;
  }

  function measureH1TextWidth() {
    var labeled = document.querySelector("h1.home-site-description .home-site-description__text");
    if (labeled) return measureTextWidth(labeled);

    var heading = document.querySelector("h1.home-site-description");
    if (!heading) return 0;
    var range = document.createRange();
    range.selectNodeContents(heading);
    return range.getBoundingClientRect().width;
  }

  function resetToolsInlineLayout(tools) {
    if (!tools) return;
    tools.style.letterSpacing = "";
    tools.style.width = "";
    tools.style.textAlign = "";
  }

  function resetBarInlineLayout(bar) {
    var left = bar.querySelector(".live-portal-bar__left");
    var updated = bar.querySelector(".live-portal-bar__updated");

    bar.style.width = "";
    bar.style.maxWidth = "";
    bar.style.marginLeft = "";
    bar.style.marginRight = "";
    bar.style.flexDirection = "";
    bar.style.alignItems = "";
    bar.style.justifyContent = "";
    bar.style.textAlign = "";

    if (left) {
      left.style.justifyContent = "";
      left.style.width = "";
    }

    if (updated) {
      updated.style.width = "";
      updated.style.marginLeft = "";
      updated.style.textAlign = "";
      updated.style.whiteSpace = "";
      updated.style.letterSpacing = "";
    }
  }

  function measureBarContentWidth(bar) {
    var previousWidth = bar.style.width;
    var previousMaxWidth = bar.style.maxWidth;
    var previousFlexDirection = bar.style.flexDirection;
    var previousFlexWrap = bar.style.flexWrap;

    bar.style.flexDirection = "row";
    bar.style.flexWrap = "nowrap";
    bar.style.width = "max-content";
    bar.style.maxWidth = "none";

    var width = bar.getBoundingClientRect().width;

    bar.style.width = previousWidth;
    bar.style.maxWidth = previousMaxWidth;
    bar.style.flexDirection = previousFlexDirection;
    bar.style.flexWrap = previousFlexWrap;

    return width;
  }

  function measureUpdatedTextWidth(updated) {
    if (!updated) return 0;
    var previousWidth = updated.style.width;
    var previousWhiteSpace = updated.style.whiteSpace;
    updated.style.width = "max-content";
    updated.style.whiteSpace = "nowrap";
    var width = updated.getBoundingClientRect().width;
    updated.style.width = previousWidth;
    updated.style.whiteSpace = previousWhiteSpace;
    return width;
  }

  function isBarWrapped(bar) {
    var left = bar.querySelector(".live-portal-bar__left");
    var updated = bar.querySelector(".live-portal-bar__updated");
    if (!left || !updated) return false;

    var leftRect = left.getBoundingClientRect();
    var updatedRect = updated.getBoundingClientRect();
    if (Math.abs(leftRect.top - updatedRect.top) > WRAP_TOP_DELTA_PX) {
      return true;
    }

    var singleLineHeight = Math.max(leftRect.height, updatedRect.height) + 18;
    return bar.getBoundingClientRect().height > singleLineHeight;
  }

  function applyCenteredBarWidth(bar, width) {
    bar.style.boxSizing = "border-box";
    bar.style.maxWidth = "96%";
    bar.style.width = width + "px";
    bar.style.marginLeft = "auto";
    bar.style.marginRight = "auto";
  }

  function fitTextToSharedWidth(el, sharedWidth) {
    if (!el || !sharedWidth) return;

    el.style.letterSpacing = "";
    var currentWidth = el.getBoundingClientRect().width;
    var text = String(el.textContent || "");
    var gaps = Math.max(1, text.length - 1);

    if (currentWidth + 0.5 < sharedWidth) {
      el.style.letterSpacing = ((sharedWidth - currentWidth) / gaps) + "px";
    }
  }

  function fitToolsToSharedWidth(tools, sharedWidth) {
    if (!tools || !sharedWidth) return;

    fitTextToSharedWidth(tools, sharedWidth);
    tools.style.width = sharedWidth + "px";
    tools.style.textAlign = "center";
  }

  function alignWrappedMobileBar(bar, tools) {
    var updated = bar.querySelector(".live-portal-bar__updated");
    var left = bar.querySelector(".live-portal-bar__left");
    if (!updated || !tools) return;

    var toolsWidth = measureTextWidth(tools);
    var updatedWidth = measureUpdatedTextWidth(updated);
    var sharedWidth = Math.max(toolsWidth, updatedWidth);
    var styles = window.getComputedStyle(bar);
    var paddingX = (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0);
    var width = sharedWidth + paddingX;

    var parent = bar.parentElement;
    var parentWidth = parent ? parent.getBoundingClientRect().width : window.innerWidth;
    var maxWidth = parentWidth * 0.96;
    if (width > maxWidth) width = maxWidth;

    applyCenteredBarWidth(bar, width);

    bar.style.flexDirection = "column";
    bar.style.alignItems = "center";
    bar.style.justifyContent = "center";
    bar.style.textAlign = "center";

    if (left) {
      left.style.justifyContent = "center";
    }

    updated.style.width = "auto";
    updated.style.marginLeft = "0";
    updated.style.textAlign = "center";
    updated.style.whiteSpace = "nowrap";
    fitTextToSharedWidth(updated, sharedWidth);

    fitToolsToSharedWidth(tools, sharedWidth);
  }

  function syncLivePortalBarWidth() {
    var bar = document.querySelector("[data-live-portal-bar], .live-portal-bar");
    if (!bar) return;

    var tools = document.querySelector(".home-tools-jump__link");
    resetBarInlineLayout(bar);
    resetToolsInlineLayout(tools);

    var targetWidth = isMobileViewport()
      ? measureTextWidth(tools)
      : measureH1TextWidth();

    if (!targetWidth) return;

    var contentWidth = measureBarContentWidth(bar);
    var width = targetWidth;
    if (width < contentWidth) {
      width = contentWidth + EXTRA_FIT_PX;
    }

    var parent = bar.parentElement;
    var parentWidth = parent ? parent.getBoundingClientRect().width : window.innerWidth;
    var maxWidth = parentWidth * 0.96;
    if (width > maxWidth) width = maxWidth;

    applyCenteredBarWidth(bar, width);

    if (isMobileViewport() && isBarWrapped(bar)) {
      alignWrappedMobileBar(bar, tools);
    }
  }

  function scheduleSync() {
    if (resizeTimer) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(function () {
      resizeTimer = 0;
      syncLivePortalBarWidth();
    }, 50);
  }

  function start() {
    syncLivePortalBarWidth();
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("orientationchange", scheduleSync);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(syncLivePortalBarWidth).catch(function () {});
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }

  window.addEventListener("load", syncLivePortalBarWidth);
})();
