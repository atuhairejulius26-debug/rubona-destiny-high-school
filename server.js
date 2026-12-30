/* ==========================================================================
   RUBONA DESTINY HIGH SCHOOL — MUBENDE
   Central Offline-Sync & Security Server (Zero-Dependency Node.js + SQLite)
   ========================================================================== */

"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 8090);
const ROOT_DIR = __dirname;
const DATA_DIR = process.env.RDHS_DATA_DIR || ROOT_DIR;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, "rdhs-central.sqlite");
const SECRET_PATH = path.join(DATA_DIR, ".rdhs-server-secret");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml"
};

const VALID_ROLES = new Set(["Headteacher", "Bursar", "Secretary"]);
const VALID_COLLECTIONS = new Set(["students", "fees", "staff", "payroll", "expenses", "investments", "settings"]);

const ROLE_WRITE_ACCESS = {
  Headteacher: new Set(["students", "fees", "staff", "payroll", "expenses", "investments", "settings"]),
  Bursar: new Set(["fees", "payroll", "expenses", "investments"]),
  Secretary: new Set(["students", "staff"])
};

const ROLE_READ_ACCESS = {
  Headteacher: new Set(["students", "fees", "staff", "payroll", "expenses", "investments", "settings"]),
  Bursar: new Set(["students", "fees", "staff", "payroll", "expenses", "investments", "settings"]),
  Secretary: new Set(["students", "fees", "staff", "settings"])
};

// Persistent HMAC secret for signing session tokens
function getServerSecret() {
  if (fs.existsSync(SECRET_PATH)) {
    return fs.readFileSync(SECRET_PATH, "utf8").trim();
  }
  const secret = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(SECRET_PATH, secret, { mode: 0o600 });
  return secret;
}

const SERVER_SECRET = getServerSecret();

// Initialize SQLite database
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    duty TEXT NOT NULL,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS records (
    id TEXT NOT NULL,
    collection TEXT NOT NULL,
    data_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (collection, id)
  );

  CREATE TABLE IF NOT EXISTS processed_txs (
    tx_id TEXT PRIMARY KEY,
    collection TEXT NOT NULL,
    record_id TEXT NOT NULL,
    processed_at TEXT NOT NULL,
    actor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    actor_username TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    actor_duty TEXT NOT NULL,
    action TEXT NOT NULL,
    collection TEXT NOT NULL,
    record_id TEXT NOT NULL,
    summary TEXT NOT NULL
  );
`);

function hashPasswordScrypt(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPasswordScrypt(password, saltHex, expectedHashHex) {
  const actual = crypto.scryptSync(String(password), saltHex, 64);
  const expected = Buffer.from(expectedHashHex, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function signToken(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SERVER_SECRET).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac("sha256", SERVER_SECRET).update(`${header}.${body}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function addAuditLog(actor, action, collection, recordId, summary) {
  const id = crypto.randomUUID();
  const ts = new Date().toISOString();
  db.prepare(`
    INSERT INTO audit_logs (id, timestamp, actor_username, actor_name, actor_duty, action, collection, record_id, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    ts,
    actor.username || "system",
    actor.fullName || "System",
    actor.duty || "System",
    action,
    collection,
    recordId || "-",
    summary
  );
}

function validateRecord(collection, data) {
  if (!data || typeof data !== "object") return "Invalid record payload.";
  if (collection === "fees") {
    if (!String(data.studentName || "").trim()) return "Student name is required.";
    if (Number(data.totalFees) < 0 || Number(data.amountPaid) < 0) return "Fee amounts cannot be negative.";
  } else if (collection === "students") {
    if (!String(data.name || "").trim()) return "Student name is required.";
    if (!String(data.className || "").trim()) return "Student class is required.";
  } else if (collection === "staff") {
    if (!String(data.name || "").trim()) return "Staff name is required.";
    if (!String(data.duty || "").trim()) return "Staff duty is required.";
  } else if (collection === "payroll") {
    if (!String(data.name || "").trim()) return "Staff name is required.";
    if (Number(data.days) < 0 || Number(data.dailyRate) < 0 || Number(data.advance) < 0) {
      return "Payroll numbers cannot be negative.";
    }
  } else if (collection === "expenses") {
    if (!String(data.name || "").trim()) return "Expense name is required.";
    if (Number(data.amount) < 0) return "Expense amount cannot be negative.";
  } else if (collection === "investments") {
    if (Number(data.amount) < 0) return "Investment amount cannot be negative.";
  }
  return null;
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function getAuthUser(req) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return null;
  const payload = verifyToken(auth.slice(7).trim());
  if (!payload) return null;
  const user = db.prepare("SELECT id, username, duty, full_name FROM users WHERE id = ?").get(payload.sub);
  if (!user) return null;
  return { id: user.id, username: user.username, duty: user.duty, fullName: user.full_name };
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  if (req.method === "GET" && pathname === "/api/health") {
    const userCount = db.prepare("SELECT COUNT(*) AS cnt FROM users").get().cnt;
    return sendJson(res, 200, { ok: true, serverTime: new Date().toISOString(), userCount });
  }

  if (req.method === "POST" && pathname === "/api/auth/register") {
    const body = await readJsonBody(req);
    const duty = String(body.duty || "").trim();
    const fullName = String(body.fullName || "").trim();
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    const confirmPassword = String(body.confirmPassword || "");

    if (!VALID_ROLES.has(duty)) return sendJson(res, 400, { error: "Duty must be Headteacher, Bursar, or Secretary." });
    if (!fullName || fullName.length < 2) return sendJson(res, 400, { error: "Full name is required." });
    if (!username || username.length < 3 || /\s/.test(username)) {
      return sendJson(res, 400, { error: "Username must be at least 3 characters with no spaces." });
    }
    if (password.length < 4) return sendJson(res, 400, { error: "Password must be at least 4 characters." });
    if (password !== confirmPassword) return sendJson(res, 400, { error: "Password and Confirm Password do not match." });

    const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username);
    if (existing) return sendJson(res, 409, { error: `Username "${username}" is already registered.` });

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const { salt, hash } = hashPasswordScrypt(password);

    db.prepare(`
      INSERT INTO users (id, username, duty, full_name, password_hash, password_salt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, username, duty, fullName, hash, salt, now, now);

    const user = { id, username, duty, fullName };
    addAuditLog(user, "REGISTER_ACCOUNT", "users", id, `Registered ${duty} account @${username}`);

    const token = signToken({ sub: id, username, duty, fullName, exp: Date.now() + 12 * 60 * 60 * 1000 });
    return sendJson(res, 201, { token, user });
  }

  if (req.method === "POST" && pathname === "/api/auth/login") {
    const body = await readJsonBody(req);
    const duty = String(body.duty || "").trim();
    const username = String(body.username || "").trim().toLowerCase();
    const fullName = String(body.fullName || "").trim();
    const password = String(body.password || "");
    const confirmPassword = String(body.confirmPassword || "");

    if (password !== confirmPassword) {
      return sendJson(res, 400, { error: "Password and Confirm Password do not match." });
    }

    const row = db.prepare("SELECT * FROM users WHERE username = ? AND duty = ?").get(username, duty);
    if (!row) {
      return sendJson(res, 401, { error: `No ${duty} account found with username "${username}".` });
    }
    if (row.full_name.trim().toLowerCase() !== fullName.toLowerCase()) {
      return sendJson(res, 401, { error: "Full Name does not match this account." });
    }
    if (!verifyPasswordScrypt(password, row.password_salt, row.password_hash)) {
      return sendJson(res, 401, { error: "Incorrect password." });
    }

    const user = { id: row.id, username: row.username, duty: row.duty, fullName: row.full_name };
    addAuditLog(user, "LOGIN", "users", row.id, `Signed in as ${row.duty}`);

    const token = signToken({ sub: row.id, username: row.username, duty: row.duty, fullName: row.full_name, exp: Date.now() + 12 * 60 * 60 * 1000 });
    return sendJson(res, 200, { token, user });
  }

  if (req.method === "POST" && pathname === "/api/auth/unlock") {
    const body = await readJsonBody(req);
    const duty = String(body.duty || "").trim();
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");

    const row = db.prepare("SELECT * FROM users WHERE username = ? AND duty = ?").get(username, duty);
    if (!row) {
      return sendJson(res, 401, { error: "Saved user account not found on server. Please sign in again." });
    }
    if (!verifyPasswordScrypt(password, row.password_salt, row.password_hash)) {
      return sendJson(res, 401, { error: "Incorrect password." });
    }

    const user = { id: row.id, username: row.username, duty: row.duty, fullName: row.full_name };
    addAuditLog(user, "UNLOCK", "users", row.id, `Unlocked session as ${row.duty}`);

    const token = signToken({ sub: row.id, username: row.username, duty: row.duty, fullName: row.full_name, exp: Date.now() + 12 * 60 * 60 * 1000 });
    return sendJson(res, 200, { token, user });
  }

  // Protected routes below require a valid Bearer token
  const authUser = getAuthUser(req);
  if (!authUser) {
    return sendJson(res, 401, { error: "Unauthorized. Please sign in with a valid password." });
  }

  if (req.method === "GET" && pathname === "/api/users") {
    if (authUser.duty !== "Headteacher") {
      return sendJson(res, 403, { error: "Only the Headteacher can view or manage user accounts." });
    }
    const users = db.prepare("SELECT id, username, duty, full_name AS fullName, created_at AS createdAt FROM users ORDER BY created_at ASC").all();
    return sendJson(res, 200, { users });
  }

  if (req.method === "POST" && pathname === "/api/users/password") {
    const body = await readJsonBody(req);
    const targetId = String(body.userId || authUser.id);
    const newPassword = String(body.password || "");
    const confirmPassword = String(body.confirmPassword || "");

    if (authUser.duty !== "Headteacher" && targetId !== authUser.id) {
      return sendJson(res, 403, { error: "You can only change your own password." });
    }
    if (newPassword.length < 4 || newPassword !== confirmPassword) {
      return sendJson(res, 400, { error: "Passwords must match and be at least 4 characters." });
    }

    const target = db.prepare("SELECT id, username, duty FROM users WHERE id = ?").get(targetId);
    if (!target) return sendJson(res, 404, { error: "User not found." });

    const { salt, hash } = hashPasswordScrypt(newPassword);
    db.prepare("UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?")
      .run(hash, salt, new Date().toISOString(), targetId);

    addAuditLog(authUser, "CHANGE_PASSWORD", "users", targetId, `Updated password for @${target.username}`);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "DELETE" && pathname.startsWith("/api/users/")) {
    if (authUser.duty !== "Headteacher") {
      return sendJson(res, 403, { error: "Only the Headteacher can delete user accounts." });
    }
    const targetId = pathname.slice("/api/users/".length);
    if (targetId === authUser.id) {
      return sendJson(res, 400, { error: "You cannot delete the currently signed-in account." });
    }
    const target = db.prepare("SELECT username FROM users WHERE id = ?").get(targetId);
    if (!target) return sendJson(res, 404, { error: "User not found." });
    db.prepare("DELETE FROM users WHERE id = ?").run(targetId);
    addAuditLog(authUser, "DELETE_USER", "users", targetId, `Deleted account @${target.username}`);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "GET" && pathname === "/api/sync") {
    const since = urlObj.searchParams.get("since") || "";
    const allowedCols = ROLE_READ_ACCESS[authUser.duty] || new Set();
    const rows = since
      ? db.prepare("SELECT * FROM records WHERE updated_at > ? ORDER BY updated_at ASC").all(since)
      : db.prepare("SELECT * FROM records ORDER BY updated_at ASC").all();

    const filtered = rows
      .filter((r) => allowedCols.has(r.collection))
      .map((r) => ({
        id: r.id,
        collection: r.collection,
        data: JSON.parse(r.data_json),
        version: r.version,
        deleted: Boolean(r.deleted),
        updatedAt: r.updated_at,
        updatedBy: r.updated_by
      }));

    return sendJson(res, 200, {
      serverTime: new Date().toISOString(),
      records: filtered
    });
  }

  if (req.method === "POST" && pathname === "/api/sync/push") {
    const body = await readJsonBody(req);
    const ops = Array.isArray(body.operations) ? body.operations : [];
    const allowedWrite = ROLE_WRITE_ACCESS[authUser.duty] || new Set();
    const results = [];
    const conflicts = [];

    const txStmt = db.prepare("SELECT tx_id FROM processed_txs WHERE tx_id = ?");
    const insertTxStmt = db.prepare("INSERT INTO processed_txs (tx_id, collection, record_id, processed_at, actor) VALUES (?, ?, ?, ?, ?)");
    const getRecStmt = db.prepare("SELECT * FROM records WHERE collection = ? AND id = ?");
    const upsertRecStmt = db.prepare(`
      INSERT INTO records (id, collection, data_json, version, deleted, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(collection, id) DO UPDATE SET
        data_json = excluded.data_json,
        version = excluded.version,
        deleted = excluded.deleted,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
    `);

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const op of ops) {
        const txId = String(op.txId || "");
        const collection = String(op.collection || "");
        const recordId = String(op.recordId || "");
        const action = String(op.action || "upsert");
        const baseVersion = Number(op.baseVersion || 0);
        const now = new Date().toISOString();

        if (!txId || !VALID_COLLECTIONS.has(collection) || !recordId) {
          results.push({ txId, status: "rejected", reason: "Malformed sync operation." });
          continue;
        }
        if (!allowedWrite.has(collection)) {
          results.push({ txId, status: "forbidden", reason: `${authUser.duty} is not authorized to modify ${collection}.` });
          continue;
        }
        if (txStmt.get(txId)) {
          // Idempotent replay protection: prevents duplicate transactions
          results.push({ txId, status: "duplicate_ignored", recordId, collection });
          continue;
        }

        const existing = getRecStmt.get(collection, recordId);
        if (action === "upsert") {
          const valErr = validateRecord(collection, op.data);
          if (valErr) {
            results.push({ txId, status: "rejected", reason: valErr });
            continue;
          }
          if (existing && baseVersion && existing.version > baseVersion && existing.updated_at > (op.clientUpdatedAt || "")) {
            conflicts.push({
              txId,
              collection,
              recordId,
              serverVersion: existing.version,
              serverData: JSON.parse(existing.data_json),
              reason: "Newer version already saved on server."
            });
            results.push({ txId, status: "conflict", recordId, collection, serverVersion: existing.version });
            continue;
          }
          const nextVersion = existing ? existing.version + 1 : 1;
          upsertRecStmt.run(recordId, collection, JSON.stringify(op.data), nextVersion, 0, now, authUser.username);
          insertTxStmt.run(txId, collection, recordId, now, authUser.username);
          addAuditLog(authUser, existing ? "UPDATE" : "CREATE", collection, recordId, op.summary || `${collection} record ${recordId}`);
          results.push({ txId, status: "applied", recordId, collection, version: nextVersion, updatedAt: now });
        } else if (action === "delete") {
          if (authUser.duty === "Secretary" && collection !== "students" && collection !== "staff") {
            results.push({ txId, status: "forbidden", reason: "Secretary cannot delete financial records." });
            continue;
          }
          const nextVersion = existing ? existing.version + 1 : 1;
          const prevJson = existing ? existing.data_json : JSON.stringify(op.data || {});
          upsertRecStmt.run(recordId, collection, prevJson, nextVersion, 1, now, authUser.username);
          insertTxStmt.run(txId, collection, recordId, now, authUser.username);
          addAuditLog(authUser, "DELETE", collection, recordId, op.summary || `Soft-deleted ${collection} record ${recordId}`);
          results.push({ txId, status: "applied", recordId, collection, version: nextVersion, updatedAt: now });
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return sendJson(res, 200, { ok: true, serverTime: new Date().toISOString(), results, conflicts });
  }

  if (req.method === "GET" && pathname === "/api/audit") {
    if (authUser.duty === "Secretary") {
      return sendJson(res, 403, { error: "Financial and system audit logs are restricted to Headteacher and Bursar." });
    }
    const logs = db.prepare("SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT 200").all();
    return sendJson(res, 200, { logs });
  }

  return sendJson(res, 404, { error: "API route not found." });
}

function serveStatic(req, res, pathname) {
  let rel = pathname.replace(/^\/+/, "");
  if (!rel) rel = "index.html";
  const target = path.resolve(ROOT_DIR, rel);

  // Prevent directory traversal & block access to sensitive server files
  const baseName = path.basename(target);
  if (
    !target.startsWith(ROOT_DIR) ||
    baseName.endsWith(".sqlite") ||
    baseName.endsWith(".sqlite-wal") ||
    baseName.endsWith(".sqlite-shm") ||
    baseName === "server.js" ||
    baseName === ".rdhs-server-secret"
  ) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    return res.end("Forbidden");
  }

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not Found");
  }

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-cache" : "public, max-age=86400"
  });
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (urlObj.pathname.startsWith("/api/")) {
      await handleApi(req, res, urlObj);
    } else {
      serveStatic(req, res, urlObj.pathname);
    }
  } catch (err) {
    console.error("Server error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || "Internal server error" });
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`RDHS Mubende Offline-Sync Server running on http://localhost:${PORT}`);
});
