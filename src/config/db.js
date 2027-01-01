const mongoose = require('mongoose');

// Accept MONGO_URI (this app) or MONGODB_URI (common Vercel preset name).
// Trim whitespace/stray quotes from dashboard copy-paste.
function getMongoUri() {
  const raw = (process.env.MONGO_URI || '').trim() || process.env.MONGODB_URI || '';
  return raw.trim().replace(/^["']|["']$/g, '').trim();
}

// Host/db only — never log credentials.
function redact(uri) {
  try {
    const u = new URL(uri);
    return `${u.protocol}//${u.hostname}${u.pathname}`;
  } catch {
    return '(unparseable MONGO_URI)';
  }
}

async function connectDB() {
  const uri = getMongoUri();
  if (uri) {
    try {
      // Fail fast (default is 30s, which exceeds the frontend's 20s timeout
      // and masks the real cause behind a generic 500).
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
    } catch (err) {
      console.error(`MongoDB connect failed for ${redact(uri)}: ${err.name}: ${err.message}`);
      throw err;
    }
    console.log('MongoDB connected:', mongoose.connection.host);
    return mongoose.connection;
  }
  // Never fall through to the in-memory dev DB on Vercel/production:
  // mongodb-memory-server is a devDependency and cannot run there.
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
    throw new Error('MONGO_URI is not set (checked MONGO_URI and MONGODB_URI). Set it in Vercel Project Settings > Environment Variables (Production), then redeploy.');
  }
  // Dev fallback: single-node replica set (required for MongoDB transactions)
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  console.log('MongoDB (in-memory replica set, dev) connected');
  return mongoose.connection;
}
module.exports = connectDB;
module.exports.getMongoUri = getMongoUri;
module.exports.redact = redact;
