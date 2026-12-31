const express = require('express');
const { protect } = require('../middleware/auth');
const upload = require('../middleware/upload');
const auth = require('../controllers/authController');
const tx = require('../controllers/transactionController');
const misc = require('../controllers/miscController');
const { dashboard } = require('../controllers/dashboardController');
const reports = require('../controllers/reportController');
const debtCtrl = require('../controllers/debtController');
const monthly = require('../controllers/monthlyController');

const r = express.Router();
// Auth (public)
r.post('/auth/register', auth.register);
r.post('/auth/login', auth.login);
r.post('/auth/forgot-password', auth.forgotPassword);
r.post('/auth/reset-password/:token', auth.resetPassword);
// Protected
r.use(protect);
r.get('/auth/me', auth.me);
r.put('/users/profile', auth.updateProfile);
r.put('/users/change-password', auth.changePassword);
r.get('/users/backup', auth.backup);
r.get('/search', misc.globalSearch);
r.get('/dashboard', dashboard);

// Transactions (+ attachment upload)
r.get('/transactions/calendar', tx.calendar);
r.get('/transactions', tx.list);
r.get('/transactions/:id', tx.getOne);
r.post('/transactions', upload.single('attachment'), tx.create);
r.put('/transactions/:id', upload.single('attachment'), tx.update);
r.delete('/transactions/:id', tx.remove);

// CRUD resources
function resource(path, ctrl) {
  r.get(path, ctrl.list); r.get(`${path}/:id`, ctrl.getOne);
  r.post(path, ctrl.create); r.put(`${path}/:id`, ctrl.update); r.delete(`${path}/:id`, ctrl.remove);
}
resource('/accounts', misc.accounts);
resource('/categories', misc.categories);
resource('/budgets', misc.budgets);
resource('/savings-goals', misc.goals);
resource('/recurring-transactions', misc.recurring);
r.post('/savings-goals/:id/add-money', misc.goalAddMoney);
r.post('/savings-goals/:id/withdraw', misc.goalWithdraw);
r.get('/recurring-transactions/:id/history', misc.recurringHistory);

// Debts (payables) + monthly book
r.get('/monthly/summary', monthly.summary);
resource('/debts', debtCtrl.debts);
r.post('/debts/:id/payments', debtCtrl.addPayment);
r.get('/debts/:id/payments', debtCtrl.listPayments);

// Notifications
r.get('/notifications', misc.notifications.list);
r.put('/notifications/read-all', misc.notifications.markAllRead);
r.put('/notifications/:id/read', misc.notifications.markRead);
r.delete('/notifications/:id', misc.notifications.remove);

// Reports & exports (also used by Transactions page)
r.get('/reports/summary', reports.summary);
r.get('/reports/export/csv', reports.exportCSV);
r.get('/reports/export/excel', reports.exportExcel);
r.get('/reports/export/pdf', reports.exportPDF);
r.get('/transactions/export/csv', reports.exportCSV);
r.get('/transactions/export/excel', reports.exportExcel);

module.exports = r;
