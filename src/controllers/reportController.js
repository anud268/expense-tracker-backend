const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const { Transaction } = require('../models');
const { asyncHandler } = require('../middleware/auth');
const { parseRange, round2 } = require('../utils/finance');
const { materializeDue } = require('../services/recurringService');

async function fetchTxns(userId, query) {
  await materializeDue(userId);
  const { from, to } = parseRange(query);
  const q = { user: userId, date: { $gte: from, $lte: to } };
  if (query.type) q.type = query.type;
  if (query.category) q.category = query.category;
  if (query.account) q.account = query.account;
  return Transaction.find(q).populate('category account destinationAccount', 'name').sort('date').lean();
}

function toCSV(rows) {
  const head = ['Date', 'Title', 'Type', 'Amount', 'Category', 'Account', 'Destination', 'Payment Method', 'Description'];
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [head.map(esc).join(',')];
  rows.forEach(r => lines.push([r.date?.toISOString().slice(0, 10), r.title, r.type, r.amount, r.category?.name || '', r.account?.name || '', r.destinationAccount?.name || '', r.paymentMethod, r.description || ''].map(esc).join(',')));
  return lines.join('\n');
}

const summary = asyncHandler(async (req, res) => {
  const rows = await fetchTxns(req.user._id, req.query);
  const byType = {}; rows.forEach(r => { byType[r.type] = round2((byType[r.type] || 0) + r.amount); });
  const byCategory = {}; rows.forEach(r => { const k = r.category?.name || 'Uncategorized'; byCategory[k] = round2((byCategory[k] || 0) + r.amount); });
  const byAccount = {}; rows.forEach(r => { const k = r.account?.name || 'Unknown'; byAccount[k] = round2((byAccount[k] || 0) + r.amount); });
  res.json({ success: true, data: { transactions: rows, byType, byCategory, byAccount, totals: { income: byType.income || 0, expense: byType.expense || 0, debit: byType.debit || 0, credit: byType.credit || 0, savings: byType.savings || 0, transfer: byType.transfer || 0, count: rows.length } } });
});

const exportCSV = asyncHandler(async (req, res) => {
  const rows = await fetchTxns(req.user._id, req.query);
  res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename=transactions.csv');
  res.send(toCSV(rows));
});

const exportExcel = asyncHandler(async (req, res) => {
  const rows = await fetchTxns(req.user._id, req.query);
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Transactions');
  ws.columns = [{ header: 'Date', key: 'date', width: 12 }, { header: 'Title', key: 'title', width: 28 }, { header: 'Type', key: 'type', width: 12 }, { header: 'Amount', key: 'amount', width: 14 }, { header: 'Category', key: 'cat', width: 18 }, { header: 'Account', key: 'acc', width: 20 }, { header: 'Payment', key: 'pay', width: 12 }, { header: 'Description', key: 'desc', width: 30 }];
  rows.forEach(r => ws.addRow({ date: r.date, title: r.title, type: r.type, amount: r.amount, cat: r.category?.name || '', acc: r.account?.name || '', pay: r.paymentMethod, desc: r.description || '' }));
  ws.getColumn('date').numFmt = 'yyyy-mm-dd';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename=transactions.xlsx');
  await wb.xlsx.write(res); res.end();
});

const exportPDF = asyncHandler(async (req, res) => {
  const rows = await fetchTxns(req.user._id, req.query);
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', 'attachment; filename=report.pdf');
  const doc = new PDFDocument({ margin: 40 });
  doc.pipe(res);
  doc.fontSize(18).text('Personal Finance Report', { align: 'center' });
  doc.fontSize(10).text(`Generated ${new Date().toLocaleString()} for ${req.user.name}`, { align: 'center' });
  doc.moveDown();
  const totals = {}; rows.forEach(r => { totals[r.type] = (totals[r.type] || 0) + r.amount; });
  doc.fontSize(12).text('Summary by Type'); doc.fontSize(10);
  Object.entries(totals).forEach(([k, v]) => doc.text(`${k}: ${round2(v)}`));
  doc.moveDown().fontSize(12).text('Transactions'); doc.fontSize(9);
  rows.slice(0, 500).forEach(r => doc.text(`${r.date.toISOString().slice(0, 10)}  ${r.title}  [${r.type}]  ${r.amount}  ${r.category?.name || ''}`));
  doc.end();
});

module.exports = { summary, exportCSV, exportExcel, exportPDF, fetchTxns, toCSV };
