/**
 * content/content.js
 * Content script injected onto web pages.
 * Detects job application forms, renders the floating SmartApply button & popup panel,
 * supports MutationObserver for dynamically rendered SPA forms (Workday, Greenhouse, Lever, React),
 * and communicates with the toolbar popup.
 */
(function() {
  if (window.__smartApplyContentLoaded) return;
  window.__smartApplyContentLoaded = true;

  let currentState = null;
  let activeProfile = null;
  let scannedFields = [];
  let currentTabFilter = "all"; // "all" | "missing" | "suggestions"
  let isDismissedOnThisTab = false;
  let isTornDown = false;
  let domObserver = null;
  let suppressNextFabClick = false;
  let isDraggingWidget = false;
  let activeInlineInput = null;
  let inlinePopoverEl = null;
  let inlineSuggestionsCache = null;
  let isApplyingInlineFill = false;
  let inlineListenersAttached = false;
  let toastTimer = null;

  function isExtensionContextValid() {
    try {
      return typeof chrome !== "undefined" && Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  const isExtensionValid = isExtensionContextValid;

  function teardownOrphanedContentScript() {
    if (isTornDown) return;
    isTornDown = true;
    if (domObserver) {
      try {
        domObserver.disconnect();
      } catch (e) {}
      domObserver = null;
    }
    const container = document.getElementById("smartapply-floating-container");
    if (container) {
      container.remove();
    }
    if (inlinePopoverEl) {
      inlinePopoverEl.remove();
      inlinePopoverEl = null;
    }
    const toast = document.getElementById("smartapply-toast");
    if (toast) {
      toast.remove();
    }
    detachInlineSuggestionListeners();
  }

  const cleanupInvalidatedContext = teardownOrphanedContentScript;

  async function refreshState() {
    if (!isExtensionContextValid()) {
      teardownOrphanedContentScript();
      return;
    }
    try {
      currentState = await window.SmartApplyStorage.getState();
      activeProfile = await window.SmartApplyStorage.getActiveProfile();
      scannedFields = window.SmartApplyMatcher.scanPageFields(activeProfile);
    } catch (e) {
      if (!isExtensionContextValid()) {
        teardownOrphanedContentScript();
      }
    }
  }

  const BLOCKED_DOMAINS = [
    "youtube.com",
    "google.com",
    "github.com",
    "x.com",
    "twitter.com",
    "reddit.com",
    "netflix.com"
  ];

  const JOB_KEYWORDS = [
    "apply",
    "careers",
    "career",
    "job",
    "jobs",
    "application",
    "workday",
    "greenhouse",
    "lever",
    "ashby",
    "smartrecruiters"
  ];

  function isBlockedDomain() {
    const host = (window.location.hostname || "").toLowerCase();
    if (!host) return false;
    return BLOCKED_DOMAINS.some((domain) => host === domain || host.endsWith("." + domain));
  }

  function hasJobKeywords() {
    const text = (window.location.href + " " + (document.title || "")).toLowerCase();
    return JOB_KEYWORDS.some((kw) => text.includes(kw));
  }

  function countMatchedFields() {
    return scannedFields.filter((f) => f.status === "matched" || f.status === "file_resume").length;
  }

  function isLikelyFormPage() {
    if (isDismissedOnThisTab) return false;
    if (isBlockedDomain()) return false;

    const inputs = document.querySelectorAll(
      "input:not([type='hidden']):not([type='submit']):not([type='button']), textarea, select"
    );
    if (inputs.length < 2) return false;

    const matchedCount = countMatchedFields();
    if (matchedCount === 0) return false;

    return matchedCount >= 3 || hasJobKeywords();
  }

  function updateWidgetVisibility() {
    if (!isExtensionValid()) {
      cleanupInvalidatedContext();
      return;
    }
    const container = document.getElementById("smartapply-floating-container");
    const isEnabled = currentState?.settings?.showFloatingButton !== false;
    const matchedCount = countMatchedFields();

    if (!isEnabled || isDismissedOnThisTab || matchedCount === 0 || !isLikelyFormPage()) {
      if (container) {
        container.style.display = "none";
      }
      return;
    }

    if (!container) {
      createFloatingWidget();
    } else {
      container.style.display = "";
    }
    if (!isDraggingWidget) {
      applyFabPosition();
      applyPanelPosition();
    }
    renderPanelContents();
  }

  function clampPositionToViewport(left, top, el, margin = 8) {
    const rect = el.getBoundingClientRect();
    const width = rect.width || el.offsetWidth || 390;
    const height = rect.height || el.offsetHeight || 48;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    return {
      left: Math.round(Math.min(Math.max(margin, left), maxLeft)),
      top: Math.round(Math.min(Math.max(margin, top), maxTop))
    };
  }

  function applyFixedPosition(el, pos, defaultStyles) {
    if (!el) return;
    if (pos && typeof pos.left === "number" && typeof pos.top === "number") {
      el.style.right = "auto";
      el.style.bottom = "auto";
      if (el.offsetWidth > 0 && el.offsetHeight > 0) {
        const clamped = clampPositionToViewport(pos.left, pos.top, el);
        el.style.left = `${clamped.left}px`;
        el.style.top = `${clamped.top}px`;
      } else {
        el.style.left = `${pos.left}px`;
        el.style.top = `${pos.top}px`;
      }
    } else if (defaultStyles) {
      el.style.left = "auto";
      el.style.top = "auto";
      el.style.right = defaultStyles.right;
      el.style.bottom = defaultStyles.bottom;
    }
  }

  function applyPanelPosition() {
    const panel = document.getElementById("sa-panel");
    if (!panel || panel.classList.contains("sa-hidden")) return;
    applyFixedPosition(panel, currentState?.settings?.panelPosition, {
      right: "24px",
      bottom: "78px"
    });
  }

  function applyFabPosition() {
    const container = document.getElementById("smartapply-floating-container");
    if (!container || container.style.display === "none") return;
    applyFixedPosition(container, currentState?.settings?.fabPosition, {
      right: "24px",
      bottom: "24px"
    });
  }

  async function saveWidgetPosition(settingKey, pos) {
    if (!isExtensionValid()) return;
    try {
      if (currentState) {
        currentState.settings = currentState.settings || {};
        currentState.settings[settingKey] = pos;
      }
      const latestState = await window.SmartApplyStorage.getState();
      latestState.settings = latestState.settings || {};
      latestState.settings[settingKey] = pos;
      currentState = latestState;
      await window.SmartApplyStorage.setState(latestState);
    } catch (e) {
      if (!isExtensionValid()) {
        cleanupInvalidatedContext();
      }
    }
  }

  function attachDraggable({ handle, target, ignoreSelector, threshold = 0, onDragEnd, onDragFlag }) {
    if (!handle || !target) return;

    handle.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (ignoreSelector && e.target.closest(ignoreSelector)) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = target.getBoundingClientRect();
      let hasMoved = false;

      if (threshold === 0) {
        e.preventDefault();
      }

      const onPointerMove = (moveEvt) => {
        const dx = moveEvt.clientX - startX;
        const dy = moveEvt.clientY - startY;

        if (!hasMoved) {
          if (Math.hypot(dx, dy) < threshold) return;
          hasMoved = true;
          isDraggingWidget = true;
          target.classList.add("sa-dragging");
          target.style.left = `${startRect.left}px`;
          target.style.top = `${startRect.top}px`;
          target.style.right = "auto";
          target.style.bottom = "auto";
        }

        const clamped = clampPositionToViewport(startRect.left + dx, startRect.top + dy, target);
        target.style.left = `${clamped.left}px`;
        target.style.top = `${clamped.top}px`;
      };

      const finishDrag = () => {
        window.removeEventListener("pointermove", onPointerMove, true);
        window.removeEventListener("pointerup", finishDrag, true);
        window.removeEventListener("pointercancel", finishDrag, true);
        target.classList.remove("sa-dragging");
        isDraggingWidget = false;

        if (hasMoved) {
          if (onDragFlag) onDragFlag();
          const finalRect = target.getBoundingClientRect();
          const finalPos = clampPositionToViewport(finalRect.left, finalRect.top, target);
          target.style.left = `${finalPos.left}px`;
          target.style.top = `${finalPos.top}px`;
          if (onDragEnd) onDragEnd(finalPos);
        }
      };

      window.addEventListener("pointermove", onPointerMove, true);
      window.addEventListener("pointerup", finishDrag, true);
      window.addEventListener("pointercancel", finishDrag, true);
    });
  }

  function createFloatingWidget() {
    if (document.getElementById("smartapply-floating-container")) return;

    const container = document.createElement("div");
    container.id = "smartapply-floating-container";
    container.setAttribute("data-smartapply-ignore", "true");

    container.innerHTML = `
      <div id="sa-panel" class="sa-panel sa-hidden">
        <div id="sa-panel-header" class="sa-panel-header" title="Click and drag to move">
          <div class="sa-panel-title">
            <span class="sa-drag-grip" aria-hidden="true">⠿</span>
            <span>⚡ SmartApply Autofill</span>
          </div>
          <div class="sa-header-actions">
            <button id="sa-reset-pos-btn" class="sa-header-icon-btn" title="Reset popup position">↺</button>
            <button id="sa-close-btn" class="sa-close-btn" title="Close">×</button>
          </div>
        </div>
        <div class="sa-profile-bar">
          <span>Profile:</span>
          <select id="sa-profile-select" class="sa-profile-select"></select>
        </div>
        <div class="sa-actions-grid">
          <button id="sa-autofill-now-btn" class="sa-btn sa-btn-primary">⚡ Autofill Form (One Click)</button>
          <button id="sa-tab-review" class="sa-btn sa-btn-secondary sa-active">Review Matches</button>
          <button id="sa-tab-missing" class="sa-btn sa-btn-secondary">Missing Details</button>
          <button id="sa-tab-suggestions" class="sa-btn sa-btn-secondary">Smart Suggestions</button>
          <button id="sa-open-profile-btn" class="sa-btn sa-btn-secondary">Edit Profile ↗</button>
        </div>
        <div id="sa-summary-strip" class="sa-summary-strip"></div>
        <div id="sa-status-banner" class="sa-status-banner"></div>
        <div id="sa-body-list" class="sa-body-list"></div>
        <div class="sa-footer-note">
          🔒 Local-only • Drag header to move • Never auto-submits
        </div>
      </div>
      <div class="sa-fab-wrapper">
        <button id="sa-fab-trigger" class="sa-fab-btn" title="Click to open • Drag to move">
          <span>⚡ Autofill Job Form</span>
          <span id="sa-fab-count" class="sa-fab-badge">0</span>
        </button>
        <button id="sa-fab-dismiss" class="sa-fab-dismiss-btn" title="Hide for this tab" aria-label="Dismiss">×</button>
      </div>
    `;

    document.body.appendChild(container);

    // Event bindings
    const panel = document.getElementById("sa-panel");
    const panelHeader = document.getElementById("sa-panel-header");
    const resetPosBtn = document.getElementById("sa-reset-pos-btn");
    const fabBtn = document.getElementById("sa-fab-trigger");
    const dismissBtn = document.getElementById("sa-fab-dismiss");
    const closeBtn = document.getElementById("sa-close-btn");
    const profileSelect = document.getElementById("sa-profile-select");
    const autofillBtn = document.getElementById("sa-autofill-now-btn");
    const tabReview = document.getElementById("sa-tab-review");
    const tabMissing = document.getElementById("sa-tab-missing");
    const tabSuggestions = document.getElementById("sa-tab-suggestions");
    const openProfileBtn = document.getElementById("sa-open-profile-btn");

    // Draggable popup panel (via header) + persistent position
    attachDraggable({
      handle: panelHeader,
      target: panel,
      ignoreSelector: "button, select, input, a",
      threshold: 0,
      onDragEnd: (pos) => saveWidgetPosition("panelPosition", pos)
    });

    // Draggable floating button (via FAB with 5px click threshold) + persistent position
    attachDraggable({
      handle: fabBtn,
      target: container,
      ignoreSelector: "#sa-fab-dismiss",
      threshold: 5,
      onDragFlag: () => {
        suppressNextFabClick = true;
        setTimeout(() => {
          suppressNextFabClick = false;
        }, 50);
      },
      onDragEnd: (pos) => saveWidgetPosition("fabPosition", pos)
    });

    resetPosBtn.addEventListener("click", () => {
      saveWidgetPosition("panelPosition", null);
      saveWidgetPosition("fabPosition", null);
      applyFixedPosition(panel, null, { right: "24px", bottom: "78px" });
      applyFixedPosition(container, null, { right: "24px", bottom: "24px" });
      showStatusBanner("Popup position reset to bottom-right.");
    });

    fabBtn.addEventListener("click", async () => {
      if (suppressNextFabClick) {
        suppressNextFabClick = false;
        return;
      }
      if (!isExtensionValid()) {
        cleanupInvalidatedContext();
        return;
      }
      await refreshState();
      panel.classList.toggle("sa-hidden");
      if (!panel.classList.contains("sa-hidden")) {
        applyPanelPosition();
      }
      renderPanelContents();
    });

    if (dismissBtn) {
      dismissBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        isDismissedOnThisTab = true;
        const c = document.getElementById("smartapply-floating-container");
        if (c) c.style.display = "none";
      });
    }

    closeBtn.addEventListener("click", () => {
      panel.classList.add("sa-hidden");
    });

    profileSelect.addEventListener("change", async (e) => {
      if (!isExtensionValid()) {
        cleanupInvalidatedContext();
        return;
      }
      await window.SmartApplyStorage.setActiveProfileId(e.target.value);
      await refreshState();
      renderPanelContents();
    });

    autofillBtn.addEventListener("click", async () => {
      if (!isExtensionValid()) {
        cleanupInvalidatedContext();
        return;
      }
      await refreshState();
      const summary = window.SmartApplyAutofill.autofillDetectedFields(scannedFields, activeProfile);
      closeFloatingPanel();
      hideInlineSuggestions();
      showFloatingToast(
        `⚡ Filled ${summary.filledCount} field(s)${summary.resumeAttached ? " + attached resume" : ""}. Review form before submitting.`
      );
      await refreshState();
      renderPanelContents();
    });

    tabReview.addEventListener("click", () => {
      currentTabFilter = "all";
      setActiveTabButton(tabReview);
      renderPanelContents();
    });

    tabMissing.addEventListener("click", () => {
      currentTabFilter = "missing";
      setActiveTabButton(tabMissing);
      renderPanelContents();
    });

    tabSuggestions.addEventListener("click", () => {
      currentTabFilter = "suggestions";
      setActiveTabButton(tabSuggestions);
      renderPanelContents();
    });

    openProfileBtn.addEventListener("click", () => {
      if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
        try {
          chrome.runtime.sendMessage({ action: "OPEN_OPTIONS_PAGE" }, () => {
            if (chrome.runtime.lastError) {
              // Ignore or fallback
            }
          });
        } catch (e) {
          cleanupInvalidatedContext();
        }
      } else {
        window.open("../options/options.html", "_blank");
      }
    });
  }

  function closeFloatingPanel() {
    const panel = document.getElementById("sa-panel");
    if (panel) {
      panel.classList.add("sa-hidden");
    }
  }

  function showFloatingToast(msg) {
    if (!document.body) return;
    let toast = document.getElementById("smartapply-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "smartapply-toast";
      toast.className = "sa-toast";
      toast.setAttribute("data-smartapply-ignore", "true");
      document.body.appendChild(toast);
    }
    toast.textContent = msg;

    const container = document.getElementById("smartapply-floating-container");
    if (container && container.style.display !== "none") {
      const fabRect = container.getBoundingClientRect();
      toast.style.right = "auto";
      toast.style.bottom = "auto";
      const toastWidth = toast.offsetWidth || 320;
      const left = Math.min(Math.max(8, fabRect.right - toastWidth), Math.max(8, window.innerWidth - toastWidth - 8));
      const top = Math.max(8, fabRect.top - (toast.offsetHeight || 40) - 10);
      toast.style.left = `${Math.round(left)}px`;
      toast.style.top = `${Math.round(top)}px`;
    } else {
      toast.style.left = "auto";
      toast.style.top = "auto";
      toast.style.right = "24px";
      toast.style.bottom = "24px";
    }

    toast.classList.add("sa-toast-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove("sa-toast-visible");
    }, 3200);
  }

  function setActiveTabButton(activeBtn) {
    ["sa-tab-review", "sa-tab-missing", "sa-tab-suggestions"].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.classList.toggle("sa-active", btn === activeBtn);
    });
  }

  function showStatusBanner(msg) {
    const banner = document.getElementById("sa-status-banner");
    if (!banner) return;
    banner.textContent = msg;
    banner.style.display = "block";
    setTimeout(() => {
      banner.style.display = "none";
    }, 5000);
  }

  function renderPanelContents() {
    const matchedCount = countMatchedFields();
    const container = document.getElementById("smartapply-floating-container");

    if (matchedCount === 0) {
      if (container) {
        container.style.display = "none";
      }
      return;
    }

    const countBadge = document.getElementById("sa-fab-count");
    if (countBadge) countBadge.textContent = String(matchedCount);

    const profileSelect = document.getElementById("sa-profile-select");
    if (profileSelect && currentState && currentState.profiles) {
      profileSelect.innerHTML = Object.values(currentState.profiles)
        .map(
          (p) =>
            `<option value="${p.id}" ${p.id === currentState.activeProfileId ? "selected" : ""}>${p.profileName}</option>`
        )
        .join("");
    }

    const matchedTotal = scannedFields.filter((f) => f.status === "matched" || f.status === "file_resume").length;
    const missingTotal = scannedFields.filter((f) => f.status === "missing_profile_value" || f.status === "unmatched").length;
    const suggestionTotal = scannedFields.filter((f) => f.status === "suggestion" || f.status === "unmatched").length;

    const tabReview = document.getElementById("sa-tab-review");
    const tabMissing = document.getElementById("sa-tab-missing");
    const tabSuggestions = document.getElementById("sa-tab-suggestions");
    if (tabReview) tabReview.textContent = `All Fields (${scannedFields.length})`;
    if (tabMissing) tabMissing.textContent = `Missing (${missingTotal})`;
    if (tabSuggestions) tabSuggestions.textContent = `Suggestions (${suggestionTotal})`;

    const summaryStrip = document.getElementById("sa-summary-strip");
    if (summaryStrip) {
      summaryStrip.innerHTML = `<span><strong>${matchedTotal}</strong> of <strong>${scannedFields.length}</strong> fields ready to autofill</span><span>${missingTotal} empty • ${suggestionTotal} suggestions</span>`;
    }

    const listEl = document.getElementById("sa-body-list");
    if (!listEl) return;

    const allOptions = window.SmartApplyMatcher.getAllProfileOptions(activeProfile);
    let filtered = scannedFields;
    if (currentTabFilter === "missing") {
      filtered = scannedFields.filter((f) => f.status === "missing_profile_value" || f.status === "unmatched");
    } else if (currentTabFilter === "suggestions") {
      filtered = scannedFields.filter((f) => f.status === "suggestion" || f.status === "unmatched");
    }

    if (filtered.length === 0) {
      listEl.innerHTML = `<div style="padding:18px;text-align:center;color:#64748b;font-size:12px;">No fields in this view.</div>`;
      return;
    }

    listEl.innerHTML = "";
    filtered.forEach((item) => {
      const card = document.createElement("div");
      card.className = "sa-field-card";

      const currentElValue = item.element && item.element.type !== "file" ? (item.element.value || "").trim() : "";
      const isAlreadyFilled = Boolean(item.value && currentElValue && currentElValue === String(item.value).trim());

      let pillClass = "sa-pill-matched";
      let pillText = item.status === "file_resume"
        ? (item.hasResumeData ? "Resume Ready" : "No Resume PDF")
        : isAlreadyFilled
        ? "Filled ✓"
        : `Matched (${Math.round(item.confidence * 100)}%)`;

      if (item.status === "missing_profile_value") {
        pillClass = "sa-pill-missing";
        pillText = "Empty in Profile";
      } else if (item.status === "suggestion" || item.status === "unmatched") {
        pillClass = "sa-pill-suggestion";
        pillText = item.status === "suggestion" ? "Smart Suggestion" : "Manual Pick";
      }

      const mappingSubtitle = item.category && item.fieldLabel && item.status !== "suggestion" && item.status !== "unmatched"
        ? `${item.category} → ${item.fieldLabel}`
        : (item.element?.tagName?.toLowerCase() || "input");

      const displayVal = item.value
        ? item.value
        : item.status === "missing_profile_value"
        ? "⚠️ Not set in active profile"
        : item.reason || "Select a profile field below to fill manually:";

      card.innerHTML = `
        <div class="sa-field-card-top">
          <div class="sa-field-title-wrap">
            <span class="sa-field-name">${escapeHtml(item.signals.primaryDisplayLabel)}</span>
            <span class="sa-field-mapping">${escapeHtml(mappingSubtitle)}</span>
          </div>
          <span class="sa-pill ${pillClass}">${pillText}</span>
        </div>
        <div class="sa-field-val">${escapeHtml(displayVal)}</div>
      `;

      // Smart suggestion quick buttons if available
      if ((item.status === "suggestion" || item.status === "unmatched") && item.suggestions && item.suggestions.length > 0) {
        const sugWrap = document.createElement("div");
        sugWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px;";
        item.suggestions.forEach((s) => {
          if (!s.value) return;
          const chip = document.createElement("button");
          chip.type = "button";
          chip.style.cssText = "font-size:11px;padding:3px 7px;border-radius:6px;border:1px solid #c7d2fe;background:#eef2ff;color:#3730a3;cursor:pointer;";
          chip.textContent = `Use ${s.label}: ${s.value.slice(0, 24)}`;
          chip.addEventListener("click", () => {
            window.SmartApplyAutofill.fillSingleField(item.element, s.value);
            showStatusBanner(`Filled "${item.signals.primaryDisplayLabel}" with ${s.label}`);
            renderPanelContents();
          });
          sugWrap.appendChild(chip);
        });
        card.appendChild(sugWrap);
      }

      // Manual field selector + quick Fill/Locate controls
      const actionsRow = document.createElement("div");
      actionsRow.className = "sa-card-actions";

      if (item.status !== "file_resume") {
        const select = document.createElement("select");
        select.className = "sa-manual-select";
        select.innerHTML = `<option value="">— Choose profile field —</option>` +
          allOptions
            .map(
              (opt) =>
                `<option value="${escapeHtml(opt.key)}" ${opt.key === item.key ? "selected" : ""}>[${escapeHtml(opt.category)}] ${escapeHtml(opt.label)} (${escapeHtml((opt.value || "empty").slice(0, 25))})</option>`
            )
            .join("");
        select.addEventListener("change", (e) => {
          const val = window.SmartApplyMatcher.getValueByKey(activeProfile, e.target.value);
          if (val) {
            window.SmartApplyAutofill.fillSingleField(item.element, val);
            showStatusBanner(`Manually filled "${item.signals.primaryDisplayLabel}"`);
            renderPanelContents();
          }
        });
        actionsRow.appendChild(select);
      }

      if ((item.status === "matched" && item.value) || item.status === "file_resume") {
        const fillOneBtn = document.createElement("button");
        fillOneBtn.type = "button";
        fillOneBtn.className = "sa-mini-btn sa-mini-btn-fill";
        fillOneBtn.textContent = item.status === "file_resume" ? "Attach" : "Fill";
        fillOneBtn.addEventListener("click", () => {
          if (item.status === "file_resume") {
            const res = window.SmartApplyAutofill.attachResumeToFileInput(item.element, activeProfile);
            showStatusBanner(res.ok ? `Attached "${res.fileName}"` : res.reason);
          } else {
            window.SmartApplyAutofill.fillSingleField(item.element, item.value);
            showStatusBanner(`Filled "${item.signals.primaryDisplayLabel}"`);
          }
          renderPanelContents();
        });
        actionsRow.appendChild(fillOneBtn);
      }

      const locateBtn = document.createElement("button");
      locateBtn.type = "button";
      locateBtn.className = "sa-mini-btn";
      locateBtn.title = "Scroll to field on page";
      locateBtn.textContent = "⌖";
      locateBtn.addEventListener("click", () => {
        focusAndPulseField(item.element);
      });
      actionsRow.appendChild(locateBtn);

      card.appendChild(actionsRow);
      listEl.appendChild(card);
    });
  }

  function focusAndPulseField(el) {
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const prevOutline = el.style.outline;
    el.style.outline = "3px solid #4f46e5";
    setTimeout(() => {
      el.style.outline = prevOutline || "";
    }, 1500);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const INLINE_IGNORED_INPUT_TYPES = new Set([
    "hidden",
    "submit",
    "reset",
    "button",
    "image",
    "checkbox",
    "radio",
    "file",
    "range",
    "color",
    "password",
    "search"
  ]);

  function isEligibleTextControl(el) {
    if (!el || el.nodeType !== 1 || !el.tagName) return false;
    if (el.closest("#smartapply-root-host") || el.closest("[data-smartapply-ignore='true']")) {
      return false;
    }
    if (el.disabled || el.readOnly) return false;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "searchbox") return false;

    const tag = el.tagName.toLowerCase();
    if (tag === "textarea") return true;
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return !INLINE_IGNORED_INPUT_TYPES.has(type);
    }
    return false;
  }

  function shouldOfferInlineSuggestions(el, match) {
    if (isTornDown || isDismissedOnThisTab || isBlockedDomain()) return false;
    if (!match || match.status === "blocked") return false;
    if (isLikelyFormPage() || countMatchedFields() >= 2 || hasJobKeywords()) return true;

    const scopeRoot = el.form || document;
    const hasPasswordInput = Boolean(scopeRoot.querySelector("input[type='password']"));
    const visibleInputs = scopeRoot.querySelectorAll(
      "input:not([type='hidden']):not([type='submit']):not([type='button']):not([type='password']), textarea, select"
    );
    return !hasPasswordInput && visibleInputs.length >= 2 && countMatchedFields() >= 1;
  }

  function buildSuggestionsForElement(el, profile) {
    if (!profile || !window.SmartApplyMatcher) return null;
    const match = window.SmartApplyMatcher.matchInput(el, profile);
    if (!shouldOfferInlineSuggestions(el, match)) return null;

    const allOptions = window.SmartApplyMatcher.getAllProfileOptions(profile).filter(
      (opt) => String(opt.value || "").trim() !== ""
    );
    if (allOptions.length === 0) return null;

    const optionByKey = new Map(allOptions.map((opt) => [opt.key, opt]));
    const recommended = [];
    const seenKeys = new Set();

    const addRecommended = (key, badge, fallbackLabel, fallbackValue) => {
      if (!key || seenKeys.has(key)) return;
      const opt = optionByKey.get(key);
      const val = String(opt ? opt.value : fallbackValue || "").trim();
      if (!val) return;
      seenKeys.add(key);
      recommended.push({
        key,
        label: (opt && opt.label) || fallbackLabel || key,
        category: (opt && opt.category) || "",
        value: val,
        badge: badge || "Suggested"
      });
    };

    if (match.status === "matched" && match.value) {
      addRecommended(match.key, "Best match", match.fieldLabel, match.value);
    }

    if (Array.isArray(match.suggestions)) {
      match.suggestions.forEach((s) => {
        if (!s || !s.key) return;
        addRecommended(
          s.key,
          match.status === "suggestion" ? "Suggested" : "Related",
          s.label,
          s.value
        );
      });
    }

    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "text").toLowerCase();
    const norm = match.signals?.combinedNormalized || "";

    if (type === "url" || /(linkedin|github|portfolio|website|url|link|profile)/i.test(norm)) {
      [
        "socials.linkedin",
        "socials.github",
        "socials.leetcode",
        "socials.portfolio",
        "socials.otherLink"
      ].forEach((k) => addRecommended(k, "Profile link"));
    }
    if (type === "email" || /\bemail\b/i.test(norm)) {
      addRecommended("personal.email", "Email");
    }
    if (type === "tel" || /(phone|mobile|contact)/i.test(norm)) {
      addRecommended("personal.phone", "Phone");
    }
    if (tag === "textarea" || /(summary|describe|explain|experience|project|why|about|bio|cover)/i.test(norm)) {
      allOptions
        .filter((o) => o.key.startsWith("custom:"))
        .forEach((o) => addRecommended(o.key, "Custom Q&A"));
      addRecommended("professional.workExperienceSummary", "Summary");
      addRecommended("professional.projectsSummary", "Projects");
      addRecommended("professional.technicalSkills", "Skills");
    }
    if (/(score|cgpa|gpa|marks|percentage|10th|12th|grade)/i.test(norm)) {
      ["education.cgpa", "education.twelfthScore", "education.tenthScore"].forEach((k) =>
        addRecommended(k, "Academic")
      );
    }
    if (/(location|city|address|where)/i.test(norm)) {
      ["personal.currentLocation", "personal.city", "preferences.preferredLocation"].forEach((k) =>
        addRecommended(k, "Location")
      );
    }
    if (/\bname\b/i.test(norm) && !/(college|university|company)/i.test(norm)) {
      ["personal.fullName", "personal.firstName", "personal.lastName"].forEach((k) =>
        addRecommended(k, "Name")
      );
    }
    if (/(role|title|position|designation)/i.test(norm)) {
      ["preferences.preferredRole", "professional.currentTitle"].forEach((k) =>
        addRecommended(k, "Role")
      );
    }
    if (/(salary|ctc|compensation|pay)/i.test(norm)) {
      addRecommended("preferences.expectedCtc", "Compensation");
    }

    const others = allOptions
      .filter((opt) => !seenKeys.has(opt.key))
      .map((opt) => ({
        key: opt.key,
        label: opt.label,
        category: opt.category,
        value: String(opt.value).trim(),
        badge: ""
      }));

    return {
      fieldLabel: match.signals?.primaryDisplayLabel || "Text Field",
      recommended,
      others
    };
  }

  function ensureInlinePopover() {
    if (inlinePopoverEl && inlinePopoverEl.isConnected) return inlinePopoverEl;
    if (!document.body) return null;

    const pop = document.createElement("div");
    pop.id = "smartapply-inline-popover";
    pop.className = "sa-hidden";
    pop.setAttribute("data-smartapply-ignore", "true");

    // Prevent losing input focus when clicking suggestions or scrolling the popover
    pop.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });

    document.body.appendChild(pop);
    inlinePopoverEl = pop;
    return pop;
  }

  function hideInlineSuggestions() {
    activeInlineInput = null;
    inlineSuggestionsCache = null;
    if (inlinePopoverEl) {
      inlinePopoverEl.classList.add("sa-hidden");
    }
  }

  function positionInlinePopover(el) {
    if (!inlinePopoverEl || inlinePopoverEl.classList.contains("sa-hidden")) return;
    if (!el || !el.isConnected) {
      hideInlineSuggestions();
      return;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hideInlineSuggestions();
      return;
    }
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
      hideInlineSuggestions();
      return;
    }

    const margin = 8;
    const width = Math.min(Math.max(Math.round(rect.width), 300), 420, window.innerWidth - margin * 2);
    inlinePopoverEl.style.width = `${width}px`;

    const popHeight = inlinePopoverEl.offsetHeight || 260;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;

    let top = rect.bottom + 6;
    if (spaceBelow < popHeight && spaceAbove > spaceBelow) {
      top = Math.max(margin, rect.top - popHeight - 6);
    } else if (top + popHeight > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - popHeight - margin);
    }

    const left = Math.min(Math.max(margin, rect.left), Math.max(margin, window.innerWidth - width - margin));
    inlinePopoverEl.style.left = `${Math.round(left)}px`;
    inlinePopoverEl.style.top = `${Math.round(top)}px`;
  }

  function renderInlinePopoverContent(data, filterQuery = "") {
    const pop = ensureInlinePopover();
    if (!pop || !data) return false;

    const q = (filterQuery || "").toLowerCase().trim();
    const matchesQuery = (item) => {
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        (item.category && item.category.toLowerCase().includes(q))
      );
    };

    const recList = data.recommended.filter(matchesQuery);
    const otherList = data.others.filter(matchesQuery);

    if (q && recList.length === 0 && otherList.length === 0) {
      pop.classList.add("sa-hidden");
      return false;
    }

    const profileName = activeProfile?.profileName || "Profile";
    pop.innerHTML = `
      <div class="sa-inline-header">
        <div class="sa-inline-header-left">
          <span>⚡</span>
          <span class="sa-inline-title">${escapeHtml(data.fieldLabel)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <span class="sa-inline-profile-pill" title="${escapeHtml(profileName)}">${escapeHtml(profileName)}</span>
          <button type="button" class="sa-inline-close" title="Close suggestions" aria-label="Close">×</button>
        </div>
      </div>
      <div class="sa-inline-list"></div>
    `;

    const closeBtn = pop.querySelector(".sa-inline-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideInlineSuggestions();
      });
    }

    const listEl = pop.querySelector(".sa-inline-list");
    const appendGroup = (title, items) => {
      if (!items.length) return;
      const heading = document.createElement("div");
      heading.className = "sa-inline-section-title";
      heading.textContent = title;
      listEl.appendChild(heading);

      items.forEach((item) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sa-inline-item" + (item.badge === "Best match" ? " sa-inline-best" : "");
        btn.title = item.value;

        const badgeHtml = item.badge
          ? `<span class="sa-inline-badge ${item.badge === "Best match" ? "sa-inline-badge-best" : ""}">${escapeHtml(item.badge)}</span>`
          : "";

        btn.innerHTML = `
          <div class="sa-inline-item-top">
            <span class="sa-inline-item-label">${escapeHtml(item.label)}</span>
            ${badgeHtml}
          </div>
          <div class="sa-inline-item-val">${escapeHtml(item.value)}</div>
        `;

        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const targetEl = activeInlineInput;
          hideInlineSuggestions();
          if (targetEl && targetEl.isConnected) {
            isApplyingInlineFill = true;
            try {
              window.SmartApplyAutofill.fillSingleField(targetEl, item.value);
            } finally {
              isApplyingInlineFill = false;
            }
            renderPanelContents();
          }
        });

        listEl.appendChild(btn);
      });
    };

    appendGroup("Suggested for this field", recList);
    appendGroup(recList.length > 0 ? "Other profile fields" : "Saved profile fields", otherList);

    if (recList.length === 0 && otherList.length === 0) {
      listEl.innerHTML = `<div class="sa-inline-empty">No saved profile values available. Open Edit Profile to add details.</div>`;
    }

    pop.classList.remove("sa-hidden");
    return true;
  }

  async function showInlineSuggestions(el) {
    if (!isExtensionValid()) {
      cleanupInvalidatedContext();
      return;
    }
    if (!isEligibleTextControl(el)) return;

    if (!activeProfile) {
      await refreshState();
      if (!activeProfile || isTornDown) return;
    }

    if (!el.isConnected) return;

    const data = buildSuggestionsForElement(el, activeProfile);
    if (!data) {
      hideInlineSuggestions();
      return;
    }

    activeInlineInput = el;
    inlineSuggestionsCache = data;
    if (renderInlinePopoverContent(data, "")) {
      positionInlinePopover(el);
    }
  }

  function onDocumentFocusIn(e) {
    if (isApplyingInlineFill) return;
    if (isEligibleTextControl(e.target)) {
      showInlineSuggestions(e.target);
    }
  }

  function onDocumentClick(e) {
    if (isApplyingInlineFill) return;
    const target = e.target;
    if (isEligibleTextControl(target)) {
      const isHidden = !inlinePopoverEl || inlinePopoverEl.classList.contains("sa-hidden");
      if (isHidden || activeInlineInput !== target) {
        showInlineSuggestions(target);
      }
    }
  }

  function onDocumentInput(e) {
    if (isApplyingInlineFill) return;
    if (
      activeInlineInput &&
      e.target === activeInlineInput &&
      inlineSuggestionsCache &&
      inlinePopoverEl &&
      !inlinePopoverEl.classList.contains("sa-hidden")
    ) {
      const query = (activeInlineInput.value || "").trim();
      if (renderInlinePopoverContent(inlineSuggestionsCache, query)) {
        positionInlinePopover(activeInlineInput);
      }
    }
  }

  function onDocumentMouseDown(e) {
    if (!inlinePopoverEl || inlinePopoverEl.classList.contains("sa-hidden")) return;
    if (e.target.closest && e.target.closest("#smartapply-inline-popover")) return;
    if (e.target === activeInlineInput) return;
    hideInlineSuggestions();
  }

  function onDocumentKeyDown(e) {
    if (e.key === "Escape" && inlinePopoverEl && !inlinePopoverEl.classList.contains("sa-hidden")) {
      hideInlineSuggestions();
    }
  }

  function onViewportChange() {
    if (activeInlineInput && inlinePopoverEl && !inlinePopoverEl.classList.contains("sa-hidden")) {
      positionInlinePopover(activeInlineInput);
    }
  }

  function attachInlineSuggestionListeners() {
    if (inlineListenersAttached) return;
    inlineListenersAttached = true;
    document.addEventListener("focusin", onDocumentFocusIn, true);
    document.addEventListener("click", onDocumentClick, true);
    document.addEventListener("input", onDocumentInput, true);
    document.addEventListener("mousedown", onDocumentMouseDown, true);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
  }

  function detachInlineSuggestionListeners() {
    if (!inlineListenersAttached) return;
    inlineListenersAttached = false;
    document.removeEventListener("focusin", onDocumentFocusIn, true);
    document.removeEventListener("click", onDocumentClick, true);
    document.removeEventListener("input", onDocumentInput, true);
    document.removeEventListener("mousedown", onDocumentMouseDown, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange);
  }

  // Listen for commands from Toolbar Popup
  if (isExtensionValid() && chrome.runtime && chrome.runtime.onMessage) {
    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!isExtensionValid()) {
          cleanupInvalidatedContext();
          return false;
        }
        if (!msg || !msg.action) return false;

        if (msg.action === "SCAN_PAGE") {
          refreshState().then(() => {
            if (!isExtensionValid()) return;
            const serialized = scannedFields.map((f) => ({
              index: f.index,
              key: f.key || "",
              fieldLabel: f.fieldLabel || "",
              category: f.category || "",
              pageLabel: f.signals.primaryDisplayLabel,
              tagName: f.element ? f.element.tagName.toLowerCase() : "input",
              inputType: f.element ? (f.element.getAttribute("type") || f.element.tagName.toLowerCase()).toLowerCase() : "text",
              currentValue: f.element && f.element.type !== "file" ? (f.element.value || "").trim() : "",
              status: f.status,
              confidence: f.confidence,
              value: f.value,
              reason: f.reason || "",
              hasResumeData: Boolean(f.hasResumeData),
              suggestions: (f.suggestions || []).slice(0, 4)
            }));
            try {
              sendResponse({ ok: true, fields: serialized });
            } catch (e) {}
          });
          return true;
        }

        if (msg.action === "FILL_SINGLE_FIELD") {
          refreshState().then(() => {
            if (!isExtensionValid()) return;
            const target = scannedFields.find((f) => f.index === msg.index);
            if (!target) {
              try { sendResponse({ ok: false, reason: "Field not found on page." }); } catch (e) {}
              return;
            }
            let ok = false;
            let message = "";
            if (target.status === "file_resume") {
              const res = window.SmartApplyAutofill.attachResumeToFileInput(target.element, activeProfile);
              ok = res.ok;
              message = res.ok ? `Attached "${res.fileName}"` : res.reason;
            } else {
              const val = msg.value !== undefined ? msg.value : target.value;
              ok = window.SmartApplyAutofill.fillSingleField(target.element, val);
              message = ok ? `Filled "${target.signals.primaryDisplayLabel}"` : "Could not fill field.";
            }
            renderPanelContents();
            try { sendResponse({ ok, message }); } catch (e) {}
          });
          return true;
        }

        if (msg.action === "HIGHLIGHT_FIELD") {
          const target = scannedFields.find((f) => f.index === msg.index);
          if (target && target.element) {
            focusAndPulseField(target.element);
            try { sendResponse({ ok: true }); } catch (e) {}
          } else {
            try { sendResponse({ ok: false }); } catch (e) {}
          }
          return true;
        }

        if (msg.action === "OPEN_FLOATING_PANEL") {
          isDismissedOnThisTab = false;
          refreshState().then(() => {
            if (!isExtensionValid()) return;
            if (!document.getElementById("smartapply-floating-container")) {
              createFloatingWidget();
            }
            const container = document.getElementById("smartapply-floating-container");
            const panel = document.getElementById("sa-panel");
            if (container) container.style.display = "";
            if (panel) {
              panel.classList.remove("sa-hidden");
              applyFabPosition();
              applyPanelPosition();
            }
            renderPanelContents();
            try { sendResponse({ ok: true }); } catch (e) {}
          });
          return true;
        }

        if (msg.action === "TRIGGER_AUTOFILL") {
          refreshState().then(() => {
            if (!isExtensionValid()) return;
            const summary = window.SmartApplyAutofill.autofillDetectedFields(scannedFields, activeProfile);
            closeFloatingPanel();
            hideInlineSuggestions();
            showFloatingToast(
              `⚡ Filled ${summary.filledCount} field(s)${summary.resumeAttached ? " + attached resume" : ""}. Review form before submitting.`
            );
            renderPanelContents();
            try {
              sendResponse({ ok: true, summary });
            } catch (e) {}
          });
          return true;
        }

        if (msg.action === "SETTINGS_UPDATED") {
          if (currentState && msg.settings) {
            currentState.settings = msg.settings;
          }
          updateWidgetVisibility();
          try {
            sendResponse({ ok: true });
          } catch (e) {}
          return true;
        }

        return false;
      });
    } catch (e) {}
  }

  // Auto-sync setting updates across all open tabs
  if (isExtensionValid() && chrome.storage && chrome.storage.onChanged) {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (!isExtensionValid()) {
          cleanupInvalidatedContext();
          return;
        }
        if (area === "local" && changes["smartapply_state_v1"]) {
          const newVal = changes["smartapply_state_v1"].newValue;
          if (newVal) {
            currentState = newVal;
            const id = newVal.activeProfileId || "general";
            if (newVal.profiles) {
              activeProfile = newVal.profiles[id] || Object.values(newVal.profiles)[0] || activeProfile;
              scannedFields = window.SmartApplyMatcher.scanPageFields(activeProfile);
            }
            updateWidgetVisibility();
          }
        }
      });
    } catch (e) {}
  }

  async function init() {
    if (!isExtensionValid()) return;
    await refreshState();
    updateWidgetVisibility();
    attachInlineSuggestionListeners();

    // Observe dynamic DOM mutations (SPA portals like Workday, Greenhouse, Ashby)
    let debounceTimer = null;
    const observer = new MutationObserver(() => {
      if (!isExtensionValid()) {
        cleanupInvalidatedContext();
        return;
      }
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        if (!isExtensionValid()) {
          cleanupInvalidatedContext();
          return;
        }
        if (isDismissedOnThisTab) return;
        await refreshState();
        updateWidgetVisibility();
      }, 600);
    });
    domObserver = observer;
    observer.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener("resize", () => {
      if (!isDraggingWidget) {
        applyFabPosition();
        applyPanelPosition();
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
