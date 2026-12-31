const mongoose = require('mongoose');
async function connectDB() {
  if (process.env.MONGO_URI) {
    await mongoose.connect(process.env.MONGO_URI);
    console.log('MongoDB connected:', mongoose.connection.host);
    return mongoose.connection;
  }
  if (process.env.NODE_ENV === 'production') throw new Error('MONGO_URI is required in production');
  // Dev fallback: single-node replica set (required for MongoDB transactions)
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  console.log('MongoDB (in-memory replica set, dev) connected');
  return mongoose.connection;
}
module.exports = connectDB;
