const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
// On Vercel the deployment filesystem is read-only (except /tmp), and
// uploads/ is not tracked in git — mkdirSync() there throws EROFS at import
// time, crashing the serverless function before Express/CORS ever runs
// (surfaced in the browser as a CORS error). Use /tmp on Vercel and never
// throw at import time.
let dir = process.env.VERCEL
  ? path.join(os.tmpdir(), 'uploads')
  : path.join(__dirname, '../../uploads');
try {
  fs.mkdirSync(dir, { recursive: true });
} catch {
  dir = path.join(os.tmpdir(), 'uploads');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* uploads will fail per-request, not at startup */ }
}
const storage = multer.diskStorage({
  destination: dir,
  filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`),
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/image|pdf/.test(file.mimetype) || /\.(png|jpe?g|webp|pdf)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Only image/PDF receipts allowed'));
  },
});
upload.dir = dir;
module.exports = upload;
