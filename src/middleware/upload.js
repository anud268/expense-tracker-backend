const multer = require('multer');
const path = require('path');
const fs = require('fs');
const dir = path.join(__dirname, '../../uploads');
fs.mkdirSync(dir, { recursive: true });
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
module.exports = upload;
