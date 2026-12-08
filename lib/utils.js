const DAY = 24 * 60 * 60 * 1000;

function startOfDay(value) {
  const d = new Date(value);
  d.setHours(0, 0, 0, 0);
  return d;
}

function dateKey(value = new Date()) {
  const d = new Date(value);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function monthKey(value = new Date()) {
  return dateKey(value).slice(0, 7);
}

function inRange(value, from, to) {
  if (!value) return false;
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) return false;
  return t >= from.getTime() && t <= to.getTime();
}

function daysOverdue(loan) {
  if (!loan || loan.status === 'RETURNED') return 0;
  const today = startOfDay(new Date());
  const due = startOfDay(loan.dueDate);
  const diff = Math.floor((today - due) / DAY);
  return diff > 0 ? diff : 0;
}

function daysUntilDue(loan) {
  const today = startOfDay(new Date());
  const due = startOfDay(loan.dueDate);
  return Math.round((due - today) / DAY);
}

function currentFine(loan, rate) {
  if (!loan) return 0;
  if (loan.status === 'RETURNED') return Number(loan.fine) || 0;
  return daysOverdue(loan) * (Number(rate) || 0);
}

function outstandingFine(loan, rate) {
  const fine = loan.status === 'RETURNED' ? Number(loan.fine) || 0 : currentFine(loan, rate);
  const paid = Number(loan.finePaid) || 0;
  return Math.max(0, fine - paid);
}

function loanStatus(loan) {
  if (loan.status === 'RETURNED') return 'RETURNED';
  const d = daysUntilDue(loan);
  if (d < 0) return 'OVERDUE';
  if (d === 0) return 'DUE_TODAY';
  if (d <= 3) return 'DUE_SOON';
  return 'ACTIVE';
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pesos(amount) {
  return `₱${(Number(amount) || 0).toFixed(2)}`;
}

module.exports = {
  DAY,
  startOfDay,
  dateKey,
  monthKey,
  inRange,
  daysOverdue,
  daysUntilDue,
  currentFine,
  outstandingFine,
  loanStatus,
  escapeHtml,
  pesos
};
