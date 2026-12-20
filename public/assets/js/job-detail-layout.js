(function () {
  "use strict";

  var DETAIL_KINDS = {
    vacancy: true,
    physical: true,
    selection: true,
    steps: true,
    eligibility: true,
    faq: true,
    other: true
  };

  var HEADER_ICONS = {
    short: "fa-circle-info",
    dates: "fa-calendar-days",
    fee: "fa-indian-rupee-sign",
    age: "fa-user-group",
    links: "fa-link",
    vacancy: "fa-briefcase",
    physical: "fa-person-running",
    selection: "fa-list-check",
    steps: "fa-file-pen",
    eligibility: "fa-graduation-cap",
    faq: "fa-circle-question",
    updates: "fa-bullhorn",
    other: "fa-folder-open"
  };

  var LINK_ICONS = {
    apply: "fa-pen",
    reg: "fa-id-card",
    pdf: "fa-file-pdf",
    web: "fa-globe",
    admit: "fa-id-badge",
    result: "fa-square-poll-vertical",
    key: "fa-key",
    syllabus: "fa-book-open",
    default: "fa-link"
  };

  function clean(value) {
    return String(value || "")
      .replace(/\*/g, "")
      .replace(/\s+/g, " ")
      .replace(/^[\s*:–—\-]+|[\s*:–—\-]+$/g, "")
      .trim();
  }

  function norm(value) {
    return clean(value).toLowerCase();
  }

  function kindFromSubtype(subtype) {
    if (subtype === "important_dates") return "dates";
    if (subtype === "application_fee") return "fee";
    if (subtype === "age_limit") return "age";
    if (subtype === "normal_rows" || subtype === "custom_rows") return "other";
    return "";
  }

  function kindFromTitle(title) {
    var t = norm(title);
    if (/^short info|^brief info/.test(t)) return "short";
    if (/important date|key date|exam date/.test(t) && !/fee/.test(t)) return "dates";
    if (/application fee|^fee$|exam fee|fee detail/.test(t)) return "fee";
    if (/age limit|age criteria|age as on/.test(t)) return "age";
    if (/important link|^useful link|^links$/.test(t)) return "links";
    if (/important question|^faqs?$|^faq\b/.test(t)) return "faq";
    if (/latest update|recent update|what.?s new/.test(t)) return "updates";
    if (/how to apply|application process|apply process|how to fill/.test(t)) return "steps";
    if (/selection process|mode of selection/.test(t)) return "selection";
    if (/physical|pst|pet|medical standard/.test(t)) return "physical";
    if (/^total posts?$|^total vacanc/.test(t)) return "vacancy";
    if (/vacancy|post detail/.test(t)) return "vacancy";
    if (/qualification|eligibility/.test(t)) return "eligibility";
    return "other";
  }

  function icon(className) {
    var i = document.createElement("i");
    i.className = "fa-solid " + className;
    i.setAttribute("aria-hidden", "true");
    return i;
  }

  function isBlank(value) {
    var v = clean(value).toLowerCase();
    return !v || v === "-" || v === "—" || v === "na" || v === "n/a" || v === "nil";
  }

  function isStatusValue(value) {
    return /notified soon|before exam|available soon|will be|to be announced|coming soon|^tba$|update soon|shortly|as per rule|as per notification/i.test(
      clean(value)
    );
  }

  function stripDecorations(root) {
    if (!root) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (node) {
      if (!node.nodeValue || node.nodeValue.indexOf("*") === -1) return;
      node.nodeValue = node.nodeValue.replace(/\*/g, "");
    });
    root.querySelectorAll("p").forEach(function (p) {
      var t = p.textContent.replace(/\s+/g, " ").trim();
      if (!t || /^-{2,}$/.test(t)) p.remove();
    });
  }

  function pipeCells(text) {
    var raw = String(text || "").trim();
    if (raw.indexOf("|") === -1) return null;
    var line = raw.replace(/^\|/, "").replace(/\|$/, "");
    var cells = line.split("|").map(function (cell) {
      return clean(cell);
    });
    if (cells.length < 2 || cells.every(function (cell) { return !cell; })) return null;
    if (cells.every(function (cell) { return /^:?-{2,}:?$/.test(cell); })) return { sep: true };
    return { cells: cells };
  }

  function numberedListItemText(value) {
    var match = String(value || "").replace(/\s+/g, " ").trim().match(/^(\d{1,3})[.)]\s+(.+)$/);
    return match ? { num: Number(match[1]), text: match[2] } : null;
  }

  function stripLeadingListNumber(html) {
    return String(html || "").replace(/^\s*\d{1,3}[.)]\s+/, "");
  }

  function promoteNumberedListTables(card) {
    var content = card.querySelector(".card-content");
    if (!content) return;
    Array.prototype.forEach.call(content.querySelectorAll("table"), function (table) {
      var rows = Array.prototype.slice.call(table.rows || []);
      if (rows.length < 2) return;
      if (!rows.every(function (row) { return row.cells.length === 1; })) return;
      var items = rows.map(function (row) {
        return numberedListItemText(row.cells[0].textContent);
      });
      if (items.some(function (item) { return !item; })) return;
      if (!items.every(function (item, index) { return item.num === index + 1; })) return;

      var list = document.createElement("ol");
      list.className = "content-list content-list--ordered";
      rows.forEach(function (row) {
        var li = document.createElement("li");
        li.innerHTML = stripLeadingListNumber(row.cells[0].innerHTML);
        list.appendChild(li);
      });
      var wrap = table.closest(".table-responsive") || table;
      wrap.replaceWith(list);
    });
  }

  function promotePipeTables(card) {
    var content = card.querySelector(".card-content");
    if (!content) return;
    content.querySelectorAll(".date-row").forEach(function (row) {
      var label = row.querySelector(".date-label");
      var value = row.querySelector(".date-value");
      var labelText = (label && label.textContent) || "";
      var valueText = (value && value.textContent) || "";
      var joined = labelText + " " + valueText;
      if (joined.indexOf("|") === -1) return;
      var p = document.createElement("p");
      // Date rows re-add " :" at the original split. A colon inside a pipe
      // cell (for example "Weight : 40 Kg") must stay in that cell.
      p.textContent = joined;
      row.replaceWith(p);
    });

    var kids = Array.prototype.slice.call(content.children);
    var index = 0;
    while (index < kids.length) {
      var parsedStart = kids[index].tagName === "P" ? pipeCells(kids[index].textContent) : null;
      if (!parsedStart || parsedStart.sep) {
        index += 1;
        continue;
      }
      var block = [];
      var cursor = index;
      while (cursor < kids.length && kids[cursor].tagName === "P") {
        var parsed = pipeCells(kids[cursor].textContent);
        if (!parsed) break;
        if (!parsed.sep) block.push(parsed.cells);
        cursor += 1;
      }
      if (block.length >= 2 && kids[index].parentNode) {
        var wrap = document.createElement("div");
        wrap.className = "table-responsive";
        var table = document.createElement("table");
        table.className = "table";
        block.forEach(function (cells, rowIndex) {
          var tr = document.createElement("tr");
          cells.forEach(function (cell) {
            var cellEl = document.createElement(rowIndex === 0 ? "th" : "td");
            cellEl.textContent = cell;
            tr.appendChild(cellEl);
          });
          table.appendChild(tr);
        });
        wrap.appendChild(table);
        content.insertBefore(wrap, kids[index]);
        for (var removeAt = index; removeAt < cursor; removeAt += 1) kids[removeAt].remove();
      }
      index = cursor;
    }
  }

  function readRows(card) {
    return Array.prototype.map.call(card.querySelectorAll(".date-row"), function (row) {
      return {
        label: clean(row.querySelector(".date-label") && row.querySelector(".date-label").textContent),
        value: clean(row.querySelector(".date-value") && row.querySelector(".date-value").textContent),
        role: row.getAttribute("data-rd-row") || ""
      };
    }).filter(function (row) {
      return row.label || row.value;
    });
  }

  function findRow(rows, pattern) {
    return (rows || []).find(function (row) {
      return pattern.test(norm(row.label)) && !isBlank(row.value);
    });
  }

  function enhanceDates(card) {
    card.querySelectorAll(".date-row").forEach(function (row) {
      if (row.getAttribute("data-rd-row")) return;
      var label = norm(row.querySelector(".date-label") && row.querySelector(".date-label").textContent);
      var valueEl = row.querySelector(".date-value");
      if (!valueEl) return;
      if (/last date/.test(label)) valueEl.classList.add("rd-value--alert");
      else if (isStatusValue(valueEl.textContent) || valueEl.classList.contains("date-value--placeholder")) {
        valueEl.classList.add("rd-value--pill");
      }
    });
  }

  function enhanceFee(card) {
    card.querySelectorAll(".date-row").forEach(function (row) {
      if (row.getAttribute("data-rd-row")) return;
      var label = norm(row.querySelector(".date-label") && row.querySelector(".date-label").textContent);
      var valueEl = row.querySelector(".date-value");
      var value = valueEl ? valueEl.textContent : "";
      if (/payment|fee mode|mode of payment/.test(label)) {
        row.classList.add("rd-paynote");
        if (!row.querySelector(".rd-paynote__icon")) row.insertBefore(icon("fa-credit-card rd-paynote__icon"), row.firstChild);
        return;
      }
      if (valueEl && /₹|rs\.?\s*\d|\d+\s*\/-/.test(value)) valueEl.classList.add("rd-value--money");
    });
  }

  function splitAge(value) {
    var match = clean(value).match(/(\d+)(.*)/);
    if (!match) return { num: clean(value), unit: "" };
    var unit = clean(match[2]) || "Years";
    return { num: match[1], unit: unit };
  }

  function takeLeadingDigits(root) {
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var node = walker.nextNode();
    while (node) {
      var text = node.nodeValue || "";
      if (!String(text).trim()) {
        node = walker.nextNode();
        continue;
      }
      var match = text.match(/^(\s*)(\d+)([\s\S]*)$/);
      if (!match) return null;
      node.nodeValue = match[3];
      var wrappers = [];
      var parent = node.parentNode;
      while (parent && parent !== root) {
        wrappers.push(parent);
        parent = parent.parentNode;
      }
      return { digits: match[2], wrappers: wrappers };
    }
    return null;
  }

  function pruneEmpty(root) {
    Array.prototype.slice.call(root.querySelectorAll("*")).reverse().forEach(function (node) {
      if (!clean(node.textContent) && !node.querySelector("br, img")) node.remove();
    });
    Array.prototype.slice.call(root.childNodes).forEach(function (node) {
      if (node.nodeType === 3 && !node.nodeValue) node.remove();
    });
  }

  function placeAgeValue(numEl, unitEl, valueEl) {
    if (!valueEl) return;
    if (!valueEl.querySelector("*")) {
      var plain = splitAge(valueEl.textContent);
      numEl.textContent = plain.num;
      unitEl.textContent = plain.unit;
      return;
    }
    var working = document.createElement("div");
    Array.prototype.forEach.call(valueEl.childNodes, function (node) {
      working.appendChild(node.cloneNode(true));
    });
    var taken = takeLeadingDigits(working);
    if (!taken) {
      while (working.firstChild) numEl.appendChild(working.firstChild);
      return;
    }
    var wrapped = document.createTextNode(taken.digits);
    taken.wrappers.forEach(function (src) {
      var el = document.createElement(String(src.tagName || "span").toLowerCase());
      if (src.className) el.className = src.className;
      el.appendChild(wrapped);
      wrapped = el;
    });
    numEl.appendChild(wrapped);
    pruneEmpty(working);
    while (working.firstChild) unitEl.appendChild(working.firstChild);
    if (unitEl.firstChild && unitEl.firstChild.nodeType === 3) {
      unitEl.firstChild.nodeValue = unitEl.firstChild.nodeValue.replace(/^\s+/, "");
      if (!unitEl.firstChild.nodeValue) unitEl.removeChild(unitEl.firstChild);
    }
    if (!clean(unitEl.textContent)) {
      var fallback = splitAge(valueEl.textContent);
      if (fallback.unit) unitEl.textContent = fallback.unit;
    }
  }

  function ageWrap(card) {
    var content = card.querySelector(".card-content");
    if (!content) return null;
    var wrap = content.querySelector(".rd-age");
    if (wrap) return wrap;
    wrap = document.createElement("div");
    wrap.className = "rd-age";
    content.insertBefore(wrap, content.firstChild);
    return wrap;
  }

  function appendAgeCard(card, row, modifier, caption) {
    if (!row) return;
    var wrap = ageWrap(card);
    if (!wrap) return;
    var valueEl = row.querySelector(".date-value");
    var box = document.createElement("div");
    box.className = "rd-age__card rd-age__card--" + modifier;
    var cap = document.createElement("span");
    cap.className = "rd-age__cap";
    cap.appendChild(icon(modifier === "min" ? "fa-user" : "fa-user-clock"));
    cap.appendChild(document.createTextNode(" " + caption));
    var num = document.createElement("strong");
    var unit = document.createElement("span");
    unit.className = "rd-age__unit";
    placeAgeValue(num, unit, valueEl);
    box.append(cap, num, unit);
    wrap.appendChild(box);
    row.remove();
  }

  function appendAgeNote(card, note) {
    if (!note) return;
    var wrap = ageWrap(card);
    if (!wrap) return;
    var noteBox = document.createElement("div");
    noteBox.className = "rd-age__note";
    noteBox.appendChild(icon("fa-circle-info"));
    var noteText = document.createElement("span");
    while (note.firstChild) noteText.appendChild(note.firstChild);
    noteBox.appendChild(noteText);
    wrap.appendChild(noteBox);
    note.remove();
  }

  function enhanceAge(card) {
    var content = card.querySelector(".card-content");
    if (!content) return;
    var minRow = null;
    var maxRow = null;
    card.querySelectorAll(".date-row").forEach(function (row) {
      if (row.getAttribute("data-rd-row")) return;
      var label = norm(row.querySelector(".date-label") && row.querySelector(".date-label").textContent);
      if (/minimum age|^min\.? age/.test(label)) minRow = row;
      else if (/maximum age|^max\.? age/.test(label)) maxRow = row;
    });
    if (!minRow && !maxRow) return;
    appendAgeCard(card, minRow, "min", "Minimum Age");
    appendAgeCard(card, maxRow, "max", "Maximum Age");
    var note = Array.prototype.find.call(content.querySelectorAll("p"), function (p) {
      return !p.getAttribute("data-rd-row") && /relax/i.test(p.textContent);
    });
    appendAgeNote(card, note);
  }

  function markPaymentRow(row) {
    row.classList.add("rd-paynote");
    if (!row.querySelector(".rd-paynote__icon")) row.insertBefore(icon("fa-credit-card rd-paynote__icon"), row.firstChild);
  }

  function clearRowChrome(row) {
    var valueEl = row.querySelector(".date-value");
    if (valueEl) valueEl.classList.remove("rd-value--alert", "rd-value--money", "rd-value--pill");
    row.classList.remove("rd-paynote");
    var mark = row.querySelector(".rd-paynote__icon");
    if (mark) mark.remove();
    return valueEl;
  }

  function applyInlineRole(row, subtype) {
    var role = row.getAttribute("data-rd-row") || "";
    var valueEl = clearRowChrome(row);
    if (!valueEl) return;
    if (role === "min_age_card" || role === "max_age_card" || role === "age_note") return;
    if (role === "payment_mode") {
      markPaymentRow(row);
      return;
    }
    if (role === "last_date_alert") {
      valueEl.classList.add("rd-value--alert");
      return;
    }
    if (role === "normal_row") return;
    if (role === "start_date" || role === "notification_highlight" || role === "exam_date") {
      if (subtype === "important_dates" && (isStatusValue(valueEl.textContent) || valueEl.classList.contains("date-value--placeholder"))) {
        valueEl.classList.add("rd-value--pill");
      }
      return;
    }
    if (subtype === "application_fee" && /₹|rs\.?\s*\d|\d+\s*\/-/.test(valueEl.textContent)) {
      valueEl.classList.add("rd-value--money");
    } else if (subtype === "important_dates" && (isStatusValue(valueEl.textContent) || valueEl.classList.contains("date-value--placeholder"))) {
      valueEl.classList.add("rd-value--pill");
    }
  }

  function applyControlledRows(card, subtype) {
    card.querySelectorAll(".date-row").forEach(function (row) {
      if (subtype || row.getAttribute("data-rd-row")) applyInlineRole(row, subtype);
    });
    var minRow = card.querySelector('.date-row[data-rd-row="min_age_card"]');
    var maxRow = card.querySelector('.date-row[data-rd-row="max_age_card"]');
    var note = card.querySelector('[data-rd-row="age_note"]');
    if (!minRow && !maxRow && !note) return;
    appendAgeCard(card, minRow, "min", "Minimum Age");
    appendAgeCard(card, maxRow, "max", "Maximum Age");
    appendAgeNote(card, note);
  }

  function linkTone(label) {
    var t = norm(label);
    if (/apply/.test(t)) return "apply";
    if (/otr|regist/.test(t)) return "reg";
    if (/pdf|notification|download/.test(t)) return "pdf";
    if (/website|official/.test(t)) return "web";
    if (/admit/.test(t)) return "admit";
    if (/result/.test(t)) return "result";
    if (/answer/.test(t)) return "key";
    if (/syllabus/.test(t)) return "syllabus";
    return "default";
  }

  function makeLink(data) {
    var a = document.createElement("a");
    a.className = "rd-link rd-link--" + (data.tone || "default");
    a.href = data.href;
    if (data.href && data.href.charAt(0) !== "#") {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    var mark = document.createElement("span");
    mark.className = "rd-link__icon";
    mark.appendChild(icon(LINK_ICONS[data.tone] || LINK_ICONS.default));
    var text = document.createElement("span");
    text.className = "rd-link__text";
    var label = document.createElement("span");
    label.className = "rd-link__label";
    label.textContent = data.label || "Open Link";
    text.appendChild(label);
    if (data.note) {
      var small = document.createElement("small");
      small.textContent = data.note;
      text.appendChild(small);
    }
    var ext = document.createElement("span");
    ext.className = "rd-link__ext";
    ext.appendChild(icon("fa-arrow-up-right-from-square"));
    a.append(mark, text, ext);
    return a;
  }

  function enhanceLinks(card) {
    var content = card.querySelector(".card-content");
    if (!content) return;
    var wrap = document.createElement("div");
    wrap.className = "rd-links";
    var boxes = Array.prototype.slice.call(content.querySelectorAll(".link-box"));
    if (boxes.length) {
      boxes.forEach(function (box) {
        var anchors = Array.prototype.slice.call(box.querySelectorAll("a[href]"));
        var label = clean(box.querySelector(".left-text") && box.querySelector(".left-text").textContent) || "Link";
        var status = clean(box.querySelector(".link-box-status") && box.querySelector(".link-box-status").textContent);
        if (anchors.length === 1) {
          wrap.appendChild(makeLink({
            href: anchors[0].getAttribute("href"),
            label: label,
            note: status,
            tone: linkTone(label)
          }));
          box.remove();
        } else {
          box.classList.add("rd-linkrow", "rd-linkrow--" + linkTone(label));
        }
      });
    } else {
      Array.prototype.slice.call(content.querySelectorAll("p")).forEach(function (p) {
        var anchors = Array.prototype.slice.call(p.querySelectorAll("a[href]"));
        if (!anchors.length) return;
        anchors.forEach(function (anchor) {
          var full = p.textContent;
          var noteMatch = full.match(/\(([^)]{3,160})\)/);
          var label = clean(full.replace(anchor.textContent, " ").replace(/\([^)]*\)/g, " "));
          wrap.appendChild(makeLink({
            href: anchor.getAttribute("href"),
            label: label || clean(anchor.textContent) || "Open Link",
            note: noteMatch ? clean(noteMatch[1]) : "",
            tone: linkTone(label || anchor.textContent)
          }));
        });
        p.remove();
      });
    }
    if (wrap.childNodes.length) content.appendChild(wrap);
  }

  function fitTableColumns(table) {
    var header = table.querySelectorAll("tr:first-child > *");
    var count = header.length;
    if (count < 2) return;
    if (count >= 6) table.classList.add("table--dense");
    var longest = [];
    var column = 0;
    for (column = 0; column < count; column += 1) longest.push(0);
    table.querySelectorAll("tr").forEach(function (row) {
      Array.prototype.forEach.call(row.children, function (cell, index) {
        var length = clean(cell.textContent).length;
        if (length > longest[index]) longest[index] = length;
      });
    });
    var weights = longest.map(function (length) {
      if (length <= 8) return Math.max(length, 4);
      return Math.min(length, 16);
    });
    var total = weights.reduce(function (sum, weight) { return sum + weight; }, 0);
    Array.prototype.forEach.call(header, function (cell, index) {
      cell.style.width = (weights[index] / total * 100) + "%";
    });
  }

  function decorateHeader(card, kind) {
    var title = card.querySelector(".section-title");
    if (!title || title.querySelector(".rd-sec-icon")) return;
    var mark = icon(HEADER_ICONS[kind] || HEADER_ICONS.other);
    mark.classList.add("rd-sec-icon");
    title.insertBefore(mark, title.firstChild);
  }

  function isCardEmpty(card) {
    var content = card.querySelector(".card-content");
    if (!content) return true;
    var text = content.textContent.replace(/[\s\u00a0|:–—\-*.>/]/g, "");
    var rich = content.querySelector("a, table, img, .date-row, .link-box, .rd-link, .rd-age, .faq-item, li");
    return !text && !rich;
  }

  function prepareCard(card, index) {
    var title = card.querySelector(".section-title");
    var subtype = card.getAttribute("data-rd-subtype") || "";
    var kind = kindFromSubtype(subtype) || kindFromTitle(title ? title.textContent : "");
    card.dataset.rdKind = kind;
    card.id = card.id || "rd-sec-" + index;
    stripDecorations(card.querySelector(".card-content"));
    promotePipeTables(card);
    promoteNumberedListTables(card);
    card.querySelectorAll(".date-row").forEach(function (row) {
      var value = clean(row.querySelector(".date-value") && row.querySelector(".date-value").textContent);
      if (isBlank(value)) row.remove();
    });
    card._rows = readRows(card);
    if (!subtype) {
      if (kind === "dates") enhanceDates(card);
      if (kind === "fee") enhanceFee(card);
      if (kind === "age") enhanceAge(card);
      if (kind === "links") enhanceLinks(card);
    }
    applyControlledRows(card, subtype);
    var titleNode = card.querySelector(".section-title");
    if (titleNode) {
      Array.prototype.forEach.call(titleNode.childNodes, function (node) {
        if (node.nodeType !== 3) return;
        node.nodeValue = node.nodeValue.replace(/total\s*:\s*(\d[\d,]*)\s*posts?/i, function (_match, num) {
          var formatted = Number(String(num).replace(/[^\d]/g, "")).toLocaleString("en-IN");
          return "(Total : " + formatted + " Post)";
        });
      });
    }
    card.querySelectorAll("table").forEach(fitTableColumns);
    decorateHeader(card, kind);
    if (isCardEmpty(card)) card.hidden = true;
  }

  function shortDate(value) {
    var months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    var names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var match = clean(value).match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})/);
    if (!match) return clean(value);
    var month = -1;
    months.forEach(function (name, i) {
      if (match[2].toLowerCase().indexOf(name) === 0) month = i;
    });
    if (month < 0) return clean(value);
    return String(match[1]).padStart(2, "0") + " " + names[month] + " " + match[3];
  }

  function readTotal() {
    var explicit = clean(document.querySelector(".advt-value--posts") && document.querySelector(".advt-value--posts").textContent);
    var banner = clean(document.querySelector(".highlight-banner-total-num") && document.querySelector(".highlight-banner-total-num").textContent);
    var raw = !isBlank(explicit) ? explicit : banner;
    if (isBlank(raw)) return "";
    var digits = raw.replace(/[^\d]/g, "");
    if (digits && /^\d+$/.test(digits)) return Number(digits).toLocaleString("en-IN");
    return raw;
  }

  function organizationName(cards) {
    var badge = clean(document.querySelector(".highlight-banner-org-badge") && document.querySelector(".highlight-banner-org-badge").textContent);
    if (badge && !/official notification/i.test(badge)) return badge;
    var tagLink = document.querySelector(".meta-item--tag .tag-link");
    var tag = clean(tagLink && tagLink.textContent);
    if (tag && !/^(general|latest job|new form|admit card|result|answer key|syllabus)$/i.test(tag)) return tag;
    var short = cards.filter(function (card) { return card.dataset.rdKind === "short"; })[0];
    var source = short && short.querySelector(".card-content");
    var text = source ? clean(source.textContent) : "";
    var match = text.match(/^(.{4,90}?) has released/i);
    return match ? clean(match[1]) : "";
  }

  function feeSummary(card) {
    if (!card) return "";
    var explicit = !!card.getAttribute("data-rd-subtype");
    var parts = (card._rows || []).filter(function (row) {
      if (explicit) return row.role !== "payment_mode" && !isBlank(row.value);
      return !/payment|mode/.test(norm(row.label)) && !isBlank(row.value);
    }).map(function (row) {
      return row.value + " (" + row.label + ")";
    });
    return parts.join(" ");
  }

  function qualificationText(cards) {
    var found = "";
    cards.forEach(function (card) {
      if (found) return;
      var row = findRow(card._rows, /qualification|education/);
      if (row) found = row.value.length > 90 ? "As per Notification" : row.value;
    });
    if (found) return found;
    var vacancy = cards.filter(function (card) {
      return card.dataset.rdKind === "vacancy" || card.dataset.rdKind === "eligibility";
    })[0];
    if (vacancy && /eligibility|qualification|degree|bachelor|intermediate/i.test(vacancy.textContent)) {
      return "As per Notification";
    }
    return "";
  }

  function ageSummary(card) {
    if (!card) return "";
    var rows = card._rows || [];
    var explicit = card.getAttribute("data-rd-subtype") === "age_limit" || rows.some(function (row) {
      return row.role === "min_age_card" || row.role === "max_age_card";
    });
    if (explicit) {
      var minRole = rows.find(function (row) { return row.role === "min_age_card" && !isBlank(row.value); });
      var maxRole = rows.find(function (row) { return row.role === "max_age_card" && !isBlank(row.value); });
      if (minRole && maxRole) {
        var left = (minRole.value.match(/\d+/) || [])[0];
        var right = (maxRole.value.match(/\d+/) || [])[0];
        if (left && right) return left + " – " + right + " Years";
      }
      return (minRole && minRole.value) || (maxRole && maxRole.value) || "";
    }
    var min = findRow(rows, /minimum age|^min/);
    var max = findRow(rows, /maximum age|^max/);
    if (min && max) {
      var a = (min.value.match(/\d+/) || [])[0];
      var b = (max.value.match(/\d+/) || [])[0];
      if (a && b) return a + " – " + b + " Years";
    }
    return (min && min.value) || (max && max.value) || "";
  }

  function locationText(cards) {
    var found = "";
    cards.forEach(function (card) {
      if (found) return;
      var row = findRow(card._rows, /job location|^location$|^state$|posting/);
      if (row) found = row.value;
    });
    if (found) return found;
    var blob = cards.map(function (card) { return card.textContent; }).join(" ");
    if (/\ball india\b/i.test(blob)) return "All India";
    return "";
  }

  function applyMode(cards) {
    var found = "";
    cards.forEach(function (card) {
      if (found) return;
      var row = findRow(card._rows, /apply mode|mode of application|application mode/);
      if (row) found = row.value;
    });
    if (found) return found;
    var hasApply = cards.some(function (card) {
      return /apply online|apply\s*:/i.test(card.textContent) || (card._rows || []).some(function (row) {
        return /apply/.test(norm(row.label));
      });
    });
    return hasApply ? "Online" : "";
  }

  function findRoleValue(cards, role) {
    var found = "";
    (cards || []).forEach(function (card) {
      if (found || card.hidden) return;
      (card._rows || []).forEach(function (row) {
        if (!found && row.role === role && !isBlank(row.value)) found = row.value;
      });
    });
    return found;
  }

  function collect(cards) {
    var dates = cards.filter(function (card) { return card.dataset.rdKind === "dates" && !card.hidden; })[0];
    var fee = cards.filter(function (card) { return card.dataset.rdKind === "fee" && !card.hidden; })[0];
    var age = cards.filter(function (card) { return card.dataset.rdKind === "age" && !card.hidden; })[0];
    var dateRows = (dates && dates._rows) || [];
    var start = findRoleValue(cards, "start_date");
    var last = findRoleValue(cards, "last_date_alert");
    if (!start && dates && !dates.getAttribute("data-rd-subtype")) {
      var startRow = findRow(dateRows, /apply (online )?start|online apply start|application start|start date|online start/);
      start = startRow ? startRow.value : "";
    }
    if (!last && dates && !dates.getAttribute("data-rd-subtype")) {
      var lastRow = findRow(dateRows, /last date.*(apply|online|submit|form)/) || findRow(dateRows, /^last date|last date to apply|last date for apply/);
      last = lastRow ? lastRow.value : "";
    }
    var advt = clean(document.querySelector(".advt-box:not(.advt-box--posts) .advt-value") && document.querySelector(".advt-box:not(.advt-box--posts) .advt-value").textContent);
    return {
      org: organizationName(cards),
      post: clean(document.querySelector(".highlight-banner-subtitle") && document.querySelector(".highlight-banner-subtitle").textContent) || clean(document.querySelector(".job-title") && document.querySelector(".job-title").textContent),
      total: readTotal(),
      qualification: qualificationText(cards),
      age: ageSummary(age),
      location: locationText(cards),
      fee: feeSummary(fee),
      mode: applyMode(cards),
      advt: isBlank(advt) ? "" : advt,
      status: clean(document.querySelector(".highlight-banner-status-badge") && document.querySelector(".highlight-banner-status-badge").textContent),
      start: start || "",
      last: last || "",
      datesCard: dates
    };
  }

  function addFact(list, iconName, label, value) {
    if (isBlank(value)) return;
    list.push({ icon: iconName, label: label, value: value });
  }

  function buildHero(info) {
    var section = document.createElement("section");
    section.className = "rd-hero";
    section.setAttribute("aria-label", "Recruitment summary");
    var mark = document.createElement("div");
    mark.className = "rd-hero__mark";
    mark.appendChild(icon("fa-landmark"));
    var body = document.createElement("div");
    body.className = "rd-hero__body";
    var title = document.querySelector(".job-title");
    if (title) body.appendChild(title);
    if (info.org) {
      var org = document.createElement("p");
      org.className = "rd-hero__org";
      org.textContent = info.org;
      body.appendChild(org);
    }
    var pills = document.createElement("div");
    pills.className = "rd-pills";
    function pill(tone, iconName, text) {
      if (isBlank(text)) return;
      var span = document.createElement("span");
      span.className = "rd-pill rd-pill--" + tone;
      span.appendChild(icon(iconName));
      span.appendChild(document.createTextNode(" " + text));
      pills.appendChild(span);
    }
    var status = norm(info.status);
    if (status) {
      var fresh = /apply|notification|recruitment/.test(status) ? "New Notification" : info.status;
      pill("hot", "fa-bell", fresh);
    }
    pill("ok", "fa-user-group", info.total ? "Total Post : " + info.total : "");
    pill("go", "fa-calendar-days", info.start ? "Apply Online: " + shortDate(info.start) : "");
    pill("end", "fa-calendar-days", info.last ? "Last Date: " + shortDate(info.last) : "");
    if (pills.childNodes.length) body.appendChild(pills);
    section.append(mark, body);
    return section;
  }

  function buildFacts(items) {
    var section = document.createElement("section");
    section.className = "rd-facts";
    section.setAttribute("aria-label", "Key facts");
    if (!items.length) {
      section.hidden = true;
      return section;
    }
    items.forEach(function (item) {
      var cell = document.createElement("div");
      cell.className = "rd-fact";
      cell.appendChild(icon(item.icon));
      var label = document.createElement("span");
      label.className = "rd-fact__label";
      label.textContent = item.label;
      var value = document.createElement("strong");
      value.className = "rd-fact__value";
      value.textContent = item.value;
      cell.append(label, value);
      section.appendChild(cell);
    });
    return section;
  }

  function buildUpdates(info, cards) {
    var card = info.datesCard;
    var picked = [];
    var sawLast = false;
    (cards || []).forEach(function (source) {
      if (source.hidden) return;
      (source._rows || []).forEach(function (row) {
        if (row.role === "notification_highlight") picked.push(row.label + " – " + row.value);
        else if (row.role === "start_date") picked.push("Online Application Starts – " + row.value);
        else if (row.role === "last_date_alert" && !sawLast) {
          picked.push("Last Date to Apply Online – " + row.value);
          sawLast = true;
        }
      });
    });
    if (!picked.length && card && card.getAttribute("data-rd-subtype")) {
      picked = (card._rows || []).slice(0, 3).map(function (row) { return row.label + " – " + row.value; });
    }
    if (!picked.length && card && !card.getAttribute("data-rd-subtype")) {
      var rows = card._rows || [];
      rows.forEach(function (row) {
        var label = norm(row.label);
        if (/notification|released/.test(label)) picked.push(row.label + " – " + row.value);
        else if (/start/.test(label) && /apply|online|application/.test(label)) picked.push("Online Application Starts – " + row.value);
        else if (/last date/.test(label) && /apply|online|submit|form/.test(label)) picked.push("Last Date to Apply Online – " + row.value);
      });
      if (!picked.length) {
        picked = rows.slice(0, 3).map(function (row) { return row.label + " – " + row.value; });
      }
    }
    if (!card && !picked.length) return null;
    picked = picked.filter(Boolean).slice(0, 4);
    if (!picked.length) return null;
    var section = document.createElement("section");
    section.className = "card rd-updates";
    section.dataset.rdBuilt = "1";
    section.dataset.rdKind = "updates";
    var header = document.createElement("div");
    header.className = "card-header";
    var h2 = document.createElement("h2");
    h2.className = "section-title";
    h2.appendChild(icon("fa-bullhorn"));
    h2.appendChild(document.createTextNode(" Latest Updates"));
    header.appendChild(h2);
    var content = document.createElement("div");
    content.className = "card-content";
    var list = document.createElement("ul");
    list.className = "rd-updates__list";
    picked.forEach(function (item) {
      var li = document.createElement("li");
      li.textContent = item;
      list.appendChild(li);
    });
    content.appendChild(list);
    var sourceRows = (card && card._rows) || [];
    if (card && sourceRows.length > picked.length && card.id) {
      var more = document.createElement("a");
      more.className = "rd-updates__more";
      more.href = "#" + card.id;
      more.textContent = "View All Updates →";
      content.appendChild(more);
    }
    section.append(header, content);
    return section;
  }

  function explicitPageState(card) {
    var raw = String((card && card.getAttribute("data-rd-state")) || "").toLowerCase();
    if (raw === "open" || raw === "collapsed") return raw;
    return "";
  }

  function sectionTitleText(card) {
    var title = card && card.querySelector(".section-title");
    return norm(title ? title.textContent : "");
  }

  function updatesShouldOpen(card) {
    var content = card.querySelector(".card-content") || card;
    var text = norm(content.textContent);
    if (/\b(released|declared|out now|available now|new update|important update)\b/.test(text)) return true;
    if (/\b(admit card|result|answer key)\b/.test(text) && /\b(released|declared|available|out|download)\b/.test(text)) {
      return true;
    }
    return (card._rows || []).some(function (row) {
      return row.role === "notification_highlight";
    });
  }

  function defaultPageState(card) {
    var explicit = explicitPageState(card);
    if (explicit) return explicit;
    var kind = card.dataset.rdKind || "";
    var title = sectionTitleText(card);
    if (kind === "links") return "open";
    if (kind === "updates") return updatesShouldOpen(card) ? "open" : "collapsed";
    if (kind === "short" || kind === "dates" || kind === "fee" || kind === "age" || kind === "vacancy") return "open";
    if (/^short info|^brief info|important date|application fee|^age limit|total post|vacancy detail/.test(title)) {
      return "open";
    }
    return "collapsed";
  }

  function isAccordionCard(card) {
    if (!card || card.hidden) return false;
    if (card.dataset.rdKind === "links") return false;
    return Boolean(card.querySelector(".card-header") && card.querySelector(".card-content"));
  }

  function isLockedOpenCard(card) {
    return Boolean(card && (card.dataset.rdLocked === "open" || card.classList.contains("rd-locked-open")));
  }

  function isUserCollapsibleCard(card) {
    return isAccordionCard(card) && !isLockedOpenCard(card);
  }

  function sectionGroup(card) {
    if (!card || card.hidden) return "";
    var kind = card.dataset.rdKind || "";
    if (kind === "links") return "links";
    if (kind === "faq") return "faq";
    if (kind === "updates") return "updates";
    return defaultPageState(card) === "open" ? "open" : "collapsed";
  }

  function setSectionOpen(card, open) {
    if (isLockedOpenCard(card)) open = true;
    var header = card.querySelector(".card-header");
    var content = card.querySelector(".card-content");
    var indicator = card.querySelector(".rd-acc-indicator");
    card.classList.toggle("is-open", open);
    card.classList.toggle("is-collapsed", !open);
    if (header && !isLockedOpenCard(card)) header.setAttribute("aria-expanded", open ? "true" : "false");
    if (content) content.hidden = !open;
    if (indicator) indicator.textContent = open ? "\u2212" : "+";
  }

  function prepareLockedOpenCard(card) {
    var header = card.querySelector(".card-header");
    var content = card.querySelector(".card-content");
    card.dataset.rdLocked = "open";
    card.classList.add("rd-locked-open", "is-open");
    card.classList.remove("is-collapsed");
    if (content) content.hidden = false;
    if (header) {
      header.classList.remove("rd-acc-header");
      header.removeAttribute("role");
      header.removeAttribute("tabindex");
      header.removeAttribute("aria-expanded");
      header.removeAttribute("aria-controls");
    }
    var indicator = card.querySelector(".rd-acc-indicator, .rd-chevron");
    if (indicator) indicator.remove();
  }

  function prepareAccordionCard(card, index) {
    var header = card.querySelector(".card-header");
    var content = card.querySelector(".card-content");
    if (!header || !content) return;
    if (defaultPageState(card) === "open") {
      prepareLockedOpenCard(card);
      return;
    }
    var contentId = content.id || (card.id ? card.id + "-content" : "rd-sec-content-" + index);
    content.id = contentId;
    header.classList.add("rd-acc-header");
    header.setAttribute("role", "button");
    header.setAttribute("tabindex", "0");
    header.setAttribute("aria-controls", contentId);
    var oldChevron = header.querySelector(".rd-chevron");
    if (oldChevron) oldChevron.remove();
    var indicator = header.querySelector(".rd-acc-indicator");
    if (!indicator) {
      indicator = document.createElement("span");
      indicator.className = "rd-acc-indicator";
      indicator.setAttribute("aria-hidden", "true");
      header.appendChild(indicator);
    }
    if (header.dataset.rdAccBound !== "1") {
      header.dataset.rdAccBound = "1";
      header.addEventListener("click", function () {
        if (isLockedOpenCard(card)) return;
        setSectionOpen(card, card.classList.contains("is-collapsed"));
      });
      header.addEventListener("keydown", function (event) {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (isLockedOpenCard(card)) return;
        setSectionOpen(card, card.classList.contains("is-collapsed"));
      });
    }
    setSectionOpen(card, false);
  }

  function accordionCards(root) {
    return Array.prototype.filter.call((root || document).querySelectorAll(".card"), isAccordionCard);
  }

  function buildAccordionControls(cards) {
    var bar = document.createElement("div");
    bar.className = "rd-acc-controls";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Section display");
    if (!cards.length) {
      bar.hidden = true;
      return bar;
    }
    var expand = document.createElement("button");
    expand.type = "button";
    expand.className = "rd-acc-controls__btn";
    expand.textContent = "Expand All";
    var sep = document.createElement("span");
    sep.className = "rd-acc-controls__sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "|";
    var collapse = document.createElement("button");
    collapse.type = "button";
    collapse.className = "rd-acc-controls__btn";
    collapse.textContent = "Collapse All";
    expand.addEventListener("click", function () {
      accordionCards(document.querySelector("main.job-container")).forEach(function (card) {
        if (!isUserCollapsibleCard(card)) return;
        setSectionOpen(card, true);
      });
    });
    collapse.addEventListener("click", function () {
      accordionCards(document.querySelector("main.job-container")).forEach(function (card) {
        if (!isUserCollapsibleCard(card)) return;
        setSectionOpen(card, false);
      });
    });
    bar.append(expand, sep, collapse);
    return bar;
  }

  function applyAccordion(main) {
    var cards = accordionCards(main);
    cards.forEach(prepareAccordionCard);
    Array.prototype.forEach.call(main.querySelectorAll('.card[data-rd-kind="links"]'), function (card) {
      card.classList.add("rd-links-static");
      card.classList.remove("is-collapsed", "is-open");
      var content = card.querySelector(".card-content");
      if (content) content.hidden = false;
      var header = card.querySelector(".card-header");
      if (header) {
        header.classList.remove("rd-acc-header");
        header.removeAttribute("role");
        header.removeAttribute("tabindex");
        header.removeAttribute("aria-expanded");
        header.removeAttribute("aria-controls");
      }
      var indicator = card.querySelector(".rd-acc-indicator, .rd-chevron");
      if (indicator) indicator.remove();
    });
    return cards;
  }

  function init() {
    var main = document.querySelector("main.job-container");
    if (!main || !document.body.classList.contains("page-vacancy") || main.dataset.rdReady === "1") return;
    main.dataset.rdReady = "1";

    var cards = Array.prototype.filter.call(main.querySelectorAll(".card"), function (card) {
      return card.querySelector(".section-title") && !card.dataset.rdBuilt;
    });
    cards.forEach(prepareCard);

    var info = collect(cards);
    var facts = [];
    addFact(facts, "fa-building-columns", "Organization", info.org);
    addFact(facts, "fa-id-badge", "Post Name", info.post);
    addFact(facts, "fa-user-group", "Total Vacancies", info.total);
    addFact(facts, "fa-graduation-cap", "Qualification", info.qualification);
    addFact(facts, "fa-calendar-days", "Age Limit", info.age);
    addFact(facts, "fa-location-dot", "Job Location", info.location);

    var hero = buildHero(info);
    var factBar = buildFacts(facts);
    var updatesCard = cards.filter(function (card) { return card.dataset.rdKind === "updates" && !card.hidden; })[0] || buildUpdates(info, cards);
    if (updatesCard && updatesCard.dataset.rdKind === "updates") updatesCard.classList.add("rd-updates");

    var layout = document.createElement("div");
    layout.className = "rd-layout";
    var side = document.createElement("aside");
    side.className = "rd-side";
    side.setAttribute("aria-label", "Latest updates");

    var tail = document.createElement("div");
    tail.className = "rd-tail";

    var openCards = [];
    var collapsedCards = [];
    var linkCards = [];
    var faqCards = [];
    cards.forEach(function (card) {
      var group = sectionGroup(card);
      if (!group || group === "updates") return;
      card.dataset.rdGroup = group;
      if (group === "open") openCards.push(card);
      else if (group === "collapsed") collapsedCards.push(card);
      else if (group === "links") linkCards.push(card);
      else if (group === "faq") faqCards.push(card);
    });

    linkCards.forEach(function (card) {
      tail.appendChild(card);
    });
    faqCards.forEach(function (card) {
      tail.appendChild(card);
    });
    if (!tail.childNodes.length) tail.hidden = true;
    if (updatesCard) side.appendChild(updatesCard);
    if (!side.childNodes.length) side.hidden = true;

    var flow = null;
    var row = 1;

    function openFlow() {
      if (flow) return flow;
      flow = document.createElement("div");
      flow.className = "rd-main";
      flow.style.setProperty("--rd-row", String(row));
      layout.appendChild(flow);
      row += 1;
      return flow;
    }

    function placeSectionGroup(groupCards) {
      if (!groupCards.length) return;
      flow = null;
      var pair = document.createElement("div");
      pair.className = "rd-pair";
      var paired = 0;
      groupCards.forEach(function (card) {
        var kind = card.dataset.rdKind;
        if (kind === "dates" || kind === "fee") {
          pair.appendChild(card);
          paired += 1;
        }
      });
      if (paired === 1) pair.classList.add("rd-pair--single");

      var placedPair = false;
      groupCards.forEach(function (card) {
        var kind = card.dataset.rdKind;
        if (kind === "dates" || kind === "fee") {
          if (!placedPair && paired) {
            openFlow().appendChild(pair);
            placedPair = true;
          }
          return;
        }
        if (card.querySelector("table")) {
          flow = null;
          card.classList.add("rd-span");
          card.style.setProperty("--rd-row", String(row));
          layout.appendChild(card);
          row += 1;
          return;
        }
        openFlow().appendChild(card);
      });
    }

    placeSectionGroup(openCards);
    placeSectionGroup(collapsedCards);

    if (!side.hidden) {
      var firstMain = layout.querySelector(":scope > .rd-main");
      if (firstMain) {
        side.style.setProperty("--rd-row", firstMain.style.getPropertyValue("--rd-row"));
      } else {
        side.classList.add("rd-span");
        side.style.setProperty("--rd-row", String(row));
      }
      layout.appendChild(side);
    }

    var meta = main.querySelector(".meta-info-section");
    var anchor = meta || main.querySelector(".post-meta-header");
    if (anchor) {
      anchor.insertAdjacentElement("afterend", hero);
      hero.insertAdjacentElement("afterend", factBar);
      factBar.insertAdjacentElement("afterend", layout);
      layout.insertAdjacentElement("afterend", tail);
    } else {
      main.prepend(tail);
      main.prepend(layout);
      main.prepend(factBar);
      main.prepend(hero);
    }

    var accordionList = applyAccordion(main);
    var controls = buildAccordionControls(accordionList);
    if (factBar.nextSibling) factBar.insertAdjacentElement("afterend", controls);
    else main.appendChild(controls);

    stripDecorations(main.querySelector(".highlight-banner-root"));
    var titleSection = main.querySelector(".job-title-section");
    if (titleSection && !titleSection.textContent.trim()) titleSection.hidden = true;
    var advt = main.querySelector(".advt-summary-row");
    if (advt) advt.hidden = true;
    main.classList.add("rd-ready");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
