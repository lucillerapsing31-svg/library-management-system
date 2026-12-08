const db = require('./db');
const { sendMail } = require('./mailer');
const { dateKey, daysOverdue, daysUntilDue, currentFine, pesos, escapeHtml } = require('./utils');

function slug(value) {
  return String(value || 'user').toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') || 'user';
}

function ensureUser(userId, extra = {}) {
  if (!userId) return null;
  const users = db.get('users');
  let user = users.find(u => u.userId === userId);
  if (!user) {
    user = {
      userId,
      name: extra.name || userId,
      email: extra.email || `${slug(userId)}@student.libborrow.local`,
      role: extra.role || 'student',
      course: extra.course || '',
      password: extra.password || '1234',
      createdAt: new Date().toISOString()
    };
    users.push(user);
    db.save('users', users);
  } else {
    let changed = false;
    if (extra.email && user.email !== extra.email) {
      user.email = extra.email;
      changed = true;
    }
    if (extra.name && user.name !== extra.name) {
      user.name = extra.name;
      changed = true;
    }
    if (extra.password && user.password !== extra.password) {
      user.password = extra.password;
      changed = true;
    } else if (!user.password) {
      // Walk-in accounts are created by the checkout notification. Give them the
      // default password so the student can still sign in and track their loans.
      user.password = '1234';
      changed = true;
    }
    if (changed) db.save('users', users);
  }
  return user;
}

function addNotification({ userId, type, title, message, dedupeKey, meta = {} }) {
  const notifications = db.get('notifications');
  if (dedupeKey && notifications.some(n => n.dedupeKey === dedupeKey)) {
    return null;
  }
  const notification = {
    id: `NTF-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    userId,
    type,
    title,
    message,
    read: false,
    channel: 'in-app',
    emailSent: false,
    emailId: null,
    emailTo: null,
    dedupeKey: dedupeKey || null,
    meta,
    createdAt: new Date().toISOString()
  };
  notifications.push(notification);
  db.save('notifications', notifications);
  return notification;
}

async function notifyUser({ userId, type, title, message, dedupeKey, emailSubject, emailText, meta = {} }) {
  const notification = addNotification({ userId, type, title, message, dedupeKey, meta });
  if (!notification) return null;

  const settings = db.get('settings');
  const user = ensureUser(userId);
  if (settings.emailNotifications !== false && user && user.email) {
    const text = emailText || `${message}\n\n— ${settings.libraryName} Library\n${settings.contact}`;
    const record = await sendMail({
      to: user.email,
      subject: emailSubject || title,
      text,
      html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto">
        <h2 style="color:#0d6efd;margin-bottom:4px">${escapeHtml(settings.libraryName)}</h2>
        <p style="color:#6c757d;margin-top:0">${escapeHtml(settings.tagline || '')}</p>
        <h3 style="margin-bottom:8px">${escapeHtml(title)}</h3>
        <p style="white-space:pre-line;line-height:1.5">${escapeHtml(message)}</p>
        <hr style="border:none;border-top:1px solid #dee2e6;margin:20px 0">
        <p style="color:#6c757d;font-size:13px">${escapeHtml(settings.hours || '').replace(/\n/g, '<br>')}<br>${escapeHtml(settings.contact || '')}</p>
      </div>`
    });
    notification.emailSent = true;
    notification.emailId = record.id;
    notification.emailTo = record.to;
    notification.channel = 'email+in-app';
    const list = db.get('notifications');
    const idx = list.findIndex(n => n.id === notification.id);
    if (idx !== -1) {
      list[idx] = notification;
      db.save('notifications', list);
    }
  }
  return notification;
}

async function notifyReservationReady(reservation) {
  const settings = db.get('settings');
  const book = db.get('books').find(b => String(b.bookId || '').toLowerCase() === String(reservation.bookId || '').toLowerCase());
  const title = book ? book.title : reservation.title;
  return notifyUser({
    userId: reservation.userId,
    type: 'RESERVATION_READY',
    title: `Reservation ready for pickup: ${title}`,
    message: `Good news! Your reservation ${reservation.code} for "${title}" is now ready.\n\nPlease claim it at the Circulation Desk within ${settings.reservationHoldDays || 3} day(s). Bring your student ID.`,
    dedupeKey: `reservation-ready:${reservation.id}`,
    emailSubject: `[${settings.libraryName}] Reservation ${reservation.code} is ready`,
    meta: { reservationId: reservation.id, bookId: reservation.bookId }
  });
}

async function runScan() {
  const settings = db.get('settings');
  const rate = settings.finePerDay || 5;
  const loans = db.get('loans');
  const reservations = db.get('reservations');
  const now = new Date();
  const today = dateKey(now);
  const summary = { overdue: 0, dueToday: 0, dueSoon: 0, expiredReservations: 0, emails: 0, notifications: 0 };

  for (const loan of loans) {
    if (loan.status !== 'ACTIVE') continue;
    const daysLeft = daysUntilDue(loan);
    const fine = currentFine(loan, rate);

    if (daysLeft < 0) {
      summary.overdue++;
      const n = await notifyUser({
        userId: loan.userId,
        type: 'OVERDUE',
        title: `Overdue book: ${loan.title}`,
        message: `Your borrowed book "${loan.title}" is ${Math.abs(daysLeft)} day(s) overdue.\n\nCurrent fine: ${pesos(fine)} (${pesos(rate)} per day).\nPlease return it at the Circulation Desk as soon as possible.`,
        dedupeKey: `overdue:${loan.loanId}:${today}`,
        emailSubject: `[${settings.libraryName}] Overdue notice — ${loan.title}`,
        meta: { loanId: loan.loanId, bookId: loan.bookId, daysOverdue: Math.abs(daysLeft), fine }
      });
      if (n) { summary.notifications++; if (n.emailSent) summary.emails++; }
    } else if (daysLeft === 0) {
      summary.dueToday++;
      const n = await notifyUser({
        userId: loan.userId,
        type: 'DUE_TODAY',
        title: `Due today: ${loan.title}`,
        message: `Reminder: "${loan.title}" is due today.\n\nPlease return it at the Circulation Desk to avoid a ${pesos(rate)} per day fine.`,
        dedupeKey: `due-today:${loan.loanId}:${today}`,
        emailSubject: `[${settings.libraryName}] Due today — ${loan.title}`,
        meta: { loanId: loan.loanId, bookId: loan.bookId, fine: 0 }
      });
      if (n) { summary.notifications++; if (n.emailSent) summary.emails++; }
    } else if (daysLeft <= 3) {
      summary.dueSoon++;
      const n = await notifyUser({
        userId: loan.userId,
        type: 'DUE_SOON',
        title: `Due in ${daysLeft} day(s): ${loan.title}`,
        message: `Reminder: "${loan.title}" is due in ${daysLeft} day(s) (${new Date(loan.dueDate).toLocaleDateString('en-PH', { dateStyle: 'long' })}).\n\nReturn or renew it at the Circulation Desk to avoid fines.`,
        dedupeKey: `due-soon:${loan.loanId}:${today}`,
        emailSubject: `[${settings.libraryName}] Reminder — ${loan.title} is due in ${daysLeft} day(s)`,
        meta: { loanId: loan.loanId, bookId: loan.bookId, daysLeft }
      });
      if (n) { summary.notifications++; if (n.emailSent) summary.emails++; }
    }
  }

  // Expire reservations that were marked ready but never claimed.
  const holdDays = Number(settings.reservationHoldDays) || 3;
  let reservationsChanged = false;
  for (const reservation of reservations) {
    if (reservation.status !== 'READY' || !reservation.readyAt) continue;
    const readyAt = new Date(reservation.readyAt);
    const age = Math.floor((now - readyAt) / (24 * 60 * 60 * 1000));
    if (age >= holdDays) {
      reservation.status = 'EXPIRED';
      reservation.expiredAt = now.toISOString();
      reservation.updatedAt = now.toISOString();
      reservationsChanged = true;
      summary.expiredReservations++;
      const n = await notifyUser({
        userId: reservation.userId,
        type: 'RESERVATION_EXPIRED',
        title: `Reservation expired: ${reservation.title}`,
        message: `Your reservation ${reservation.code} for "${reservation.title}" has expired because it was not claimed within ${holdDays} day(s). You may reserve the book again if copies are still available.`,
        dedupeKey: `reservation-expired:${reservation.id}`,
        emailSubject: `[${settings.libraryName}] Reservation ${reservation.code} expired`,
        meta: { reservationId: reservation.id, bookId: reservation.bookId }
      });
      if (n) { summary.notifications++; if (n.emailSent) summary.emails++; }
    }
  }
  if (reservationsChanged) db.save('reservations', reservations);

  return { scannedAt: now.toISOString(), date: today, summary };
}

module.exports = { ensureUser, addNotification, notifyUser, notifyReservationReady, runScan };
