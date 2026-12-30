/* ==========================================================================
   RUBONA DESTINY HIGH SCHOOL — MUBENDE
   Complete School Management System Logic
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "rubona_destiny_hs_mubende_v1";

  const CLASSES = [
    "Senior One",
    "Senior Two",
    "Senior Three",
    "Senior Four",
    "Senior Five",
    "Senior Six"
  ];

  const MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];

  const DEFAULT_ALLOWANCE_TYPES = [
    "Housing Allowance",
    "Transport Allowance",
    "Lunch / Meals",
    "Responsibility Allowance",
    "Marking / Remedial",
    "Medical Allowance",
    "Overtime / Duty"
  ];

  const TODAY = new Date();
  const CURRENT_YEAR = TODAY.getFullYear();
  const CURRENT_MONTH = MONTHS[TODAY.getMonth()];

  function guessTermFromMonth(monthName) {
    const idx = MONTHS.indexOf(monthName);
    if (idx >= 0 && idx <= 3) return "Term 1";
    if (idx >= 4 && idx <= 7) return "Term 2";
    return "Term 3";
  }

  const TERMS_ORDER = ["Term 1", "Term 2", "Term 3"];

  const DEFAULT_STATE = {
    customLogo: "",
    users: [],
    activeUserId: "",
    students: [],
    fees: [],
    staff: [],
    payroll: [],
    expenses: [],
    investments: []
  };

  let state = structuredClone(DEFAULT_STATE);
  let activeView = "overview";
  let activeFeesClass = "Senior One";
  let activeRegClass = "Senior One";
  let globalYearFilter = "ALL";
  let globalTermFilter = "ALL";
  let groupByYearTerm = true;
  let deferredInstallPrompt = null;
  let syncInProgress = false;
  let rememberedUser = null;
  const IS_DESKTOP_APP = /Electron/i.test(navigator.userAgent);
  const IS_ANDROID_APP = Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform());

  // ========================================================================
  // PERSISTENCE (INDEXEDDB VAULT + SYNC QUEUE) & UTILITIES
  // ========================================================================

  async function migrateLegacyLocalStorageIfNeeded() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.customLogo) {
          await RDHS_DB.upsertLocalRecord("settings", "customLogo", { logo: parsed.customLogo }, { summary: "Migrated school logo" });
        }
        const cols = ["students", "fees", "staff", "payroll", "expenses", "investments"];
        for (const col of cols) {
          const list = Array.isArray(parsed[col]) ? parsed[col] : [];
          for (const item of list) {
            if (item && item.id) {
              await RDHS_DB.upsertLocalRecord(col, item.id, item, { summary: `Migrated ${col} record` });
            }
          }
        }
        // Migrate any legacy user accounts by hashing passwords (never keep plaintext)
        const legacyUsers = Array.isArray(parsed.users) ? parsed.users : [];
        for (const u of legacyUsers) {
          if (u && u.username) {
            const uname = u.username.toLowerCase();
            const existing = await RDHS_DB.idbGet("users", uname).catch(() => null);
            if (!existing && u.password) {
              const { salt, hash } = await RDHS_DB.hashPassword(u.password);
              await RDHS_DB.idbPut("users", {
                id: u.id || uid(),
                username: uname,
                duty: u.duty,
                fullName: u.fullName,
                passwordSalt: salt,
                passwordHash: hash
              });
            }
          }
        }
      }
      // Scrub legacy plaintext storage once migrated into encrypted IndexedDB
      localStorage.removeItem(STORAGE_KEY);
    } catch (err) {
      console.error("Migration notice:", err);
    }
  }

  async function reloadStateFromIndexedDB() {
    const loaded = await RDHS_DB.loadAllCollections();
    const users = await RDHS_DB.idbGetAll("users").catch(() => []);
    state.customLogo = loaded.customLogo || "";
    state.students = loaded.students || [];
    state.fees = loaded.fees || [];
    state.staff = loaded.staff || [];
    state.payroll = loaded.payroll || [];
    state.expenses = loaded.expenses || [];
    state.investments = loaded.investments || [];
    // Never store password hashes or plaintext in active memory list beyond public user info
    state.users = users.map((u) => ({
      id: u.id,
      username: u.username,
      duty: u.duty,
      fullName: u.fullName
    }));
    updateSidebarBadges();
  }

  function canWriteCollection(collection) {
    const user = getActiveUser();
    if (!user) return false;
    const perms = RDHS_DB.ROLE_PERMISSIONS[user.duty];
    return Boolean(perms && perms.writeCollections.has(collection));
  }

  async function updateSyncBadge(statusOverride = null) {
    const btn = document.getElementById("btnSyncNow");
    if (!btn) return;
    const pending = await RDHS_DB.getPendingSyncCount();
    if (statusOverride === "syncing") {
      btn.textContent = "Syncing...";
      btn.className = "btn btn-blue btn-sm";
      return;
    }
    if (statusOverride === "error") {
      btn.textContent = `Sync Error (${pending} pending)`;
      btn.className = "btn btn-danger btn-sm";
      return;
    }
    if (RDHS_DB.isStandaloneOfflineHost()) {
      btn.textContent = "Independent Offline ✓";
      btn.className = "btn btn-green btn-sm";
      return;
    }
    if (!RDHS_DB.canReachServer()) {
      btn.textContent = `Offline (${pending} queued)`;
      btn.className = "btn btn-orange btn-sm";
      return;
    }
    if (pending > 0) {
      btn.textContent = `Sync: ${pending} pending`;
      btn.className = "btn btn-orange btn-sm";
    } else {
      btn.textContent = IS_DESKTOP_APP ? "Local SQLite ✓" : "Synced ✓";
      btn.className = "btn btn-green btn-sm";
    }
  }

  async function runBackgroundSync(showNotification = false) {
    if (syncInProgress) return;
    if (!getActiveUser()) return;
    syncInProgress = true;
    await updateSyncBadge("syncing");
    try {
      const res = await RDHS_DB.syncNow();
      if (res.ok) {
        await reloadStateFromIndexedDB();
        renderAll();
        await updateSyncBadge();
        if (res.conflicts && res.conflicts.length) {
          showToast(`Sync notice: ${res.conflicts.length} conflict(s) detected — server version preserved.`, "warn");
        } else if (showNotification) {
          showToast(`Synchronized with central SQLite database (${res.pulled} updated).`);
        }
      } else {
        await updateSyncBadge();
        if (showNotification && res.error) showToast(res.error, "info");
      }
    } catch (err) {
      console.error("Sync failed:", err);
      await updateSyncBadge("error");
      if (showNotification) {
        showToast(`Sync failed: ${err.message}. Local offline records are safe.`, "warn");
      }
    } finally {
      syncInProgress = false;
    }
  }

  async function persistMutation(collection, recordId, data, opts = {}) {
    await RDHS_DB.upsertLocalRecord(collection, recordId, data, opts);
    await RDHS_DB.addLocalAuditLog(
      getActiveUser(),
      opts.deleted ? "DELETE" : "SAVE",
      collection,
      recordId,
      opts.summary || `${opts.deleted ? "Deleted" : "Saved"} ${collection}`
    );
    updateSidebarBadges();
    await updateSyncBadge();
    if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
      runBackgroundSync(false);
    }
  }

  function saveState() {
    updateSidebarBadges();
    updateSyncBadge();
  }

  function uid() {
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  }

  function num(val) {
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function formatUGX(amount) {
    const val = Math.round(num(amount));
    const sign = val < 0 ? "-" : "";
    return `${sign}UGX ${Math.abs(val).toLocaleString("en-US")}`;
  }

  function formatMDY(month, day, year) {
    if (!month || !day || !year) return "—";
    return `${month} ${day}, ${year}`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function initials(name) {
    const parts = String(name || "?").trim().split(/\s+/);
    return ((parts[0]?.[0] || "") + (parts[1]?.[0] || "")).toUpperCase() || "?";
  }

  function showToast(message, type = "success") {
    const container = document.getElementById("toastContainer");
    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3400);
  }

  function compressImageFile(file, maxSize = 220) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement("canvas");
          let { width, height } = img;
          if (width > height && width > maxSize) {
            height = Math.round((height * maxSize) / width);
            width = maxSize;
          } else if (height > maxSize) {
            width = Math.round((width * maxSize) / height);
            height = maxSize;
          }
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL("image/jpeg", 0.82));
        };
        img.onerror = reject;
        img.src = e.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  // ========================================================================
  // SCHOOL LOGO RENDERER (Custom Upload -> ./logo.jpg -> Accurate SVG Crest)
  // ========================================================================

  function buildLogoSvg(idx) {
    const pathId = `rdhs-arch-${idx}`;
    return `
      <svg viewBox="0 0 220 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Rubona Destiny High School Logo">
        <defs>
          <path id="${pathId}" d="M 36,120 A 74,74 0 1,1 184,120" />
        </defs>
        <circle cx="110" cy="110" r="105" fill="#ffffff" />
        <!-- Outer Royal Blue Ring -->
        <circle cx="110" cy="110" r="95" fill="none" stroke="#1d4ed8" stroke-width="5" />
        <!-- Yellow Emblem Band -->
        <circle cx="110" cy="110" r="80" fill="none" stroke="#fde047" stroke-width="26" />
        <!-- Inner Blue Ring -->
        <circle cx="110" cy="110" r="65" fill="#ffffff" stroke="#1d4ed8" stroke-width="4" />

        <!-- Curved School Name -->
        <text fill="#0f172a" font-size="14.2" font-weight="900" letter-spacing="0.8" font-family="Segoe UI, Arial, sans-serif">
          <textPath href="#${pathId}" startOffset="50%" text-anchor="middle">RUBONA DESTINY HIGH SCHOOL</textPath>
        </text>

        <!-- Graduation Cap (Left) -->
        <g transform="translate(54,68) rotate(-14)">
          <polygon points="0,18 32,4 64,18 32,32" fill="#1e293b" stroke="#0f172a" stroke-width="1.2" />
          <path d="M13,24 L13,44 Q32,53 51,44 L51,24" fill="#334155" stroke="#0f172a" stroke-width="1.2" />
          <line x1="12" y1="20" x2="-4" y2="52" stroke="#dc2626" stroke-width="2.5" stroke-linecap="round" />
          <circle cx="-4" cy="53" r="3" fill="#facc15" />
        </g>

        <!-- Torch & Flame (Right) -->
        <g transform="translate(132,54)">
          <path d="M18,2 C10,12 6,22 14,32 C20,38 30,36 34,26 C38,16 28,8 18,2 Z" fill="#f97316" />
          <path d="M20,9 C15,15 13,22 18,28 C22,32 28,30 30,24 C32,17 25,12 20,9 Z" fill="#fde047" />
          <line x1="20" y1="31" x2="-18" y2="80" stroke="#1e293b" stroke-width="4.5" stroke-linecap="round" />
          <polygon points="14,28 26,34 19,39" fill="#0f172a" />
        </g>

        <!-- Open Book (Bottom Center) -->
        <g transform="translate(68,128)">
          <path d="M4,10 L40,14 L40,42 L4,38 Z" fill="#f8fafc" stroke="#dc2626" stroke-width="2" />
          <path d="M80,10 L44,14 L44,42 L80,38 Z" fill="#f8fafc" stroke="#dc2626" stroke-width="2" />
          <line x1="42" y1="14" x2="42" y2="43" stroke="#1e293b" stroke-width="2.2" />
          <line x1="11" y1="18" x2="34" y2="20" stroke="#cbd5e1" stroke-width="1.5" />
          <line x1="11" y1="24" x2="34" y2="26" stroke="#cbd5e1" stroke-width="1.5" />
          <line x1="11" y1="30" x2="34" y2="32" stroke="#cbd5e1" stroke-width="1.5" />
          <line x1="50" y1="20" x2="73" y2="18" stroke="#cbd5e1" stroke-width="1.5" />
          <line x1="50" y1="26" x2="73" y2="24" stroke="#cbd5e1" stroke-width="1.5" />
          <line x1="50" y1="32" x2="73" y2="30" stroke="#cbd5e1" stroke-width="1.5" />
        </g>

        <!-- Motto Ribbon Banner -->
        <g transform="translate(0, 162)">
          <polygon points="8,14 34,10 34,36 8,38 18,26" fill="#1e3a8a" />
          <polygon points="212,14 186,10 186,36 212,38 202,26" fill="#1e3a8a" />
          <path d="M24,4 Q110,20 196,4 L196,32 Q110,48 24,32 Z" fill="#1d4ed8" stroke="#1e3a8a" stroke-width="1.5" />
          <text x="110" y="27" text-anchor="middle" fill="#fde047" font-size="11.5" font-weight="800" font-family="Segoe UI, Arial, sans-serif">
            "Motto: Strive For Success"
          </text>
        </g>
      </svg>
    `;
  }

  function renderSchoolLogos() {
    const slots = document.querySelectorAll(".school-logo-slot");
    slots.forEach((slot, idx) => {
      if (state.customLogo) {
        slot.innerHTML = `<img src="${state.customLogo}" alt="Rubona Destiny High School Logo" />`;
      } else {
        slot.innerHTML = "";
        const img = document.createElement("img");
        img.src = "./logo.jpg";
        img.alt = "Rubona Destiny High School Logo";
        img.onerror = () => {
          slot.innerHTML = buildLogoSvg(idx);
        };
        slot.appendChild(img);
      }
    });
  }

  // ========================================================================
  // SELECTORS & FORM HELPERS
  // ========================================================================

  function populateMonthSelect(selectEl, selectedMonth = CURRENT_MONTH, includeAll = false) {
    if (!selectEl) return;
    const opts = includeAll ? [`<option value="ALL">All Months</option>`] : [];
    MONTHS.forEach((m) => {
      opts.push(`<option value="${m}" ${m === selectedMonth ? "selected" : ""}>${m}</option>`);
    });
    selectEl.innerHTML = opts.join("");
  }

  function populateClassSelect(selectEl, selectedClass = "Senior One") {
    if (!selectEl) return;
    selectEl.innerHTML = CLASSES.map(
      (c) => `<option value="${c}" ${c === selectedClass ? "selected" : ""}>${c}</option>`
    ).join("");
  }

  function populateYearFilter(selectEl, records, dateField = "year") {
    if (!selectEl) return;
    const years = new Set([CURRENT_YEAR]);
    records.forEach((r) => {
      const y = dateField === "payYear" ? r.payYear : r.year;
      if (y) years.add(Number(y));
    });
    const sorted = Array.from(years).sort((a, b) => b - a);
    const currentVal = selectEl.value || "ALL";
    selectEl.innerHTML =
      `<option value="ALL">All Years</option>` +
      sorted.map((y) => `<option value="${y}">${y}</option>`).join("");
    if (Array.from(selectEl.options).some((o) => o.value === currentVal)) {
      selectEl.value = currentVal;
    }
  }

  // ========================================================================
  // NAVIGATION & VIEW SWITCHING
  // ========================================================================

  window.switchView = function switchView(viewName) {
    const user = getActiveUser();
    if (user) {
      const perms = RDHS_DB.ROLE_PERMISSIONS[user.duty];
      if (perms && !perms.views.has(viewName)) {
        showToast(`${user.duty} role does not have permission to open this section.`, "warn");
        return;
      }
    }
    activeView = viewName;
    document.querySelectorAll(".view-section").forEach((sec) => {
      sec.classList.toggle("active", sec.id === `view-${viewName}`);
    });
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === viewName);
    });
    document.getElementById("sidebar").classList.remove("open");

    const titles = {
      overview: ["Dashboard Overview", "Live school summary across academics, staff, expenses & finances"],
      students: ["Students — Fees & Payments", "Manage Senior One to Senior Six termly fees and balances"],
      "student-reg": ["Student Registration", "Enroll and manage student profiles from Senior One to Senior Six"],
      "staff-reg": ["Staff Registration", "Teaching and non-teaching staff directory for Mubende campus"],
      "staff-pay": ["Staff Payment & Allowances", "Daily attendance pay, allowances, salary advances & balances"],
      expenses: ["School Expenses", "Track daily operational expenditures with automatic totals"],
      administration: ["Administration & Profit/Loss", "Capital invested, class fee totals, staff costs, expenses & profit/loss"]
    };
    const [title, sub] = titles[viewName] || titles.overview;
    document.getElementById("pageTitle").textContent = `RUBONA DESTINY HIGH SCHOOL — ${title}`;
    document.getElementById("pageSubtitle").textContent = sub;

    renderAll();
  };

  function updateSidebarBadges() {
    document.getElementById("badge-fees").textContent = state.fees.length;
    document.getElementById("badge-students").textContent = state.students.length;
    document.getElementById("badge-staff").textContent = state.staff.length;
    document.getElementById("badge-payroll").textContent = state.payroll.length;
    document.getElementById("badge-expenses").textContent = state.expenses.length;
  }

  // ========================================================================
  // GLOBAL ACADEMIC YEAR & TERM HELPERS
  // ========================================================================

  function matchesGlobalPeriod(recYear, recTerm) {
    if (globalYearFilter !== "ALL" && String(recYear || CURRENT_YEAR) !== String(globalYearFilter)) return false;
    if (globalTermFilter !== "ALL" && (recTerm || "Term 1") !== globalTermFilter) return false;
    return true;
  }

  function groupRecordsByYearTerm(records, getYearFn, getTermFn) {
    const map = new Map();
    records.forEach((rec) => {
      const y = Number(getYearFn(rec)) || CURRENT_YEAR;
      const t = getTermFn(rec) || "Term 1";
      const key = `${y}__${t}`;
      if (!map.has(key)) map.set(key, { year: y, term: t, items: [] });
      map.get(key).items.push(rec);
    });
    return Array.from(map.values()).sort((a, b) => {
      if (b.year !== a.year) return b.year - a.year;
      return TERMS_ORDER.indexOf(a.term) - TERMS_ORDER.indexOf(b.term);
    });
  }

  function collectAllYearTermPairs() {
    const set = new Set();
    const add = (y, t) => {
      if (y && t) set.add(`${Number(y)}__${t}`);
    };
    state.students.forEach((s) => add(s.year || CURRENT_YEAR, s.term || "Term 1"));
    state.fees.forEach((f) => add(f.year, f.term));
    state.payroll.forEach((p) => add(p.payYear, p.term));
    state.expenses.forEach((e) => add(e.year, e.term));
    state.investments.forEach((i) => add(i.year, i.term));

    return Array.from(set)
      .map((k) => {
        const [y, t] = k.split("__");
        return { year: Number(y), term: t };
      })
      .filter((p) => matchesGlobalPeriod(p.year, p.term))
      .sort((a, b) => {
        if (b.year !== a.year) return b.year - a.year;
        return TERMS_ORDER.indexOf(a.term) - TERMS_ORDER.indexOf(b.term);
      });
  }

  function populateGlobalYearFilter() {
    const sel = document.getElementById("globalYearFilter");
    if (!sel) return;
    const years = new Set([CURRENT_YEAR]);
    state.students.forEach((s) => { if (s.year) years.add(Number(s.year)); });
    state.fees.forEach((f) => { if (f.year) years.add(Number(f.year)); });
    state.payroll.forEach((p) => { if (p.payYear) years.add(Number(p.payYear)); });
    state.expenses.forEach((e) => { if (e.year) years.add(Number(e.year)); });
    state.investments.forEach((i) => { if (i.year) years.add(Number(i.year)); });
    const sorted = Array.from(years).sort((a, b) => b - a);
    sel.innerHTML = `<option value="ALL">All Academic Years</option>` +
      sorted.map((y) => `<option value="${y}">${y}</option>`).join("");
    if (Array.from(sel.options).some((o) => o.value === String(globalYearFilter))) {
      sel.value = String(globalYearFilter);
    } else {
      globalYearFilter = "ALL";
      sel.value = "ALL";
    }
    const label = document.getElementById("periodSummaryLabel");
    if (label) {
      const yTxt = globalYearFilter === "ALL" ? "All Years" : globalYearFilter;
      const tTxt = globalTermFilter === "ALL" ? "All Terms" : globalTermFilter;
      label.textContent = `Showing: ${yTxt} • ${tTxt} (${groupByYearTerm ? "Arranged Separately" : "Combined List"})`;
    }
  }

  // ========================================================================
  // 1. OVERVIEW RENDERER
  // ========================================================================

  function renderOverview() {
    const studentsScoped = state.students.filter((s) => matchesGlobalPeriod(s.year || CURRENT_YEAR, s.term || "Term 1"));
    const feesScoped = state.fees.filter((f) => matchesGlobalPeriod(f.year, f.term));
    const payrollScoped = state.payroll.filter((p) => matchesGlobalPeriod(p.payYear, p.term));
    const expensesScoped = state.expenses.filter((e) => matchesGlobalPeriod(e.year, e.term));
    const investedScoped = state.investments.filter((i) => matchesGlobalPeriod(i.year, i.term));

    const totalStudents = studentsScoped.length;
    const totalStaff = state.staff.length;
    const totalFeesPaid = feesScoped.reduce((s, f) => s + num(f.amountPaid), 0);
    const totalFeeBalance = feesScoped.reduce((s, f) => s + Math.max(0, num(f.totalFees) - num(f.amountPaid)), 0);
    const totalStaffGross = payrollScoped.reduce((s, p) => s + num(p.monthlyPay) + num(p.totalAllowances), 0);
    const totalExpenses = expensesScoped.reduce((s, e) => s + num(e.amount), 0);
    const totalInvested = investedScoped.reduce((s, i) => s + num(i.amount), 0);
    const operatingNet = totalFeesPaid - (totalStaffGross + totalExpenses);

    document.getElementById("overviewKpis").innerHTML = `
      <div class="kpi-card kpi-blue">
        <span class="kpi-label">Registered Students</span>
        <span class="kpi-value">${totalStudents}</span>
        <span class="kpi-sub">Across Senior One – Senior Six</span>
      </div>
      <div class="kpi-card kpi-green">
        <span class="kpi-label">Total Fees Collected</span>
        <span class="kpi-value">${formatUGX(totalFeesPaid)}</span>
        <span class="kpi-sub">Outstanding Balance: ${formatUGX(totalFeeBalance)}</span>
      </div>
      <div class="kpi-card kpi-black">
        <span class="kpi-label">Registered Staff</span>
        <span class="kpi-value">${totalStaff}</span>
        <span class="kpi-sub">Staff Cost: ${formatUGX(totalStaffGross)}</span>
      </div>
      <div class="kpi-card kpi-orange">
        <span class="kpi-label">Total Expenses</span>
        <span class="kpi-value">${formatUGX(totalExpenses)}</span>
        <span class="kpi-sub">Capital Invested: ${formatUGX(totalInvested)}</span>
      </div>
      <div class="kpi-card ${operatingNet >= 0 ? "kpi-green" : "kpi-red"}">
        <span class="kpi-label">${operatingNet >= 0 ? "Operating Profit Made" : "Operating Loss Made"}</span>
        <span class="kpi-value">${formatUGX(operatingNet)}</span>
        <span class="kpi-sub">Fees Paid minus Staff &amp; Expenses</span>
      </div>
    `;

    // Class bar chart
    const classTotals = CLASSES.map((cls) => {
      const paid = feesScoped.filter((f) => f.className === cls).reduce((s, f) => s + num(f.amountPaid), 0);
      const count = studentsScoped.filter((st) => st.className === cls).length;
      return { cls, paid, count };
    });
    const maxPaid = Math.max(1, ...classTotals.map((c) => c.paid));

    document.getElementById("overviewClassChart").innerHTML = classTotals
      .map((item) => {
        const pct = Math.round((item.paid / maxPaid) * 100);
        return `
          <div class="bar-row">
            <strong>${item.cls} <small style="color:var(--text-muted)">(${item.count})</small></strong>
            <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
            <span class="num" style="font-weight:700;">${formatUGX(item.paid)}</span>
          </div>
        `;
      })
      .join("");

    document.getElementById("overviewFinanceSummary").innerHTML = `
      <div style="display:flex; flex-direction:column; gap:10px; font-size:0.9rem;">
        <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border);">
          <span>Total Fees Paid by Students</span>
          <strong style="color:var(--green);">${formatUGX(totalFeesPaid)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border);">
          <span>Amount Invested (Capital)</span>
          <strong style="color:var(--light-blue-dark);">${formatUGX(totalInvested)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border);">
          <span>Total Staff Payments + Allowances</span>
          <strong style="color:var(--orange-dark);">${formatUGX(totalStaffGross)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--border);">
          <span>Total School Expenses</span>
          <strong style="color:var(--orange-dark);">${formatUGX(totalExpenses)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; padding:10px 12px; border-radius:8px; background:${operatingNet >= 0 ? "var(--green-soft)" : "var(--orange-soft)"};">
          <strong>${operatingNet >= 0 ? "PROFIT MADE (Operating)" : "LOSS MADE (Operating)"}</strong>
          <strong>${formatUGX(operatingNet)}</strong>
        </div>
      </div>
    `;

    // Separate Year & Term overview table
    const pairs = collectAllYearTermPairs();
    const ytBody = document.getElementById("overviewYearTermBody");
    if (!pairs.length) {
      ytBody.innerHTML = `<tr><td colspan="6"><div class="empty-state"><strong>No records yet</strong>Add students, fees, staff payments, or expenses to see them arranged by Year &amp; Term.</div></td></tr>`;
      return;
    }
    ytBody.innerHTML = pairs
      .map(({ year, term }) => {
        const stuCount = state.students.filter((s) => Number(s.year || CURRENT_YEAR) === year && (s.term || "Term 1") === term).length;
        const feeSum = state.fees.filter((f) => Number(f.year) === year && f.term === term).reduce((s, f) => s + num(f.amountPaid), 0);
        const paySum = state.payroll.filter((p) => Number(p.payYear) === year && p.term === term).reduce((s, p) => s + num(p.monthlyPay) + num(p.totalAllowances), 0);
        const expSum = state.expenses.filter((e) => Number(e.year) === year && e.term === term).reduce((s, e) => s + num(e.amount), 0);
        const pl = feeSum - (paySum + expSum);
        return `
          <tr>
            <td><span class="badge badge-black">${year}</span> <span class="badge badge-blue">${escapeHtml(term)}</span></td>
            <td class="num">${stuCount}</td>
            <td class="num" style="color:var(--green); font-weight:700;">${formatUGX(feeSum)}</td>
            <td class="num" style="color:var(--orange-dark);">${formatUGX(paySum)}</td>
            <td class="num" style="color:var(--orange-dark);">${formatUGX(expSum)}</td>
            <td class="num" style="font-weight:800; color:${pl >= 0 ? "var(--green)" : "var(--red)"};">${pl >= 0 ? "PROFIT " : "LOSS "}${formatUGX(pl)}</td>
          </tr>
        `;
      })
      .join("");
  }

  // ========================================================================
  // 2. STUDENTS (FEES) MODULE (S1 - S6)
  // ========================================================================

  function renderClassTabs(containerId, activeClass, countMap, onSelect) {
    const container = document.getElementById(containerId);
    const totalAll = Object.values(countMap).reduce((a, b) => a + b, 0);
    const tabs = [
      `<button type="button" class="class-tab ${activeClass === "ALL" ? "active" : ""}" data-cls="ALL">All Classes <span class="tab-count">${totalAll}</span></button>`,
      ...CLASSES.map(
        (cls) =>
          `<button type="button" class="class-tab ${activeClass === cls ? "active" : ""}" data-cls="${cls}">${cls} <span class="tab-count">${countMap[cls] || 0}</span></button>`
      )
    ];
    container.innerHTML = tabs.join("");
    container.querySelectorAll(".class-tab").forEach((btn) => {
      btn.addEventListener("click", () => onSelect(btn.dataset.cls));
    });
  }

  function updateFeeBalancePreview() {
    const total = num(document.getElementById("feeTotal").value);
    const paid = num(document.getElementById("feePaid").value);
    const balance = total - paid;
    const display = document.getElementById("feeBalanceDisplay");
    display.value = formatUGX(balance);
    display.classList.toggle("warn", balance > 0);
  }

  function refreshFeeStudentDropdown() {
    const cls = document.getElementById("feeClass").value;
    const select = document.getElementById("feeStudentSelect");
    const matching = state.students.filter((s) => s.className === cls);
    const others = state.students.filter((s) => s.className !== cls);

    let html = `<option value="">-- Type manually or pick registered student --</option>`;
    if (matching.length) {
      html += `<optgroup label="${cls} Students">` +
        matching.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.sponsorship)})</option>`).join("") +
        `</optgroup>`;
    }
    if (others.length) {
      html += `<optgroup label="Other Classes">` +
        others.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} — ${s.className}</option>`).join("") +
        `</optgroup>`;
    }
    select.innerHTML = html;
  }

  function resetFeeForm() {
    document.getElementById("feesForm").reset();
    document.getElementById("feeId").value = "";
    document.getElementById("feesEditBadge").style.display = "none";
    document.getElementById("feeClass").value = activeFeesClass === "ALL" ? "Senior One" : activeFeesClass;
    document.getElementById("feeYear").value = CURRENT_YEAR;
    document.getElementById("feeTerm").value = guessTermFromMonth(CURRENT_MONTH);
    populateMonthSelect(document.getElementById("feePayMonth"), CURRENT_MONTH);
    document.getElementById("feePayDay").value = TODAY.getDate();
    document.getElementById("feePayYear").value = CURRENT_YEAR;
    document.getElementById("feesFormTitle").textContent = `Record Student Fee Payment — ${document.getElementById("feeClass").value}`;
    refreshFeeStudentDropdown();
    updateFeeBalancePreview();
  }

  function renderFeesModule() {
    const countMap = {};
    CLASSES.forEach((c) => {
      countMap[c] = state.fees.filter((f) => f.className === c).length;
    });

    renderClassTabs("feesClassTabs", activeFeesClass, countMap, (cls) => {
      activeFeesClass = cls;
      if (cls !== "ALL" && !document.getElementById("feeId").value) {
        document.getElementById("feeClass").value = cls;
        document.getElementById("feesFormTitle").textContent = `Record Student Fee Payment — ${cls}`;
        refreshFeeStudentDropdown();
      }
      renderFeesModule();
    });

    populateYearFilter(document.getElementById("feeFilterYear"), state.fees, "year");

    const search = document.getElementById("feeSearch").value.trim().toLowerCase();
    const filterTerm = document.getElementById("feeFilterTerm").value;
    const filterYear = document.getElementById("feeFilterYear").value;

    const filtered = state.fees.filter((f) => {
      if (!matchesGlobalPeriod(f.year, f.term)) return false;
      if (activeFeesClass !== "ALL" && f.className !== activeFeesClass) return false;
      if (filterTerm !== "ALL" && f.term !== filterTerm) return false;
      if (filterYear !== "ALL" && String(f.year) !== String(filterYear)) return false;
      if (search && !`${f.studentName} ${f.sponsorship} ${f.className}`.toLowerCase().includes(search)) return false;
      return true;
    });

    const sumTotal = filtered.reduce((s, f) => s + num(f.totalFees), 0);
    const sumPaid = filtered.reduce((s, f) => s + num(f.amountPaid), 0);
    const sumBal = filtered.reduce((s, f) => s + (num(f.totalFees) - num(f.amountPaid)), 0);

    document.getElementById("feesTableTitle").textContent =
      activeFeesClass === "ALL" ? "Student Fee Records — All Classes (S1–S6)" : `Student Fee Records — ${activeFeesClass}`;

    document.getElementById("feesClassKpis").innerHTML = `
      <div class="kpi-card kpi-blue">
        <span class="kpi-label">${activeFeesClass === "ALL" ? "All Classes" : activeFeesClass} Records</span>
        <span class="kpi-value">${filtered.length}</span>
        <span class="kpi-sub">Matching fee entries</span>
      </div>
      <div class="kpi-card kpi-black">
        <span class="kpi-label">Total Fees Billed</span>
        <span class="kpi-value">${formatUGX(sumTotal)}</span>
        <span class="kpi-sub">Expected fees total</span>
      </div>
      <div class="kpi-card kpi-green">
        <span class="kpi-label">Total Amount Paid</span>
        <span class="kpi-value">${formatUGX(sumPaid)}</span>
        <span class="kpi-sub">Collected fees</span>
      </div>
      <div class="kpi-card kpi-orange">
        <span class="kpi-label">Total Balance</span>
        <span class="kpi-value">${formatUGX(sumBal)}</span>
        <span class="kpi-sub">Remaining to be cleared</span>
      </div>
    `;

    const tbody = document.getElementById("feesTableBody");
    const tfoot = document.getElementById("feesTableFoot");

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="10"><div class="empty-state"><strong>No fee records found</strong>Add a student fee payment above for ${activeFeesClass === "ALL" ? "any class" : activeFeesClass}.</div></td></tr>`;
      tfoot.innerHTML = "";
      return;
    }

    const renderFeeRow = (f) => {
      const bal = num(f.totalFees) - num(f.amountPaid);
      let statusBadge = `<span class="badge badge-green">Cleared</span>`;
      if (bal > 0 && num(f.amountPaid) > 0) statusBadge = `<span class="badge badge-orange">Partial</span>`;
      else if (bal > 0 && num(f.amountPaid) === 0) statusBadge = `<span class="badge badge-red">Unpaid</span>`;
      else if (bal < 0) statusBadge = `<span class="badge badge-blue">Credit</span>`;

      return `
        <tr>
          <td><span class="badge badge-black">${escapeHtml(f.className)}</span></td>
          <td><strong>${escapeHtml(f.term)}</strong><br><small style="color:var(--text-muted)">${escapeHtml(f.year)}</small></td>
          <td><strong>${escapeHtml(f.studentName)}</strong>${f.sex ? `<br><small style="color:var(--text-muted)">Sex: ${escapeHtml(f.sex)}</small>` : ""}</td>
          <td><span class="badge badge-blue">${escapeHtml(f.sponsorship)}</span></td>
          <td class="num">${formatUGX(f.totalFees)}</td>
          <td class="num" style="color:var(--green); font-weight:700;">${formatUGX(f.amountPaid)}</td>
          <td class="num" style="color:${bal > 0 ? "var(--orange-dark)" : "var(--green)"}; font-weight:800;">${formatUGX(bal)}</td>
          <td>${escapeHtml(formatMDY(f.payMonth, f.payDay, f.payYear))}</td>
          <td>${statusBadge}</td>
          <td class="no-print" style="white-space:nowrap;">
            <button class="btn btn-green btn-sm" onclick="viewFeeReceipt('${f.id}')">Receipt</button>
            <button class="btn btn-blue btn-sm" onclick="editFee('${f.id}')">Edit</button>
            <button class="btn btn-danger btn-sm" onclick="deleteFee('${f.id}')">Del</button>
          </td>
        </tr>
      `;
    };

    if (groupByYearTerm) {
      const groups = groupRecordsByYearTerm(filtered, (f) => f.year, (f) => f.term);
      tbody.innerHTML = groups
        .map((g) => {
          const gTotal = g.items.reduce((s, f) => s + num(f.totalFees), 0);
          const gPaid = g.items.reduce((s, f) => s + num(f.amountPaid), 0);
          const gBal = g.items.reduce((s, f) => s + (num(f.totalFees) - num(f.amountPaid)), 0);
          return `
            <tr class="group-header-row">
              <td colspan="10">YEAR ${g.year} — ${escapeHtml(g.term)} <span class="grp-pill">${g.items.length} Student(s)</span></td>
            </tr>
            ${g.items.map(renderFeeRow).join("")}
            <tr class="group-subtotal-row">
              <td colspan="4">${g.year} • ${escapeHtml(g.term)} Subtotal</td>
              <td class="num">${formatUGX(gTotal)}</td>
              <td class="num">${formatUGX(gPaid)}</td>
              <td class="num">${formatUGX(gBal)}</td>
              <td colspan="3"></td>
            </tr>
          `;
        })
        .join("");
    } else {
      tbody.innerHTML = filtered.map(renderFeeRow).join("");
    }

    tfoot.innerHTML = `
      <tr>
        <td colspan="4">TOTAL (${filtered.length} records)</td>
        <td class="num">${formatUGX(sumTotal)}</td>
        <td class="num">${formatUGX(sumPaid)}</td>
        <td class="num">${formatUGX(sumBal)}</td>
        <td colspan="3"></td>
      </tr>
    `;
  }

  window.editFee = function (id) {
    const f = state.fees.find((x) => x.id === id);
    if (!f) return;
    document.getElementById("feeId").value = f.id;
    document.getElementById("feeClass").value = f.className;
    refreshFeeStudentDropdown();
    document.getElementById("feeStudentSelect").value = f.studentId || "";
    document.getElementById("feeTerm").value = f.term;
    document.getElementById("feeYear").value = f.year;
    document.getElementById("feeStudentName").value = f.studentName;
    document.getElementById("feeSex").value = f.sex || "Male";
    document.getElementById("feeSponsorship").value = f.sponsorship;
    document.getElementById("feeTotal").value = f.totalFees;
    document.getElementById("feePaid").value = f.amountPaid;
    document.getElementById("feePayMonth").value = f.payMonth;
    document.getElementById("feePayDay").value = f.payDay;
    document.getElementById("feePayYear").value = f.payYear;
    document.getElementById("feesEditBadge").style.display = "inline-block";
    document.getElementById("feesFormTitle").textContent = `Editing Fee Record — ${f.studentName}`;
    updateFeeBalancePreview();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  window.deleteFee = async function (id) {
    if (!canWriteCollection("fees")) {
      showToast("Your role does not allow deleting fee records.", "warn");
      return;
    }
    if (!confirm("Delete this fee record?")) return;
    const item = state.fees.find((x) => x.id === id);
    state.fees = state.fees.filter((x) => x.id !== id);
    await persistMutation("fees", id, item || { id }, { deleted: true, summary: `Deleted fee record for ${item?.studentName || id}` });
    renderAll();
    showToast("Fee record deleted.", "warn");
  };

  window.viewFeeReceipt = function (id) {
    const f = state.fees.find((x) => x.id === id);
    if (!f) return;
    const bal = num(f.totalFees) - num(f.amountPaid);
    openModal(
      "Official School Fee Receipt",
      `
      <div style="border:2px solid var(--black); border-radius:12px; padding:20px;">
        <div style="display:flex; align-items:center; gap:14px; border-bottom:2px solid var(--orange); padding-bottom:12px; margin-bottom:16px;">
          <div class="topbar-crest school-logo-slot" style="width:62px; height:62px;"></div>
          <div>
            <h2 style="font-size:1.1rem; color:var(--black);">RUBONA DESTINY HIGH SCHOOL — MUBENDE</h2>
            <p style="font-size:0.82rem; color:var(--text-muted);">"Motto: Strive For Success" &bull; Official Fees Payment Receipt</p>
          </div>
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:0.9rem; margin-bottom:16px;">
          <div><strong>Student Name:</strong> ${escapeHtml(f.studentName)}</div>
          <div><strong>Sex:</strong> ${escapeHtml(f.sex || "—")}</div>
          <div><strong>Class:</strong> ${escapeHtml(f.className)}</div>
          <div><strong>Term / Year:</strong> ${escapeHtml(f.term)} (${escapeHtml(f.year)})</div>
          <div><strong>Sponsorship:</strong> ${escapeHtml(f.sponsorship)}</div>
          <div><strong>Date of Payment:</strong> ${escapeHtml(formatMDY(f.payMonth, f.payDay, f.payYear))}</div>
          <div><strong>Receipt Ref:</strong> ${escapeHtml(f.id.toUpperCase())}</div>
        </div>
        <table style="min-width:100%; border:1px solid var(--border);">
          <thead><tr><th>Description</th><th class="num">Amount</th></tr></thead>
          <tbody>
            <tr><td>Total Term Fees</td><td class="num">${formatUGX(f.totalFees)}</td></tr>
            <tr><td>Amount Paid</td><td class="num" style="color:var(--green); font-weight:800;">${formatUGX(f.amountPaid)}</td></tr>
            <tr><td><strong>Remaining Balance</strong></td><td class="num" style="color:${bal > 0 ? "var(--orange-dark)" : "var(--green)"}; font-weight:800;">${formatUGX(bal)}</td></tr>
          </tbody>
        </table>
      </div>
      `
    );
    renderSchoolLogos();
  };

  // ========================================================================
  // 3. STUDENT REGISTRATION MODULE (S1 - S6)
  // ========================================================================

  function resetStudentRegForm() {
    document.getElementById("studentRegForm").reset();
    document.getElementById("stuId").value = "";
    document.getElementById("stuPhotoData").value = "";
    document.getElementById("stuPhotoPreview").innerHTML = "No Photo";
    document.getElementById("regEditBadge").style.display = "none";
    document.getElementById("stuClass").value = activeRegClass === "ALL" ? "Senior One" : activeRegClass;
    document.getElementById("stuTerm").value = guessTermFromMonth(CURRENT_MONTH);
    document.getElementById("stuYear").value = CURRENT_YEAR;
    document.getElementById("stuNationality").value = "Ugandan";
    document.getElementById("stuDistrict").value = "Mubende";
    populateMonthSelect(document.getElementById("stuDobMonth"), "January");
    document.getElementById("regFormTitle").textContent = `Register New Student — ${document.getElementById("stuClass").value}`;
  }

  function renderStudentRegModule() {
    const countMap = {};
    CLASSES.forEach((c) => {
      countMap[c] = state.students.filter((s) => s.className === c).length;
    });

    renderClassTabs("regClassTabs", activeRegClass, countMap, (cls) => {
      activeRegClass = cls;
      if (cls !== "ALL" && !document.getElementById("stuId").value) {
        document.getElementById("stuClass").value = cls;
        document.getElementById("regFormTitle").textContent = `Register New Student — ${cls}`;
      }
      renderStudentRegModule();
    });

    const search = document.getElementById("stuSearch").value.trim().toLowerCase();
    const sponsorFilter = document.getElementById("stuFilterSponsor").value;

    const filtered = state.students.filter((s) => {
      if (!matchesGlobalPeriod(s.year || CURRENT_YEAR, s.term || "Term 1")) return false;
      if (activeRegClass !== "ALL" && s.className !== activeRegClass) return false;
      if (sponsorFilter !== "ALL" && s.sponsorship !== sponsorFilter) return false;
      if (search) {
        const hay = `${s.name} ${s.nin} ${s.lin} ${s.father} ${s.mother} ${s.guardian} ${s.district} ${s.subcounty} ${s.village} ${s.year || ""} ${s.term || ""}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    document.getElementById("regTableTitle").textContent =
      activeRegClass === "ALL" ? `Registered Students — All Classes (${filtered.length})` : `Registered Students — ${activeRegClass} (${filtered.length})`;

    const tbody = document.getElementById("studentRegTableBody");
    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="9"><div class="empty-state"><strong>No students registered in this view</strong>Use the registration form above to add students.</div></td></tr>`;
      return;
    }

    const renderStudentRow = (s) => {
      const parents = [
        s.father ? `F: ${escapeHtml(s.father)}` : "",
        s.mother ? `M: ${escapeHtml(s.mother)}` : "",
        s.guardian ? `G: ${escapeHtml(s.guardian)}` : ""
      ]
        .filter(Boolean)
        .join("<br>");

      const avatar = s.photo
        ? `<img src="${s.photo}" alt="${escapeHtml(s.name)}" />`
        : escapeHtml(initials(s.name));

      return `
        <tr>
          <td>
            <div class="avatar-cell">
              <div class="avatar-thumb">${avatar}</div>
              <div><strong>${escapeHtml(s.name)}</strong>${s.sex ? `<br><small style="color:var(--text-muted)">Sex: ${escapeHtml(s.sex)}</small>` : ""}</div>
            </div>
          </td>
          <td><span class="badge badge-black">${escapeHtml(s.className)}</span><br><small style="color:var(--text-muted)">${escapeHtml(s.term || "Term 1")} • ${escapeHtml(s.year || CURRENT_YEAR)}</small></td>
          <td>
            <small><strong>NIN:</strong> ${escapeHtml(s.nin || "—")}</small><br>
            <small><strong>LIN:</strong> ${escapeHtml(s.lin || "—")}</small>
          </td>
          <td>${escapeHtml(formatMDY(s.dobMonth, s.dobDay, s.dobYear))}</td>
          <td><small>${parents || "—"}</small></td>
          <td>${escapeHtml(s.parentContact)}</td>
          <td><span class="badge badge-blue">${escapeHtml(s.sponsorship)}</span></td>
          <td><small>${escapeHtml(s.nationality)}, ${escapeHtml(s.district)}<br>${escapeHtml(s.subcounty)} / ${escapeHtml(s.village)}</small></td>
          <td class="no-print" style="white-space:nowrap;">
            <button class="btn btn-green btn-sm" onclick="viewStudentProfile('${s.id}')">View</button>
            <button class="btn btn-blue btn-sm" onclick="editStudent('${s.id}')">Edit</button>
            <button class="btn btn-danger btn-sm" onclick="deleteStudent('${s.id}')">Del</button>
          </td>
        </tr>
      `;
    };

    if (groupByYearTerm) {
      const groups = groupRecordsByYearTerm(filtered, (s) => s.year || CURRENT_YEAR, (s) => s.term || "Term 1");
      tbody.innerHTML = groups
        .map(
          (g) => `
          <tr class="group-header-row">
            <td colspan="9">YEAR ${g.year} — ${escapeHtml(g.term)} <span class="grp-pill">${g.items.length} Registered Student(s)</span></td>
          </tr>
          ${g.items.map(renderStudentRow).join("")}
        `
        )
        .join("");
    } else {
      tbody.innerHTML = filtered.map(renderStudentRow).join("");
    }
  }

  window.editStudent = function (id) {
    const s = state.students.find((x) => x.id === id);
    if (!s) return;
    document.getElementById("stuId").value = s.id;
    document.getElementById("stuClass").value = s.className;
    document.getElementById("stuTerm").value = s.term || "Term 1";
    document.getElementById("stuYear").value = s.year || CURRENT_YEAR;
    document.getElementById("stuName").value = s.name;
    document.getElementById("stuSex").value = s.sex || "Male";
    document.getElementById("stuNin").value = s.nin || "";
    document.getElementById("stuLin").value = s.lin || "";
    document.getElementById("stuDobMonth").value = s.dobMonth;
    document.getElementById("stuDobDay").value = s.dobDay;
    document.getElementById("stuDobYear").value = s.dobYear;
    document.getElementById("stuFather").value = s.father || "";
    document.getElementById("stuMother").value = s.mother || "";
    document.getElementById("stuGuardian").value = s.guardian || "";
    document.getElementById("stuParentContact").value = s.parentContact;
    document.getElementById("stuSponsorship").value = s.sponsorship;
    document.getElementById("stuNationality").value = s.nationality;
    document.getElementById("stuDistrict").value = s.district;
    document.getElementById("stuSubcounty").value = s.subcounty;
    document.getElementById("stuVillage").value = s.village;
    document.getElementById("stuPhotoData").value = s.photo || "";
    document.getElementById("stuPhotoPreview").innerHTML = s.photo ? `<img src="${s.photo}" alt="Preview" />` : "No Photo";
    document.getElementById("regEditBadge").style.display = "inline-block";
    document.getElementById("regFormTitle").textContent = `Editing Student — ${s.name}`;
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  window.deleteStudent = async function (id) {
    if (!canWriteCollection("students")) {
      showToast("Your role does not allow deleting student records.", "warn");
      return;
    }
    if (!confirm("Delete this registered student?")) return;
    const item = state.students.find((x) => x.id === id);
    state.students = state.students.filter((x) => x.id !== id);
    await persistMutation("students", id, item || { id }, { deleted: true, summary: `Deleted student ${item?.name || id}` });
    renderAll();
    showToast("Student deleted.", "warn");
  };

  window.viewStudentProfile = function (id) {
    const s = state.students.find((x) => x.id === id);
    if (!s) return;
    const avatar = s.photo
      ? `<img src="${s.photo}" style="width:100%; height:100%; object-fit:cover;" />`
      : `<span style="font-size:1.5rem; font-weight:800;">${escapeHtml(initials(s.name))}</span>`;

    openModal(
      `Student Profile — ${s.name}`,
      `
      <div style="display:flex; gap:18px; align-items:center; margin-bottom:16px; padding-bottom:14px; border-bottom:2px solid var(--light-blue);">
        <div style="width:92px; height:92px; border-radius:12px; border:2px solid var(--black); overflow:hidden; display:flex; align-items:center; justify-content:center; background:var(--light-blue-soft); flex-shrink:0;">
          ${avatar}
        </div>
        <div>
          <h2 style="margin-bottom:4px;">${escapeHtml(s.name)}</h2>
          <span class="badge badge-black">${escapeHtml(s.className)}</span>
          <span class="badge badge-green">${escapeHtml(s.term || "Term 1")} &bull; ${escapeHtml(s.year || CURRENT_YEAR)}</span>
          ${s.sex ? `<span class="badge badge-orange">${escapeHtml(s.sex)}</span>` : ""}
          <span class="badge badge-blue">${escapeHtml(s.sponsorship)}</span>
        </div>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:0.9rem;">
        <div><strong>NIN:</strong> ${escapeHtml(s.nin || "—")}</div>
        <div><strong>LIN:</strong> ${escapeHtml(s.lin || "—")}</div>
        <div><strong>Date of Birth:</strong> ${escapeHtml(formatMDY(s.dobMonth, s.dobDay, s.dobYear))}</div>
        <div><strong>Parents' Contact:</strong> ${escapeHtml(s.parentContact)}</div>
        <div><strong>Father's Name:</strong> ${escapeHtml(s.father || "—")}</div>
        <div><strong>Mother's Name:</strong> ${escapeHtml(s.mother || "—")}</div>
        <div><strong>Guardian's Name:</strong> ${escapeHtml(s.guardian || "—")}</div>
        <div><strong>Nationality:</strong> ${escapeHtml(s.nationality)}</div>
        <div><strong>District:</strong> ${escapeHtml(s.district)}</div>
        <div><strong>Subcounty / Village:</strong> ${escapeHtml(s.subcounty)} / ${escapeHtml(s.village)}</div>
      </div>
      `
    );
  };

  // ========================================================================
  // 4. STAFF REGISTRATION MODULE
  // ========================================================================

  function resetStaffRegForm() {
    document.getElementById("staffRegForm").reset();
    document.getElementById("staffId").value = "";
    document.getElementById("staffPhotoData").value = "";
    document.getElementById("staffPhotoPreview").innerHTML = "No Photo";
    document.getElementById("staffEditBadge").style.display = "none";
    document.getElementById("staffNationality").value = "Ugandan";
    document.getElementById("staffDistrict").value = "Mubende";
    populateMonthSelect(document.getElementById("staffDobMonth"), "January");
  }

  function renderStaffRegModule() {
    const search = document.getElementById("staffSearch").value.trim().toLowerCase();
    const filtered = state.staff.filter((st) => {
      if (!search) return true;
      return `${st.name} ${st.duty} ${st.district} ${st.subcounty} ${st.village} ${st.email}`.toLowerCase().includes(search);
    });

    const tbody = document.getElementById("staffRegTableBody");
    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state"><strong>No staff registered yet</strong>Use the form above to register teaching &amp; non-teaching staff.</div></td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((st) => {
        const avatar = st.photo
          ? `<img src="${st.photo}" alt="${escapeHtml(st.name)}" />`
          : escapeHtml(initials(st.name));

        return `
          <tr>
            <td>
              <div class="avatar-cell">
                <div class="avatar-thumb">${avatar}</div>
                <div><strong>${escapeHtml(st.name)}</strong>${st.sex ? `<br><small style="color:var(--text-muted)">Sex: ${escapeHtml(st.sex)}</small>` : ""}</div>
              </div>
            </td>
            <td><span class="badge badge-orange">${escapeHtml(st.duty)}</span></td>
            <td>${escapeHtml(formatMDY(st.dobMonth, st.dobDay, st.dobYear))}</td>
            <td><small>${escapeHtml(st.contact1)}<br>${escapeHtml(st.contact2)}</small></td>
            <td><small>${escapeHtml(st.email || "—")}</small></td>
            <td><small>${escapeHtml(st.nationality)}, ${escapeHtml(st.district)}<br>${escapeHtml(st.subcounty)} / ${escapeHtml(st.village)}</small></td>
            <td class="no-print" style="white-space:nowrap;">
              <button class="btn btn-green btn-sm" onclick="viewStaffProfile('${st.id}')">View</button>
              <button class="btn btn-blue btn-sm" onclick="editStaff('${st.id}')">Edit</button>
              <button class="btn btn-danger btn-sm" onclick="deleteStaff('${st.id}')">Del</button>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  window.editStaff = function (id) {
    const st = state.staff.find((x) => x.id === id);
    if (!st) return;
    document.getElementById("staffId").value = st.id;
    document.getElementById("staffName").value = st.name;
    document.getElementById("staffSex").value = st.sex || "Male";
    document.getElementById("staffDuty").value = st.duty;
    document.getElementById("staffDobMonth").value = st.dobMonth;
    document.getElementById("staffDobDay").value = st.dobDay;
    document.getElementById("staffDobYear").value = st.dobYear;
    document.getElementById("staffContact1").value = st.contact1;
    document.getElementById("staffContact2").value = st.contact2;
    document.getElementById("staffEmail").value = st.email || "";
    document.getElementById("staffNationality").value = st.nationality;
    document.getElementById("staffDistrict").value = st.district;
    document.getElementById("staffSubcounty").value = st.subcounty;
    document.getElementById("staffVillage").value = st.village;
    document.getElementById("staffPhotoData").value = st.photo || "";
    document.getElementById("staffPhotoPreview").innerHTML = st.photo ? `<img src="${st.photo}" alt="Preview" />` : "No Photo";
    document.getElementById("staffEditBadge").style.display = "inline-block";
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  window.deleteStaff = async function (id) {
    if (!canWriteCollection("staff")) {
      showToast("Your role does not allow deleting staff records.", "warn");
      return;
    }
    if (!confirm("Delete this staff member?")) return;
    const item = state.staff.find((x) => x.id === id);
    state.staff = state.staff.filter((x) => x.id !== id);
    await persistMutation("staff", id, item || { id }, { deleted: true, summary: `Deleted staff ${item?.name || id}` });
    renderAll();
    showToast("Staff record deleted.", "warn");
  };

  window.viewStaffProfile = function (id) {
    const st = state.staff.find((x) => x.id === id);
    if (!st) return;
    const avatar = st.photo
      ? `<img src="${st.photo}" style="width:100%; height:100%; object-fit:cover;" />`
      : `<span style="font-size:1.5rem; font-weight:800;">${escapeHtml(initials(st.name))}</span>`;

    openModal(
      `Staff Profile — ${st.name}`,
      `
      <div style="display:flex; gap:18px; align-items:center; margin-bottom:16px; padding-bottom:14px; border-bottom:2px solid var(--orange);">
        <div style="width:92px; height:92px; border-radius:12px; border:2px solid var(--black); overflow:hidden; display:flex; align-items:center; justify-content:center; background:var(--orange-soft); flex-shrink:0;">
          ${avatar}
        </div>
        <div>
          <h2 style="margin-bottom:4px;">${escapeHtml(st.name)}</h2>
          <span class="badge badge-orange">${escapeHtml(st.duty)}</span>
          ${st.sex ? `<span class="badge badge-blue">${escapeHtml(st.sex)}</span>` : ""}
        </div>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:0.9rem;">
        <div><strong>Date of Birth:</strong> ${escapeHtml(formatMDY(st.dobMonth, st.dobDay, st.dobYear))}</div>
        <div><strong>Email:</strong> ${escapeHtml(st.email || "—")}</div>
        <div><strong>Contact 1:</strong> ${escapeHtml(st.contact1)}</div>
        <div><strong>Contact 2:</strong> ${escapeHtml(st.contact2)}</div>
        <div><strong>Nationality:</strong> ${escapeHtml(st.nationality)}</div>
        <div><strong>District:</strong> ${escapeHtml(st.district)}</div>
        <div><strong>Subcounty:</strong> ${escapeHtml(st.subcounty)}</div>
        <div><strong>Village:</strong> ${escapeHtml(st.village)}</div>
      </div>
      `
    );
  };

  // ========================================================================
  // 5. STAFF PAYMENT & ALLOWANCES MODULE
  // ========================================================================

  function addAllowanceRow(type = "", amount = "") {
    const container = document.getElementById("allowanceRows");
    const row = document.createElement("div");
    row.className = "allowance-row";
    row.innerHTML = `
      <input type="text" class="alw-type" list="allowanceTypeSuggestions" placeholder="Type of allowance (e.g. Housing, Transport)" value="${escapeHtml(type)}" />
      <input type="number" class="alw-amt" min="0" step="500" placeholder="Amount (UGX)" value="${amount !== "" ? amount : ""}" />
      <button type="button" class="btn btn-danger btn-sm btn-remove-alw">Remove</button>
    `;
    if (!document.getElementById("allowanceTypeSuggestions")) {
      const dl = document.createElement("datalist");
      dl.id = "allowanceTypeSuggestions";
      dl.innerHTML = DEFAULT_ALLOWANCE_TYPES.map((t) => `<option value="${t}" />`).join("");
      document.body.appendChild(dl);
    }
    row.querySelector(".alw-amt").addEventListener("input", updateStaffPayPreview);
    row.querySelector(".btn-remove-alw").addEventListener("click", () => {
      row.remove();
      if (!document.querySelectorAll("#allowanceRows .allowance-row").length) {
        addAllowanceRow();
      }
      updateStaffPayPreview();
    });
    container.appendChild(row);
  }

  function readAllowancesFromForm() {
    const rows = document.querySelectorAll("#allowanceRows .allowance-row");
    const list = [];
    rows.forEach((r) => {
      const type = r.querySelector(".alw-type").value.trim();
      const amount = num(r.querySelector(".alw-amt").value);
      if (type || amount > 0) {
        list.push({ type: type || "General Allowance", amount });
      }
    });
    return list;
  }

  function updateStaffPayPreview() {
    const days = num(document.getElementById("payDays").value);
    const rate = num(document.getElementById("payRate").value);
    const monthlyPay = days * rate;

    const allowances = readAllowancesFromForm();
    const totalAllowances = allowances.reduce((s, a) => s + num(a.amount), 0);
    const grossPay = monthlyPay + totalAllowances;
    const advance = num(document.getElementById("payAdvance").value);
    const balance = grossPay - advance;

    document.getElementById("payMonthlyDisplay").value = formatUGX(monthlyPay);
    document.getElementById("payTotalAllowancesDisplay").value = formatUGX(totalAllowances);
    document.getElementById("payGrossDisplay").value = formatUGX(grossPay);
    document.getElementById("payBalanceDisplay").value = formatUGX(balance);
  }

  function refreshPayStaffDropdown() {
    const select = document.getElementById("payStaffSelect");
    select.innerHTML =
      `<option value="">-- Type manually or pick registered staff --</option>` +
      state.staff.map((st) => `<option value="${st.id}">${escapeHtml(st.name)} (${escapeHtml(st.duty)})</option>`).join("");
  }

  function resetStaffPayForm() {
    document.getElementById("staffPayForm").reset();
    document.getElementById("payId").value = "";
    document.getElementById("payEditBadge").style.display = "none";
    document.getElementById("payAdvance").value = 0;
    populateMonthSelect(document.getElementById("payMonth"), CURRENT_MONTH);
    document.getElementById("payDay").value = TODAY.getDate();
    document.getElementById("payYear").value = CURRENT_YEAR;
    document.getElementById("payTerm").value = guessTermFromMonth(CURRENT_MONTH);
    document.getElementById("allowanceRows").innerHTML = "";
    addAllowanceRow();
    refreshPayStaffDropdown();
    updateStaffPayPreview();
  }

  function renderStaffPayModule() {
    refreshPayStaffDropdown();

    const search = document.getElementById("paySearch").value.trim().toLowerCase();
    const filterMonth = document.getElementById("payFilterMonth").value || "ALL";
    const filterTerm = document.getElementById("payFilterTerm").value || "ALL";

    const filtered = state.payroll.filter((p) => {
      if (!matchesGlobalPeriod(p.payYear, p.term)) return false;
      if (filterMonth !== "ALL" && p.payMonth !== filterMonth) return false;
      if (filterTerm !== "ALL" && p.term !== filterTerm) return false;
      if (search && !`${p.name} ${p.duty}`.toLowerCase().includes(search)) return false;
      return true;
    });

    const sumMonthly = filtered.reduce((s, p) => s + num(p.monthlyPay), 0);
    const sumAllowances = filtered.reduce((s, p) => s + num(p.totalAllowances), 0);
    const sumAdvance = filtered.reduce((s, p) => s + num(p.advance), 0);
    const sumBalance = filtered.reduce((s, p) => s + num(p.balance), 0);

    document.getElementById("payrollKpis").innerHTML = `
      <div class="kpi-card kpi-black">
        <span class="kpi-label">Base Monthly Pay Total</span>
        <span class="kpi-value">${formatUGX(sumMonthly)}</span>
        <span class="kpi-sub">${filtered.length} payroll entries</span>
      </div>
      <div class="kpi-card kpi-blue">
        <span class="kpi-label">Total Allowances</span>
        <span class="kpi-value">${formatUGX(sumAllowances)}</span>
        <span class="kpi-sub">All allowance types combined</span>
      </div>
      <div class="kpi-card kpi-orange">
        <span class="kpi-label">Total Salary Advances</span>
        <span class="kpi-value">${formatUGX(sumAdvance)}</span>
        <span class="kpi-sub">Deducted from gross salary</span>
      </div>
      <div class="kpi-card kpi-green">
        <span class="kpi-label">Net Salary Balance Paid</span>
        <span class="kpi-value">${formatUGX(sumBalance)}</span>
        <span class="kpi-sub">Gross Total: ${formatUGX(sumMonthly + sumAllowances)}</span>
      </div>
    `;

    const tbody = document.getElementById("staffPayTableBody");
    const tfoot = document.getElementById("staffPayTableFoot");

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="9"><div class="empty-state"><strong>No staff payment records found</strong>Record staff payments and allowances using the form above.</div></td></tr>`;
      tfoot.innerHTML = "";
      return;
    }

    const renderPayRow = (p) => {
      const alwList = (p.allowances || []).length
        ? p.allowances.map((a) => `<span class="badge badge-blue" style="margin:2px;">${escapeHtml(a.type)}: ${formatUGX(a.amount)}</span>`).join(" ")
        : `<span style="color:var(--text-light);">None</span>`;

      return `
        <tr>
          <td><strong>${escapeHtml(p.name)}</strong>${p.sex ? ` <small style="color:var(--text-muted)">(${escapeHtml(p.sex)})</small>` : ""}<br><small style="color:var(--orange-dark); font-weight:700;">${escapeHtml(p.duty)}</small></td>
          <td><span class="badge badge-black">${escapeHtml(p.term)}</span><br><small>${escapeHtml(formatMDY(p.payMonth, p.payDay, p.payYear))}</small></td>
          <td class="num">${num(p.days)} days &times; ${formatUGX(p.dailyRate)}</td>
          <td class="num"><strong>${formatUGX(p.monthlyPay)}</strong></td>
          <td>${alwList}</td>
          <td class="num" style="color:var(--light-blue-dark); font-weight:700;">${formatUGX(p.totalAllowances)}</td>
          <td class="num" style="color:var(--orange-dark);">${formatUGX(p.advance)}</td>
          <td class="num" style="color:var(--green); font-weight:800;">${formatUGX(p.balance)}</td>
          <td class="no-print" style="white-space:nowrap;">
            <button class="btn btn-green btn-sm" onclick="viewPayslip('${p.id}')">Slip</button>
            <button class="btn btn-blue btn-sm" onclick="editPayroll('${p.id}')">Edit</button>
            <button class="btn btn-danger btn-sm" onclick="deletePayroll('${p.id}')">Del</button>
          </td>
        </tr>
      `;
    };

    if (groupByYearTerm) {
      const groups = groupRecordsByYearTerm(filtered, (p) => p.payYear, (p) => p.term);
      tbody.innerHTML = groups
        .map((g) => {
          const gMonthly = g.items.reduce((s, p) => s + num(p.monthlyPay), 0);
          const gAlw = g.items.reduce((s, p) => s + num(p.totalAllowances), 0);
          const gAdv = g.items.reduce((s, p) => s + num(p.advance), 0);
          const gBal = g.items.reduce((s, p) => s + num(p.balance), 0);
          return `
            <tr class="group-header-row">
              <td colspan="9">YEAR ${g.year} — ${escapeHtml(g.term)} <span class="grp-pill">${g.items.length} Staff Payment(s)</span></td>
            </tr>
            ${g.items.map(renderPayRow).join("")}
            <tr class="group-subtotal-row">
              <td colspan="3">${g.year} • ${escapeHtml(g.term)} Subtotal</td>
              <td class="num">${formatUGX(gMonthly)}</td>
              <td></td>
              <td class="num">${formatUGX(gAlw)}</td>
              <td class="num">${formatUGX(gAdv)}</td>
              <td class="num">${formatUGX(gBal)}</td>
              <td></td>
            </tr>
          `;
        })
        .join("");
    } else {
      tbody.innerHTML = filtered.map(renderPayRow).join("");
    }

    tfoot.innerHTML = `
      <tr>
        <td colspan="3">TOTALS (${filtered.length} records)</td>
        <td class="num">${formatUGX(sumMonthly)}</td>
        <td></td>
        <td class="num">${formatUGX(sumAllowances)}</td>
        <td class="num">${formatUGX(sumAdvance)}</td>
        <td class="num">${formatUGX(sumBalance)}</td>
        <td></td>
      </tr>
    `;
  }

  window.editPayroll = function (id) {
    const p = state.payroll.find((x) => x.id === id);
    if (!p) return;
    document.getElementById("payId").value = p.id;
    document.getElementById("payStaffSelect").value = p.staffId || "";
    document.getElementById("payName").value = p.name;
    document.getElementById("paySex").value = p.sex || "Male";
    document.getElementById("payDuty").value = p.duty;
    document.getElementById("payTerm").value = p.term;
    document.getElementById("payDays").value = p.days;
    document.getElementById("payRate").value = p.dailyRate;
    document.getElementById("payMonth").value = p.payMonth;
    document.getElementById("payDay").value = p.payDay;
    document.getElementById("payYear").value = p.payYear;
    document.getElementById("payAdvance").value = p.advance;
    document.getElementById("allowanceRows").innerHTML = "";
    if ((p.allowances || []).length) {
      p.allowances.forEach((a) => addAllowanceRow(a.type, a.amount));
    } else {
      addAllowanceRow();
    }
    document.getElementById("payEditBadge").style.display = "inline-block";
    updateStaffPayPreview();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  window.deletePayroll = async function (id) {
    if (!canWriteCollection("payroll")) {
      showToast("Your role does not allow deleting payroll records.", "warn");
      return;
    }
    if (!confirm("Delete this staff payment record?")) return;
    const item = state.payroll.find((x) => x.id === id);
    state.payroll = state.payroll.filter((x) => x.id !== id);
    await persistMutation("payroll", id, item || { id }, { deleted: true, summary: `Deleted payroll for ${item?.name || id}` });
    renderAll();
    showToast("Staff payment deleted.", "warn");
  };

  window.viewPayslip = function (id) {
    const p = state.payroll.find((x) => x.id === id);
    if (!p) return;
    const alwRows = (p.allowances || [])
      .map((a) => `<tr><td>Allowance — ${escapeHtml(a.type)}</td><td class="num">${formatUGX(a.amount)}</td></tr>`)
      .join("");
    openModal(
      `Staff Payslip — ${p.name}`,
      `
      <div style="border:2px solid var(--black); border-radius:12px; padding:20px;">
        <div style="display:flex; align-items:center; gap:14px; border-bottom:2px solid var(--orange); padding-bottom:12px; margin-bottom:14px;">
          <div class="topbar-crest school-logo-slot" style="width:58px; height:58px;"></div>
          <div>
            <h2 style="font-size:1.05rem;">RUBONA DESTINY HIGH SCHOOL — MUBENDE</h2>
            <p style="font-size:0.8rem; color:var(--text-muted);">Official Staff Salary Voucher &bull; "Strive For Success"</p>
          </div>
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:14px; font-size:0.9rem;">
          <div><strong>Staff Name:</strong> ${escapeHtml(p.name)}</div>
          <div><strong>Sex:</strong> ${escapeHtml(p.sex || "—")}</div>
          <div><strong>Duty:</strong> ${escapeHtml(p.duty)}</div>
          <div><strong>Payment Date:</strong> ${escapeHtml(formatMDY(p.payMonth, p.payDay, p.payYear))}</div>
          <div><strong>Term:</strong> ${escapeHtml(p.term)}</div>
        </div>
        <table style="min-width:100%;">
          <thead><tr><th>Earnings / Deductions</th><th class="num">Amount</th></tr></thead>
          <tbody>
            <tr><td>Monthly Pay (${num(p.days)} days &times; ${formatUGX(p.dailyRate)}/day)</td><td class="num">${formatUGX(p.monthlyPay)}</td></tr>
            ${alwRows}
            <tr><td><strong>Total Allowances</strong></td><td class="num"><strong>${formatUGX(p.totalAllowances)}</strong></td></tr>
            <tr><td><strong>Gross Pay</strong></td><td class="num"><strong>${formatUGX(num(p.monthlyPay) + num(p.totalAllowances))}</strong></td></tr>
            <tr><td style="color:var(--orange-dark);">Less: Salary Advance</td><td class="num" style="color:var(--orange-dark);">- ${formatUGX(p.advance)}</td></tr>
            <tr><td style="color:var(--green);"><strong>Balance Payable</strong></td><td class="num" style="color:var(--green);"><strong>${formatUGX(p.balance)}</strong></td></tr>
          </tbody>
        </table>
      </div>
      `
    );
    renderSchoolLogos();
  };

  // ========================================================================
  // 6. EXPENSES MODULE
  // ========================================================================

  function resetExpenseForm() {
    document.getElementById("expenseForm").reset();
    document.getElementById("expId").value = "";
    document.getElementById("expEditBadge").style.display = "none";
    populateMonthSelect(document.getElementById("expMonth"), CURRENT_MONTH);
    document.getElementById("expDay").value = TODAY.getDate();
    document.getElementById("expYear").value = CURRENT_YEAR;
    document.getElementById("expTerm").value = guessTermFromMonth(CURRENT_MONTH);
  }

  function renderExpensesModule() {
    const search = document.getElementById("expSearch").value.trim().toLowerCase();
    const filterMonth = document.getElementById("expFilterMonth").value || "ALL";
    const filterTerm = document.getElementById("expFilterTerm").value || "ALL";

    const filtered = state.expenses.filter((e) => {
      if (!matchesGlobalPeriod(e.year, e.term)) return false;
      if (filterMonth !== "ALL" && e.month !== filterMonth) return false;
      if (filterTerm !== "ALL" && e.term !== filterTerm) return false;
      if (search && !e.name.toLowerCase().includes(search)) return false;
      return true;
    });

    const filteredTotal = filtered.reduce((s, e) => s + num(e.amount), 0);
    const grandTotal = state.expenses.reduce((s, e) => s + num(e.amount), 0);
    const thisMonthTotal = state.expenses
      .filter((e) => e.month === CURRENT_MONTH && Number(e.year) === CURRENT_YEAR)
      .reduce((s, e) => s + num(e.amount), 0);

    document.getElementById("expensesKpis").innerHTML = `
      <div class="kpi-card kpi-orange">
        <span class="kpi-label">Filtered Expenses Total</span>
        <span class="kpi-value">${formatUGX(filteredTotal)}</span>
        <span class="kpi-sub">${filtered.length} expense items shown</span>
      </div>
      <div class="kpi-card kpi-blue">
        <span class="kpi-label">${CURRENT_MONTH} ${CURRENT_YEAR} Expenses</span>
        <span class="kpi-value">${formatUGX(thisMonthTotal)}</span>
        <span class="kpi-sub">Current month spending</span>
      </div>
      <div class="kpi-card kpi-black">
        <span class="kpi-label">Grand Total (All Expenses)</span>
        <span class="kpi-value">${formatUGX(grandTotal)}</span>
        <span class="kpi-sub">${state.expenses.length} total records</span>
      </div>
    `;

    const tbody = document.getElementById("expensesTableBody");
    const tfoot = document.getElementById("expensesTableFoot");

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state"><strong>No expenses recorded</strong>Add school expenses using the form above.</div></td></tr>`;
      tfoot.innerHTML = "";
      return;
    }

    const renderExpenseRow = (e, i) => `
      <tr>
        <td>${i + 1}</td>
        <td><strong>${escapeHtml(e.name)}</strong></td>
        <td><span class="badge badge-black">${escapeHtml(e.term)}</span></td>
        <td>${escapeHtml(formatMDY(e.month, e.day, e.year))}</td>
        <td class="num" style="color:var(--orange-dark); font-weight:800;">${formatUGX(e.amount)}</td>
        <td class="no-print" style="white-space:nowrap;">
          <button class="btn btn-blue btn-sm" onclick="editExpense('${e.id}')">Edit</button>
          <button class="btn btn-danger btn-sm" onclick="deleteExpense('${e.id}')">Del</button>
        </td>
      </tr>
    `;

    if (groupByYearTerm) {
      const groups = groupRecordsByYearTerm(filtered, (e) => e.year, (e) => e.term);
      tbody.innerHTML = groups
        .map((g) => {
          const gSum = g.items.reduce((s, e) => s + num(e.amount), 0);
          return `
            <tr class="group-header-row">
              <td colspan="6">YEAR ${g.year} — ${escapeHtml(g.term)} <span class="grp-pill">${g.items.length} Expense(s)</span></td>
            </tr>
            ${g.items.map((item, idx) => renderExpenseRow(item, idx)).join("")}
            <tr class="group-subtotal-row">
              <td colspan="4">${g.year} • ${escapeHtml(g.term)} Subtotal</td>
              <td class="num">${formatUGX(gSum)}</td>
              <td></td>
            </tr>
          `;
        })
        .join("");
    } else {
      tbody.innerHTML = filtered.map(renderExpenseRow).join("");
    }

    tfoot.innerHTML = `
      <tr>
        <td colspan="4">TOTAL EXPENSES (${filtered.length} items)</td>
        <td class="num">${formatUGX(filteredTotal)}</td>
        <td></td>
      </tr>
    `;
  }

  window.editExpense = function (id) {
    const e = state.expenses.find((x) => x.id === id);
    if (!e) return;
    document.getElementById("expId").value = e.id;
    document.getElementById("expName").value = e.name;
    document.getElementById("expAmount").value = e.amount;
    document.getElementById("expTerm").value = e.term;
    document.getElementById("expMonth").value = e.month;
    document.getElementById("expDay").value = e.day;
    document.getElementById("expYear").value = e.year;
    document.getElementById("expEditBadge").style.display = "inline-block";
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  window.deleteExpense = async function (id) {
    if (!canWriteCollection("expenses")) {
      showToast("Your role does not allow deleting expenses.", "warn");
      return;
    }
    if (!confirm("Delete this expense?")) return;
    const item = state.expenses.find((x) => x.id === id);
    state.expenses = state.expenses.filter((x) => x.id !== id);
    await persistMutation("expenses", id, item || { id }, { deleted: true, summary: `Deleted expense ${item?.name || id}` });
    renderAll();
    showToast("Expense deleted.", "warn");
  };

  // ========================================================================
  // 7. ADMINISTRATION MODULE (Per Month, Per Term, General Total & Profit/Loss)
  // ========================================================================

  function resetInvestmentForm() {
    document.getElementById("investmentForm").reset();
    document.getElementById("invId").value = "";
    populateMonthSelect(document.getElementById("invMonth"), CURRENT_MONTH);
    document.getElementById("invYear").value = CURRENT_YEAR;
    document.getElementById("invTerm").value = guessTermFromMonth(CURRENT_MONTH);
  }

  function populateAdminFilters() {
    const yearSel = document.getElementById("adminYear");
    const years = new Set([CURRENT_YEAR]);
    state.fees.forEach((f) => { years.add(Number(f.year)); years.add(Number(f.payYear)); });
    state.payroll.forEach((p) => years.add(Number(p.payYear)));
    state.expenses.forEach((e) => years.add(Number(e.year)));
    state.investments.forEach((i) => years.add(Number(i.year)));

    const sorted = Array.from(years).filter(Boolean).sort((a, b) => b - a);
    const prev = yearSel.value || String(CURRENT_YEAR);
    yearSel.innerHTML = sorted.map((y) => `<option value="${y}">${y}</option>`).join("");
    yearSel.value = sorted.includes(Number(prev)) ? prev : String(sorted[0]);

    const monthSel = document.getElementById("adminMonth");
    if (!monthSel.options.length) {
      populateMonthSelect(monthSel, CURRENT_MONTH);
      document.getElementById("adminTerm").value = guessTermFromMonth(CURRENT_MONTH);
    }
  }

  function computePeriodMetrics(year, month, term) {
    const matchMonth = (y, m) => Number(y) === Number(year) && m === month;
    const matchTerm = (y, t) => Number(y) === Number(year) && t === term;

    const calcSubset = (filterFn) => {
      const feesPaid = state.fees
        .filter((f) => filterFn("fee", f))
        .reduce((s, f) => s + num(f.amountPaid), 0);

      const staffBase = state.payroll
        .filter((p) => filterFn("pay", p))
        .reduce((s, p) => s + num(p.monthlyPay), 0);

      const allowances = state.payroll
        .filter((p) => filterFn("pay", p))
        .reduce((s, p) => s + num(p.totalAllowances), 0);

      const staffAdvances = state.payroll
        .filter((p) => filterFn("pay", p))
        .reduce((s, p) => s + num(p.advance), 0);

      const staffBalancePaid = state.payroll
        .filter((p) => filterFn("pay", p))
        .reduce((s, p) => s + num(p.balance), 0);

      const staffTotalPaid = staffBase + allowances;

      const expenses = state.expenses
        .filter((e) => filterFn("exp", e))
        .reduce((s, e) => s + num(e.amount), 0);

      const invested = state.investments
        .filter((i) => filterFn("inv", i))
        .reduce((s, i) => s + num(i.amount), 0);

      const totalOutflows = staffTotalPaid + expenses;
      const profitLoss = feesPaid - totalOutflows;
      const netWithInvestment = feesPaid + invested - totalOutflows;

      return {
        feesPaid,
        staffBase,
        allowances,
        staffAdvances,
        staffBalancePaid,
        staffTotalPaid,
        expenses,
        invested,
        totalOutflows,
        profitLoss,
        netWithInvestment
      };
    };

    const monthly = calcSubset((kind, r) => {
      if (kind === "fee") return matchMonth(r.payYear, r.payMonth);
      if (kind === "pay") return matchMonth(r.payYear, r.payMonth);
      if (kind === "exp") return matchMonth(r.year, r.month);
      if (kind === "inv") return matchMonth(r.year, r.month) && r.periodType === "Per Month";
      return false;
    });

    const termly = calcSubset((kind, r) => {
      if (kind === "fee") return matchTerm(r.year, r.term);
      if (kind === "pay") return matchTerm(r.payYear, r.term);
      if (kind === "exp") return matchTerm(r.year, r.term);
      if (kind === "inv") return matchTerm(r.year, r.term);
      return false;
    });

    const overall = calcSubset(() => true);

    return { monthly, termly, overall };
  }

  function renderAdministrationModule() {
    populateAdminFilters();

    const year = Number(document.getElementById("adminYear").value) || CURRENT_YEAR;
    const month = document.getElementById("adminMonth").value || CURRENT_MONTH;
    const term = document.getElementById("adminTerm").value || "Term 1";

    const { monthly, termly, overall } = computePeriodMetrics(year, month, term);

    document.getElementById("thClassMonth").textContent = `${month} ${year} Fees Paid`;
    document.getElementById("thClassTerm").textContent = `${term} ${year} Fees Paid`;
    document.getElementById("thStmtMonth").textContent = `${month} ${year} (Per Month)`;
    document.getElementById("thStmtTerm").textContent = `${term} ${year} (Per Term)`;

    // Profit / Loss Highlight Banner
    const isTermProfit = termly.profitLoss >= 0;
    const isMonthProfit = monthly.profitLoss >= 0;
    document.getElementById("adminProfitBanner").innerHTML = `
      <div class="profit-banner ${isTermProfit ? "is-profit" : "is-loss"}">
        <div>
          <h3>${isTermProfit ? "PROFIT MADE" : "LOSS MADE"} — ${escapeHtml(term)} (${year})</h3>
          <p style="font-size:0.88rem; margin-top:4px;">
            Selected Month (${escapeHtml(month)} ${year}):
            <strong>${isMonthProfit ? "PROFIT" : "LOSS"} of ${formatUGX(monthly.profitLoss)}</strong>
            &bull; Overall All-Time:
            <strong>${overall.profitLoss >= 0 ? "PROFIT" : "LOSS"} of ${formatUGX(overall.profitLoss)}</strong>
          </p>
        </div>
        <div class="big-figure">${formatUGX(termly.profitLoss)}</div>
      </div>
    `;

    // Administration KPI Cards
    document.getElementById("adminKpis").innerHTML = `
      <div class="kpi-card kpi-blue">
        <span class="kpi-label">Amount Invested</span>
        <span class="kpi-value">${formatUGX(termly.invested)}</span>
        <span class="kpi-sub">Month (${month}): ${formatUGX(monthly.invested)} &bull; All: ${formatUGX(overall.invested)}</span>
      </div>
      <div class="kpi-card kpi-green">
        <span class="kpi-label">Fees Paid (All Students)</span>
        <span class="kpi-value">${formatUGX(termly.feesPaid)}</span>
        <span class="kpi-sub">Month (${month}): ${formatUGX(monthly.feesPaid)} &bull; All: ${formatUGX(overall.feesPaid)}</span>
      </div>
      <div class="kpi-card kpi-black">
        <span class="kpi-label">Total Paid to Staff</span>
        <span class="kpi-value">${formatUGX(termly.staffTotalPaid)}</span>
        <span class="kpi-sub">Month (${month}): ${formatUGX(monthly.staffTotalPaid)} &bull; All: ${formatUGX(overall.staffTotalPaid)}</span>
      </div>
      <div class="kpi-card kpi-blue">
        <span class="kpi-label">Total Allowances</span>
        <span class="kpi-value">${formatUGX(termly.allowances)}</span>
        <span class="kpi-sub">Month (${month}): ${formatUGX(monthly.allowances)} &bull; All: ${formatUGX(overall.allowances)}</span>
      </div>
      <div class="kpi-card kpi-orange">
        <span class="kpi-label">Total Expenses</span>
        <span class="kpi-value">${formatUGX(termly.expenses)}</span>
        <span class="kpi-sub">Month (${month}): ${formatUGX(monthly.expenses)} &bull; All: ${formatUGX(overall.expenses)}</span>
      </div>
    `;

    // Investments Table
    const invBody = document.getElementById("investmentsTableBody");
    const invFoot = document.getElementById("investmentsTableFoot");
    const totalInvAll = state.investments.reduce((s, i) => s + num(i.amount), 0);

    if (!state.investments.length) {
      invBody.innerHTML = `<tr><td colspan="5"><div class="empty-state"><strong>No capital investments entered</strong>Use the form on the left to record Amount Invested per Month or per Term.</div></td></tr>`;
      invFoot.innerHTML = "";
    } else {
      invBody.innerHTML = state.investments
        .map(
          (inv) => `
          <tr>
            <td><span class="badge ${inv.periodType === "Per Month" ? "badge-blue" : "badge-orange"}">${escapeHtml(inv.periodType)}</span></td>
            <td><strong>${escapeHtml(inv.month)}</strong> &bull; ${escapeHtml(inv.term)} ${escapeHtml(inv.year)}</td>
            <td><small>${escapeHtml(inv.note || "—")}</small></td>
            <td class="num" style="font-weight:800; color:var(--light-blue-dark);">${formatUGX(inv.amount)}</td>
            <td class="no-print" style="white-space:nowrap;">
              <button class="btn btn-danger btn-sm" onclick="deleteInvestment('${inv.id}')">Del</button>
            </td>
          </tr>
        `
        )
        .join("");

      invFoot.innerHTML = `
        <tr>
          <td colspan="3">TOTAL INVESTED (All Entries)</td>
          <td class="num">${formatUGX(totalInvAll)}</td>
          <td></td>
        </tr>
      `;
    }

    // Class-by-class Fees Paid Table (S1 - S6)
    let sumClsMonth = 0, sumClsTerm = 0, sumClsAll = 0, sumClsBal = 0;
    const clsRows = CLASSES.map((cls) => {
      const clsFees = state.fees.filter((f) => f.className === cls);
      const mPaid = clsFees.filter((f) => Number(f.payYear) === year && f.payMonth === month).reduce((s, f) => s + num(f.amountPaid), 0);
      const tPaid = clsFees.filter((f) => Number(f.year) === year && f.term === term).reduce((s, f) => s + num(f.amountPaid), 0);
      const aPaid = clsFees.reduce((s, f) => s + num(f.amountPaid), 0);
      const aBal = clsFees.reduce((s, f) => s + Math.max(0, num(f.totalFees) - num(f.amountPaid)), 0);

      sumClsMonth += mPaid;
      sumClsTerm += tPaid;
      sumClsAll += aPaid;
      sumClsBal += aBal;

      return `
        <tr>
          <td><span class="badge badge-black">${cls}</span></td>
          <td class="num">${formatUGX(mPaid)}</td>
          <td class="num">${formatUGX(tPaid)}</td>
          <td class="num" style="color:var(--green); font-weight:800;">${formatUGX(aPaid)}</td>
          <td class="num" style="color:${aBal > 0 ? "var(--orange-dark)" : "var(--green)"};">${formatUGX(aBal)}</td>
        </tr>
      `;
    }).join("");

    document.getElementById("adminClassFeesBody").innerHTML = clsRows;
    document.getElementById("adminClassFeesFoot").innerHTML = `
      <tr>
        <td>GENERAL TOTAL OF ALL STUDENTS (S1 – S6)</td>
        <td class="num">${formatUGX(sumClsMonth)}</td>
        <td class="num">${formatUGX(sumClsTerm)}</td>
        <td class="num">${formatUGX(sumClsAll)}</td>
        <td class="num">${formatUGX(sumClsBal)}</td>
      </tr>
    `;

    // Comprehensive Statement Table
    const rows = [
      ["Amount Invested (Capital)", monthly.invested, termly.invested, overall.invested, "color:var(--light-blue-dark); font-weight:700;"],
      ["Total Fees Paid by All Students", monthly.feesPaid, termly.feesPaid, overall.feesPaid, "color:var(--green); font-weight:800;"],
      ["Staff Base Monthly Pay", monthly.staffBase, termly.staffBase, overall.staffBase, ""],
      ["Total Staff Allowances", monthly.allowances, termly.allowances, overall.allowances, ""],
      ["Total Amount Paid to Staff (Base + Allowances)", monthly.staffTotalPaid, termly.staffTotalPaid, overall.staffTotalPaid, "color:var(--orange-dark); font-weight:700;"],
      ["Staff Salary Advances Given", monthly.staffAdvances, termly.staffAdvances, overall.staffAdvances, "color:var(--text-muted);"],
      ["Total School Expenses", monthly.expenses, termly.expenses, overall.expenses, "color:var(--orange-dark); font-weight:700;"],
      ["Total Expenditure (Staff Cost + Expenses)", monthly.totalOutflows, termly.totalOutflows, overall.totalOutflows, "font-weight:800;"],
      [
        "PROFIT MADE / (LOSS MADE) — Operating (Fees - Expenditure)",
        monthly.profitLoss,
        termly.profitLoss,
        overall.profitLoss,
        "font-weight:900; background:var(--surface-alt);"
      ],
      [
        "Net Cash Position Including Amount Invested",
        monthly.netWithInvestment,
        termly.netWithInvestment,
        overall.netWithInvestment,
        "font-weight:800;"
      ]
    ];

    document.getElementById("adminStatementBody").innerHTML = rows
      .map(([label, mVal, tVal, oVal, style]) => {
        const fmtCell = (v, isPL) => {
          if (!isPL) return formatUGX(v);
          return `<span style="color:${v >= 0 ? "var(--green)" : "var(--red)"};">${v >= 0 ? "PROFIT " : "LOSS "}${formatUGX(v)}</span>`;
        };
        const isPL = label.startsWith("PROFIT MADE");
        return `
          <tr style="${style}">
            <td>${label}</td>
            <td class="num">${fmtCell(mVal, isPL)}</td>
            <td class="num">${fmtCell(tVal, isPL)}</td>
            <td class="num">${fmtCell(oVal, isPL)}</td>
          </tr>
        `;
      })
      .join("");

    // Separate Year & Term Breakdown Table
    const ytPairs = collectAllYearTermPairs();
    const ytAdminBody = document.getElementById("adminYearTermBody");
    if (!ytPairs.length) {
      ytAdminBody.innerHTML = `<tr><td colspan="7"><div class="empty-state"><strong>No financial entries yet</strong>Record fees, investments, staff pay, or expenses to see Year &amp; Term totals separately.</div></td></tr>`;
    } else {
      ytAdminBody.innerHTML = ytPairs
        .map(({ year: y, term: t }) => {
          const inv = state.investments.filter((i) => Number(i.year) === y && i.term === t).reduce((s, i) => s + num(i.amount), 0);
          const fees = state.fees.filter((f) => Number(f.year) === y && f.term === t).reduce((s, f) => s + num(f.amountPaid), 0);
          const alw = state.payroll.filter((p) => Number(p.payYear) === y && p.term === t).reduce((s, p) => s + num(p.totalAllowances), 0);
          const staffTotal = state.payroll.filter((p) => Number(p.payYear) === y && p.term === t).reduce((s, p) => s + num(p.monthlyPay) + num(p.totalAllowances), 0);
          const exp = state.expenses.filter((e) => Number(e.year) === y && e.term === t).reduce((s, e) => s + num(e.amount), 0);
          const pl = fees - (staffTotal + exp);
          return `
            <tr>
              <td><span class="badge badge-black">${y}</span> <span class="badge badge-blue">${escapeHtml(t)}</span></td>
              <td class="num" style="color:var(--light-blue-dark); font-weight:700;">${formatUGX(inv)}</td>
              <td class="num" style="color:var(--green); font-weight:800;">${formatUGX(fees)}</td>
              <td class="num">${formatUGX(alw)}</td>
              <td class="num" style="color:var(--orange-dark); font-weight:700;">${formatUGX(staffTotal)}</td>
              <td class="num" style="color:var(--orange-dark);">${formatUGX(exp)}</td>
              <td class="num" style="font-weight:900; color:${pl >= 0 ? "var(--green)" : "var(--red)"};">${pl >= 0 ? "PROFIT " : "LOSS "}${formatUGX(pl)}</td>
            </tr>
          `;
        })
        .join("");
    }
    renderAuditLogTable();
  }

  async function renderAuditLogTable() {
    const tbody = document.getElementById("auditLogTableBody");
    const panel = document.getElementById("auditLogPanel");
    if (!tbody || !panel) return;
    const user = getActiveUser();
    if (!user || !RDHS_DB.ROLE_PERMISSIONS[user.duty]?.canViewAudit) {
      panel.style.display = "none";
      return;
    }
    panel.style.display = "block";
    const logs = await RDHS_DB.getAuditLogs(user.duty);
    if (!logs.length) {
      tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state"><strong>No audit events yet</strong>All logins and financial transactions are recorded here.</div></td></tr>`;
      return;
    }
    tbody.innerHTML = logs
      .slice(0, 50)
      .map(
        (l) => `
        <tr>
          <td><small>${escapeHtml(new Date(l.timestamp).toLocaleString())}</small></td>
          <td><strong>${escapeHtml(l.actor_name)}</strong><br><span class="badge badge-blue">${escapeHtml(l.actor_duty)}</span></td>
          <td><span class="badge badge-black">${escapeHtml(l.action)}</span></td>
          <td>${escapeHtml(l.collection)}</td>
          <td><small>${escapeHtml(l.summary)}</small></td>
        </tr>
      `
      )
      .join("");
  }

  window.deleteInvestment = async function (id) {
    if (!canWriteCollection("investments")) {
      showToast("Your role does not allow deleting investment records.", "warn");
      return;
    }
    if (!confirm("Delete this investment entry?")) return;
    const item = state.investments.find((x) => x.id === id);
    state.investments = state.investments.filter((x) => x.id !== id);
    await persistMutation("investments", id, item || { id }, { deleted: true, summary: `Deleted investment ${id}` });
    renderAll();
    showToast("Investment entry deleted.", "warn");
  };

  // ========================================================================
  // MODAL & EXPORTS
  // ========================================================================

  function openModal(title, htmlContent) {
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = htmlContent;
    document.getElementById("detailModal").classList.add("open");
  }

  function closeModal() {
    document.getElementById("detailModal").classList.remove("open");
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function toCsv(headers, rows) {
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    return [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
  }

  // ========================================================================
  // SAMPLE DEMO DATA GENERATOR
  // ========================================================================

  function loadDemoData() {
    if (
      (state.students.length || state.fees.length || state.staff.length || state.payroll.length || state.expenses.length) &&
      !confirm("This will replace existing records with sample Mubende school data. Continue?")
    ) {
      return;
    }

    const term = guessTermFromMonth(CURRENT_MONTH);
    const prevYear = CURRENT_YEAR - 1;
    const demoStudents = [
      { id: "stu-1", className: "Senior One", term, year: CURRENT_YEAR, name: "Kato Emmanuel", sex: "Male", nin: "CM09041234567A", lin: "LIN-S1-001", dobMonth: "March", dobDay: 14, dobYear: 2012, father: "Ssemakula John", mother: "Namukasa Grace", guardian: "", parentContact: "0772456111", sponsorship: "Private / Self-Sponsored", nationality: "Ugandan", district: "Mubende", subcounty: "Rubona", village: "Kibalinga", photo: "" },
      { id: "stu-2", className: "Senior Two", term, year: CURRENT_YEAR, name: "Nakato Patricia", sex: "Female", nin: "CF08052345678B", lin: "LIN-S2-014", dobMonth: "July", dobDay: 22, dobYear: 2011, father: "Mugisha Peter", mother: "Nansubuga Rose", guardian: "", parentContact: "0701889332", sponsorship: "Government / USE", nationality: "Ugandan", district: "Mubende", subcounty: "Bagezza", village: "Kisagazi", photo: "" },
      { id: "stu-3", className: "Senior Three", term: "Term 2", year: CURRENT_YEAR, name: "Ssebugwawo Brian", sex: "Male", nin: "CM07023456789C", lin: "LIN-S3-022", dobMonth: "January", dobDay: 9, dobYear: 2010, father: "Kiggundu Musa", mother: "Namubiru Sarah", guardian: "Kiggundu Musa", parentContact: "0782334510", sponsorship: "School Bursary", nationality: "Ugandan", district: "Mubende", subcounty: "Mubende MC", village: "Kirungi", photo: "" },
      { id: "stu-4", className: "Senior Four", term: "Term 1", year: CURRENT_YEAR, name: "Namatovu Esther", sex: "Female", nin: "CF06084567890D", lin: "LIN-S4-008", dobMonth: "November", dobDay: 3, dobYear: 2009, father: "", mother: "Nankya Florence", guardian: "Byaruhanga Robert", parentContact: "0774112299", sponsorship: "NGO / Scholarship", nationality: "Ugandan", district: "Kassanda", subcounty: "Bukuya", village: "Kalwana", photo: "" },
      { id: "stu-5", className: "Senior Five", term: "Term 3", year: prevYear, name: "Tumusiime Alex", sex: "Male", nin: "CM05095678901E", lin: "LIN-S5-019", dobMonth: "May", dobDay: 18, dobYear: 2008, father: "Tumusiime David", mother: "Kemigisha Ruth", guardian: "", parentContact: "0752908765", sponsorship: "Private / Self-Sponsored", nationality: "Ugandan", district: "Mubende", subcounty: "Madudu", village: "Kikoma", photo: "" },
      { id: "stu-6", className: "Senior Six", term, year: CURRENT_YEAR, name: "Babirye Prossy", sex: "Female", nin: "CF04116789012F", lin: "LIN-S6-005", dobMonth: "September", dobDay: 28, dobYear: 2007, father: "Lwanga Joseph", mother: "Namazzi Harriet", guardian: "", parentContact: "0779543210", sponsorship: "Staff Child", nationality: "Ugandan", district: "Mubende", subcounty: "Rubona", village: "Rubona Trading Centre", photo: "" }
    ];

    const demoFees = [
      { id: "fee-1", studentId: "stu-1", className: "Senior One", term, year: CURRENT_YEAR, studentName: "Kato Emmanuel", sex: "Male", sponsorship: "Private / Self-Sponsored", totalFees: 550000, amountPaid: 550000, payMonth: CURRENT_MONTH, payDay: 4, payYear: CURRENT_YEAR },
      { id: "fee-2", studentId: "stu-2", className: "Senior Two", term, year: CURRENT_YEAR, studentName: "Nakato Patricia", sex: "Female", sponsorship: "Government / USE", totalFees: 350000, amountPaid: 250000, payMonth: CURRENT_MONTH, payDay: 6, payYear: CURRENT_YEAR },
      { id: "fee-3", studentId: "stu-3", className: "Senior Three", term: "Term 2", year: CURRENT_YEAR, studentName: "Ssebugwawo Brian", sex: "Male", sponsorship: "School Bursary", totalFees: 400000, amountPaid: 300000, payMonth: "June", payDay: 8, payYear: CURRENT_YEAR },
      { id: "fee-4", studentId: "stu-4", className: "Senior Four", term: "Term 1", year: CURRENT_YEAR, studentName: "Namatovu Esther", sex: "Female", sponsorship: "NGO / Scholarship", totalFees: 650000, amountPaid: 650000, payMonth: "February", payDay: 9, payYear: CURRENT_YEAR },
      { id: "fee-5", studentId: "stu-5", className: "Senior Five", term: "Term 3", year: prevYear, studentName: "Tumusiime Alex", sex: "Male", sponsorship: "Private / Self-Sponsored", totalFees: 750000, amountPaid: 500000, payMonth: "October", payDay: 11, payYear: prevYear },
      { id: "fee-6", studentId: "stu-6", className: "Senior Six", term, year: CURRENT_YEAR, studentName: "Babirye Prossy", sex: "Female", sponsorship: "Staff Child", totalFees: 750000, amountPaid: 750000, payMonth: CURRENT_MONTH, payDay: 12, payYear: CURRENT_YEAR }
    ];

    const demoStaff = [
      { id: "stf-1", name: "Mr. Ssempijja Charles", sex: "Male", duty: "Headteacher", dobMonth: "April", dobDay: 12, dobYear: 1978, contact1: "0772111222", contact2: "0701111222", email: "headteacher@rubonadestiny.ac.ug", nationality: "Ugandan", district: "Mubende", subcounty: "Rubona", village: "Rubona", photo: "" },
      { id: "stf-2", name: "Ms. Namagembe Juliet", sex: "Female", duty: "School Bursar", dobMonth: "August", dobDay: 25, dobYear: 1989, contact1: "0773444555", contact2: "0753444555", email: "bursar@rubonadestiny.ac.ug", nationality: "Ugandan", district: "Mubende", subcounty: "Bagezza", village: "Kaweri", photo: "" },
      { id: "stf-3", name: "Mr. Lubega Godfrey", sex: "Male", duty: "Subject Teacher", dobMonth: "February", dobDay: 5, dobYear: 1986, contact1: "0782777888", contact2: "0702777888", email: "lubega@rubonadestiny.ac.ug", nationality: "Ugandan", district: "Mubende", subcounty: "Mubende MC", village: "Kasaana", photo: "" }
    ];

    const demoPayroll = [
      {
        id: "pay-1", staffId: "stf-1", name: "Mr. Ssempijja Charles", sex: "Male", duty: "Headteacher", term,
        days: 26, dailyRate: 35000, monthlyPay: 910000,
        payMonth: CURRENT_MONTH, payDay: 15, payYear: CURRENT_YEAR,
        allowances: [{ type: "Housing Allowance", amount: 150000 }, { type: "Responsibility Allowance", amount: 100000 }],
        totalAllowances: 250000, advance: 200000, balance: 960000
      },
      {
        id: "pay-2", staffId: "stf-2", name: "Ms. Namagembe Juliet", sex: "Female", duty: "School Bursar", term,
        days: 26, dailyRate: 25000, monthlyPay: 650000,
        payMonth: CURRENT_MONTH, payDay: 15, payYear: CURRENT_YEAR,
        allowances: [{ type: "Transport Allowance", amount: 80000 }],
        totalAllowances: 80000, advance: 100000, balance: 630000
      },
      {
        id: "pay-3", staffId: "stf-3", name: "Mr. Lubega Godfrey", sex: "Male", duty: "Subject Teacher", term,
        days: 24, dailyRate: 22000, monthlyPay: 528000,
        payMonth: CURRENT_MONTH, payDay: 15, payYear: CURRENT_YEAR,
        allowances: [{ type: "Lunch / Meals", amount: 60000 }, { type: "Marking / Remedial", amount: 50000 }],
        totalAllowances: 110000, advance: 0, balance: 638000
      }
    ];

    const demoExpenses = [
      { id: "exp-1", name: "Posho & Beans (Kitchen Supplies)", amount: 480000, term, month: CURRENT_MONTH, day: 5, year: CURRENT_YEAR },
      { id: "exp-2", name: "Chalk, Rim Papers & Lab Chemicals", amount: 220000, term, month: CURRENT_MONTH, day: 10, year: CURRENT_YEAR },
      { id: "exp-3", name: "Electricity & Water Bills", amount: 145000, term, month: CURRENT_MONTH, day: 13, year: CURRENT_YEAR }
    ];

    const demoInvestments = [
      { id: "inv-1", periodType: "Per Term", amount: 2500000, term, month: CURRENT_MONTH, year: CURRENT_YEAR, note: "Directors Term Opening Capital" }
    ];

    state.students = demoStudents;
    state.fees = demoFees;
    state.staff = demoStaff;
    state.payroll = demoPayroll;
    state.expenses = demoExpenses;
    state.investments = demoInvestments;

    (async () => {
      for (const s of demoStudents) await RDHS_DB.upsertLocalRecord("students", s.id, s, { summary: `Demo student ${s.name}` });
      for (const f of demoFees) await RDHS_DB.upsertLocalRecord("fees", f.id, f, { summary: `Demo fee ${f.studentName}` });
      for (const st of demoStaff) await RDHS_DB.upsertLocalRecord("staff", st.id, st, { summary: `Demo staff ${st.name}` });
      for (const p of demoPayroll) await RDHS_DB.upsertLocalRecord("payroll", p.id, p, { summary: `Demo payroll ${p.name}` });
      for (const ex of demoExpenses) await RDHS_DB.upsertLocalRecord("expenses", ex.id, ex, { summary: `Demo expense ${ex.name}` });
      for (const inv of demoInvestments) await RDHS_DB.upsertLocalRecord("investments", inv.id, inv, { summary: "Demo investment" });
      await RDHS_DB.addLocalAuditLog(getActiveUser(), "LOAD_DEMO", "system", "demo", "Loaded sample Mubende school data");
      await updateSyncBadge();
      if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
        runBackgroundSync(false);
      }
    })();

    renderAll();
    showToast("Sample Mubende school data saved offline in IndexedDB!");
  }

  // ========================================================================
  // AUTHENTICATION SYSTEM (HEADTEACHER, BURSAR, SECRETARY)
  // ========================================================================

  function getActiveUser() {
    return state.users.find((u) => u.id === state.activeUserId) || null;
  }

  function showAuthError(msg) {
    const box = document.getElementById("authErrorBox");
    if (!box) return;
    if (!msg) {
      box.textContent = "";
      box.classList.remove("show");
    } else {
      box.textContent = msg;
      box.classList.add("show");
    }
  }

  function updatePasswordMatchHint(pwId, confirmId, hintId) {
    const pw = document.getElementById(pwId)?.value || "";
    const cf = document.getElementById(confirmId)?.value || "";
    const hint = document.getElementById(hintId);
    if (!hint) return;
    if (!pw && !cf) {
      hint.textContent = "";
      hint.className = "pw-match-hint";
      return;
    }
    if (!cf) {
      hint.textContent = "Re-enter password above to confirm.";
      hint.className = "pw-match-hint";
      return;
    }
    if (pw === cf) {
      hint.textContent = "✓ Passwords match";
      hint.className = "pw-match-hint ok";
    } else {
      hint.textContent = "✗ Passwords do not match";
      hint.className = "pw-match-hint bad";
    }
  }

  function bindDutyPills(containerId, hiddenInputId) {
    const container = document.getElementById(containerId);
    const input = document.getElementById(hiddenInputId);
    if (!container || !input) return;
    container.querySelectorAll(".duty-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        container.querySelectorAll(".duty-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        input.value = btn.dataset.duty;
      });
    });
  }

  function setDutyPillValue(containerId, hiddenInputId, dutyVal) {
    const container = document.getElementById(containerId);
    const input = document.getElementById(hiddenInputId);
    if (!container || !input) return;
    input.value = dutyVal;
    container.querySelectorAll(".duty-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.duty === dutyVal);
    });
  }

  function switchAuthTab(mode) {
    const isReg = mode === "register";
    const isUnlock = mode === "unlock";
    document.getElementById("authTabsBar").style.display = isUnlock ? "none" : "grid";
    document.getElementById("tabBtnSignIn").classList.toggle("active", !isReg && !isUnlock);
    document.getElementById("tabBtnRegister").classList.toggle("active", isReg);
    document.getElementById("unlockForm").classList.toggle("hidden", !isUnlock);
    document.getElementById("loginForm").classList.toggle("hidden", isReg || isUnlock);
    document.getElementById("registerUserForm").classList.toggle("hidden", !isReg);
    showAuthError("");
  }

  function applyRolePermissions() {
    const user = getActiveUser();
    const perms = user ? RDHS_DB.ROLE_PERMISSIONS[user.duty] : null;
    if (!perms) return;

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      const allowed = perms.views.has(btn.dataset.view);
      btn.style.display = allowed ? "flex" : "none";
    });

    const btnUsers = document.getElementById("btnManageUsers");
    if (btnUsers) btnUsers.style.display = perms.canManageUsers ? "inline-flex" : "none";

    const btnClear = document.getElementById("btnClearAll");
    if (btnClear) btnClear.style.display = perms.canResetData ? "inline-flex" : "none";

    // Protect financial write forms when Secretary is signed in
    const feesFormPanel = document.getElementById("feesForm")?.closest(".panel");
    if (feesFormPanel) feesFormPanel.style.display = perms.writeCollections.has("fees") ? "block" : "none";

    const heroProfitBtn = document.querySelector('.hero-right button[onclick*="administration"]');
    if (heroProfitBtn) heroProfitBtn.style.display = perms.views.has("administration") ? "inline-flex" : "none";

    if (!perms.views.has(activeView)) {
      switchView("overview");
    }
  }

  function updateAuthUI() {
    const user = getActiveUser();
    const overlay = document.getElementById("authOverlay");
    if (user) {
      overlay.classList.add("hidden");
      document.getElementById("activeUserFullName").textContent = user.fullName;
      document.getElementById("activeUserMeta").textContent = `${user.duty} (@${user.username})`;
      applyRolePermissions();
    } else {
      overlay.classList.remove("hidden");
      document.getElementById("activeUserFullName").textContent = "Not Signed In";
      document.getElementById("activeUserMeta").textContent = "Role: —";
      if (rememberedUser) {
        document.getElementById("unlockUserInitials").textContent = initials(rememberedUser.fullName);
        document.getElementById("unlockUserFullName").textContent = rememberedUser.fullName;
        document.getElementById("unlockUserMeta").textContent = `${rememberedUser.duty} (@${rememberedUser.username})`;
        switchAuthTab("unlock");
        setTimeout(() => document.getElementById("unlockPassword")?.focus(), 50);
      } else {
        switchAuthTab(state.users.length === 0 ? "register" : "signin");
      }
    }
  }

  async function openManageUsersModal() {
    const user = getActiveUser();
    if (!user || user.duty !== "Headteacher") {
      showToast("Only the Headteacher can manage user accounts.", "warn");
      return;
    }

    if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
      try {
        const res = await RDHS_DB.apiFetch("/api/users");
        if (Array.isArray(res.users)) state.users = res.users;
      } catch {
        // Offline fallback uses local IndexedDB users list
      }
    }

    const rows = state.users
      .map(
        (u) => `
        <tr>
          <td><strong>${escapeHtml(u.fullName)}</strong></td>
          <td><span class="badge badge-orange">${escapeHtml(u.duty)}</span></td>
          <td><code>${escapeHtml(u.username)}</code></td>
          <td>
            <button type="button" class="btn btn-blue btn-sm" onclick="openChangePasswordFor('${u.id}')">Change Password</button>
            ${state.users.length > 1 && u.id !== state.activeUserId ? `<button type="button" class="btn btn-danger btn-sm" onclick="deleteUserAccount('${u.id}')">Del</button>` : ""}
          </td>
        </tr>
      `
      )
      .join("");

    openModal(
      "Authorized System Users (Headteacher, Bursar, Secretary)",
      `
      <div class="table-wrap" style="margin-bottom:18px;">
        <table style="min-width:100%;">
          <thead>
            <tr><th>Full Name</th><th>Duty</th><th>Username</th><th>Actions</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div id="changePwArea"></div>
      <div style="border-top:1px solid var(--border); padding-top:14px;">
        <h4 style="margin-bottom:10px;">Add New Authorized Account</h4>
        <form id="modalAddUserForm" class="form-grid">
          <div class="form-group">
            <label>Duty</label>
            <select id="mAddDuty" required>
              <option value="Headteacher">Headteacher</option>
              <option value="Bursar">Bursar</option>
              <option value="Secretary">Secretary</option>
            </select>
          </div>
          <div class="form-group">
            <label>Full Name</label>
            <input type="text" id="mAddFullName" required placeholder="Full name" />
          </div>
          <div class="form-group">
            <label>Username</label>
            <input type="text" id="mAddUsername" required placeholder="Username" />
          </div>
          <div class="form-group">
            <label>Password</label>
            <div class="pw-wrap">
              <input type="password" id="mAddPw" required minlength="4" placeholder="Password" />
              <button type="button" class="pw-toggle-btn" data-target="mAddPw">Show</button>
            </div>
          </div>
          <div class="form-group">
            <label>Confirm Password</label>
            <div class="pw-wrap">
              <input type="password" id="mAddConfirmPw" required minlength="4" placeholder="Confirm password" />
              <button type="button" class="pw-toggle-btn" data-target="mAddConfirmPw">Show</button>
            </div>
          </div>
          <div class="form-group span-full">
            <button type="submit" class="btn btn-green">Save New Account</button>
          </div>
        </form>
      </div>
      `
    );

    bindPasswordToggles(document.getElementById("modalBody"));
    document.getElementById("modalAddUserForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const duty = document.getElementById("mAddDuty").value;
      const fullName = document.getElementById("mAddFullName").value.trim();
      const username = document.getElementById("mAddUsername").value.trim().toLowerCase();
      const password = document.getElementById("mAddPw").value;
      const confirmPw = document.getElementById("mAddConfirmPw").value;
      if (password !== confirmPw) {
        showToast("Passwords do not match!", "warn");
        return;
      }
      if (state.users.some((u) => u.username.toLowerCase() === username)) {
        showToast("That username already exists.", "warn");
        return;
      }
      let newUserId = uid();
      if (RDHS_DB.canReachServer()) {
        try {
          const res = await RDHS_DB.apiFetch("/api/auth/register", {
            method: "POST",
            body: JSON.stringify({ duty, fullName, username, password, confirmPassword: confirmPw })
          });
          if (res.user?.id) newUserId = res.user.id;
        } catch (err) {
          showToast(err.message, "warn");
          return;
        }
      }
      const { salt, hash } = await RDHS_DB.hashPassword(password);
      await RDHS_DB.idbPut("users", { id: newUserId, duty, fullName, username, passwordSalt: salt, passwordHash: hash });
      state.users.push({ id: newUserId, duty, fullName, username });
      await RDHS_DB.addLocalAuditLog(getActiveUser(), "CREATE_USER", "users", newUserId, `Created ${duty} account @${username}`);
      showToast(`Created account for ${fullName} (${duty})!`);
      openManageUsersModal();
    });
  }

  window.openChangePasswordFor = function (userId) {
    const u = state.users.find((x) => x.id === userId);
    if (!u) return;
    const area = document.getElementById("changePwArea");
    area.innerHTML = `
      <div style="background:var(--light-blue-tint); border:1px solid var(--light-blue); border-radius:8px; padding:12px; margin-bottom:14px;">
        <h4 style="margin-bottom:8px;">Change Password for ${escapeHtml(u.fullName)} (${escapeHtml(u.duty)})</h4>
        <form id="changePwForm" class="form-grid">
          <div class="form-group">
            <label>New Password</label>
            <div class="pw-wrap">
              <input type="password" id="cpwNew" required minlength="4" placeholder="New password" />
              <button type="button" class="pw-toggle-btn" data-target="cpwNew">Show</button>
            </div>
          </div>
          <div class="form-group">
            <label>Confirm New Password</label>
            <div class="pw-wrap">
              <input type="password" id="cpwConfirm" required minlength="4" placeholder="Confirm password" />
              <button type="button" class="pw-toggle-btn" data-target="cpwConfirm">Show</button>
            </div>
          </div>
          <div class="form-group span-full">
            <button type="submit" class="btn btn-orange btn-sm">Update Password</button>
          </div>
        </form>
      </div>
    `;
    bindPasswordToggles(area);
    document.getElementById("changePwForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const pw = document.getElementById("cpwNew").value;
      const cf = document.getElementById("cpwConfirm").value;
      if (pw !== cf) {
        showToast("Passwords do not match!", "warn");
        return;
      }
      if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
        try {
          await RDHS_DB.apiFetch("/api/users/password", {
            method: "POST",
            body: JSON.stringify({ userId: u.id, password: pw, confirmPassword: cf })
          });
        } catch (err) {
          showToast(err.message, "warn");
          return;
        }
      }
      const existing = await RDHS_DB.idbGet("users", u.username).catch(() => null);
      const { salt, hash } = await RDHS_DB.hashPassword(pw);
      await RDHS_DB.idbPut("users", {
        ...(existing || u),
        username: u.username,
        passwordSalt: salt,
        passwordHash: hash
      });
      await RDHS_DB.addLocalAuditLog(getActiveUser(), "CHANGE_PASSWORD", "users", u.id, `Updated password for @${u.username}`);
      showToast(`Password updated for ${u.username}!`);
      openManageUsersModal();
    });
  };

  window.deleteUserAccount = async function (userId) {
    if (!confirm("Remove this login account?")) return;
    const u = state.users.find((x) => x.id === userId);
    if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
      try {
        await RDHS_DB.apiFetch(`/api/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
      } catch (err) {
        showToast(err.message, "warn");
        return;
      }
    }
    if (u) await RDHS_DB.idbDelete("users", u.username).catch(() => {});
    state.users = state.users.filter((x) => x.id !== userId);
    await RDHS_DB.addLocalAuditLog(getActiveUser(), "DELETE_USER", "users", userId, `Deleted account @${u?.username || userId}`);
    openManageUsersModal();
  };

  function bindPasswordToggles(root = document) {
    root.querySelectorAll(".pw-toggle-btn").forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = "1";
      btn.addEventListener("click", () => {
        const input = document.getElementById(btn.dataset.target);
        if (!input) return;
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        btn.textContent = showing ? "Show" : "Hide";
      });
    });
  }

  // ========================================================================
  // OFFLINE PWA INSTALL & SINGLE-FILE OFFLINE APP DOWNLOADER
  // ========================================================================

  async function getLogoDataUri() {
    if (state.customLogo) return state.customLogo;
    try {
      const resp = await fetch("./logo.jpg");
      if (resp.ok) {
        const blob = await resp.blob();
        return await new Promise((resolve) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.readAsDataURL(blob);
        });
      }
    } catch {
      // Fallback to inline SVG data URI
    }
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(buildLogoSvg("offline"));
  }

  async function downloadSingleFileOfflineApp() {
    showToast("Building standalone offline app...", "info");
    try {
      let cssText = "";
      let dbSyncText = "";
      let jsText = "";
      try {
        const [cssRes, dbRes, jsRes] = await Promise.all([fetch("./styles.css"), fetch("./db-sync.js"), fetch("./app.js")]);
        if (cssRes.ok) cssText = await cssRes.text();
        if (dbRes.ok) dbSyncText = await dbRes.text();
        if (jsRes.ok) jsText = await jsRes.text();
      } catch {
        // Fallback: extract from loaded stylesheets if running from file://
      }
      if (!cssText) {
        cssText = Array.from(document.styleSheets)
          .map((ss) => {
            try { return Array.from(ss.cssRules).map((r) => r.cssText).join("\n"); } catch { return ""; }
          })
          .join("\n");
      }
      if (!jsText || !dbSyncText) {
        showToast("Please run from the local server to bundle offline scripts, or copy the whole folder.", "warn");
        return;
      }

      const logoDataUri = await getLogoDataUri();
      const clonedDoc = document.documentElement.cloneNode(true);
      const bodyEl = clonedDoc.querySelector("body");
      const headEl = clonedDoc.querySelector("head");
      headEl.querySelectorAll('link[rel="stylesheet"], link[rel="manifest"]').forEach((el) => el.remove());
      headEl.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]').forEach((el) => {
        el.setAttribute("href", logoDataUri);
      });
      const styleTag = document.createElement("style");
      styleTag.textContent = cssText;
      headEl.appendChild(styleTag);

      // Export non-credential records only (never export password hashes)
      const seedScript = document.createElement("script");
      const embeddedState = {
        customLogo: state.customLogo || logoDataUri,
        students: state.students,
        fees: state.fees,
        staff: state.staff,
        payroll: state.payroll,
        expenses: state.expenses,
        investments: state.investments
      };
      seedScript.textContent = `if(!localStorage.getItem("${STORAGE_KEY}")){localStorage.setItem("${STORAGE_KEY}",${JSON.stringify(JSON.stringify(embeddedState))});}`;

      bodyEl.querySelectorAll('script[src="db-sync.js"], script[src="app.js"]').forEach((el) => el.remove());
      const inlineDb = document.createElement("script");
      inlineDb.textContent = dbSyncText;
      const inlineJs = document.createElement("script");
      inlineJs.textContent = jsText;
      bodyEl.appendChild(seedScript);
      bodyEl.appendChild(inlineDb);
      bodyEl.appendChild(inlineJs);

      const htmlOut = "<!DOCTYPE html>\n" + clonedDoc.outerHTML;
      downloadFile("Rubona-Destiny-High-School-Offline.html", htmlOut, "text/html;charset=utf-8");
      showToast("Standalone offline HTML app downloaded!");
    } catch (err) {
      console.error(err);
      showToast("Could not build bundle: " + err.message, "warn");
    }
  }

  function openInstallModal() {
    const canNativeInstall = Boolean(deferredInstallPrompt);
    openModal(
      "Download & Put on Desktop / Phone (100% Offline)",
      `
      <div style="display:flex; align-items:center; gap:14px; margin-bottom:16px; padding-bottom:12px; border-bottom:2px solid var(--light-blue);">
        <div class="topbar-crest school-logo-slot" style="width:64px; height:64px;"></div>
        <div>
          <h3 style="margin-bottom:3px;">Rubona Destiny High School Mubende</h3>
          <p style="font-size:0.84rem; color:var(--text-muted);">Install with the official school badge icon on Desktop or Phone — works completely offline.</p>
        </div>
      </div>

      <div style="display:grid; gap:12px;">
        <div style="padding:14px; border-radius:10px; border:1.5px solid var(--green); background:var(--green-tint);">
          <h4 style="margin-bottom:6px; color:#14532d;">1. Install App with School Badge Icon (Desktop &amp; Android / iPhone)</h4>
          <p style="font-size:0.83rem; color:var(--text-muted); margin-bottom:10px;">
            Installs this system as a standalone app with the Rubona Destiny High School badge on your Desktop or Phone Home Screen.
          </p>
          ${
            canNativeInstall
              ? `<button type="button" class="btn btn-green" id="btnTriggerNativeInstall">Install Now with School Badge Icon</button>`
              : `<div style="font-size:0.82rem; color:var(--black); line-height:1.55;">
                  <strong>On Desktop (Chrome / Edge):</strong> Click the <em>Install icon</em> in the address bar (or Menu &rarr; Apps / Save &amp; Share &rarr; Install Rubona Destiny High School).<br>
                  <strong>On Android (Chrome):</strong> Tap Menu (&vellip;) &rarr; <strong>Add to Home screen / Install app</strong>.<br>
                  <strong>On iPhone / iPad (Safari):</strong> Tap <strong>Share</strong> &rarr; <strong>Add to Home Screen</strong>.
                </div>`
          }
        </div>

        <div style="padding:14px; border-radius:10px; border:1.5px solid var(--light-blue-dark); background:var(--light-blue-tint);">
          <h4 style="margin-bottom:6px; color:#0c4a6e;">2. Download Center &amp; Windows Desktop App</h4>
          <p style="font-size:0.83rem; color:var(--text-muted); margin-bottom:10px;">
            Open the dedicated Download Page to get the Windows Desktop installer/executable or share the offline Phone installer link.
          </p>
          <a href="./download.html" class="btn btn-blue btn-sm" style="text-decoration:none;">Open Download Page</a>
        </div>

        <div style="padding:14px; border-radius:10px; border:1.5px solid var(--orange); background:var(--orange-tint);">
          <h4 style="margin-bottom:6px; color:#7c2d12;">3. Download Single-File Offline App (Copy to Phone or PC)</h4>
          <p style="font-size:0.83rem; color:var(--text-muted); margin-bottom:10px;">
            Downloads a single self-contained HTML file (with logo, code, and your current records) that opens offline on any phone or computer.
          </p>
          <button type="button" class="btn btn-orange" id="btnDownloadOfflineHtml">Download Offline App (.html)</button>
        </div>
      </div>
      `
    );
    renderSchoolLogos();

    const natBtn = document.getElementById("btnTriggerNativeInstall");
    if (natBtn) {
      natBtn.addEventListener("click", async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice.outcome === "accepted") {
          showToast("Installed with school badge icon!");
          closeModal();
        }
        deferredInstallPrompt = null;
      });
    }
    const dlBtn = document.getElementById("btnDownloadOfflineHtml");
    if (dlBtn) {
      dlBtn.addEventListener("click", downloadSingleFileOfflineApp);
    }
  }

  // ========================================================================
  // EVENT BINDINGS & INITIALIZATION
  // ========================================================================

  function renderAll() {
    populateGlobalYearFilter();
    updateSidebarBadges();
    renderOverview();
    renderFeesModule();
    renderStudentRegModule();
    renderStaffRegModule();
    renderStaffPayModule();
    renderExpensesModule();
    renderAdministrationModule();
  }

  async function init() {
    await RDHS_DB.openDb();
    await RDHS_DB.detectBackend();
    await migrateLegacyLocalStorageIfNeeded();
    await reloadStateFromIndexedDB();
    const remRow = await RDHS_DB.idbGet("meta", "rememberedUser").catch(() => null);
    rememberedUser = remRow && remRow.value && remRow.value.username ? remRow.value : null;

    renderSchoolLogos();
    updateAuthUI();
    bindPasswordToggles(document);

    // Offline status indicator & Automatic Synchronization on Reconnect
    const updateOnlineBadge = () => {
      const b = document.getElementById("offlineBadge");
      if (!b) return;
      if (IS_DESKTOP_APP) {
        b.textContent = navigator.onLine ? "Desktop App • Offline Ready" : "Desktop App • Working Offline";
        b.className = "badge badge-green";
      } else if (IS_ANDROID_APP) {
        b.textContent = "Android App • Independent Offline";
        b.className = "badge badge-green";
      } else {
        b.textContent = navigator.onLine ? "Online • Sync Ready" : "Working Offline";
        b.className = navigator.onLine ? "badge badge-green" : "badge badge-orange";
      }
      updateSyncBadge();
    };
    if (IS_DESKTOP_APP || IS_ANDROID_APP) {
      const topInst = document.getElementById("btnTopInstall");
      if (topInst) topInst.style.display = IS_ANDROID_APP ? "none" : "inline-flex";
      const sideInst = document.getElementById("btnOpenInstallModal");
      if (sideInst) sideInst.style.display = IS_ANDROID_APP ? "none" : "inline-flex";
      if (IS_DESKTOP_APP && topInst) topInst.textContent = "Phone / Offline Copy";
      if (IS_DESKTOP_APP && sideInst) sideInst.textContent = "Phone / Offline Copy";
    }
    window.addEventListener("online", () => {
      updateOnlineBadge();
      showToast("Internet/Server connected — synchronizing offline records...", "info");
      runBackgroundSync(true);
    });
    window.addEventListener("offline", () => {
      updateOnlineBadge();
      showToast(
        IS_DESKTOP_APP
          ? "Internet disconnected — Desktop App continues working offline with local SQLite."
          : "Offline mode active. All new entries are saved safely in IndexedDB.",
        IS_DESKTOP_APP ? "info" : "warn"
      );
    });
    updateOnlineBadge();

    document.getElementById("btnSyncNow").addEventListener("click", () => runBackgroundSync(true));
    document.getElementById("btnRefreshAudit").addEventListener("click", renderAuditLogTable);

    // Periodic automatic background sync when reachable & signed in
    setInterval(() => {
      if (RDHS_DB.canReachServer() && getActiveUser() && sessionStorage.getItem("rdhs_session_token")) {
        runBackgroundSync(false);
      }
    }, 30000);

    if (!IS_DESKTOP_APP && !IS_ANDROID_APP && "serviceWorker" in navigator && (location.protocol === "http:" || location.protocol === "https:")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
    });

    // Auth UI bindings
    bindDutyPills("loginDutyPills", "loginDuty");
    bindDutyPills("regDutyPills", "regUserDuty");

    document.getElementById("tabBtnSignIn").addEventListener("click", () => switchAuthTab("signin"));
    document.getElementById("tabBtnRegister").addEventListener("click", () => switchAuthTab("register"));

    ["loginPassword", "loginConfirmPassword"].forEach((id) => {
      document.getElementById(id).addEventListener("input", () =>
        updatePasswordMatchHint("loginPassword", "loginConfirmPassword", "loginPwMatchHint")
      );
    });

    ["regUserPassword", "regUserConfirmPassword"].forEach((id) => {
      document.getElementById(id).addEventListener("input", () =>
        updatePasswordMatchHint("regUserPassword", "regUserConfirmPassword", "regPwMatchHint")
      );
    });

    document.getElementById("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const duty = document.getElementById("loginDuty").value;
      const username = document.getElementById("loginUsername").value.trim().toLowerCase();
      const fullName = document.getElementById("loginFullName").value.trim();
      const password = document.getElementById("loginPassword").value;
      const confirmPassword = document.getElementById("loginConfirmPassword").value;

      if (password !== confirmPassword) {
        showAuthError("Password and Confirm Password do not match.");
        return;
      }

      let authenticatedUser = null;
      let triedServer = false;

      if (RDHS_DB.canReachServer()) {
        try {
          triedServer = true;
          const res = await RDHS_DB.apiFetch("/api/auth/login", {
            method: "POST",
            body: JSON.stringify({ duty, username, fullName, password, confirmPassword })
          });
          sessionStorage.setItem("rdhs_session_token", res.token);
          authenticatedUser = res.user;
          // Refresh offline PBKDF2 verifier in IndexedDB so future offline logins work
          const { salt, hash } = await RDHS_DB.hashPassword(password);
          await RDHS_DB.idbPut("users", {
            id: authenticatedUser.id,
            username: authenticatedUser.username,
            duty: authenticatedUser.duty,
            fullName: authenticatedUser.fullName,
            passwordSalt: salt,
            passwordHash: hash
          });
        } catch (err) {
          if (err.status === 400 || err.status === 401 || err.status === 403) {
            showAuthError(err.message);
            return;
          }
          // Network/server unreachable -> fall through to offline PBKDF2 verification
        }
      }

      if (!authenticatedUser) {
        const localUser = await RDHS_DB.idbGet("users", username).catch(() => null);
        if (!localUser || localUser.duty !== duty) {
          showAuthError(
            triedServer
              ? `No ${duty} account found locally for "${username}".`
              : `No ${duty} account found with username "${username}". Check Duty/Username or create an account.`
          );
          return;
        }
        if (localUser.fullName.trim().toLowerCase() !== fullName.toLowerCase()) {
          showAuthError("Full Name does not match this account.");
          return;
        }
        const okPw = await RDHS_DB.verifyPassword(password, localUser.passwordSalt, localUser.passwordHash);
        if (!okPw) {
          showAuthError("Incorrect password. Click 'Show' to check your password.");
          return;
        }
        authenticatedUser = { id: localUser.id, username: localUser.username, duty: localUser.duty, fullName: localUser.fullName };
      }

      await reloadStateFromIndexedDB();
      if (!state.users.some((u) => u.id === authenticatedUser.id)) {
        state.users.push(authenticatedUser);
      }
      rememberedUser = {
        id: authenticatedUser.id,
        username: authenticatedUser.username,
        duty: authenticatedUser.duty,
        fullName: authenticatedUser.fullName
      };
      await RDHS_DB.idbPut("meta", { key: "rememberedUser", value: rememberedUser }).catch(() => {});
      state.activeUserId = authenticatedUser.id;
      await RDHS_DB.addLocalAuditLog(authenticatedUser, "LOGIN", "users", authenticatedUser.id, `Signed in as ${authenticatedUser.duty}`);
      showAuthError("");
      updateAuthUI();
      renderAll();
      showToast(`Welcome, ${authenticatedUser.fullName} (${authenticatedUser.duty})!`);
      if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
        runBackgroundSync(false);
      }
    });

    // Quick Password Unlock handler (after already signing in)
    document.getElementById("unlockForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!rememberedUser) {
        switchAuthTab("signin");
        return;
      }
      const password = document.getElementById("unlockPassword").value;
      let unlockedUser = null;

      if (RDHS_DB.canReachServer()) {
        try {
          const res = await RDHS_DB.apiFetch("/api/auth/unlock", {
            method: "POST",
            body: JSON.stringify({
              duty: rememberedUser.duty,
              username: rememberedUser.username,
              password
            })
          });
          sessionStorage.setItem("rdhs_session_token", res.token);
          unlockedUser = res.user;
          const { salt, hash } = await RDHS_DB.hashPassword(password);
          await RDHS_DB.idbPut("users", {
            id: unlockedUser.id,
            username: unlockedUser.username,
            duty: unlockedUser.duty,
            fullName: unlockedUser.fullName,
            passwordSalt: salt,
            passwordHash: hash
          });
        } catch (err) {
          if (err.status === 400 || err.status === 401 || err.status === 403) {
            showAuthError(err.message);
            return;
          }
        }
      }

      if (!unlockedUser) {
        const localUser = await RDHS_DB.idbGet("users", rememberedUser.username).catch(() => null);
        if (!localUser) {
          showAuthError("Account not found locally. Please use Full Sign In.");
          return;
        }
        const okPw = await RDHS_DB.verifyPassword(password, localUser.passwordSalt, localUser.passwordHash);
        if (!okPw) {
          showAuthError("Incorrect password. Click 'Show' to check your password.");
          return;
        }
        unlockedUser = { id: localUser.id, username: localUser.username, duty: localUser.duty, fullName: localUser.fullName };
      }

      await reloadStateFromIndexedDB();
      if (!state.users.some((u) => u.id === unlockedUser.id)) state.users.push(unlockedUser);
      state.activeUserId = unlockedUser.id;
      document.getElementById("unlockPassword").value = "";
      await RDHS_DB.addLocalAuditLog(unlockedUser, "UNLOCK", "users", unlockedUser.id, `Unlocked system as ${unlockedUser.duty}`);
      showAuthError("");
      updateAuthUI();
      renderAll();
      showToast(`Welcome back, ${unlockedUser.fullName}!`);
      if (RDHS_DB.canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
        runBackgroundSync(false);
      }
    });

    document.getElementById("btnSwitchAccount").addEventListener("click", async () => {
      rememberedUser = null;
      await RDHS_DB.idbDelete("meta", "rememberedUser").catch(() => {});
      document.getElementById("unlockForm").reset();
      document.getElementById("loginForm").reset();
      updateAuthUI();
    });

    document.getElementById("registerUserForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const duty = document.getElementById("regUserDuty").value;
      const fullName = document.getElementById("regUserFullName").value.trim();
      const username = document.getElementById("regUserUsername").value.trim().toLowerCase();
      const password = document.getElementById("regUserPassword").value;
      const confirmPassword = document.getElementById("regUserConfirmPassword").value;

      if (!fullName || fullName.length < 2) {
        showAuthError("Please enter your full name.");
        return;
      }
      if (!username || username.length < 3 || /\s/.test(username)) {
        showAuthError("Username must be at least 3 characters with no spaces.");
        return;
      }
      if (password.length < 4) {
        showAuthError("Password must be at least 4 characters.");
        return;
      }
      if (password !== confirmPassword) {
        showAuthError("Password and Confirm Password do not match.");
        return;
      }

      let createdUser = null;
      if (RDHS_DB.canReachServer()) {
        try {
          const res = await RDHS_DB.apiFetch("/api/auth/register", {
            method: "POST",
            body: JSON.stringify({ duty, fullName, username, password, confirmPassword })
          });
          sessionStorage.setItem("rdhs_session_token", res.token);
          createdUser = res.user;
        } catch (err) {
          if (err.status && err.status < 500) {
            showAuthError(err.message);
            return;
          }
        }
      }

      if (!createdUser) {
        const existing = await RDHS_DB.idbGet("users", username).catch(() => null);
        if (existing) {
          showAuthError(`Username "${username}" is already taken. Choose another username.`);
          return;
        }
        createdUser = { id: uid(), duty, fullName, username };
      }

      const { salt, hash } = await RDHS_DB.hashPassword(password);
      await RDHS_DB.idbPut("users", {
        ...createdUser,
        passwordSalt: salt,
        passwordHash: hash
      });

      await reloadStateFromIndexedDB();
      if (!state.users.some((u) => u.id === createdUser.id)) state.users.push(createdUser);
      rememberedUser = {
        id: createdUser.id,
        username: createdUser.username,
        duty: createdUser.duty,
        fullName: createdUser.fullName
      };
      await RDHS_DB.idbPut("meta", { key: "rememberedUser", value: rememberedUser }).catch(() => {});
      state.activeUserId = createdUser.id;
      await RDHS_DB.addLocalAuditLog(createdUser, "REGISTER_ACCOUNT", "users", createdUser.id, `Registered ${duty} account @${username}`);
      showAuthError("");
      updateAuthUI();
      renderAll();
      document.getElementById("registerUserForm").reset();
      showToast(`Account created! Welcome, ${fullName} (${duty}).`);
    });

    const lockSystem = (reasonMsg = "System locked. Enter password to continue.") => {
      const prevUser = getActiveUser();
      if (prevUser) {
        RDHS_DB.addLocalAuditLog(prevUser, "LOCK_OR_LOGOUT", "users", prevUser.id, `Session locked for @${prevUser.username}`);
      }
      state.activeUserId = "";
      sessionStorage.removeItem("rdhs_session_token");
      document.getElementById("unlockPassword").value = "";
      document.getElementById("loginPassword").value = "";
      document.getElementById("loginConfirmPassword").value = "";
      document.getElementById("loginPwMatchHint").textContent = "";
      updateAuthUI();
      showToast(reasonMsg, "info");
    };

    document.getElementById("btnLogout").addEventListener("click", async () => {
      rememberedUser = null;
      await RDHS_DB.idbDelete("meta", "rememberedUser").catch(() => {});
      document.getElementById("unlockForm").reset();
      document.getElementById("loginForm").reset();
      lockSystem("Signed out safely. Full login required.");
    });

    document.getElementById("btnLockScreen").addEventListener("click", () => {
      lockSystem("System locked. Enter your password to use it again.");
    });

    // Auto-lock after 15 minutes of inactivity
    let idleTimer = null;
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      if (state.activeUserId) {
        idleTimer = setTimeout(() => lockSystem("Locked due to inactivity. Enter password to continue."), 15 * 60 * 1000);
      }
    };
    ["mousemove", "keydown", "click", "touchstart"].forEach((evt) => {
      document.addEventListener(evt, resetIdleTimer, { passive: true });
    });

    document.getElementById("btnManageUsers").addEventListener("click", openManageUsersModal);
    document.getElementById("btnOpenInstallModal").addEventListener("click", openInstallModal);
    document.getElementById("btnTopInstall").addEventListener("click", openInstallModal);

    // Global Year & Term arrangement bar
    document.getElementById("globalYearFilter").addEventListener("change", (e) => {
      globalYearFilter = e.target.value;
      renderAll();
    });
    document.getElementById("globalTermFilter").addEventListener("change", (e) => {
      globalTermFilter = e.target.value;
      renderAll();
    });
    document.getElementById("btnToggleGroupByPeriod").addEventListener("click", (e) => {
      groupByYearTerm = !groupByYearTerm;
      e.currentTarget.classList.toggle("active", groupByYearTerm);
      e.currentTarget.textContent = `Grouped Separately by Year & Term: ${groupByYearTerm ? "ON" : "OFF"}`;
      renderAll();
    });

    // Populate static selects
    populateClassSelect(document.getElementById("feeClass"), "Senior One");
    populateClassSelect(document.getElementById("stuClass"), "Senior One");
    populateMonthSelect(document.getElementById("feePayMonth"), CURRENT_MONTH);
    populateMonthSelect(document.getElementById("stuDobMonth"), "January");
    populateMonthSelect(document.getElementById("staffDobMonth"), "January");
    populateMonthSelect(document.getElementById("payMonth"), CURRENT_MONTH);
    populateMonthSelect(document.getElementById("payFilterMonth"), "ALL", true);
    populateMonthSelect(document.getElementById("expMonth"), CURRENT_MONTH);
    populateMonthSelect(document.getElementById("expFilterMonth"), "ALL", true);
    populateMonthSelect(document.getElementById("invMonth"), CURRENT_MONTH);

    // Sidebar navigation
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    document.getElementById("mobileMenuBtn").addEventListener("click", () => {
      document.getElementById("sidebar").classList.toggle("open");
    });

    // Logo upload
    document.getElementById("logoFileInput").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      state.customLogo = await compressImageFile(file, 320);
      await persistMutation("settings", "customLogo", { logo: state.customLogo }, { summary: "Updated school crest logo" });
      renderSchoolLogos();
      showToast("School logo updated!");
    });

    // Backup & Restore
    document.getElementById("btnExportJson").addEventListener("click", () => {
      const safeBackup = {
        customLogo: state.customLogo,
        students: state.students,
        fees: state.fees,
        staff: state.staff,
        payroll: state.payroll,
        expenses: state.expenses,
        investments: state.investments
      };
      downloadFile(
        `rubona-destiny-backup-${TODAY.toISOString().slice(0, 10)}.json`,
        JSON.stringify(safeBackup, null, 2),
        "application/json"
      );
      showToast("Encrypted/safe school backup JSON downloaded.");
    });

    document.getElementById("importJsonInput").addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async (ev) => {
        try {
          const parsed = JSON.parse(ev.target.result);
          const cols = ["students", "fees", "staff", "payroll", "expenses", "investments"];
          for (const col of cols) {
            if (Array.isArray(parsed[col])) {
              state[col] = parsed[col];
              for (const item of parsed[col]) {
                if (item && item.id) await RDHS_DB.upsertLocalRecord(col, item.id, item, { summary: `Restored ${col}` });
              }
            }
          }
          if (parsed.customLogo) {
            state.customLogo = parsed.customLogo;
            await RDHS_DB.upsertLocalRecord("settings", "customLogo", { logo: parsed.customLogo }, { summary: "Restored logo" });
          }
          await RDHS_DB.addLocalAuditLog(getActiveUser(), "RESTORE_BACKUP", "system", "backup", "Restored school records from JSON backup");
          renderSchoolLogos();
          renderAll();
          await updateSyncBadge();
          showToast("School data restored into IndexedDB!");
        } catch {
          showToast("Invalid backup JSON file.", "warn");
        }
      };
      reader.readAsText(file);
    });

    document.getElementById("btnLoadDemo").addEventListener("click", loadDemoData);
    document.getElementById("btnClearAll").addEventListener("click", async () => {
      const user = getActiveUser();
      if (!user || !RDHS_DB.ROLE_PERMISSIONS[user.duty]?.canResetData) {
        showToast("Only the Headteacher can reset all school records.", "warn");
        return;
      }
      if (!confirm("Are you sure you want to erase ALL school records? Consider downloading a Backup first.")) return;
      for (const col of ["students", "fees", "staff", "payroll", "expenses", "investments"]) {
        for (const item of state[col]) {
          await RDHS_DB.upsertLocalRecord(col, item.id, item, { deleted: true, summary: `Reset ${col}` });
        }
        state[col] = [];
      }
      await RDHS_DB.addLocalAuditLog(user, "RESET_ALL", "system", "all", "Cleared all school records");
      renderAll();
      await updateSyncBadge();
      showToast("All records cleared.", "warn");
    });

    // Modal close
    document.getElementById("btnCloseModal").addEventListener("click", closeModal);
    document.getElementById("detailModal").addEventListener("click", (e) => {
      if (e.target.id === "detailModal") closeModal();
    });

    // ---- STUDENTS (FEES) EVENTS ----
    document.getElementById("feeClass").addEventListener("change", () => {
      document.getElementById("feesFormTitle").textContent = `Record Student Fee Payment — ${document.getElementById("feeClass").value}`;
      refreshFeeStudentDropdown();
    });

    document.getElementById("feeStudentSelect").addEventListener("change", (e) => {
      const stu = state.students.find((s) => s.id === e.target.value);
      if (stu) {
        document.getElementById("feeClass").value = stu.className;
        document.getElementById("feeStudentName").value = stu.name;
        document.getElementById("feeSex").value = stu.sex || "Male";
        document.getElementById("feeSponsorship").value = stu.sponsorship;
      }
    });

    document.getElementById("feeTotal").addEventListener("input", updateFeeBalancePreview);
    document.getElementById("feePaid").addEventListener("input", updateFeeBalancePreview);
    document.getElementById("btnResetFeeForm").addEventListener("click", resetFeeForm);

    document.getElementById("feesForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canWriteCollection("fees")) {
        showToast("Your role is not authorized to record or edit fee payments.", "warn");
        return;
      }
      const id = document.getElementById("feeId").value;
      const totalFees = num(document.getElementById("feeTotal").value);
      const amountPaid = num(document.getElementById("feePaid").value);
      const payDay = Number(document.getElementById("feePayDay").value);
      if (totalFees < 0 || amountPaid < 0 || payDay < 1 || payDay > 31) {
        showToast("Please enter valid non-negative amounts and day (1-31).", "warn");
        return;
      }
      const record = {
        id: id || uid(),
        studentId: document.getElementById("feeStudentSelect").value || "",
        className: document.getElementById("feeClass").value,
        term: document.getElementById("feeTerm").value,
        year: Number(document.getElementById("feeYear").value),
        studentName: document.getElementById("feeStudentName").value.trim(),
        sex: document.getElementById("feeSex").value,
        sponsorship: document.getElementById("feeSponsorship").value,
        totalFees,
        amountPaid,
        payMonth: document.getElementById("feePayMonth").value,
        payDay,
        payYear: Number(document.getElementById("feePayYear").value)
      };

      if (id) {
        state.fees = state.fees.map((f) => (f.id === id ? record : f));
        showToast("Student fee record updated!");
      } else {
        state.fees.unshift(record);
        showToast("Student fee payment saved!");
      }
      activeFeesClass = record.className;
      await persistMutation("fees", record.id, record, {
        summary: `${record.className} fee payment for ${record.studentName}: ${formatUGX(record.amountPaid)}`
      });
      resetFeeForm();
      renderAll();
    });

    ["feeSearch", "feeFilterTerm", "feeFilterYear"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderFeesModule);
      document.getElementById(id).addEventListener("change", renderFeesModule);
    });

    document.getElementById("btnExportFeesCsv").addEventListener("click", () => {
      const csv = toCsv(
        ["Class", "Term", "Year", "Student Name", "Sex", "Sponsorship", "Total Fees", "Amount Paid", "Balance", "Payment Month", "Payment Day", "Payment Year"],
        state.fees.map((f) => [
          f.className, f.term, f.year, f.studentName, f.sex || "", f.sponsorship,
          f.totalFees, f.amountPaid, num(f.totalFees) - num(f.amountPaid),
          f.payMonth, f.payDay, f.payYear
        ])
      );
      downloadFile("rubona-student-fees.csv", csv, "text/csv");
    });

    // ---- STUDENT REGISTRATION EVENTS ----
    document.getElementById("stuPhotoInput").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const dataUrl = await compressImageFile(file);
      document.getElementById("stuPhotoData").value = dataUrl;
      document.getElementById("stuPhotoPreview").innerHTML = `<img src="${dataUrl}" alt="Student Photo" />`;
    });

    document.getElementById("btnResetStuForm").addEventListener("click", resetStudentRegForm);

    document.getElementById("studentRegForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canWriteCollection("students")) {
        showToast("Your role is not authorized to modify student registrations.", "warn");
        return;
      }
      const id = document.getElementById("stuId").value;
      const record = {
        id: id || uid(),
        className: document.getElementById("stuClass").value,
        term: document.getElementById("stuTerm").value,
        year: Number(document.getElementById("stuYear").value),
        name: document.getElementById("stuName").value.trim(),
        sex: document.getElementById("stuSex").value,
        nin: document.getElementById("stuNin").value.trim(),
        lin: document.getElementById("stuLin").value.trim(),
        dobMonth: document.getElementById("stuDobMonth").value,
        dobDay: Number(document.getElementById("stuDobDay").value),
        dobYear: Number(document.getElementById("stuDobYear").value),
        father: document.getElementById("stuFather").value.trim(),
        mother: document.getElementById("stuMother").value.trim(),
        guardian: document.getElementById("stuGuardian").value.trim(),
        parentContact: document.getElementById("stuParentContact").value.trim(),
        sponsorship: document.getElementById("stuSponsorship").value,
        nationality: document.getElementById("stuNationality").value.trim(),
        district: document.getElementById("stuDistrict").value.trim(),
        subcounty: document.getElementById("stuSubcounty").value.trim(),
        village: document.getElementById("stuVillage").value.trim(),
        photo: document.getElementById("stuPhotoData").value
      };

      if (id) {
        state.students = state.students.map((s) => (s.id === id ? record : s));
        showToast("Student profile updated!");
      } else {
        state.students.unshift(record);
        showToast(`Registered ${record.name} in ${record.className}!`);
      }
      activeRegClass = record.className;
      await persistMutation("students", record.id, record, {
        summary: `Student ${record.name} (${record.className}, ${record.term} ${record.year})`
      });
      resetStudentRegForm();
      renderAll();
    });

    ["stuSearch", "stuFilterSponsor"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderStudentRegModule);
      document.getElementById(id).addEventListener("change", renderStudentRegModule);
    });

    document.getElementById("btnExportStuCsv").addEventListener("click", () => {
      const csv = toCsv(
        ["Class", "Term", "Year", "Student Name", "Sex", "NIN", "LIN", "DOB Month", "DOB Day", "DOB Year", "Father", "Mother", "Guardian", "Parents Contact", "Sponsorship", "Nationality", "District", "Subcounty", "Village"],
        state.students.map((s) => [
          s.className, s.term || "Term 1", s.year || CURRENT_YEAR, s.name, s.sex || "", s.nin, s.lin, s.dobMonth, s.dobDay, s.dobYear,
          s.father, s.mother, s.guardian, s.parentContact, s.sponsorship,
          s.nationality, s.district, s.subcounty, s.village
        ])
      );
      downloadFile("rubona-registered-students.csv", csv, "text/csv");
    });

    // ---- STAFF REGISTRATION EVENTS ----
    document.getElementById("staffPhotoInput").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const dataUrl = await compressImageFile(file);
      document.getElementById("staffPhotoData").value = dataUrl;
      document.getElementById("staffPhotoPreview").innerHTML = `<img src="${dataUrl}" alt="Staff Photo" />`;
    });

    document.getElementById("btnResetStaffForm").addEventListener("click", resetStaffRegForm);

    document.getElementById("staffRegForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canWriteCollection("staff")) {
        showToast("Your role is not authorized to modify staff registration.", "warn");
        return;
      }
      const id = document.getElementById("staffId").value;
      const record = {
        id: id || uid(),
        name: document.getElementById("staffName").value.trim(),
        sex: document.getElementById("staffSex").value,
        duty: document.getElementById("staffDuty").value.trim(),
        dobMonth: document.getElementById("staffDobMonth").value,
        dobDay: Number(document.getElementById("staffDobDay").value),
        dobYear: Number(document.getElementById("staffDobYear").value),
        contact1: document.getElementById("staffContact1").value.trim(),
        contact2: document.getElementById("staffContact2").value.trim(),
        email: document.getElementById("staffEmail").value.trim(),
        nationality: document.getElementById("staffNationality").value.trim(),
        district: document.getElementById("staffDistrict").value.trim(),
        subcounty: document.getElementById("staffSubcounty").value.trim(),
        village: document.getElementById("staffVillage").value.trim(),
        photo: document.getElementById("staffPhotoData").value
      };

      if (id) {
        state.staff = state.staff.map((st) => (st.id === id ? record : st));
        showToast("Staff details updated!");
      } else {
        state.staff.unshift(record);
        showToast(`Staff member ${record.name} registered!`);
      }
      await persistMutation("staff", record.id, record, {
        summary: `Staff ${record.name} (${record.duty})`
      });
      resetStaffRegForm();
      renderAll();
    });

    document.getElementById("staffSearch").addEventListener("input", renderStaffRegModule);

    document.getElementById("btnExportStaffCsv").addEventListener("click", () => {
      const csv = toCsv(
        ["Name", "Sex", "Duty", "DOB Month", "DOB Day", "DOB Year", "Contact 1", "Contact 2", "Email", "Nationality", "District", "Subcounty", "Village"],
        state.staff.map((st) => [
          st.name, st.sex || "", st.duty, st.dobMonth, st.dobDay, st.dobYear,
          st.contact1, st.contact2, st.email, st.nationality, st.district, st.subcounty, st.village
        ])
      );
      downloadFile("rubona-staff-directory.csv", csv, "text/csv");
    });

    // ---- STAFF PAYMENT EVENTS ----
    document.getElementById("payStaffSelect").addEventListener("change", (e) => {
      const st = state.staff.find((x) => x.id === e.target.value);
      if (st) {
        document.getElementById("payName").value = st.name;
        document.getElementById("paySex").value = st.sex || "Male";
        document.getElementById("payDuty").value = st.duty;
      }
    });

    document.getElementById("payMonth").addEventListener("change", (e) => {
      document.getElementById("payTerm").value = guessTermFromMonth(e.target.value);
    });

    ["payDays", "payRate", "payAdvance"].forEach((id) => {
      document.getElementById(id).addEventListener("input", updateStaffPayPreview);
    });

    document.getElementById("btnAddAllowanceRow").addEventListener("click", () => addAllowanceRow());
    document.getElementById("btnResetPayForm").addEventListener("click", resetStaffPayForm);

    document.getElementById("staffPayForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canWriteCollection("payroll")) {
        showToast("Your role is not authorized to record staff payments.", "warn");
        return;
      }
      const id = document.getElementById("payId").value;
      const days = num(document.getElementById("payDays").value);
      const dailyRate = num(document.getElementById("payRate").value);
      const advance = num(document.getElementById("payAdvance").value);
      if (days < 0 || dailyRate < 0 || advance < 0) {
        showToast("Days, rate, and advance cannot be negative.", "warn");
        return;
      }
      const monthlyPay = days * dailyRate;
      const allowances = readAllowancesFromForm();
      const totalAllowances = allowances.reduce((s, a) => s + num(a.amount), 0);
      const balance = monthlyPay + totalAllowances - advance;

      const record = {
        id: id || uid(),
        staffId: document.getElementById("payStaffSelect").value || "",
        name: document.getElementById("payName").value.trim(),
        sex: document.getElementById("paySex").value,
        duty: document.getElementById("payDuty").value.trim(),
        term: document.getElementById("payTerm").value,
        days,
        dailyRate,
        monthlyPay,
        payMonth: document.getElementById("payMonth").value,
        payDay: Number(document.getElementById("payDay").value),
        payYear: Number(document.getElementById("payYear").value),
        allowances,
        totalAllowances,
        advance,
        balance
      };

      if (id) {
        state.payroll = state.payroll.map((p) => (p.id === id ? record : p));
        showToast("Staff payment updated!");
      } else {
        state.payroll.unshift(record);
        showToast("Staff payment & allowances saved!");
      }
      await persistMutation("payroll", record.id, record, {
        summary: `Staff payment ${record.name}: Monthly ${formatUGX(record.monthlyPay)}, Net Bal ${formatUGX(record.balance)}`
      });
      resetStaffPayForm();
      renderAll();
    });

    ["paySearch", "payFilterMonth", "payFilterTerm"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderStaffPayModule);
      document.getElementById(id).addEventListener("change", renderStaffPayModule);
    });

    document.getElementById("btnExportPayCsv").addEventListener("click", () => {
      const csv = toCsv(
        ["Name", "Sex", "Duty", "Term", "Month", "Day", "Year", "Days Attended", "Pay Per Day", "Monthly Pay", "Allowances", "Total Allowances", "Salary Advance", "Balance After Advance"],
        state.payroll.map((p) => [
          p.name, p.sex || "", p.duty, p.term, p.payMonth, p.payDay, p.payYear,
          p.days, p.dailyRate, p.monthlyPay,
          (p.allowances || []).map((a) => `${a.type}:${a.amount}`).join("; "),
          p.totalAllowances, p.advance, p.balance
        ])
      );
      downloadFile("rubona-staff-payments.csv", csv, "text/csv");
    });

    // ---- EXPENSES EVENTS ----
    document.getElementById("expMonth").addEventListener("change", (e) => {
      document.getElementById("expTerm").value = guessTermFromMonth(e.target.value);
    });

    document.getElementById("btnResetExpForm").addEventListener("click", resetExpenseForm);

    document.getElementById("expenseForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canWriteCollection("expenses")) {
        showToast("Your role is not authorized to record expenses.", "warn");
        return;
      }
      const id = document.getElementById("expId").value;
      const amount = num(document.getElementById("expAmount").value);
      if (amount < 0) {
        showToast("Expense amount cannot be negative.", "warn");
        return;
      }
      const record = {
        id: id || uid(),
        name: document.getElementById("expName").value.trim(),
        amount,
        term: document.getElementById("expTerm").value,
        month: document.getElementById("expMonth").value,
        day: Number(document.getElementById("expDay").value),
        year: Number(document.getElementById("expYear").value)
      };

      if (id) {
        state.expenses = state.expenses.map((ex) => (ex.id === id ? record : ex));
        showToast("Expense updated!");
      } else {
        state.expenses.unshift(record);
        showToast("Expense recorded!");
      }
      await persistMutation("expenses", record.id, record, {
        summary: `Expense ${record.name}: ${formatUGX(record.amount)}`
      });
      resetExpenseForm();
      renderAll();
    });

    ["expSearch", "expFilterMonth", "expFilterTerm"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderExpensesModule);
      document.getElementById(id).addEventListener("change", renderExpensesModule);
    });

    document.getElementById("btnExportExpCsv").addEventListener("click", () => {
      const csv = toCsv(
        ["Name", "Term", "Month", "Day", "Year", "Amount"],
        state.expenses.map((e) => [e.name, e.term, e.month, e.day, e.year, e.amount])
      );
      downloadFile("rubona-expenses.csv", csv, "text/csv");
    });

    // ---- ADMINISTRATION EVENTS ----
    ["adminYear", "adminMonth", "adminTerm"].forEach((id) => {
      document.getElementById(id).addEventListener("change", renderAdministrationModule);
    });

    document.getElementById("btnResetInvForm").addEventListener("click", resetInvestmentForm);

    document.getElementById("investmentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canWriteCollection("investments")) {
        showToast("Your role is not authorized to record capital investments.", "warn");
        return;
      }
      const amount = num(document.getElementById("invAmount").value);
      if (amount < 0) {
        showToast("Investment amount cannot be negative.", "warn");
        return;
      }
      const record = {
        id: uid(),
        periodType: document.getElementById("invPeriodType").value,
        amount,
        term: document.getElementById("invTerm").value,
        month: document.getElementById("invMonth").value,
        year: Number(document.getElementById("invYear").value),
        note: document.getElementById("invNote").value.trim()
      };
      state.investments.unshift(record);
      await persistMutation("investments", record.id, record, {
        summary: `Investment (${record.periodType}): ${formatUGX(record.amount)}`
      });
      resetInvestmentForm();
      renderAll();
      showToast("Amount invested saved!");
    });

    // Initial form states & render
    resetFeeForm();
    resetStudentRegForm();
    resetStaffRegForm();
    resetStaffPayForm();
    resetExpenseForm();
    resetInvestmentForm();
    renderAll();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
