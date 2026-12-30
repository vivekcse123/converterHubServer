# Portfolio media — production rollout

## What changed and why

Portfolio image uploads were written only to `portfolio-media/` on the
application host's local filesystem. On Render that disk is **ephemeral**: it is
rebuilt on every deploy and does not survive a restart. An image uploaded
through the live site therefore worked until the next deploy and then 404'd on
the published page, while the builder — holding the URL in its own state — kept
appearing to show it.

Proven by request against the deployed API:

| image | result |
| --- | --- |
| committed into the repo | `200`, 21870 B, `image/webp` |
| uploaded at runtime | `404` |

Six images had already been committed into the repository by hand as a
workaround, which is the clearest symptom of the underlying problem.

The bytes now live in MongoDB (`portfoliomedias`), which survives deploys. The
local disk is kept purely as a cache in front of it.

## The one thing that is easy to get wrong

**Run the migration from a machine that actually holds the image files.**

`migrate-portfolio-media-to-db.js` reads from the local `portfolio-media/`
directory and writes to whatever `MONGODB_URI` points at. Inside a fresh Render
container that directory contains only the files committed to git — the rest
were lost with the previous container. Running it there would silently migrate
6 files and miss the others.

Run it **locally**, where the files are, pointed at the production database.

## Rollout

1. **Back up** the `portfolios` and `portfoliomedias` collections.

2. **Dry run the migration locally, against production.** Read-only; it prints
   exactly what it would do.
   ```
   cd backend/converterHubServer
   node scripts/migrate-portfolio-media-to-db.js
   ```
   Expected on the current machine: **8 to migrate, 30 skipped (30 orphaned)**.
   The orphans are files from deleted test accounts; the script skips any file
   whose `userId` no longer exists in the target database, so developer rubbish
   is never imported into customer data.

3. **Apply it.** Insert-only and idempotent — it never deletes a file and never
   modifies a portfolio document. Running it twice is a no-op.
   ```
   node scripts/migrate-portfolio-media-to-db.js --apply
   ```

4. **Deploy the backend** (`dev` → `master`). This must happen *after* step 3,
   or the first deploy wipes the disk copies that step 3 is reading from.

5. **Verify in production**, with a real upload rather than by inspection:
   - upload an image in the builder
   - publish
   - open the public URL in a private window and confirm the image renders
   - redeploy the backend, reload the public URL, confirm it **still** renders

   That last step is the one that matters. It is the check that would have
   caught this originally.

6. **Optional cleanup, later.** Once step 3 is confirmed, the six images
   committed into the repo can be removed from git — they are now served from
   the database. Do this as a separate change, after a deploy has proven the
   database path works.

## Files migrated

Eight files across two real accounts:

| account | files |
| --- | --- |
| `69e330ec5f133ef24299a98a` | 4 (21870 B, 91192 B, 47648 B, 91192 B) |
| `6a6f2be8dac4792687ca4746` | 4 (68 B, 550 B, 550 B, 68 B) |

Thirty further files on the local disk belong to deleted test accounts and are
skipped by design.

## Backward compatibility

Nothing about the public contract changed.

- URLs keep their existing shape, `/portfolio-media/:userId/:filename`. No
  portfolio document was rewritten and no stored URL needed updating.
- `express.static` still runs **in front of** the database route, so any file
  present on disk is served exactly as before, with no database round trip.
- `listMedia` unions database records with disk-only files, so uploads that
  predate this change still appear in the media picker.
- No media or portfolio record is deleted by any part of this work.

## Caching

- **Published** portfolio: `Cache-Control: public, max-age=31536000, immutable`.
  Safe because filenames are server-generated UUIDs that are never reused.
- **Unpublished / draft**: `Cache-Control: private, no-store` plus
  `X-Robots-Tag: noindex, noimageindex`, so a draft image is never retained by
  a shared cache or indexed by a crawler. Publishing and unpublishing clear the
  cached visibility state immediately.
- Strong `ETag` on every response, with `304` answered **before** the image
  bytes are read out of the database — a revalidating client costs no image
  memory at all. `HEAD` is supported for the same reason.
- **Replacing an image produces a new UUID and therefore a new URL**, so a
  replacement can never be served from a stale cache entry.

## Known limitations

- **MongoDB is not a CDN.** This is appropriate at the current scale — uploads
  are re-encoded to WebP at a maximum edge of 1600px (512×512 for avatars),
  typically 20–300 KB, hard-capped at 8 MB. If portfolio media grows
  substantially, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and
  `AWS_BUCKET_NAME`; `services/storage.service.js` already implements S3 and is
  inert only because no bucket is provisioned.
- **Image reads are capability URLs, not access-controlled.** The filename is an
  unguessable server-generated UUID and is always scoped by
  `(userId, filename)`, so one account can never address another's image. Reads
  are deliberately *not* gated on the portfolio being published, because the
  builder previews drafts with plain `<img src>` tags that carry no
  `Authorization` header — gating would leave every unpublished portfolio
  showing broken images in its own editor. Closing that properly needs signed
  URLs, which would change the stored URL format and break existing links.
  Visibility is reflected in cache directives instead.
- **Bytes are buffered, not streamed.** Fine for images of this size; a
  multi-megabyte asset store would want GridFS or S3.

---

## Execution record — 2026-12-30

Migration and release were carried out against production. Verbatim results, so
a later reader can tell what was actually proven from what was assumed.

**Backup.** `mongodump` of all 14 collections of the production `converterhub`
database → `scripts/.backups/pre-media-migration-20261229-233430/` (916K).
That directory is gitignored and was confirmed untracked before any push.

**Migration.** Run from a developer machine (never inside Render, whose disk
does not hold the files). Dry run first; its counts matched the preflight
exactly, then `--apply`:

```
45 files seen, 8 migrated, 37 skipped (orphaned — no owning portfolio)
```

No local file was deleted and no existing document was modified; the script is
insert-only (a single `.create`). The 8 rows cover two owners, each with a
published portfolio.

**Verification.** All 8 migrated blobs are byte-identical to their source files
by SHA-256 (db-vs-disk), and all four `portfolios` documents were unchanged
afterwards. Fetched over the public internet from the live API: **8/8 HTTP 200,
`image/webp`, `content-length` equal to the stored `size`.** The two images that
returned 404 before the migration (`bf4c4d71…`, `a4ceb374…`, 91192 B each) now
serve.

**Deployed.** Backend `374f934`; reachable on production as remote `master`
`f428338` ("Merge pull request #8"), which already contained it. Frontend
`005438b`, merged to `master` as `a127c33` and built by Vercel as
`main-VNVZ4ZTO.js`.

> **Render deploys the `dev` branch, not `master`.** This contradicts the
> frontend, where Vercel deploys `master`. Confirm the branch in the Render
> dashboard before reasoning about which backend code is live.

**Production browser test.** `scripts/check-production-portfolio.js` loads
`https://www.apnaconverter.com/p/vivek-kumar` in a clean browser context at
1440/768/390: **20 checks passed, 0 failed** — renders, one `h1`, zero broken
images, zero horizontal overflow, no page errors, no failed requests.

**Not proven by that test:** the live portfolio currently references no images
at all, so the end-to-end *upload → publish → render* path was exercised only
against local and API-level environments, not through the production UI. A
human with production credentials should upload one image through the real
editor and confirm it survives a Render redeploy. Until then, treat the
rendering half of this rollout as verified at the API layer only.

**Disk cache revalidation.** The six images that also exist on Render's disk
(they were committed to the repo as an earlier workaround) are served by
`express.static`, which answers with a weak ETag and currently returns `200`
rather than `304` on revalidation; only the two Mongo-served images return
`304`. Correct but not optimal. Removing those six files from the repo would
route all eight through `serveMedia` and restore strong-ETag revalidation.
