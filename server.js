require('dotenv').config();
const express = require('express');
const { google } = require('googleapis');
const Anthropic = require('@anthropic-ai/sdk');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();

// IAD-only access: must stay ABOVE every other app.use / route / express.static
app.set('trust proxy', 1);
app.use(require('./iad-guard')());

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function getDriveClient() {
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_CLIENT_EMAIL,
      private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });
  return google.drive({ version: 'v3', auth });
}

const MASTER_FOLDER_ID = '1IWKAcsV53-zm7MQvVWJaqQBAiSeM_be1';
const SKIP_KEYWORDS = ['old employee', 'archive', 'template', 'test', 'contract', 'adp', 'competenc'];
// File limits per scan. The AI service rejects a whole request over ~32MB
// (files are sent base64, which adds 33%), and any single image over 5MB.
// So we cap each file AND the total, instead of a flat file count.
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;  // per photo/image
const MAX_PDF_BYTES   = 10 * 1024 * 1024;   // per PDF
const MAX_TOTAL_BYTES = 18 * 1024 * 1024;   // all files in one scan combined
const MAX_FILES_TO_SEND = 20;               // max files sent to Claude

// Scan format version. v2 = Tdap tracked + expiration dates calculated by code.
// Clinicians scanned before v2 show Tdap as "Re-scan needed" instead of Missing.
const SCAN_VERSION = 2;

// All tracked credentials (must match CR in public/index.html)
const CRED_LIST = ['Prof License','Driver License','Car Reg','Car Insurance','CPR','Liability Ins','Physical Exam','TB Clearance','Flu Vaccine','Tdap','Hep B Vaccine','MMR Vaccine','Resume','Badge Photo'];
const PRESENCE_CREDS = new Set(['Hep B Vaccine','MMR Vaccine','Resume','Badge Photo']);
// Credentials whose expiration is CALCULATED here from the date on the document
const RULE_CREDS = new Set(['Physical Exam','TB Clearance','Flu Vaccine','Tdap']);

// ── PERSISTENT CACHE ───────────────────────────────────────────
const DATA_DIR = fs.existsSync('/data') ? '/data' : path.join(__dirname, '.cache');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const CACHE_FILE = path.join(DATA_DIR, 'scan_cache.json');

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch(e) { console.error('Cache load error:', e.message); }
  return {};
}

function saveCache(cache) {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf8'); }
  catch(e) { console.error('Cache save error:', e.message); }
}

let scanCache = loadCache();

// ── ACTIVE / ONBOARDING STATUS (saved on the Render disk) ──────
// { folderId: { active: true|false, changedAt } }
// Clinicians with no saved choice: Active if they've been scanned before, Onboarding if not.
const STATUS_FILE = path.join(DATA_DIR, 'ihrd_status.json');
let statusMap = {};
try { if (fs.existsSync(STATUS_FILE)) statusMap = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); }
catch (e) { console.error('Status load error:', e.message); }
function saveStatus() {
  try { fs.writeFileSync(STATUS_FILE, JSON.stringify(statusMap), 'utf8'); }
  catch (e) { console.error('Status save error:', e.message); }
}
function isActive(folderId) {
  if (statusMap[folderId]) return !!statusMap[folderId].active;
  return !!scanCache[folderId];
}
console.log('Loaded cache with', Object.keys(scanCache).length, 'entries');

// ── EXPIRATION RULES (single source of truth) ──────────────────
// Flu (vaccine OR declination): covers the flu season it was given in.
//   Season starts Aug 1. Anything dated Aug 1 2026 – Jul 31 2027 expires 10/01/2027.
// Tdap vaccine: date given + 10 years. Tdap declination: on file, no expiration.
// TB: chest X-ray = +5 years; skin test / blood test / clearance letter = +1 year.
// Physical Exam: exam date + 1 year.
function validISO(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z'));
}
function addYears(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCFullYear(d.getUTCFullYear() + n);
  return d.toISOString().split('T')[0];
}
function fluExpires(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  const seasonStart = m >= 8 ? y : y - 1;
  return (seasonStart + 1) + '-10-01';
}
function mdy(iso) { const p = iso.split('-'); return p[1] + '/' + p[2] + '/' + p[0].slice(2); }
// Returns { e, decl, label } or null if the date is unusable
function computeExpiration(cred, docDate, kind) {
  kind = (kind || '').toLowerCase();
  if (cred === 'Tdap' && kind === 'declination') return { e: null, decl: true, label: 'Tdap declination' };
  if (!validISO(docDate)) return null;
  // A document dated in the future is a misread — don't trust it
  if (new Date(docDate + 'T00:00:00Z') > new Date(Date.now() + 86400000)) return null;
  if (cred === 'Flu Vaccine') {
    const decl = kind === 'declination';
    return { e: fluExpires(docDate), decl, label: (decl ? 'Flu declination ' : 'Flu vaccine ') + mdy(docDate) };
  }
  if (cred === 'Tdap') return { e: addYears(docDate, 10), decl: false, label: 'Tdap given ' + mdy(docDate) };
  if (cred === 'TB Clearance') {
    if (kind === 'xray') return { e: addYears(docDate, 5), decl: false, label: 'Chest X-ray ' + mdy(docDate) };
    const what = kind === 'clearance' ? 'TB clearance letter ' : 'TB test ';
    return { e: addYears(docDate, 1), decl: false, label: what + mdy(docDate) };
  }
  if (cred === 'Physical Exam') return { e: addYears(docDate, 1), decl: false, label: 'Exam ' + mdy(docDate) };
  return null;
}
// Apply the rules to a fresh AI result: the AI reports the date ON the document (d)
// and the type (ty); the code calculates the expiration (e).
function applyRules(creds) {
  if (!creds) return;
  for (const k of RULE_CREDS) {
    const v = creds[k];
    if (!v || v.m || v.na) continue;
    const r = computeExpiration(k, v.d, v.ty);
    if (r) {
      v.e = r.e;
      v.decl = r.decl;
      v.nt = r.label + (v.nt ? ' · ' + v.nt : '');
    } else if (k === 'Flu Vaccine' || k === 'Tdap') {
      // Never trust an AI-guessed expiration for flu/Tdap — no readable date means Needs Review
      v.e = null;
    }
  }
}

// ── MANUAL OVERRIDES (HR enters a date by hand; saved on the Render disk) ──
// { folderId: { cred: { e, decl, onFile, nt, at } } }
// A manual entry is used unless a later scan finds a NEWER expiration date.
const OVERRIDE_FILE = path.join(DATA_DIR, 'ihrd_overrides.json');
let overrides = {};
try { if (fs.existsSync(OVERRIDE_FILE)) overrides = JSON.parse(fs.readFileSync(OVERRIDE_FILE, 'utf8')); }
catch (e) { console.error('Override load error:', e.message); }
function saveOverrides() {
  try { fs.writeFileSync(OVERRIDE_FILE, JSON.stringify(overrides), 'utf8'); }
  catch (e) { console.error('Override save error:', e.message); }
}
// Returns a COPY of scan data with manual entries merged in (cache itself is never changed)
function withOverrides(folderId, data) {
  if (!data || !data.credentials) return data;
  const ov = overrides[folderId];
  if (!ov || !Object.keys(ov).length) return data;
  const out = JSON.parse(JSON.stringify(data));
  for (const cred of Object.keys(ov)) {
    const o = ov[cred];
    const raw = out.credentials[cred] || {};
    const isHeic = /heic/i.test(raw.nt || '');
    const rawGood = !raw.m && !isHeic && (raw.e || raw.decl || PRESENCE_CREDS.has(cred));
    const overrideNewer = o.e && raw.e && o.e > raw.e;
    if (!rawGood || overrideNewer) {
      out.credentials[cred] = { e: o.e || null, m: false, na: false, decl: !!o.decl, nt: o.nt, ov: true };
    }
  }
  return out;
}

app.post('/api/override/:folderId', (req, res) => {
  const { folderId } = req.params;
  const { cred, action, date, kind } = req.body || {};
  if (!CRED_LIST.includes(cred)) return res.status(400).json({ error: 'Unknown credential' });
  if (!scanCache[folderId]) return res.status(400).json({ error: 'Scan this clinician first' });
  overrides[folderId] = overrides[folderId] || {};

  if (action === 'clear') {
    delete overrides[folderId][cred];
  } else {
    let entry;
    const today = new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: '2-digit', timeZone: 'America/Los_Angeles' });
    if (kind === 'onfile') {
      entry = { e: null, decl: false, onFile: true, nt: 'Marked on file by HR ' + today };
    } else if (kind === 'expires') {
      if (!validISO(date)) return res.status(400).json({ error: 'Invalid date' });
      entry = { e: date, decl: false, nt: 'Entered by HR ' + today };
    } else {
      // Date on the document — expiration calculated with the same rules as scans
      if (!RULE_CREDS.has(cred)) return res.status(400).json({ error: 'Enter the expiration date for this credential' });
      const r = computeExpiration(cred, date, kind);
      if (!r) return res.status(400).json({ error: 'Invalid or future date' });
      entry = { e: r.e, decl: r.decl, nt: r.label + ' · entered by HR ' + today };
    }
    entry.at = Date.now();
    overrides[folderId][cred] = entry;
  }
  saveOverrides();
  console.log('Override', action === 'clear' ? 'cleared' : 'set', folderId, cred);
  res.json({ ok: true, data: withOverrides(folderId, scanCache[folderId].data) });
});

// ── ONE-TIME FIX: chest X-ray TB clearance is valid 5 years, not 1 ──
// Corrects results already saved, so nobody needs to be re-scanned.
// Each record is corrected only once (marked xrayFixed).
(function fixXrayTB() {
  let fixed = 0;
  for (const id of Object.keys(scanCache)) {
    const tb = scanCache[id]?.data?.credentials?.['TB Clearance'];
    if (!tb || !tb.e || tb.xrayFixed) continue;
    if (!/x-?ray|cxr|chest/i.test(tb.nt || '')) continue;
    const d = new Date(tb.e + 'T00:00:00Z');
    if (isNaN(d)) continue;
    d.setUTCFullYear(d.getUTCFullYear() + 4); // was test date + 1 yr → now + 5 yrs
    tb.e = d.toISOString().split('T')[0];
    tb.nt = (tb.nt || '') + ' [Corrected: chest X-ray valid 5 years]';
    tb.xrayFixed = true;
    fixed++;
  }
  if (fixed) { saveCache(scanCache); }
  console.log('TB X-ray correction: updated', fixed, 'clinician(s)');
})();
console.log('ENV CHECK - GOOGLE_CLIENT_EMAIL present:', !!process.env.GOOGLE_CLIENT_EMAIL);
console.log('ENV CHECK - GOOGLE_PRIVATE_KEY present:', !!process.env.GOOGLE_PRIVATE_KEY);
console.log('ENV CHECK - ANTHROPIC_API_KEY present:', !!process.env.ANTHROPIC_API_KEY);

// ── LIST ALL CLINICIAN FOLDERS ─────────────────────────────────
app.get('/api/clinicians', async (req, res) => {
  try {
    const drive = getDriveClient();
    let allFolders = [];
    let pageToken = null;
    do {
      const response = await drive.files.list({
        q: `mimeType = 'application/vnd.google-apps.folder' and '${MASTER_FOLDER_ID}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name)',
        pageSize: 100,
        pageToken: pageToken || undefined,
      });
      allFolders = allFolders.concat(response.data.files || []);
      pageToken = response.data.nextPageToken;
    } while (pageToken);

    const clinicians = allFolders
      .filter(f => !SKIP_KEYWORDS.some(kw => f.name.toLowerCase().includes(kw)))
      .map(f => ({
        id: f.id,
        name: f.name,
        cachedData: scanCache[f.id] ? withOverrides(f.id, scanCache[f.id].data) : null,
        lastScanned: scanCache[f.id] ? scanCache[f.id].scannedAt : null,
        active: isActive(f.id),
      }));

    res.json({ clinicians });
  } catch (err) {
    console.error('Clinicians error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── SET ACTIVE / ONBOARDING ────────────────────────────────────
app.post('/api/status/:folderId', (req, res) => {
  const { folderId } = req.params;
  const active = !!(req.body && req.body.active);
  statusMap[folderId] = { active, changedAt: Date.now() };
  saveStatus();
  console.log('Status change:', folderId, active ? 'ACTIVE' : 'ONBOARDING');
  res.json({ ok: true, active });
});

// ── CHECK IF FOLDER HAS NEW FILES SINCE LAST SCAN ─────────────
app.get('/api/check/:folderId', async (req, res) => {
  try {
    const drive = getDriveClient();
    const { folderId } = req.params;

    const subRes = await drive.files.list({
      q: `mimeType = 'application/vnd.google-apps.folder' and '${folderId}' in parents and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 10,
    });
    const hrFolder = (subRes.data.files || []).find(f => f.name.toLowerCase().includes('hr doc'));
    if (!hrFolder) return res.json({ hasChanges: false, reason: 'no_hr_folder' });

    const fileRes = await drive.files.list({
      q: `'${hrFolder.id}' in parents and trashed = false`,
      fields: 'files(id, modifiedTime)',
      orderBy: 'modifiedTime desc',
      pageSize: 1,
    });
    const latestFile = (fileRes.data.files || [])[0];
    const latestModified = latestFile ? new Date(latestFile.modifiedTime).getTime() : 0;
    const cache = scanCache[folderId];
    if (!cache) return res.json({ hasChanges: true, reason: 'never_scanned', latestModified });
    const hasChanges = latestModified > cache.driveModifiedAt;
    res.json({ hasChanges, reason: hasChanges ? 'new_files' : 'up_to_date', latestModified, lastScanned: cache.scannedAt });
  } catch (err) {
    console.error('Check error:', err.message);
    res.status(500).json({ error: err.message, hasChanges: true });
  }
});

// ── SCAN A SINGLE CLINICIAN ────────────────────────────────────
app.get('/api/scan/:folderId', async (req, res) => {
  const { folderId } = req.params;
  console.log('=== SCAN START:', folderId);

  try {
    const drive = getDriveClient();
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    // Find HR Docs subfolder
    const subRes = await drive.files.list({
      q: `mimeType = 'application/vnd.google-apps.folder' and '${folderId}' in parents and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 10,
    });
    const hrFolder = (subRes.data.files || []).find(f => f.name.toLowerCase().includes('hr doc'));
    if (!hrFolder) {
      console.log('No HR Docs folder found');
      const result = { scanned: true, credentials: {}, note: 'No HR Docs folder found' };
      scanCache[folderId] = { scannedAt: Date.now(), driveModifiedAt: 0, data: result };
      saveCache(scanCache);
      return res.json(result);
    }

    // List files — include size so we can skip oversized ones
    let allFiles = [];
    let pageToken = null;
    do {
      const fileRes = await drive.files.list({
        q: `'${hrFolder.id}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, size)',
        pageSize: 30,
        pageToken: pageToken || undefined,
      });
      allFiles = allFiles.concat(fileRes.data.files || []);
      pageToken = fileRes.data.nextPageToken;
    } while (pageToken);

    if (!allFiles.length) {
      const result = { scanned: true, credentials: {}, note: 'Empty folder' };
      scanCache[folderId] = { scannedAt: Date.now(), driveModifiedAt: 0, data: result };
      saveCache(scanCache);
      return res.json(result);
    }

    const latestModified = Math.max(...allFiles.map(f => new Date(f.modifiedTime).getTime()));

    // All potentially readable files — include HEIC, we'll handle conversion during download
    const candidates = allFiles.filter(f =>
      f.mimeType.startsWith('image/') ||
      f.mimeType === 'application/pdf' ||
      f.name.toLowerCase().endsWith('.heic') ||
      (f.mimeType === 'image/heic' || f.mimeType === 'image/heif' || f.mimeType === 'image/heic-sequence' || f.mimeType === 'image/heif-sequence')
    );

    // Priority keywords — credential files get sent to Claude first
    const PRIORITY_KEYWORDS = [
      'license', 'cert', 'cpr', 'bls', 'insurance', 'registration', 'reg',
      'physical', 'exam', 'tb', 'ppd', 'flu', 'influenza', 'vaccine', 'vax', 'immunization',
      'declin', 'tdap', 'pertussis', 'x-ray', 'xray', 'chest', 'quantiferon', 'qft', 'igra',
      'driver', 'dl', 'clearance', 'liability', 'malpractice', 'hpso', 'acord',
      'hep', 'hepatitis', 'mmr', 'measles', 'resume', 'badge', 'photo', 'headshot',
      'varicella', 'varceilla', 'dmv', 'auto'
    ];
    const SKIP_KEYWORDS_FILE = [
      'ssn', 'social security', 'voided', 'bgc', 'background',
      'onboarding', 'guide', 'handbook', 'w4', 'w-4',
      'i9', 'i-9', 'direct deposit', 'offer letter', 'contract', 'skills',
      'checklist', 'covid', 'booster',
      'pediatric', 'competency', 'meet', 'recording', 'transcript'
    ];

    // Sort: credential files first, irrelevant files last, NEWEST first within each group
    // (so this year's flu declination is read before last year's)
    const rank = f => {
      const n = f.name.toLowerCase();
      if (PRIORITY_KEYWORDS.some(k => n.includes(k))) return 0;
      if (SKIP_KEYWORDS_FILE.some(k => n.includes(k))) return 2;
      return 1;
    };
    const prioritized = candidates.slice().sort((a, b) =>
      (rank(a) - rank(b)) || (new Date(b.modifiedTime) - new Date(a.modifiedTime))
    );

    const isHeicFile = f => f.name.toLowerCase().endsWith('.heic') || f.name.toLowerCase().endsWith('.heif') ||
      ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(f.mimeType);

    const msgContent = [];
    const skippedLarge = [];   // single file too big for the AI service
    const skippedBudget = [];  // scan already full
    let usedBytes = 0, sentCount = 0;

    // Download each file one at a time, staying inside the size budget
    for (const file of prioritized) {
      const size = parseInt(file.size || 0);
      const isPdf = file.mimeType === 'application/pdf';
      const isHeic = isHeicFile(file);
      if (size > (isPdf ? MAX_PDF_BYTES : MAX_IMAGE_BYTES)) { skippedLarge.push(file.name); continue; }
      if (sentCount >= MAX_FILES_TO_SEND || usedBytes + size > MAX_TOTAL_BYTES) { skippedBudget.push(file.name); continue; }
      const uploaded = (file.modifiedTime || '').split('T')[0];
      try {
        console.log('Downloading:', file.name, isHeic ? '(HEIC→JPEG)' : '', '(', Math.round(size/1024), 'KB)');

        let buf, mediaType;

        if (isHeic) {
          // HEIC files: try Drive export to JPEG, skip if it fails
          // (sending raw HEIC bytes to Claude causes an error)
          try {
            const exportRes = await drive.files.export(
              { fileId: file.id, mimeType: 'image/jpeg' },
              { responseType: 'arraybuffer' }
            );
            buf = Buffer.from(exportRes.data);
            mediaType = 'image/jpeg';
            exportRes.data = null;
            console.log('HEIC converted to JPEG OK:', file.name);
          } catch (exportErr) {
            // Drive cannot export user-uploaded HEIC files
            // Tell Claude explicitly so it flags as HEIC error, not missing
            console.log('HEIC skipped (cannot convert):', file.name, exportErr.message);
            msgContent.push({ type: 'text', text: 'FILE: ' + file.name + ' - FORMAT ERROR: File is HEIC format and cannot be read. Document EXISTS but must be re-uploaded as JPG or PDF. Do NOT mark as missing — use m:false, e:null, nt:"HEIC format — clinician must re-upload as JPG or PDF"\n' });
            continue;
          }
        } else {
          const dlRes = await drive.files.get(
            { fileId: file.id, alt: 'media' },
            { responseType: 'arraybuffer' }
          );
          buf = Buffer.from(dlRes.data);
          mediaType = isPdf ? 'application/pdf' : file.mimeType;
          dlRes.data = null;
        }

        // Re-check real size (Drive size can be blank, and HEIC→JPEG changes it)
        if (buf.length > (isPdf ? MAX_PDF_BYTES : MAX_IMAGE_BYTES)) { skippedLarge.push(file.name); continue; }
        if (usedBytes + buf.length > MAX_TOTAL_BYTES) { skippedBudget.push(file.name); continue; }
        usedBytes += buf.length;
        sentCount++;

        msgContent.push({
          type: mediaType === 'application/pdf' ? 'document' : 'image',
          source: {
            type: 'base64',
            media_type: mediaType,
            data: buf.toString('base64')
          }
        });
        msgContent.push({ type: 'text', text: '(File: ' + file.name + ' — uploaded ' + uploaded + ')\n' });
        console.log('Added:', file.name);
      } catch (e) {
        console.error('Download failed:', file.name, e.message);
        msgContent.push({ type: 'text', text: 'FILE: ' + file.name + ' - download failed\n' });
      }
    }

    console.log('Files:', allFiles.length, '| Sent:', sentCount, '(' + Math.round(usedBytes/1048576*10)/10 + 'MB)',
      '| Too large:', skippedLarge.length, '| Over budget:', skippedBudget.length);

    // Tell the AI about files that exist but were not read, so it does not mark them Missing
    const notRead = skippedLarge.concat(skippedBudget);
    if (notRead.length) {
      msgContent.push({ type: 'text', text: 'These files EXIST in the folder but could not be read (too large or too many files):\n' + notRead.join('\n') +
        '\nIf one of these filenames clearly matches a credential you found no other document for, set m:false, e:null, nt:"File not read — check manually".\n\n' });
    }
    // If nothing readable at all, still return a scanned result
    if (msgContent.length === 0) {
      console.log('No readable files — returning empty scan');
      const result = { scanned: true, credentials: {}, note: 'No readable files found' };
      scanCache[folderId] = { scannedAt: Date.now(), driveModifiedAt: latestModified, data: result };
      saveCache(scanCache);
      return res.json(result);
    }

    const today = new Date().toISOString().split('T')[0];
    const PROMPT = [
      'Today: ' + today + '. You are reviewing HR documents for a home health therapy clinician. Extract credential information for these 14 items.',
      '',
      'CREDENTIALS WHERE YOU READ THE EXPIRATION DATE (put it in e):',
      '- Prof License: state therapy license expiration (PT, PTA, OT, COTA, SLP)',
      '- Driver License: expiration date on the ID card',
      '- Car Reg: registration valid-through date (DMV card)',
      '- Car Insurance: policy expiration date',
      '- CPR: card expiration date; if only a completion/issue date is shown, completion date + 2 years',
      '- Liability Ins: malpractice/professional liability expiration (N/A for W2 employees — set na:true)',
      '',
      'CREDENTIALS WHERE YOU REPORT THE DATE ON THE DOCUMENT (put it in d, leave e:null — the system calculates expiration):',
      '- Physical Exam: d = exam/visit date (or date the provider signed the form). ty = "exam".',
      '- TB Clearance: d = date of the X-ray, test reading, or clearance letter. ty = "xray" for a chest X-ray; "test" for a skin test (TST/PPD) or blood test (QuantiFERON/IGRA/T-Spot); "clearance" for a provider TB clearance letter, TB symptom screening/questionnaire, or risk assessment form. A signed TB clearance letter or symptom screen COUNTS — do not mark it missing.',
      '- Flu Vaccine: d = date the flu shot was given, OR the date a flu vaccine DECLINATION form was signed. ty = "vaccine" or "declination". A signed declination form COUNTS as the flu credential — never mark Flu missing when a signed flu declination exists. If several flu documents exist, use the MOST RECENT one.',
      '- Tdap: d = date the Tdap (tetanus, diphtheria, pertussis) shot was given, OR date a Tdap declination was signed. ty = "vaccine" or "declination". A Td-only shot (no pertussis) counts as "vaccine". Tdap may appear on an immunization record.',
      '',
      'PRESENCE-ONLY CREDENTIALS (no expiration — just confirm document exists):',
      '- Hep B Vaccine: proof of Hepatitis B vaccination series, titer, OR a signed Hep B declination. Set e:null always. Set m:false if ANY immunization record, vaccine record, shot record, or declination showing Hep B is present.',
      '- MMR Vaccine: proof of MMR/Measles vaccination, titer, or a signed MMR declination. Set e:null always. Set m:false if ANY such record is present. Varicella records may be in the same document.',
      '- Resume: any resume or CV document. Set e:null, m:false if present.',
      '- Badge Photo: any headshot, badge photo, or profile photo. Set e:null, m:false if present.',
      '',
      'IMPORTANT RULES:',
      '- Documents may be photos or PDFs — read carefully regardless of image quality',
      '- Use the FILENAME as a strong hint for which credential each file contains',
      '- If several files cover the same credential, use the NEWEST document (check the dates on them and the upload dates)',
      '- A single immunization record PDF may satisfy Hep B, MMR, Flu Vaccine and Tdap simultaneously — check carefully',
      '- All dates must be YYYY-MM-DD',
      '- If a document EXISTS but its date is unclear: set e:null and d:null, m:false, note briefly in nt',
      '- Only set m:true if NO document exists for that credential',
      '- W2 employees: set Liability Ins na:true',
      '- Keep nt short (under 60 characters)',
      '',
      'EMPLOYMENT TYPE: Set employmentType to "1099" if there is ANY liability/malpractice insurance certificate (e.g. ACORD, HPSO, CM&F) or 1099/W-9/independent contractor document; otherwise "W2". If a liability insurance certificate exists, ALWAYS record its expiration in Liability Ins with na:false — never mark it N/A when a certificate is on file.',
      '',
      'Return ONLY this JSON (employmentType is either "1099" or "W2"), no other text:',
      '{"employmentType":"1099","credentials":{' +
        '"Prof License":{"e":"2027-01-01","m":false,"na":false,"nt":""},' +
        '"Driver License":{"e":null,"m":false,"na":false,"nt":""},' +
        '"Car Reg":{"e":null,"m":false,"na":false,"nt":""},' +
        '"Car Insurance":{"e":null,"m":false,"na":false,"nt":""},' +
        '"CPR":{"e":null,"m":false,"na":false,"nt":""},' +
        '"Liability Ins":{"e":null,"m":false,"na":false,"nt":""},' +
        '"Physical Exam":{"d":"2026-03-15","ty":"exam","e":null,"m":false,"na":false,"nt":""},' +
        '"TB Clearance":{"d":null,"ty":"test","e":null,"m":false,"na":false,"nt":""},' +
        '"Flu Vaccine":{"d":"2026-10-12","ty":"declination","e":null,"m":false,"na":false,"nt":""},' +
        '"Tdap":{"d":null,"ty":"vaccine","e":null,"m":false,"na":false,"nt":""},' +
        '"Hep B Vaccine":{"e":null,"m":false,"na":false,"nt":""},' +
        '"MMR Vaccine":{"e":null,"m":false,"na":false,"nt":""},' +
        '"Resume":{"e":null,"m":false,"na":false,"nt":""},' +
        '"Badge Photo":{"e":null,"m":false,"na":false,"nt":""}}}'
    ].join('\n');
    msgContent.push({ type: 'text', text: PROMPT });

    console.log('Calling Claude with', sentCount, 'files...');
    const aiRes = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4000,
      system: 'You are a JSON-only credential extraction API for a home health therapy training and contracting company. Your job is to read HR documents — which may be photos, scanned images, or PDFs — and extract dates. RULES: (1) Always respond with ONLY a valid JSON object, nothing else — no explanations, no markdown, no preamble. Start with { end with }. (2) Make your BEST GUESS from whatever is visible. If a document is a photo of a license, read the expiration date from the card even if the image quality is imperfect. (3) Only set m:true if there is truly NO document present for that credential at all. If a document exists but you cannot read the date clearly, leave the date null and put a brief note in nt — do NOT set m:true. (4) For image files, look carefully at all text including small print, watermarks, and corners where dates typically appear. (5) Use the filename as a strong hint — a file named "DriverLicense" contains the driver license credential. (6) Signed declination forms count as the credential for Flu, Tdap, Hep B and MMR. (7) Follow the d/ty/e instructions for each credential exactly.',
      messages: [{ role: 'user', content: msgContent }],
    });

    const raw = (aiRes.content.find(b => b.type === 'text') || {}).text || '{}';
    console.log('Raw AI response (first 300 chars):', raw.substring(0, 300));

    // Extract JSON object even if surrounded by commentary
    let clean = raw.replace(/```json|```/g, '').trim();
    const firstBrace = clean.indexOf('{');
    const lastBrace = clean.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
      throw new Error('No JSON object found in AI response: ' + raw.substring(0, 200));
    }
    clean = clean.substring(firstBrace, lastBrace + 1);

    let parsed;
    try {
      parsed = JSON.parse(clean);
    } catch (parseErr) {
      console.error('JSON parse failed on extracted text:', clean.substring(0, 300));
      throw new Error('AI response was not valid JSON even after extraction: ' + parseErr.message);
    }
    parsed.scanned = true;
    parsed.v = SCAN_VERSION;
    // Calculate Flu / Tdap / TB / Physical Exam expirations from the document dates
    applyRules(parsed.credentials);
    // New scans already apply the 5-year X-ray rule — don't let the startup fix add 4 more years
    if (parsed.credentials && parsed.credentials['TB Clearance']) parsed.credentials['TB Clearance'].xrayFixed = true;

    scanCache[folderId] = { scannedAt: Date.now(), driveModifiedAt: latestModified, data: parsed };
    saveCache(scanCache);

    console.log('=== SCAN COMPLETE:', folderId);
    res.json(withOverrides(folderId, parsed));

  } catch (err) {
    console.error('=== SCAN FAILED:', folderId, err.message);
    res.status(500).json({ error: err.message, scanned: true });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('IHRD running on port ' + PORT));
