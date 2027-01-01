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
  try {
    await ensureDb();
  } catch (err) {
    console.error('DB connect failed:', err.message);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: false, message: 'Database connection failed' }));
    }
    return;
  }
  return app(req, res);
};
