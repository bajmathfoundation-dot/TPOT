const Busboy = require('busboy');

// Vercel serverless config — Busboy needs the raw stream, so disable body parsing
module.exports.config = { api: { bodyParser: false } };

// Configuration from Vercel Environment Variables
const GH = {
  owner:  process.env.GITHUB_OWNER,                    // e.g. "bajmathfoundation-dot"
  repo:   process.env.GITHUB_REPO,                     // e.g. "TPOT-images"
  branch: process.env.GITHUB_BRANCH || 'main',
  folder: (process.env.GITHUB_FOLDER || 'dishes').replace(/^\/+|\/+$/g, ''),
  token:  process.env.GITHUB_TOKEN                     // fine-grained PAT, Contents: RW
};

const RAW_BASE = `https://raw.githubusercontent.com/${GH.owner}/${GH.repo}/${GH.branch}/`;
const MAX_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg':  'jpg',
  'image/png':  'png',
  'image/webp': 'webp',
  'image/gif':  'gif',
  'image/avif': 'avif'
};

function slugify(name) {
  return String(name || 'dish')
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'dish';
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: { fileSize: MAX_BYTES, files: 1 }
      });
    } catch (e) {
      return reject(new Error('Invalid multipart request'));
    }

    let fileBuffer = null;
    let fileName = '';
    let mimeType = '';
    let dishName = '';
    let tooBig = false;

    bb.on('file', (field, stream, info) => {
      fileName = info.filename || 'upload';
      mimeType = info.mimeType || '';
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('limit', () => { tooBig = true; });
      stream.on('end', () => { fileBuffer = Buffer.concat(chunks); });
    });

    bb.on('field', (name, val) => {
      if (name === 'dishName') dishName = val;
    });

    bb.on('error', (err) => reject(new Error('Multipart parse error: ' + err.message)));

    bb.on('finish', () => {
      if (tooBig)          return reject(new Error('File exceeds 5 MB limit'));
      if (!fileBuffer)     return reject(new Error('No file received'));
      if (!mimeType.startsWith('image/'))
        return reject(new Error('Uploaded file is not an image'));
      resolve({ fileBuffer, fileName, mimeType, dishName });
    });

    req.pipe(bb);
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!GH.token || !GH.owner || !GH.repo) {
    return res.status(500).json({
      ok: false,
      error: 'Server misconfigured: GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO missing'
    });
  }

  try {
    const { fileBuffer, fileName, mimeType, dishName } = await parseMultipart(req);

    // Pick extension from MIME type (safer than trusting the filename)
    const ext = MIME_EXT[mimeType] ||
                (fileName.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');

    const base = slugify(dishName || fileName.replace(/\.[^.]+$/, ''));
    const uniquePath = `${GH.folder}/${base}-${Date.now().toString(36)}.${ext}`;

    const body = {
      message: `Upload ${uniquePath}`,
      content: fileBuffer.toString('base64'),
      branch: GH.branch
    };

    const ghRes = await fetch(
      `https://api.github.com/repos/${GH.owner}/${GH.repo}/contents/${encodeURI(uniquePath)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${GH.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'tpot-uploader'
        },
        body: JSON.stringify(body)
      }
    );

    if (!ghRes.ok) {
      const err = await ghRes.json().catch(() => ({}));
      const msg = err.message || `GitHub API error: ${ghRes.status}`;
      console.error('GitHub PUT failed:', ghRes.status, msg);
      return res.status(ghRes.status).json({ ok: false, error: msg });
    }

    const publicUrl = RAW_BASE + uniquePath;
    return res.status(200).json({ ok: true, url: publicUrl, path: uniquePath });

  } catch (err) {
    console.error('Upload error:', err);
    const status = /exceeds 5 MB/i.test(err.message) ? 413 :
                   /not an image|No file|Invalid multipart/i.test(err.message) ? 400 : 500;
    return res.status(status).json({ ok: false, error: err.message || 'Upload failed' });
  }
};
