const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const BUNDLES_FILE = path.join(DATA_DIR, 'bundles.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(BUNDLES_FILE)) {
  fs.writeFileSync(BUNDLES_FILE, JSON.stringify({}, null, 2));
}

function readBundles() {
  try {
    return JSON.parse(fs.readFileSync(BUNDLES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeBundles(data) {
  fs.writeFileSync(BUNDLES_FILE, JSON.stringify(data, null, 2));
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    try {
      const withHttps = new URL('https://' + String(rawUrl).trim());
      if (withHttps.hostname.includes('.')) {
        return withHttps.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function getLocalLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
    const randomName = crypto.randomBytes(12).toString('hex') + ext;
    cb(null, randomName);
  },
});

const upload = multer({
  storage,
  limits: {
    files: 100,
    fileSize: 25 * 1024 * 1024, // 25 MB per file
  },
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/info', (req, res) => {
  res.json({
    port: PORT,
    localIps: getLocalLanIps(),
    publicBaseUrl: PUBLIC_BASE_URL || null,
  });
});

app.post('/api/qr-direct', async (req, res) => {
  const content = String(req.body?.content || '').trim();
  if (!content) {
    return res.status(400).json({ error: 'Please enter a URL or text.' });
  }
  try {
    const qrDataUrl = await QRCode.toDataURL(content, { width: 512, margin: 2 });
    const qrSvg = await QRCode.toString(content, { type: 'svg', margin: 2 });
    res.json({ qrDataUrl, qrSvg });
  } catch (err) {
    res.status(400).json({
      error: 'Content is too large for a direct QR code (max ~2.9 KB). Use Universal Bundle mode instead.',
    });
  }
});

app.post('/api/bundles', upload.array('files', 100), async (req, res) => {
  try {
    const title = String(req.body.title || '').trim().slice(0, 120) || 'Shared Bundle';
    const description = String(req.body.description || '').trim().slice(0, 1000);

    let rawLinks = [];
    let rawNotes = [];
    try {
      rawLinks = JSON.parse(req.body.links || '[]');
    } catch {}
    try {
      rawNotes = JSON.parse(req.body.notes || '[]');
    } catch {}

    const links = Array.isArray(rawLinks)
      ? rawLinks
          .map((item) => {
            const safeUrl = sanitizeHttpUrl(item?.url);
            if (!safeUrl) return null;
            return {
              label: String(item?.label || safeUrl).trim().slice(0, 120),
              url: safeUrl,
            };
          })
          .filter(Boolean)
      : [];

    const notes = Array.isArray(rawNotes)
      ? rawNotes
          .map((item) => {
            const text = String(item?.text || '').trim().slice(0, 10000);
            if (!text) return null;
            return {
              heading: String(item?.heading || 'Note').trim().slice(0, 120),
              text,
            };
          })
          .filter(Boolean)
      : [];

    const files = (req.files || []).map((f) => ({
      originalName: path.basename(f.originalname),
      storedName: f.filename,
      mimetype: f.mimetype || 'application/octet-stream',
      size: f.size,
    }));

    if (files.length === 0 && links.length === 0 && notes.length === 0) {
      return res.status(400).json({
        error: 'Add at least one file, URL, or text note to create a QR bundle.',
      });
    }

    const id = crypto.randomBytes(5).toString('base64url');
    const bundles = readBundles();
    bundles[id] = {
      id,
      title,
      description,
      links,
      notes,
      files,
      createdAt: new Date().toISOString(),
    };
    writeBundles(bundles);

    const baseUrl = PUBLIC_BASE_URL
      ? PUBLIC_BASE_URL.replace(/\/+$/, '')
      : `${req.protocol}://${req.get('host')}`;
    const shareUrl = `${baseUrl}/b/${id}`;

    const qrDataUrl = await QRCode.toDataURL(shareUrl, { width: 512, margin: 2 });
    const qrSvg = await QRCode.toString(shareUrl, { type: 'svg', margin: 2 });

    res.json({ id, shareUrl, qrDataUrl, qrSvg });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create bundle.' });
  }
});

app.get('/files/:bundleId/:storedName', (req, res) => {
  const bundles = readBundles();
  const bundle = bundles[req.params.bundleId];
  if (!bundle) return res.status(404).send('File not found.');

  const fileRecord = (bundle.files || []).find(
    (f) => f.storedName === req.params.storedName
  );
  if (!fileRecord) return res.status(404).send('File not found.');

  const safePath = path.join(UPLOADS_DIR, path.basename(fileRecord.storedName));
  if (!fs.existsSync(safePath)) return res.status(404).send('File missing on disk.');

  const safeInlineTypes = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'application/pdf',
    'video/mp4',
    'audio/mpeg',
  ]);

  const forceDownload = req.query.download === '1' || !safeInlineTypes.has(fileRecord.mimetype);

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', fileRecord.mimetype);
  res.setHeader(
    'Content-Disposition',
    `${forceDownload ? 'attachment' : 'inline'}; filename="${encodeURIComponent(fileRecord.originalName)}"`
  );
  res.sendFile(safePath);
});

app.get('/b/:id', (req, res) => {
  const bundles = readBundles();
  const bundle = bundles[req.params.id];

  if (!bundle) {
    return res.status(404).send(`
      <!doctype html><html><body style="font-family:sans-serif;text-align:center;padding:3rem;">
        <h2>QR Bundle Not Found</h2>
        <p>This link may have been removed or is invalid.</p>
      </body></html>
    `);
  }

  const images = bundle.files.filter((f) =>
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.mimetype)
  );
  const pdfs = bundle.files.filter((f) => f.mimetype === 'application/pdf');
  const otherFiles = bundle.files.filter(
    (f) => !images.includes(f) && !pdfs.includes(f)
  );

  const linksHtml = bundle.links.length
    ? `<section class="card">
        <h2>Links</h2>
        <div class="stack">
          ${bundle.links
            .map(
              (l) => `
            <a class="link-btn" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer">
              <span>${escapeHtml(l.label)}</span>
              <span class="arrow">↗</span>
            </a>`
            )
            .join('')}
        </div>
      </section>`
    : '';

  const imagesHtml = images.length
    ? `<section class="card">
        <h2>Images</h2>
        <div class="gallery">
          ${images
            .map((img) => {
              const src = `/files/${encodeURIComponent(bundle.id)}/${encodeURIComponent(img.storedName)}`;
              return `
              <div class="media-box">
                <img src="${src}" alt="${escapeHtml(img.originalName)}" loading="lazy" />
                <div class="media-meta">
                  <span>${escapeHtml(img.originalName)}</span>
                  <a href="${src}?download=1" class="btn-sm">Download</a>
                </div>
              </div>`;
            })
            .join('')}
        </div>
      </section>`
    : '';

  const pdfsHtml = pdfs.length
    ? `<section class="card">
        <h2>PDF Documents</h2>
        <div class="stack">
          ${pdfs
            .map((pdf) => {
              const src = `/files/${encodeURIComponent(bundle.id)}/${encodeURIComponent(pdf.storedName)}`;
              return `
              <div class="file-row">
                <div>
                  <div class="file-name">📄 ${escapeHtml(pdf.originalName)}</div>
                  <div class="file-size">${formatBytes(pdf.size)}</div>
                </div>
                <div class="row-actions">
                  <a href="${src}" target="_blank" class="btn-sm">View</a>
                  <a href="${src}?download=1" class="btn-sm primary">Download</a>
                </div>
              </div>`;
            })
            .join('')}
        </div>
      </section>`
    : '';

  const docsHtml = otherFiles.length
    ? `<section class="card">
        <h2>Files & Documents</h2>
        <div class="stack">
          ${otherFiles
            .map((doc) => {
              const src = `/files/${encodeURIComponent(bundle.id)}/${encodeURIComponent(doc.storedName)}`;
              return `
              <div class="file-row">
                <div>
                  <div class="file-name">📎 ${escapeHtml(doc.originalName)}</div>
                  <div class="file-size">${formatBytes(doc.size)}</div>
                </div>
                <a href="${src}?download=1" class="btn-sm primary">Download</a>
              </div>`;
            })
            .join('')}
        </div>
      </section>`
    : '';

  const notesHtml = bundle.notes.length
    ? `<section class="card">
        <h2>Notes & Info</h2>
        <div class="stack">
          ${bundle.notes
            .map(
              (n) => `
            <div class="note-box">
              <strong>${escapeHtml(n.heading)}</strong>
              <p>${escapeHtml(n.text).replace(/\n/g, '<br>')}</p>
            </div>`
            )
            .join('')}
        </div>
      </section>`
    : '';

  res.send(`<!doctype html>
  <html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(bundle.title)} — OmniQR</title>
    <style>
      :root { color-scheme: light dark; }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        margin: 0; padding: 1.25rem;
        background: #0f172a; color: #f8fafc;
        line-height: 1.5;
      }
      .wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 1rem; }
      header { padding: 1rem 0.25rem; }
      h1 { margin: 0 0 0.4rem; font-size: 1.6rem; }
      .desc { margin: 0; color: #94a3b8; }
      .card {
        background: #1e293b; border: 1px solid #334155;
        border-radius: 14px; padding: 1.1rem;
      }
      h2 { margin: 0 0 0.85rem; font-size: 1.05rem; color: #cbd5e1; text-transform: uppercase; letter-spacing: 0.04em; }
      .stack { display: flex; flex-direction: column; gap: 0.65rem; }
      .link-btn {
        display: flex; justify-content: space-between; align-items: center;
        background: #2563eb; color: #fff; text-decoration: none;
        padding: 0.85rem 1rem; border-radius: 10px; font-weight: 600;
      }
      .link-btn:hover { background: #1d4ed8; }
      .gallery { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.85rem; }
      .media-box { background: #0f172a; border-radius: 10px; overflow: hidden; border: 1px solid #334155; }
      .media-box img { width: 100%; max-height: 320px; object-fit: cover; display: block; }
      .media-meta { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; padding: 0.6rem 0.75rem; font-size: 0.85rem; }
      .media-meta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .file-row {
        display: flex; justify-content: space-between; align-items: center; gap: 0.75rem;
        background: #0f172a; padding: 0.75rem 0.9rem; border-radius: 10px; border: 1px solid #334155;
      }
      .file-name { font-weight: 600; word-break: break-word; }
      .file-size { font-size: 0.8rem; color: #94a3b8; }
      .row-actions { display: flex; gap: 0.45rem; flex-shrink: 0; }
      .btn-sm {
        background: #334155; color: #fff; text-decoration: none;
        padding: 0.45rem 0.75rem; border-radius: 8px; font-size: 0.85rem; font-weight: 500;
      }
      .btn-sm.primary { background: #2563eb; }
      .note-box { background: #0f172a; padding: 0.85rem; border-radius: 10px; border: 1px solid #334155; }
      .note-box p { margin: 0.4rem 0 0; color: #cbd5e1; }
      footer { text-align: center; color: #64748b; font-size: 0.8rem; padding: 1rem 0; }
    </style>
  </head>
  <body>
    <div class="wrap">
      <header>
        <h1>${escapeHtml(bundle.title)}</h1>
        ${bundle.description ? `<p class="desc">${escapeHtml(bundle.description)}</p>` : ''}
      </header>
      ${linksHtml}
      ${imagesHtml}
      ${pdfsHtml}
      ${docsHtml}
      ${notesHtml}
      <footer>Powered by OmniQR</footer>
    </div>
  </body>
  </html>`);
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  res.status(500).json({ error: 'Unexpected server error.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nOmniQR running at: http://localhost:${PORT}`);
  const ips = getLocalLanIps();
  if (ips.length) {
    console.log(`Phone-scannable LAN URL: http://${ips[0]}:${PORT}`);
  }
  console.log('');
});
