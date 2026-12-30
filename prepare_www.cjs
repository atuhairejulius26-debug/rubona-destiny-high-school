"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = __dirname;
const www = path.join(root, "www");
fs.mkdirSync(www, { recursive: true });

const files = [
  "index.html",
  "styles.css",
  "db-sync.js",
  "app.js",
  "manifest.webmanifest",
  "logo.jpg",
  "icon-192.png",
  "icon-512.png",
  "apple-touch-icon.png",
  "favicon.ico"
];

for (const f of files) {
  const src = path.join(root, f);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(www, f));
  }
}

console.log("Prepared www/ with", files.length, "offline app assets.");
