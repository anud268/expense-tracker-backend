const jwt = require('jsonwebtoken');
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
function signToken(id) { return jwt.sign({ id }, process.env.JWT_SECRET || 'dev-secret-change-me', { expiresIn: process.env.JWT_EXPIRE || '30d' }); }
const protect = asyncHandler(async (req, res, next) => {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) { const e = new Error('Not authorized, no token'); e.status = 401; throw e; }
  try {
    const decoded = jwt.verify(h.slice(7), process.env.JWT_SECRET || 'dev-secret-change-me');
    const { User } = require('../models');
    req.user = await User.findById(decoded.id).select('-password');
    if (!req.user) { const e = new Error('User not found'); e.status = 401; throw e; }
    next();
  } catch (err) { const e = new Error('Invalid token'); e.status = 401; throw e; }
});
function errorHandler(err, req, res, next) {
  let status = err.status || (err.name === 'ValidationError' ? 400 : err.code === 11000 ? 409 : 500);
  let message = err.message || 'Server error';
  if (err.name === 'ValidationError') message = Object.values(err.errors).map(e => e.message).join(', ');
  if (err.code === 11000) message = 'Duplicate value already exists';
  if (process.env.NODE_ENV === 'production' && status === 500) message = 'Server error';
  res.status(status).json({ success: false, message });
}
const notFound = (req, res) => res.status(404).json({ success: false, message: `Route not found: ${req.originalUrl}` });
module.exports = { protect, signToken, errorHandler, notFound, asyncHandler };
