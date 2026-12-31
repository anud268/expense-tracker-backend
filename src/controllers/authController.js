const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { User, Category, Account, Notification } = require('../models');
const { signToken, asyncHandler } = require('../middleware/auth');

const DEFAULT_CATS = [
  ['Salary', 'income', '#16a34a', 'briefcase'], ['Freelance Income', 'income', '#0891b2', 'laptop'],
  ['Business Income', 'income', '#7c3aed', 'store'], ['Bonus', 'income', '#db2777', 'gift'],
  ['Interest', 'income', '#059669', 'percent'], ['Other Income', 'income', '#64748b', 'plus-circle'],
  ['Food', 'expense', '#ea580c', 'utensils'], ['Shopping', 'expense', '#db2777', 'shopping-bag'],
  ['Travel', 'expense', '#2563eb', 'plane'], ['Petrol', 'expense', '#d97706', 'fuel'],
  ['Rent', 'expense', '#7c3aed', 'home'], ['Electricity', 'expense', '#eab308', 'zap'],
  ['Internet', 'expense', '#0891b2', 'wifi'], ['Medical', 'expense', '#dc2626', 'heart-pulse'],
  ['Education', 'expense', '#4f46e5', 'graduation-cap'], ['Entertainment', 'expense', '#9333ea', 'clapperboard'],
  ['Other Expenses', 'expense', '#64748b', 'receipt'],
];
async function seedDefaults(userId) {
  await Category.insertMany(DEFAULT_CATS.map(([name, type, color, icon]) => ({ user: userId, name, type, color, icon, isDefault: true })));
  await Account.create({ user: userId, name: 'Cash Wallet', type: 'cash', balance: 0, openingBalance: 0, color: '#16a34a' });
  await Account.create({ user: userId, name: 'Primary Bank Account', type: 'bank', balance: 0, openingBalance: 0, color: '#2563eb' });
}
function pub(u) { return { id: u._id, name: u.name, email: u.email, currency: u.currency, currencySymbol: u.currencySymbol, dateFormat: u.dateFormat, theme: u.theme, notificationsEnabled: u.notificationsEnabled, budgetAlertEnabled: u.budgetAlertEnabled, avatar: u.avatar }; }

const register = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) { const e = new Error('Name, email and password required'); e.status = 400; throw e; }
  if (password.length < 6) { const e = new Error('Password must be at least 6 characters'); e.status = 400; throw e; }
  if (await User.findOne({ email: email.toLowerCase() })) { const e = new Error('Email already registered'); e.status = 409; throw e; }
  const hashed = await bcrypt.hash(password, 10);
  const user = await User.create({ name, email: email.toLowerCase(), password: hashed });
  await seedDefaults(user._id);
  res.status(201).json({ success: true, token: signToken(user._id), user: pub(user) });
});

const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const user = await User.findOne({ email: (email || '').toLowerCase() }).select('+password');
  if (!user || !(await bcrypt.compare(password || '', user.password))) { const e = new Error('Invalid email or password'); e.status = 401; throw e; }
  res.json({ success: true, token: signToken(user._id), user: pub(user) });
});

const me = asyncHandler(async (req, res) => res.json({ success: true, user: pub(req.user) }));

const updateProfile = asyncHandler(async (req, res) => {
  const allowed = ['name', 'currency', 'currencySymbol', 'dateFormat', 'theme', 'notificationsEnabled', 'budgetAlertEnabled'];
  allowed.forEach(k => { if (req.body[k] !== undefined) req.user[k] = req.body[k]; });
  await req.user.save();
  res.json({ success: true, user: pub(req.user) });
});

const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const user = await User.findById(req.user._id).select('+password');
  if (!(await bcrypt.compare(currentPassword || '', user.password))) { const e = new Error('Current password incorrect'); e.status = 400; throw e; }
  if (!newPassword || newPassword.length < 6) { const e = new Error('New password must be at least 6 characters'); e.status = 400; throw e; }
  user.password = await bcrypt.hash(newPassword, 10);
  await user.save();
  res.json({ success: true, message: 'Password updated' });
});

const forgotPassword = asyncHandler(async (req, res) => {
  const user = await User.findOne({ email: (req.body.email || '').toLowerCase() });
  if (!user) return res.json({ success: true, message: 'If that email exists, a reset link has been sent' });
  const token = crypto.randomBytes(32).toString('hex');
  user.resetPasswordToken = crypto.createHash('sha256').update(token).digest('hex');
  user.resetPasswordExpire = Date.now() + 60 * 60 * 1000;
  await user.save();
  let emailed = false;
  if (process.env.SMTP_HOST) {
    try {
      const nodemailer = require('nodemailer');
      const t = nodemailer.createTransport({ host: process.env.SMTP_HOST, port: process.env.SMTP_PORT || 587, auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined });
      await t.sendMail({ from: process.env.SMTP_FROM || 'no-reply@app.local', to: user.email, subject: 'Reset your password', text: `Reset token (valid 1 hour): ${token}` });
      emailed = true;
    } catch (e) { console.error('mail failed', e.message); }
  }
  const payload = { success: true, message: 'Password reset instructions sent' };
  // Dev convenience when no SMTP is configured: surface the token so the flow is testable end-to-end.
  if (!emailed && process.env.NODE_ENV !== 'production') payload.resetToken = token;
  res.json(payload);
});

const resetPassword = asyncHandler(async (req, res) => {
  const hashed = crypto.createHash('sha256').update(req.params.token).digest('hex');
  const user = await User.findOne({ resetPasswordToken: hashed, resetPasswordExpire: { $gt: Date.now() } });
  if (!user) { const e = new Error('Invalid or expired reset token'); e.status = 400; throw e; }
  if (!req.body.password || req.body.password.length < 6) { const e = new Error('Password must be at least 6 characters'); e.status = 400; throw e; }
  user.password = await bcrypt.hash(req.body.password, 10);
  user.resetPasswordToken = undefined; user.resetPasswordExpire = undefined;
  await user.save();
  res.json({ success: true, token: signToken(user._id), user: pub(user), message: 'Password reset successful' });
});

const backup = asyncHandler(async (req, res) => {
  const user = req.user._id;
  const data = {};
  for (const [k, M] of Object.entries({ accounts: Account, categories: Category })) data[k] = await M.find({ user });
  const { Transaction, Budget, SavingsGoal, RecurringTransaction } = require('../models');
  data.transactions = await Transaction.find({ user });
  data.budgets = await Budget.find({ user });
  data.savingsGoals = await SavingsGoal.find({ user });
  data.recurring = await RecurringTransaction.find({ user });
  res.json({ success: true, exportedAt: new Date(), data });
});

module.exports = { register, login, me, updateProfile, changePassword, forgotPassword, resetPassword, backup, seedDefaults, DEFAULT_CATS };
