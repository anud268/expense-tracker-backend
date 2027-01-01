require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const connectDB = require('./src/config/db');
const routes = require('./src/routes');
const { errorHandler, notFound } = require('./src/middleware/auth');

const app = express();
app.use(helmet({ crossOriginResourcePolicy: false }));

// CORS: CLIENT_URL may be a comma-separated list and may carry a trailing
// slash in the Vercel dashboard (Origin headers never do) — normalize both,
// otherwise the deployed frontend silently gets no Access-Control-Allow-Origin.
const envOrigins = (process.env.CLIENT_URL || '')
  .split(',')
  .map(o => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const allowedOrigins = new Set([
  ...envOrigins,
  'https://expense-tracker-frontend-alpha-two.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);
function isOriginAllowed(origin) {
  if (!origin) return true; // non-browser clients (curl, health checks)
  if (allowedOrigins.has(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  // This project's Vercel preview/production deployments.
  if (/^https:\/\/expense-tracker-frontend[\w-]*\.vercel\.app$/.test(origin)) return true;
  return false;
}
const corsOptions = {
  origin(origin, cb) { cb(null, isOriginAllowed(origin)); },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 204,
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions)); // explicit preflight handling
app.isOriginAllowed = isOriginAllowed;

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, max: 500, standardHeaders: true, legacyHeaders: false }));
app.use('/uploads', express.static(require('./src/middleware/upload').dir));
app.get('/api/health', (req, res) => res.json({ success: true, status: 'ok', time: new Date() }));
app.use('/api', routes);
app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 5000;
async function start() {
  await connectDB();
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}
if (require.main === module) start().catch(e => { console.error(e); process.exit(1); });
module.exports = app;
