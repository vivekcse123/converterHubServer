"use strict";

/**
 * Backfills images already on disk into durable storage.
 *
 * Uploads used to be written only to `portfolio-media/` on an ephemeral
 * filesystem. Six of those files were committed into the repo so the deployed
 * host would keep serving them; the rest exist only on whichever machine
 * received the upload and are one deploy away from being lost. This copies
 * every file it finds into the PortfolioMedia collection, after which the disk
 * copy is purely a cache and the committed ones can eventually be dropped.
 *
 * Idempotent: a file already stored for that (userId, filename) is skipped, so
 * running it twice changes nothing. It only ever inserts — it never deletes a
 * disk file and never modifies a portfolio document.
 *
 *   node scripts/migrate-portfolio-media-to-db.js            # dry run
 *   node scripts/migrate-portfolio-media-to-db.js --apply
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const DB = arg("db", process.env.MONGO_URI || process.env.MONGODB_URI);
const MEDIA_DIR = path.join(__dirname, "..", "portfolio-media");

/** Mongo refuses documents over 16MB; match the controller's ceiling. */
const MAX_BYTES = 8 * 1024 * 1024;

(async () => {
  if (!fs.existsSync(MEDIA_DIR)) {
    console.log("No portfolio-media directory — nothing to migrate.");
    return;
  }

  await mongoose.connect(DB);
  const PortfolioMedia = require("../src/models/PortfolioMedia");

  // One query up front rather than a lookup per file.
  const users = await mongoose.connection.db.collection("users")
    .find({}, { projection: { _id: 1 } }).toArray();
  const knownUsers = new Set(users.map((u) => String(u._id)));

  const rows = [];
  for (const userId of fs.readdirSync(MEDIA_DIR)) {
    const userDir = path.join(MEDIA_DIR, userId);
    if (!fs.statSync(userDir).isDirectory()) continue;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      rows.push({ userId, filename: "-", action: "skip: directory is not a user id" });
      continue;
    }
    for (const filename of fs.readdirSync(userDir)) {
      if (!filename.endsWith(".webp")) continue;
      const full = path.join(userDir, filename);
      const size = fs.statSync(full).size;

      const already = await PortfolioMedia.exists({ userId, filename });
      if (already) { rows.push({ userId, filename, size, action: "skip: already stored" }); continue; }
      if (size > MAX_BYTES) { rows.push({ userId, filename, size, action: "SKIP: over 8MB" }); continue; }

      // Only migrate media belonging to an account that still exists in the
      // TARGET database. A developer machine accumulates files from deleted
      // test accounts, and carrying those into production would be importing
      // other environments' rubbish into customer data.
      if (!knownUsers.has(userId)) {
        rows.push({ userId, filename, size, action: "skip: orphan (no such user)" });
        continue;
      }

      if (APPLY) {
        await PortfolioMedia.create({
          userId, filename, contentType: "image/webp", size,
          data: fs.readFileSync(full), kind: "cover",
        });
      }
      rows.push({ userId, filename, size, action: APPLY ? "migrated" : "would migrate" });
    }
  }

  const line = "=".repeat(78);
  console.log(line);
  console.log(`PORTFOLIO MEDIA MIGRATION  ${APPLY ? "(APPLY)" : "(DRY RUN)"}`);
  console.log(`db=${String(DB).replace(/\/\/[^@]+@/, "//***@")}`);
  console.log(line);
  for (const r of rows) {
    console.log(`  ${r.action.padEnd(22)} ${r.userId}/${r.filename}${r.size ? `  ${r.size}B` : ""}`);
  }
  const migrated = rows.filter((r) => r.action.startsWith("migrated") || r.action.startsWith("would")).length;
  const orphans = rows.filter((r) => r.action.startsWith("skip: orphan")).length;
  const skipped = rows.length - migrated;
  console.log(line);
  console.log(`${migrated} ${APPLY ? "migrated" : "to migrate"}, ${skipped} skipped (${orphans} orphaned), ${rows.length} files seen`);
  if (!APPLY) console.log("Dry run — nothing written. Re-run with --apply.");
  console.log(line);

  await mongoose.disconnect();
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
