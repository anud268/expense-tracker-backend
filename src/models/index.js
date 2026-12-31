const mongoose = require('mongoose');
const { Schema } = mongoose;

const UserSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
  password: { type: String, required: true, minlength: 6, select: false },
  avatar: { type: String, default: '' },
  currency: { type: String, default: 'INR' },
  currencySymbol: { type: String, default: '₹' },
  dateFormat: { type: String, default: 'DD MMM YYYY' },
  theme: { type: String, enum: ['light', 'dark'], default: 'light' },
  notificationsEnabled: { type: Boolean, default: true },
  budgetAlertEnabled: { type: Boolean, default: true },
  resetPasswordToken: String,
  resetPasswordExpire: Date,
}, { timestamps: true });

const CategorySchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  type: { type: String, enum: ['income', 'expense', 'debit', 'credit', 'transfer', 'savings', 'all'], default: 'expense' },
  icon: { type: String, default: 'tag' },
  color: { type: String, default: '#2563eb' },
  isDefault: { type: Boolean, default: false },
}, { timestamps: true });
CategorySchema.index({ user: 1, name: 1, type: 1 });

const AccountSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  type: { type: String, enum: ['cash', 'bank', 'savings', 'current', 'credit_card', 'debit_card', 'wallet', 'other'], default: 'bank' },
  balance: { type: Number, default: 0 },
  openingBalance: { type: Number, default: 0 },
  currency: { type: String, default: 'INR' },
  color: { type: String, default: '#16a34a' },
  notes: String,
}, { timestamps: true });

const TX_TYPES = ['income', 'expense', 'debit', 'credit', 'transfer', 'savings'];
const TransactionSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  type: { type: String, enum: TX_TYPES, required: true, index: true },
  amount: { type: Number, required: true, min: [0.01, 'Amount must be positive'] },
  category: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
  account: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
  destinationAccount: { type: Schema.Types.ObjectId, ref: 'Account', default: null },
  savingsGoal: { type: Schema.Types.ObjectId, ref: 'SavingsGoal', default: null },
  date: { type: Date, default: Date.now, index: true },
  paymentMethod: { type: String, enum: ['cash', 'bank', 'card', 'upi', 'wallet', 'other'], default: 'bank' },
  description: { type: String, default: '', maxlength: 500 },
  attachment: { type: String, default: '' },
  recurringId: { type: Schema.Types.ObjectId, ref: 'RecurringTransaction', default: null },
  debt: { type: Schema.Types.ObjectId, ref: 'Debt', default: null }, // set when this txn is a debt taken (credit) or repayment (debit)
}, { timestamps: true });
TransactionSchema.index({ user: 1, date: -1 });
TransactionSchema.index({ user: 1, type: 1, date: -1 });
TransactionSchema.index({ user: 1, account: 1, date: -1 });

const BudgetSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true },
  amount: { type: Number, required: true, min: 0.01 },
  period: { type: String, enum: ['weekly', 'monthly', 'yearly'], default: 'monthly' },
  category: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
  month: { type: String, default: '' }, // YYYY-MM for monthly budgets (history)
  startDate: Date, endDate: Date, notes: String,
}, { timestamps: true });

const SavingsGoalSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true },
  targetAmount: { type: Number, required: true, min: 0.01 },
  currentAmount: { type: Number, default: 0, min: 0 },
  targetDate: Date,
  color: { type: String, default: '#16a34a' },
  icon: { type: String, default: 'target' },
  notes: String,
}, { timestamps: true });

const RecurringSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true, trim: true },
  type: { type: String, enum: TX_TYPES, required: true },
  amount: { type: Number, required: true, min: 0.01 },
  category: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
  account: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
  destinationAccount: { type: Schema.Types.ObjectId, ref: 'Account', default: null },
  savingsGoal: { type: Schema.Types.ObjectId, ref: 'SavingsGoal', default: null },
  frequency: { type: String, enum: ['daily', 'weekly', 'monthly', 'yearly'], default: 'monthly' },
  startDate: { type: Date, required: true },
  endDate: Date,
  nextDate: { type: Date, required: true, index: true },
  lastExecutedAt: Date,
  isActive: { type: Boolean, default: true },
  paymentMethod: { type: String, default: 'bank' },
  description: String,
}, { timestamps: true });

const NotificationSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true },
  message: { type: String, required: true },
  type: { type: String, enum: ['budget', 'expense', 'bill', 'recurring', 'goal', 'info'], default: 'info' },
  isRead: { type: Boolean, default: false },
  link: String,
}, { timestamps: true });
NotificationSchema.index({ user: 1, createdAt: -1 });

// A payable: money the user owes someone (borrowed / bought on credit).
// Taking a debt credits the linked account; a payment debits it (repayment).
const DebtSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  party: { type: String, default: '', trim: true, maxlength: 80 }, // person/shop owed
  amount: { type: Number, required: true, min: 0.01 },
  account: { type: Schema.Types.ObjectId, ref: 'Account', default: null }, // account the borrowed money went into (optional)
  creationTransaction: { type: Schema.Types.ObjectId, ref: 'Transaction', default: null },
  dateTaken: { type: Date, default: Date.now, index: true },
  dueDate: Date,
  notes: { type: String, default: '', maxlength: 500 },
}, { timestamps: true });
DebtSchema.index({ user: 1, dateTaken: -1 });

const DebtPaymentSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  debt: { type: Schema.Types.ObjectId, ref: 'Debt', required: true, index: true },
  amount: { type: Number, required: true, min: 0.01 },
  account: { type: Schema.Types.ObjectId, ref: 'Account', required: true }, // account the repayment came from
  transaction: { type: Schema.Types.ObjectId, ref: 'Transaction', default: null },
  date: { type: Date, default: Date.now, index: true },
  notes: { type: String, default: '', maxlength: 500 },
}, { timestamps: true });
DebtPaymentSchema.index({ user: 1, date: -1 });

module.exports = {
  User: mongoose.model('User', UserSchema),
  Category: mongoose.model('Category', CategorySchema),
  Account: mongoose.model('Account', AccountSchema),
  Transaction: mongoose.model('Transaction', TransactionSchema),
  Budget: mongoose.model('Budget', BudgetSchema),
  SavingsGoal: mongoose.model('SavingsGoal', SavingsGoalSchema),
  RecurringTransaction: mongoose.model('RecurringTransaction', RecurringSchema),
  Notification: mongoose.model('Notification', NotificationSchema),
  Debt: mongoose.model('Debt', DebtSchema),
  DebtPayment: mongoose.model('DebtPayment', DebtPaymentSchema),
  TX_TYPES,
};
