/* Shared helpers for every LibBorrow page */
const API_BASE = '/api';

const Store = {
  get userId() { return localStorage.getItem('currentUserId') || ''; },
  get role() {
    const role = localStorage.getItem('userRole') || 'student';
    return role === 'user' ? 'student' : role;
  },
  get name() { return localStorage.getItem('currentUserName') || ''; },
  set(userId, role, name) {
    localStorage.setItem('currentUserId', userId);
    localStorage.setItem('userRole', role);
    if (name) localStorage.setItem('currentUserName', name);
  },
  clear() {
    localStorage.removeItem('currentUserId');
    localStorage.removeItem('userRole');
    localStorage.removeItem('currentUserName');
  }
};

function authHeaders(extra) {
  return {
    'Content-Type': 'application/json',
    'X-User-Role': Store.role,
    'X-User-Id': Store.userId,
    ...(extra || {})
  };
}

async function api(path, options = {}) {
  const opts = { ...options, headers: authHeaders(options.headers) };
  if (opts.body && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
  const res = await fetch(API_BASE + path, opts);
  const text = await res.text();
  let payload = {};
  if (text) {
    try { payload = JSON.parse(text); } catch (err) { throw new Error('The server returned an invalid response.'); }
  }
  if (!res.ok) {
    const error = new Error(payload.error || `Request failed (${res.status})`);
    error.status = res.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

function requireLogin(roles) {
  if (!Store.userId) {
    window.location.href = 'index.html';
    return false;
  }
  if (Array.isArray(roles) && roles.length && !roles.includes(Store.role)) {
    window.location.href = Store.role === 'admin' ? 'admin.html' : Store.role === 'staff' ? 'staff.html' : 'dashboard.html';
    return false;
  }
  return true;
}

function logout() {
  Store.clear();
  window.location.href = 'index.html';
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function money(amount) {
  return `₱${(Number(amount) || 0).toFixed(2)}`;
}

function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
}

function fmtDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function todayInput() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function monthInput() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function toast(message, type = 'success') {
  let host = document.getElementById('toastHost');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toastHost';
    host.className = 'toast-host';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = `app-toast app-toast-${type}`;
  el.innerHTML = `<span>${esc(message)}</span><button type="button" aria-label="Dismiss">&times;</button>`;
  el.querySelector('button').addEventListener('click', () => el.remove());
  host.appendChild(el);
  setTimeout(() => el.remove(), 5200);
}

function statusBadge(status) {
  const map = {
    ACTIVE: ['success', 'Active'],
    RETURNED: ['secondary', 'Returned'],
    OVERDUE: ['danger', 'Overdue'],
    DUE_TODAY: ['warning text-dark', 'Due today'],
    DUE_SOON: ['warning text-dark', 'Due soon'],
    PENDING: ['warning text-dark', 'Pending'],
    READY: ['info text-dark', 'Ready for pickup'],
    FULFILLED: ['success', 'Fulfilled'],
    CANCELLED: ['secondary', 'Cancelled'],
    DECLINED: ['danger', 'Declined'],
    EXPIRED: ['dark', 'Expired']
  };
  const [color, label] = map[status] || ['secondary', status || 'Unknown'];
  return `<span class="badge bg-${color}">${esc(label)}</span>`;
}

function loanBadge(loan) {
  return statusBadge(loan.computedStatus || loan.status);
}

function reservationBadge(reservation) {
  return statusBadge(reservation.status);
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value == null ? '' : value;
}

function setHtml(id, value) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = value;
}

function debounce(fn, delay = 300) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

function downloadCSV(filename, rows) {
  if (!rows || !rows.length) return toast('There is nothing to export.', 'warning');
  const csv = rows.map(row => row.map(cell => {
    const value = cell == null ? '' : String(cell);
    return `"${value.replace(/"/g, '""')}"`;
  }).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function notificationItem(notification) {
  return `<div class="notification-item ${notification.read ? '' : 'unread'}">
    <div class="d-flex justify-content-between gap-2">
      <strong>${esc(notification.title)}</strong>
      <small class="text-muted text-nowrap">${fmtDateTime(notification.createdAt)}</small>
    </div>
    <p class="mb-1 mt-1 small text-muted" style="white-space:pre-line">${esc(notification.message)}</p>
    <div class="d-flex align-items-center gap-2">
      <span class="badge bg-light text-dark border">${esc(notification.type)}</span>
      ${notification.emailSent ? '<span class="badge bg-success">Email sent</span>' : '<span class="badge bg-secondary">In-app</span>'}
      ${notification.read ? '' : `<button class="btn btn-link btn-sm p-0" onclick="markNotificationRead('${notification.id}', this)">Mark as read</button>`}
    </div>
  </div>`;
}

async function markNotificationRead(id, btn) {
  try {
    await api(`/notifications/${id}/read`, { method: 'PUT' });
    const item = btn ? btn.closest('.notification-item') : null;
    if (item) {
      item.classList.remove('unread');
      const markBtn = item.querySelector('button');
      if (markBtn) markBtn.remove();
    }
    if (typeof refreshNotifications === 'function') refreshNotifications();
    else window.location.reload();
  } catch (err) {
    toast(err.message, 'danger');
  }
}

async function loadNotificationBadge() {
  if (!Store.userId) return;
  try {
    const result = await api(`/notifications?userId=${encodeURIComponent(Store.userId)}&read=false`);
    const badge = document.getElementById('notificationBadge');
    if (badge) {
      badge.textContent = result.count;
      badge.style.display = result.count ? 'inline-block' : 'none';
    }
  } catch (err) { /* non-critical */ }
}

function libraryNavbar(active) {
  const items = [
    ['dashboard.html', 'Home', 'home'],
    ['catalog.html', 'Catalog', 'catalog'],
    ['myloans.html', 'My Loans & Reservations', 'myloans']
  ];
  return `<nav class="navbar navbar-expand-lg navbar-dark bg-primary sticky-top">
    <div class="container">
      <a class="navbar-brand" href="dashboard.html">📚 LibBorrow</a>
      <button class="navbar-toggler" type="button" data-bs-toggle="collapse" data-bs-target="#mainNav">
        <span class="navbar-toggler-icon"></span>
      </button>
      <div class="collapse navbar-collapse" id="mainNav">
        <ul class="navbar-nav me-auto">
          ${items.map(([href, label, key]) => `<li class="nav-item"><a class="nav-link ${active === key ? 'active' : ''}" href="${href}">${label}</a></li>`).join('')}
        </ul>
        <div class="d-flex align-items-center gap-2">
          <a href="myloans.html#notifications" class="btn btn-outline-light btn-sm position-relative">
            🔔 Notifications
            <span id="notificationBadge" class="badge bg-danger position-absolute top-0 start-100 translate-middle" style="display:none">0</span>
          </a>
          <span class="text-white small d-none d-lg-inline">${esc(Store.userId)}</span>
          <button class="btn btn-outline-light btn-sm" onclick="logout()">Logout</button>
        </div>
      </div>
    </div>
  </nav>`;
}

function staffNavbar(active) {
  const items = [
    ['staff.html', 'Circulation Desk', 'desk']
  ];
  return `<nav class="navbar navbar-expand-lg navbar-dark bg-dark sticky-top">
    <div class="container">
      <a class="navbar-brand" href="staff.html">📚 LibBorrow — Staff</a>
      <div class="d-flex align-items-center gap-2">
        <span class="text-white small">${esc(Store.userId)} · Staff</span>
        <button class="btn btn-outline-light btn-sm" onclick="logout()">Logout</button>
      </div>
    </div>
  </nav>`;
}

function adminNavbar(active) {
  return `<nav class="navbar navbar-expand-lg navbar-dark bg-dark sticky-top">
    <div class="container-fluid px-4">
      <a class="navbar-brand" href="admin.html">⚙️ LibBorrow — Admin</a>
      <div class="d-flex align-items-center gap-2">
        <span class="text-white small">${esc(Store.userId)} · Administrator</span>
        <button class="btn btn-outline-light btn-sm" onclick="logout()">Logout</button>
      </div>
    </div>
  </nav>`;
}
