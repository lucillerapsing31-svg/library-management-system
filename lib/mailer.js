const db = require('./db');

let nodemailer = null;
try {
  // Optional dependency. When it is not installed, mail is stored in the
  // local outbox (emails.json) so the system still works offline.
  nodemailer = require('nodemailer');
} catch (err) {
  nodemailer = null;
}

function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function makeTransport() {
  if (!nodemailer || !smtpConfigured()) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

function nextEmailId(list) {
  const stamp = Date.now().toString(36).toUpperCase();
  let id = `MAIL-${stamp}`;
  let n = 1;
  while (list.some(m => m.id === id)) id = `MAIL-${stamp}-${n++}`;
  return id;
}

/**
 * Send an email. Uses SMTP when configured, otherwise writes the message to
 * the local outbox so it can be reviewed in the admin panel.
 */
async function sendMail({ to, subject, text, html }) {
  const settings = db.get('settings');
  const emails = db.get('emails');
  const record = {
    id: nextEmailId(emails),
    to: to || settings.libraryEmail,
    from: process.env.SMTP_FROM || settings.libraryEmail,
    subject,
    text,
    html: html || null,
    status: 'queued',
    transport: 'outbox',
    createdAt: new Date().toISOString(),
    sentAt: null,
    error: null
  };

  const transport = makeTransport();
  if (transport) {
    try {
      const info = await transport.sendMail({
        from: record.from,
        to: record.to,
        subject: record.subject,
        text: record.text,
        html: record.html || undefined
      });
      record.status = 'sent';
      record.transport = 'smtp';
      record.sentAt = new Date().toISOString();
      record.messageId = info.messageId;
    } catch (err) {
      record.status = 'failed';
      record.transport = 'smtp';
      record.error = err.message;
      console.log(`[email] SMTP delivery failed for ${record.to}: ${err.message}`);
    }
  } else {
    // Offline fallback — the "outbox" is the delivery channel.
    record.status = 'sent';
    record.transport = 'outbox';
    record.sentAt = new Date().toISOString();
  }

  emails.push(record);
  db.save('emails', emails);
  console.log(`[email] ${record.status.toUpperCase()} via ${record.transport} → ${record.to} · ${subject}`);
  return record;
}

module.exports = { sendMail, smtpConfigured };
