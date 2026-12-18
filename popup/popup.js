/**
 * popup/popup.js
 * Controller for the Brave toolbar popup.
 */
document.addEventListener("DOMContentLoaded", async () => {
  const profileSelect = document.getElementById("active-profile-select");
  const completionPercent = document.getElementById("completion-percent");
  const completionBar = document.getElementById("completion-bar");
  const completionSubtext = document.getElementById("completion-subtext");
  const openDashboardBtn = document.getElementById("open-dashboard-btn");
  const autofillBtn = document.getElementById("autofill-page-btn");
  const scanBtn = document.getElementById("scan-page-btn");
  const popoutPanelBtn = document.getElementById("popout-panel-btn");
  const scanFilters = document.getElementById("scan-filters");
  const scanList = document.getElementById("scan-list");
  const scanCountPill = document.getElementById("scan-count-pill");
  const alertBox = document.getElementById("popup-alert");
  const toggleFloatingBtn = document.getElementById("toggle-floating-btn");

  let lastScannedFields = [];
  let activeFilter = "all";

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showAlert(msg, isError = false) {
    alertBox.textContent = msg;
    alertBox.style.background = isError ? "#fef2f2" : "#ecfdf5";
    alertBox.style.color = isError ? "#991b1b" : "#065f46";
    alertBox.style.borderColor = isError ? "#fecaca" : "#a7f3d0";
    alertBox.classList.remove("hidden");
  }

  async function renderPopupState() {
    const state = await window.SmartApplyStorage.getState();
    const profile = await window.SmartApplyStorage.getActiveProfile();

    if (toggleFloatingBtn) {
      toggleFloatingBtn.checked = state.settings?.showFloatingButton !== false;
    }

    profileSelect.innerHTML = Object.values(state.profiles)
      .map(
        (p) =>
          `<option value="${p.id}" ${p.id === state.activeProfileId ? "selected" : ""}>${p.profileName}</option>`
      )
      .join("");

    const comp = window.SmartApplyStorage.calculateCompletion(profile);
    completionPercent.textContent = `${comp.percent}%`;
    completionBar.style.width = `${comp.percent}%`;
    completionSubtext.textContent =
      comp.missing.length === 0
        ? `All ${comp.total} core profile fields saved!`
        : `${comp.filled}/${comp.total} fields ready • Missing: ${comp.missing.slice(0, 2).join(", ")}${comp.missing.length > 2 ? "..." : ""}`;
  }

  if (toggleFloatingBtn) {
    toggleFloatingBtn.addEventListener("change", async (e) => {
      const isEnabled = e.target.checked;
      const state = await window.SmartApplyStorage.getState();
      if (!state.settings) {
        state.settings = { showFloatingButton: true, highlightFilledFields: true, minConfidenceThreshold: 0.72 };
      }
      state.settings.showFloatingButton = isEnabled;
      await window.SmartApplyStorage.setState(state);
      sendTabMessage({ action: "SETTINGS_UPDATED", settings: state.settings }, () => {});
    });
  }

  profileSelect.addEventListener("change", async (e) => {
    await window.SmartApplyStorage.setActiveProfileId(e.target.value);
    await renderPopupState();
    scanActiveTab();
  });

  openDashboardBtn.addEventListener("click", () => {
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      window.open("../options/options.html", "_blank");
    }
  });

  function sendTabMessage(payload, callback) {
    if (typeof chrome === "undefined" || !chrome.tabs || !chrome.runtime || !chrome.runtime.id) {
      if (payload.action !== "SETTINGS_UPDATED") {
        showAlert("Open this popup from the Brave extension toolbar on an active web page.", true);
      }
      return;
    }
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime && chrome.runtime.lastError) return;
        const tab = tabs && tabs[0];
        if (!tab || !tab.id) {
          if (payload.action !== "SETTINGS_UPDATED") {
            showAlert("No active tab detected.", true);
          }
          return;
        }
        try {
          chrome.tabs.sendMessage(tab.id, payload, (response) => {
            if (chrome.runtime && chrome.runtime.lastError) {
              if (payload.action !== "SETTINGS_UPDATED") {
                showAlert("Please reload the job page once after updating the extension.", true);
              }
              return;
            }
            if (!response) {
              if (payload.action !== "SETTINGS_UPDATED") {
                showAlert("Refresh the job page once after installing/updating the extension, or open the Test Job Form below.", true);
              }
              return;
            }
            if (callback) callback(response);
          });
        } catch (e) {
          if (payload.action !== "SETTINGS_UPDATED") {
            showAlert("Please reload the job page once after updating the extension.", true);
          }
        }
      });
    } catch (e) {}
  }

  function updateFilterCounts(fields) {
    const matchedCount = fields.filter((f) => f.status === "matched" || f.status === "file_resume").length;
    const missingCount = fields.filter((f) => f.status === "missing_profile_value" || f.status === "unmatched").length;
    const suggestionCount = fields.filter((f) => f.status === "suggestion" || f.status === "unmatched").length;

    const counts = {
      all: fields.length,
      matched: matchedCount,
      missing: missingCount,
      suggestions: suggestionCount
    };

    const labels = {
      all: "All",
      matched: "Ready",
      missing: "Empty",
      suggestions: "Suggestions"
    };

    if (scanFilters) {
      scanFilters.querySelectorAll(".filter-chip").forEach((btn) => {
        const key = btn.getAttribute("data-filter");
        btn.textContent = `${labels[key]} (${counts[key] ?? 0})`;
        btn.classList.toggle("active", key === activeFilter);
      });
    }

    scanCountPill.textContent = `${matchedCount} / ${fields.length} ready`;
  }

  function renderScanPreview() {
    const fields = lastScannedFields;
    updateFilterCounts(fields);

    if (fields.length === 0) {
      scanList.innerHTML = `<div class="empty-note">No form fields found on this page.</div>`;
      return;
    }

    let filtered = fields;
    if (activeFilter === "matched") {
      filtered = fields.filter((f) => f.status === "matched" || f.status === "file_resume");
    } else if (activeFilter === "missing") {
      filtered = fields.filter((f) => f.status === "missing_profile_value" || f.status === "unmatched");
    } else if (activeFilter === "suggestions") {
      filtered = fields.filter((f) => f.status === "suggestion" || f.status === "unmatched");
    }

    if (filtered.length === 0) {
      scanList.innerHTML = `<div class="empty-note">No fields in this filter.</div>`;
      return;
    }

    scanList.innerHTML = "";
    filtered.forEach((f) => {
      const card = document.createElement("div");
      card.className = "scan-card";

      const isAlreadyFilled = Boolean(f.value && f.currentValue && f.currentValue === String(f.value).trim());
      let badgeClass = "status-matched";
      let badgeText = f.status === "file_resume"
        ? (f.hasResumeData ? "Resume PDF" : "No Resume")
        : isAlreadyFilled
        ? "Filled ✓"
        : `Matched ${Math.round((f.confidence || 0) * 100)}%`;

      if (f.status === "missing_profile_value") {
        badgeClass = "status-missing";
        badgeText = "Empty";
      } else if (f.status === "suggestion" || f.status === "unmatched") {
        badgeClass = "status-suggestion";
        badgeText = f.status === "suggestion" ? "Suggestion" : "Manual";
      }

      const metaText = f.category && f.fieldLabel && f.status !== "suggestion" && f.status !== "unmatched"
        ? `${f.category} → ${f.fieldLabel}`
        : `${f.tagName || "input"} (${f.inputType || "text"})`;

      const displayValue = f.value
        ? f.value
        : f.status === "missing_profile_value"
        ? "⚠️ Not set in active profile — open Edit Profile to add"
        : f.reason || "No automatic match — use suggestions below or pick manually on page";

      const isEmptyStyle = !f.value && f.status === "missing_profile_value";

      card.innerHTML = `
        <div class="scan-card-top">
          <div class="scan-card-title-wrap">
            <span class="scan-card-label">${escapeHtml(f.pageLabel)}</span>
            <span class="scan-card-meta">${escapeHtml(metaText)}</span>
          </div>
          <span class="status-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
        </div>
        <div class="scan-card-value ${isEmptyStyle ? "is-empty" : ""}">${escapeHtml(displayValue)}</div>
      `;

      if ((f.status === "suggestion" || f.status === "unmatched") && Array.isArray(f.suggestions) && f.suggestions.length > 0) {
        const sugRow = document.createElement("div");
        sugRow.className = "scan-card-suggestions";
        f.suggestions.forEach((s) => {
          if (!s.value) return;
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "sug-chip-btn";
          chip.textContent = `Use ${s.label}: ${String(s.value).slice(0, 22)}`;
          chip.addEventListener("click", () => {
            sendTabMessage({ action: "FILL_SINGLE_FIELD", index: f.index, value: s.value }, (res) => {
              if (res && res.ok) {
                showAlert(res.message);
                scanActiveTab();
              }
            });
          });
          sugRow.appendChild(chip);
        });
        card.appendChild(sugRow);
      }

      const actionsRow = document.createElement("div");
      actionsRow.className = "scan-card-actions";

      if ((f.status === "matched" && f.value) || (f.status === "file_resume" && f.hasResumeData)) {
        const fillBtn = document.createElement("button");
        fillBtn.type = "button";
        fillBtn.className = "mini-action-btn mini-action-fill";
        fillBtn.textContent = f.status === "file_resume" ? "Attach Resume" : isAlreadyFilled ? "Refill" : "Fill Field";
        fillBtn.addEventListener("click", () => {
          sendTabMessage({ action: "FILL_SINGLE_FIELD", index: f.index }, (res) => {
            if (res && res.ok) {
              showAlert(res.message);
              scanActiveTab();
            } else if (res && res.reason) {
              showAlert(res.reason, true);
            }
          });
        });
        actionsRow.appendChild(fillBtn);
      }

      const locateBtn = document.createElement("button");
      locateBtn.type = "button";
      locateBtn.className = "mini-action-btn";
      locateBtn.textContent = "Locate ⌖";
      locateBtn.addEventListener("click", () => {
        sendTabMessage({ action: "HIGHLIGHT_FIELD", index: f.index }, () => {});
      });
      actionsRow.appendChild(locateBtn);

      card.appendChild(actionsRow);
      scanList.appendChild(card);
    });
  }

  function scanActiveTab() {
    sendTabMessage({ action: "SCAN_PAGE" }, (res) => {
      if (!res || !res.fields) return;
      lastScannedFields = res.fields;
      renderScanPreview();
    });
  }

  if (scanFilters) {
    scanFilters.querySelectorAll(".filter-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeFilter = btn.getAttribute("data-filter") || "all";
        renderScanPreview();
      });
    });
  }

  if (popoutPanelBtn) {
    popoutPanelBtn.addEventListener("click", () => {
      sendTabMessage({ action: "OPEN_FLOATING_PANEL" }, (res) => {
        if (res && res.ok) {
          window.close();
        }
      });
    });
  }

  scanBtn.addEventListener("click", scanActiveTab);

  autofillBtn.addEventListener("click", () => {
    sendTabMessage({ action: "TRIGGER_AUTOFILL" }, (res) => {
      if (res && res.summary) {
        showAlert(`Autofilled ${res.summary.filledCount} field(s)! Review the form before submitting.`);
        scanActiveTab();
      }
    });
  });

  await renderPopupState();
  scanActiveTab();
});
