# Rubona Destiny High School Mubende — Installation & Offline Sync Guide

## 1. System Architecture
- **Frontend UI (Preserved)**: `index.html`, `styles.css`, `app.js`
- **Offline Storage, Security & Sync**: `db-sync.js` (IndexedDB `rdhs_mubende_db`, PBKDF2 password hashing, AES-GCM local encryption for financial collections, Role-Based Access Control, and offline Sync Queue)
- **PWA Offline Cache**: `manifest.webmanifest`, `sw.js`, `logo.jpg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`, `favicon.ico`
- **Central Backend & Database**: `server.js` (zero-dependency Node.js v24 server + SQLite database `rdhs-central.sqlite` with `scrypt` password hashing, HMAC-SHA256 tokens, atomic sync transactions, idempotency deduplication, conflict detection, and audit logging)

---

## 2. Windows Desktop Installation (Works Immediately, Zero Extra Downloads)
1. Double-click **`Create_Desktop_Shortcut.vbs`** (already placed on your Desktop as **Rubona Destiny High School**).
2. Double-clicking **Rubona Destiny High School** on your Desktop runs `Launch_RDHS_Desktop.vbs`, which:
   - Starts the local SQLite central server (`server.js`) silently in the background.
   - Opens the application in a **standalone Windows desktop app window** with the school badge icon and no browser tabs/address bar.
3. **Optional `.exe` Installer Packaging** (if you want to distribute a single `.exe` to other Windows PCs):
   ```cmd
   npm.cmd install
   npm.cmd run build:win
   ```
   *(Requires internet once to download Electron.)*

---

## 3. Android Phone Installation
### Option A — Instant Android App via Chrome (WebAPK with School Badge Icon)
1. Ensure your PC and Android phone are on the same Wi-Fi/hotspot and `node server.js` is running on the PC (or hosted over HTTPS on your school server).
2. Open Chrome on your Android phone and go to `http://<PC-LOCAL-IP>:8090/index.html` (or your HTTPS domain).
3. Tap the Chrome menu (**⋮**) → **Add to Home screen** / **Install app**.
4. The app installs onto your Android Home Screen with the **Rubona Destiny High School** badge icon and continues working **100% offline** via IndexedDB + Service Worker, automatically syncing whenever the phone reconnects.

### Option B — Native Android APK via Capacitor
*(Requires Android Studio / Java JDK installed on your computer)*
```cmd
npm.cmd install
npx.cmd cap add android
npx.cmd cap sync android
npx.cmd cap open android
```
Then in Android Studio, choose **Build → Build Bundle(s) / APK(s) → Build APK(s)** to generate your `.apk` file.

---

## 4. Security & Roles
- **Headteacher (Headmaster)**: Full access to all modules, Administration Profit/Loss, Security Audit Trail, User Management, and Reset Data.
- **Bursar**: Full access to Students (Fees), Staff Payment, Expenses, Administration, and Security Audit Trail (read-only). Cannot manage Headteacher user accounts or wipe all school data.
- **Secretary**: Access to Student Registration, Staff Registration, and viewing Student Fee statuses/receipts. Restricted from Administration Profit/Loss, Staff Payroll, Expenses, Audit Trail, and Reset Data.
- **Passwords**: Never stored in plain text — hashed with `scrypt` on the SQLite server and `PBKDF2` (100,000 iterations) in IndexedDB for offline login.
