// Vercel serverless entry point.
// server.js only calls app.listen() when run directly (require.main check),
// so on Vercel we must connect to MongoDB ourselves (cached across warm
// invocations) and then delegate the request to the Express app.
const mongoose = require('mongoose');
const app = require('../server');
const connectDB = require('../src/config/db');

let connectionPromise = null;

async function ensureDb() {
  if (mongoose.connection.readyState === 1) return;
  if (!connectionPromise) {
    connectionPromise = connectDB().catch(err => {
      connectionPromise = null; // allow retry on next invocation
      throw err;
    });
  }
  await connectionPromise;
}

module.exports = async (req, res) => {
  // Answer CORS preflight before touching the DB: gating OPTIONS on
  // ensureDb() meant a slow/failed DB connection returned a header-less
  // 500, which browsers report as a CORS error.
  if (req.method === 'OPTIONS') return app(req, res);
  try {
    await ensureDb();
  } catch (err) {
    console.error('DB connect failed:', err.name, err.message);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      const origin = req.headers && req.headers.origin;
      if (origin && app.isOriginAllowed && app.isOriginAllowed(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
      // Surface the reason (no credentials in Mongo errors) — e.g. "MONGO_URI
      // is not set…", "Authentication failed", or a server-selection timeout
      // (wrong URI in Vercel env, or Atlas Network Access blocking Vercel IPs).
      const reason = `${err.name || 'Error'}: ${(err.message || 'unknown error').replace(/\s+/g, ' ').slice(0, 220)}`;
      res.end(JSON.stringify({ success: false, message: `Database connection failed: ${reason}` }));
    }
    return;
  }
  return app(req, res);
};
