/* ==========================================================================
   RUBONA DESTINY HIGH SCHOOL — MUBENDE
   Offline IndexedDB Vault, WebCrypto Security & Central Sync Engine
   ========================================================================== */

(() => {
  "use strict";

  const DB_NAME = "rdhs_mubende_db";
  const DB_VERSION = 1;
  const SENSITIVE_COLLECTIONS = new Set(["fees", "payroll", "expenses", "investments"]);

  const ROLE_PERMISSIONS = {
    Headteacher: {
      views: new Set(["overview", "students", "student-reg", "staff-reg", "staff-pay", "expenses", "administration"]),
      writeCollections: new Set(["students", "fees", "staff", "payroll", "expenses", "investments", "settings"]),
      canManageUsers: true,
      canViewAudit: true,
      canResetData: true
    },
    Bursar: {
      views: new Set(["overview", "students", "student-reg", "staff-reg", "staff-pay", "expenses", "administration"]),
      writeCollections: new Set(["fees", "payroll", "expenses", "investments"]),
      canManageUsers: false,
      canViewAudit: true,
      canResetData: false
    },
    Secretary: {
      views: new Set(["overview", "students", "student-reg", "staff-reg"]),
      writeCollections: new Set(["students", "staff"]),
      canManageUsers: false,
      canViewAudit: false,
      canResetData: false
    }
  };

  let dbPromise = null;
  let aesKeyCache = null;
  let backendAvailable = null; // null = unchecked, true = central SQLite API active, false = static/offline independent mode

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        return reject(new Error("IndexedDB not supported in this browser."));
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("records")) {
          const rec = db.createObjectStore("records", { keyPath: "key" });
          rec.createIndex("collection", "collection", { unique: false });
          rec.createIndex("updatedAt", "updatedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains("syncQueue")) {
          const sq = db.createObjectStore("syncQueue", { keyPath: "txId" });
          sq.createIndex("createdAt", "createdAt", { unique: false });
        }
        if (!db.objectStoreNames.contains("users")) {
          db.createObjectStore("users", { keyPath: "username" });
        }
        if (!db.objectStoreNames.contains("auditLogs")) {
          const al = db.createObjectStore("auditLogs", { keyPath: "id" });
          al.createIndex("timestamp", "timestamp", { unique: false });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function idbReq(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function idbGet(storeName, key) {
    const db = await openDb();
    const tx = db.transaction(storeName, "readonly");
    return idbReq(tx.objectStore(storeName).get(key));
  }

  async function idbPut(storeName, value) {
    const db = await openDb();
    const tx = db.transaction(storeName, "readwrite");
    return idbReq(tx.objectStore(storeName).put(value));
  }

  async function idbDelete(storeName, key) {
    const db = await openDb();
    const tx = db.transaction(storeName, "readwrite");
    return idbReq(tx.objectStore(storeName).delete(key));
  }

  async function idbGetAll(storeName) {
    const db = await openDb();
    const tx = db.transaction(storeName, "readonly");
    return idbReq(tx.objectStore(storeName).getAll());
  }

  async function idbClear(storeName) {
    const db = await openDb();
    const tx = db.transaction(storeName, "readwrite");
    return idbReq(tx.objectStore(storeName).clear());
  }

  // ========================================================================
  // CRYPTOGRAPHIC PASSWORD HASHING & AT-REST ENCRYPTION (NO PLAINTEXT)
  // ========================================================================

  function bytesToHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function randomHex(len = 16) {
    const buf = new Uint8Array(len);
    if (window.crypto && crypto.getRandomValues) {
      crypto.getRandomValues(buf);
    } else {
      for (let i = 0; i < len; i++) buf[i] = Math.floor(Math.random() * 256);
    }
    return bytesToHex(buf);
  }

  // Pure JS SHA-256 fallback for non-secure file:// contexts where crypto.subtle is unavailable
  function sha256Fallback(str) {
    const utf8 = unescape(encodeURIComponent(str));
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const bytes = [];
    for (let i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i));
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while ((bytes.length % 64) !== 56) bytes.push(0);
    for (let i = 7; i >= 0; i--) bytes.push((bitLen / Math.pow(2, i * 8)) & 0xff);
    const rotr = (n, x) => (x >>> n) | (x << (32 - n));
    for (let i = 0; i < bytes.length; i += 64) {
      const w = new Array(64);
      for (let t = 0; t < 16; t++) {
        w[t] = (bytes[i + t * 4] << 24) | (bytes[i + t * 4 + 1] << 16) | (bytes[i + t * 4 + 2] << 8) | bytes[i + t * 4 + 3];
      }
      for (let t = 16; t < 64; t++) {
        const s0 = rotr(7, w[t - 15]) ^ rotr(18, w[t - 15]) ^ (w[t - 15] >>> 3);
        const s1 = rotr(17, w[t - 2]) ^ rotr(19, w[t - 2]) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let t = 0; t < 64; t++) {
        const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + K[t] + w[t]) | 0;
        const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
  }

  async function hashPassword(password, saltHex) {
    const salt = saltHex || randomHex(16);
    if (window.crypto && crypto.subtle) {
      try {
        const enc = new TextEncoder();
        const keyMat = await crypto.subtle.importKey("raw", enc.encode(String(password)), "PBKDF2", false, ["deriveBits"]);
        const bits = await crypto.subtle.deriveBits(
          { name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" },
          keyMat,
          256
        );
        return { salt, hash: "pbkdf2:" + bytesToHex(new Uint8Array(bits)) };
      } catch {
        // Fall through to SHA-256
      }
    }
    let digest = sha256Fallback(`${salt}:${password}`);
    for (let i = 0; i < 500; i++) digest = sha256Fallback(`${salt}:${digest}`);
    return { salt, hash: "sha256:" + digest };
  }

  async function verifyPassword(password, salt, expectedHash) {
    const res = await hashPassword(password, salt);
    return res.hash === expectedHash;
  }

  async function getAesKey() {
    if (aesKeyCache) return aesKeyCache;
    if (!window.crypto || !crypto.subtle) return null;
    try {
      const existing = await idbGet("meta", "vaultAesKey");
      if (existing && existing.value) {
        aesKeyCache = existing.value;
        return aesKeyCache;
      }
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      await idbPut("meta", { key: "vaultAesKey", value: key });
      aesKeyCache = key;
      return key;
    } catch {
      return null;
    }
  }

  async function protectPayload(collection, data) {
    if (!SENSITIVE_COLLECTIONS.has(collection)) return { encrypted: false, payload: data };
    const key = await getAesKey();
    if (!key) return { encrypted: false, payload: data };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(data));
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
    return {
      encrypted: true,
      iv: bytesToHex(iv),
      cipher: btoa(String.fromCharCode(...new Uint8Array(cipherBuf)))
    };
  }

  async function unprotectPayload(stored) {
    if (!stored || !stored.encrypted) return stored ? stored.payload : null;
    const key = await getAesKey();
    if (!key) throw new Error("Missing local decryption key.");
    const iv = new Uint8Array(stored.iv.match(/.{2}/g).map((h) => parseInt(h, 16)));
    const bin = atob(stored.cipher);
    const cipherBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) cipherBytes[i] = bin.charCodeAt(i);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipherBytes);
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }

  // ========================================================================
  // SERVER API & OFFLINE SYNC ENGINE
  // ========================================================================

  function isNativeAndroidApp() {
    return Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform());
  }

  function hasHttpBackend() {
    if (isNativeAndroidApp()) return false;
    return location.protocol === "http:" || location.protocol === "https:";
  }

  function isLocalLoopback() {
    return location.hostname === "127.0.0.1" || location.hostname === "localhost";
  }

  async function detectBackend(force = false) {
    if (!hasHttpBackend()) {
      backendAvailable = false;
      return false;
    }
    if (!navigator.onLine && !isLocalLoopback()) {
      backendAvailable = false;
      return false;
    }
    if (backendAvailable !== null && !force) return backendAvailable;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const resp = await fetch("./api/health", { cache: "no-store", signal: ctrl.signal });
      const data = await resp.json().catch(() => ({}));
      backendAvailable = Boolean(resp.ok && data && data.ok === true);
    } catch {
      backendAvailable = false;
    } finally {
      clearTimeout(timer);
    }
    return backendAvailable;
  }

  function isStandaloneOfflineHost() {
    return backendAvailable === false;
  }

  function canReachServer() {
    return hasHttpBackend() && backendAvailable !== false && (navigator.onLine || isLocalLoopback());
  }

  async function apiFetch(path, options = {}) {
    if (!hasHttpBackend()) throw new Error("OFFLINE_FILE_MODE");
    const relPath = path.startsWith("/") ? `.${path}` : path;
    const token = sessionStorage.getItem("rdhs_session_token") || "";
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const resp = await fetch(relPath, { ...options, headers, signal: ctrl.signal });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const err = new Error(data.error || `HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function upsertLocalRecord(collection, id, data, opts = {}) {
    const now = new Date().toISOString();
    const existing = await idbGet("records", `${collection}:${id}`).catch(() => null);
    const baseVersion = existing ? existing.version || 1 : 0;
    const wrapped = await protectPayload(collection, data);

    const recordRow = {
      key: `${collection}:${id}`,
      id,
      collection,
      wrapped,
      version: opts.version || (existing ? existing.version + 1 : 1),
      deleted: Boolean(opts.deleted),
      updatedAt: opts.updatedAt || now
    };
    await idbPut("records", recordRow);

    if (!opts.skipQueue) {
      const txId = `tx-${Date.now().toString(36)}-${randomHex(6)}`;
      await idbPut("syncQueue", {
        txId,
        collection,
        recordId: id,
        action: opts.deleted ? "delete" : "upsert",
        data,
        baseVersion,
        clientUpdatedAt: now,
        summary: opts.summary || `${opts.deleted ? "Delete" : "Save"} ${collection} (${id})`,
        createdAt: now
      });
    }
  }

  async function loadAllCollections() {
    const rows = await idbGetAll("records").catch(() => []);
    const out = { students: [], fees: [], staff: [], payroll: [], expenses: [], investments: [], customLogo: "" };
    for (const r of rows) {
      if (r.deleted) continue;
      let data;
      try {
        data = await unprotectPayload(r.wrapped);
      } catch {
        continue;
      }
      if (r.collection === "settings" && r.id === "customLogo") {
        out.customLogo = data?.logo || "";
      } else if (Array.isArray(out[r.collection])) {
        out[r.collection].push(data);
      }
    }
    return out;
  }

  async function addLocalAuditLog(actor, action, collection, recordId, summary) {
    const entry = {
      id: `aud-${Date.now().toString(36)}-${randomHex(4)}`,
      timestamp: new Date().toISOString(),
      actor_username: actor?.username || "system",
      actor_name: actor?.fullName || "System",
      actor_duty: actor?.duty || "System",
      action,
      collection,
      recordId: recordId || "-",
      summary
    };
    await idbPut("auditLogs", entry).catch(() => {});
    return entry;
  }

  async function getAuditLogs(userDuty) {
    if (userDuty === "Secretary") return [];
    if (canReachServer() && sessionStorage.getItem("rdhs_session_token")) {
      try {
        const res = await apiFetch("/api/audit");
        if (Array.isArray(res.logs)) {
          for (const l of res.logs.slice(0, 100)) {
            await idbPut("auditLogs", l).catch(() => {});
          }
          return res.logs;
        }
      } catch {
        // Fallback to local audit logs when offline
      }
    }
    const local = await idbGetAll("auditLogs").catch(() => []);
    return local.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp))).slice(0, 200);
  }

  async function getPendingSyncCount() {
    const queue = await idbGetAll("syncQueue").catch(() => []);
    return queue.length;
  }

  async function syncNow() {
    const queue = await idbGetAll("syncQueue").catch(() => []);
    const hasApi = await detectBackend(true);
    if (!hasApi) {
      return {
        ok: false,
        offline: true,
        standalone: true,
        pending: queue.length,
        error: "Independent Offline Mode — all records are saved locally on this device."
      };
    }
    if (!canReachServer()) {
      return { ok: false, offline: true, pending: queue.length, error: "Offline mode — saved safely in IndexedDB." };
    }
    const token = sessionStorage.getItem("rdhs_session_token");
    if (!token) {
      return { ok: false, offline: false, pending: queue.length, error: "Sign in to sync with central database." };
    }

    let conflicts = [];
    if (queue.length > 0) {
      queue.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const pushRes = await apiFetch("/api/sync/push", {
        method: "POST",
        body: JSON.stringify({ operations: queue })
      });
      conflicts = pushRes.conflicts || [];
      for (const r of pushRes.results || []) {
        if (r.status === "applied" || r.status === "duplicate_ignored" || r.status === "rejected" || r.status === "forbidden") {
          await idbDelete("syncQueue", r.txId).catch(() => {});
        }
      }
    }

    const lastMeta = await idbGet("meta", "lastSyncAt").catch(() => null);
    const since = lastMeta?.value || "";
    const pullRes = await apiFetch(`/api/sync${since ? `?since=${encodeURIComponent(since)}` : ""}`);
    for (const srv of pullRes.records || []) {
      await upsertLocalRecord(srv.collection, srv.id, srv.data, {
        skipQueue: true,
        version: srv.version,
        deleted: srv.deleted,
        updatedAt: srv.updatedAt
      });
    }
    if (pullRes.serverTime) {
      await idbPut("meta", { key: "lastSyncAt", value: pullRes.serverTime });
    }

    const remaining = await getPendingSyncCount();
    return {
      ok: true,
      pending: remaining,
      conflicts,
      pulled: (pullRes.records || []).length,
      serverTime: pullRes.serverTime
    };
  }

  window.RDHS_DB = {
    ROLE_PERMISSIONS,
    openDb,
    idbGet,
    idbPut,
    idbDelete,
    idbGetAll,
    idbClear,
    hashPassword,
    verifyPassword,
    hasHttpBackend,
    isLocalLoopback,
    detectBackend,
    isStandaloneOfflineHost,
    canReachServer,
    apiFetch,
    upsertLocalRecord,
    loadAllCollections,
    addLocalAuditLog,
    getAuditLogs,
    getPendingSyncCount,
    syncNow
  };
})();
