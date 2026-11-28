// One-time move of OLDER listing photos from the local uploads folder to ImageKit.
//
//   npm run images:migrate:dry   -> shows what would happen, changes NOTHING
//   npm run images:migrate       -> does it
//
// For every listing whose `imageKeys` still contains a local key ("listings/<id>/<file>.jpg"):
//   1. reads the file from backend/uploads (it must exist and be a real JPEG/PNG/WebP),
//   2. uploads it to ImageKit under the same name,
//   3. replaces ONLY that entry in the listing's `imageKeys` with the ImageKit details.
// Nothing else in the listing changes (title, price, seller, status, dates, ids, requests...).
//
// SAFETY
// - Before the first change, every affected listing's current `imageKeys` is saved to
//   backend/backups/imagekit-migration-<time>.json (ignored by Git), so it can be put back.
// - If saving a listing fails, the photos just uploaded for it are removed from ImageKit again.
// - Local files are NEVER deleted. Photos already on ImageKit are skipped, so re-running is safe.
// - Needs IMAGEKIT_* and CLOUDANT_* in backend/.env. No keys are printed.

const fs = require('fs');
const path = require('path');

const config = require('../src/config/env');
const storageService = require('../src/services/storage.service');
const listingRepository = require('../src/repositories/listing.repository');
const { run } = require('../src/repositories/base.repository');
const { detectImageType } = require('../src/utils/imageType');

const BACKUP_DIR = path.resolve(__dirname, '..', 'backups');

async function findAllListings() {
  const docs = [];
  let bookmark;
  for (;;) {
    const response = await run((client, db) =>
      client.postFind({
        db,
        selector: { type: 'listing' },
        fields: ['_id', 'title', 'imageKeys', 'isDeleted'],
        limit: 200,
        ...(bookmark ? { bookmark } : {}),
      })
    );
    const batch = (response.result && response.result.docs) || [];
    docs.push(...batch);
    if (batch.length < 200) return docs;
    bookmark = response.result.bookmark;
  }
}

// Checks one local key; returns { key, buffer } or { key, problem }.
function inspectLocal(key) {
  const file = path.join(config.storage.uploadsDir, key);
  if (!fs.existsSync(file)) return { key, problem: 'file not found in uploads folder' };
  const buffer = fs.readFileSync(file);
  const type = detectImageType(buffer);
  if (!type) return { key, problem: 'not a JPEG/PNG/WebP image' };
  if (type.ext !== path.extname(key).slice(1)) return { key, problem: `file is ${type.ext}, name says ${path.extname(key)}` };
  return { key, buffer };
}

// Uploads the listing's local photos and swaps them in. Returns the number of photos moved.
async function migrateListing(listingId, items) {
  const uploaded = new Map(); // local key -> ImageKit entry
  try {
    for (const item of items) {
      uploaded.set(item.key, await storageService.uploadImage({ key: item.key, buffer: item.buffer }));
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fresh = await listingRepository.findListingById(listingId);
      if (!fresh) throw new Error('listing disappeared');
      // Only the moved entries change; order and every other field stay exactly as they were.
      fresh.imageKeys = (fresh.imageKeys || []).map((entry) => (typeof entry === 'string' && uploaded.has(entry) ? uploaded.get(entry) : entry));
      if (await listingRepository.updateListing(fresh)) return uploaded.size;
    }
    throw new Error('listing kept changing (revision conflict)');
  } catch (err) {
    await storageService.deleteImages([...uploaded.values()]); // undo this listing's uploads
    throw err;
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  console.log(dryRun ? 'DRY RUN: nothing will be uploaded or changed.\n' : 'Moving older photos to ImageKit...\n');

  if (!config.cloudant.url || !config.cloudant.apiKey) {
    console.error('FAILED: Cloudant is not configured in backend/.env.');
    return 1;
  }
  if (!storageService.isImageKitConfigured()) {
    console.error('FAILED: ImageKit is not configured in backend/.env (IMAGEKIT_PUBLIC_KEY / _PRIVATE_KEY / _URL_ENDPOINT).');
    return 1;
  }

  const docs = await findAllListings();
  const plan = [];
  for (const doc of docs) {
    const localKeys = (doc.imageKeys || []).filter((entry) => typeof entry === 'string');
    if (localKeys.length === 0) continue;
    plan.push({ listingId: doc._id.replace(/^listing:/, ''), title: doc.title, deleted: Boolean(doc.isDeleted), items: localKeys.map(inspectLocal) });
  }

  const problems = plan.flatMap((p) => p.items.filter((i) => i.problem).map((i) => `${p.listingId}: ${i.problem}`));
  const photoCount = plan.reduce((n, p) => n + p.items.length, 0);
  console.log(`Listings in Cloudant: ${docs.length}`);
  console.log(`Listings with local photos: ${plan.length} (${photoCount} photo(s))`);
  plan.forEach((p) => console.log(`  ${p.deleted ? '[removed] ' : ''}${p.title}  (${p.items.length} photo(s))`));
  if (problems.length > 0) {
    console.log('\nProblems (these listings will be SKIPPED):');
    problems.forEach((line) => console.log(`  ${line}`));
  }
  const ready = plan.filter((p) => p.items.every((i) => !i.problem));
  console.log(`\nReady to move: ${ready.length} listing(s).`);

  if (dryRun || ready.length === 0) {
    if (dryRun) console.log('Dry run finished. Nothing was changed.');
    return problems.length > 0 ? 1 : 0;
  }

  // Backup BEFORE the first change (no secrets: listing ids, revisions and image keys only).
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const backupFile = path.join(BACKUP_DIR, `imagekit-migration-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const originals = docs.filter((d) => ready.some((p) => `listing:${p.listingId}` === d._id)).map((d) => ({ _id: d._id, imageKeys: d.imageKeys }));
  fs.writeFileSync(backupFile, JSON.stringify(originals, null, 2));
  console.log(`Backup of the current image entries: ${path.relative(process.cwd(), backupFile)}\n`);

  let moved = 0;
  let failed = 0;
  for (const p of ready) {
    try {
      const n = await migrateListing(p.listingId, p.items);
      moved += n;
      console.log(`  OK    ${p.title} (${n})`);
    } catch (err) {
      failed += 1;
      console.log(`  FAIL  ${p.title}: ${err instanceof Error && err.code ? err.code : (err && err.message) || 'error'}`);
    }
  }
  console.log(`\nDone: ${moved} photo(s) moved to ImageKit, ${failed} listing(s) failed (unchanged). Local files were kept.`);
  return failed > 0 || problems.length > 0 ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error('FAILED:', (err && (err.code || err.status)) || (err && err.message) || err);
    process.exit(1);
  });
}

module.exports = { inspectLocal, migrateListing };
