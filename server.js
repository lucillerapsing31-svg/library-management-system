const express = require('express');
const cors = require('cors');
const path = require('path');
const db = require('./lib/db');
const notify = require('./lib/notify');
const { sendMail } = require('./lib/mailer');
const {
  dateKey,
  monthKey,
  startOfDay,
  inRange,
  daysOverdue,
  daysUntilDue,
  currentFine,
  outstandingFine,
  loanStatus,
  pesos
} = require('./lib/utils');

const app = express();
const PORT = process.env.PORT || 3000;

db.init();

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function settings() {
  return db.get('settings');
}

function fineRate() {
  return Number(settings().finePerDay) || 5;
}

function actorRole(req) {
  const raw = String(req.get('X-User-Role') || req.query.role || (req.body && req.body.role) || '').toLowerCase();
  if (raw === 'user' || raw === 'student') return 'student';
  return raw;
}

function isStaff(req) {
  const role = actorRole(req);
  return role === 'staff' || role === 'admin';
}

function isAdmin(req) {
  return actorRole(req) === 'admin';
}

function deny(res, message = 'You do not have permission to perform this action.') {
  return res.status(403).json({ success: false, error: message });
}

function enrichLoan(loan) {
  const rate = fineRate();
  const status = loanStatus(loan);
  return {
    ...loan,
    computedStatus: status,
    daysOverdue: daysOverdue(loan),
    daysUntilDue: daysUntilDue(loan),
    currentFine: currentFine(loan, rate),
    outstandingFine: outstandingFine(loan, rate),
    finePaid: Number(loan.finePaid) || 0,
    dueDateLabel: loan.dueDate ? new Date(loan.dueDate).toLocaleDateString('en-PH', { dateStyle: 'long' }) : null
  };
}

function enrichReservation(reservation) {
  const books = db.get('books');
  const users = db.get('users');
  const book = findBook(books, reservation.bookId);
  const user = users.find(u => u.userId === reservation.userId);
  const reservations = db.get('reservations');
  const queue = reservations
    .filter(r => r.bookId === reservation.bookId && ['PENDING', 'READY'].includes(r.status) && new Date(r.createdAt) < new Date(reservation.createdAt))
    .length;
  return {
    ...reservation,
    title: (book && book.title) || reservation.title,
    author: (book && book.author) || reservation.author,
    category: (book && book.category) || reservation.category,
    availableCopies: book ? book.availableCopies : 0,
    userName: user ? user.name : reservation.userId,
    userEmail: user ? user.email : null,
    queuePosition: ['PENDING', 'READY'].includes(reservation.status) ? queue + 1 : null,
    createdAtLabel: reservation.createdAt ? new Date(reservation.createdAt).toLocaleString('en-PH') : null
  };
}

function matchesQuery(value, q) {
  if (!q) return true;
  return String(value || '').toLowerCase().includes(q);
}

function findBook(books, bookId) {
  const needle = String(bookId || '').trim().toLowerCase();
  if (!needle) return undefined;
  return books.find(b => String(b.bookId || '').toLowerCase() === needle);
}

function generateBookId(books) {
  const highest = books.reduce((max, book) => {
    const match = String(book.bookId || '').match(/^BK-(\d+)$/i);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `BK-${String(highest + 1).padStart(3, '0')}`;
}

function filterTransactions(items, q, extraFields = []) {
  if (!q) return items;
  return items.filter(item =>
    matchesQuery(item.userId, q) ||
    matchesQuery(item.title, q) ||
    matchesQuery(item.bookId, q) ||
    matchesQuery(item.category, q) ||
    matchesQuery(item.loanId, q) ||
    matchesQuery(item.code, q) ||
    extraFields.some(field => matchesQuery(item[field], q))
  );
}

function addHistory(reservation, status, note) {
  reservation.history = reservation.history || [];
  reservation.history.push({ status, at: new Date().toISOString(), note: note || '' });
}

/* ------------------------------------------------------------------ */
/* Health & settings                                                   */
/* ------------------------------------------------------------------ */

app.get('/api/health', (req, res) => {
  res.json({ success: true, status: 'ok', time: new Date().toISOString() });
});

app.get('/api/settings', (req, res) => {
  res.json({ success: true, data: settings() });
});

app.put('/api/settings', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can update library settings.');
  const current = settings();
  const allowed = ['libraryName', 'tagline', 'finePerDay', 'loanDays', 'maxBooks', 'maxReservations', 'reservationHoldDays', 'emailNotifications', 'libraryEmail', 'hours', 'contact', 'address', 'rules'];
  for (const key of allowed) {
    if (key in req.body) current[key] = req.body[key];
  }
  for (const key of ['finePerDay', 'loanDays', 'maxBooks', 'maxReservations', 'reservationHoldDays']) {
    if (key in current) current[key] = Math.max(0, Number(current[key]) || 0);
  }
  current.updatedAt = new Date().toISOString();
  db.save('settings', current);
  res.json({ success: true, data: current, message: 'Settings saved successfully.' });
});

/* ------------------------------------------------------------------ */
/* Auth & users                                                        */
/* ------------------------------------------------------------------ */

app.post('/api/auth/login', (req, res) => {
  const { userId, password } = req.body || {};
  if (!userId || !password) {
    return res.status(400).json({ success: false, error: 'User ID and password are required.' });
  }

  const users = db.get('users');
  const user = users.find(u => u.userId.toLowerCase() === String(userId).trim().toLowerCase());

  // Accounts are created by the librarian; visitors cannot self-register as staff/admin.
  if (!user) {
    return res.status(401).json({ success: false, error: 'User ID not found. Please contact the librarian.' });
  }
  if (!user.password) {
    return res.status(403).json({ success: false, error: 'This account has no password yet. Please ask the librarian to set one.' });
  }
  if (password !== user.password) {
    return res.status(401).json({ success: false, error: 'Incorrect password.' });
  }

  const { password: _pw, ...safe } = user;
  res.json({ success: true, data: safe, message: 'Signed in successfully.' });
});

app.get('/api/users', (req, res) => {
  if (!isStaff(req)) return deny(res);
  const q = String(req.query.q || '').toLowerCase();
  const role = String(req.query.role || '').toLowerCase();
  let users = db.get('users');
  if (role) users = users.filter(u => u.role === role);
  if (q) users = users.filter(u => matchesQuery(u.userId, q) || matchesQuery(u.name, q) || matchesQuery(u.email, q) || matchesQuery(u.course, q));
  res.json({ success: true, count: users.length, data: users.map(({ password, ...u }) => u) });
});

app.get('/api/users/:userId', (req, res) => {
  const user = db.get('users').find(u => u.userId === req.params.userId);
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
  const loans = db.get('loans').filter(l => l.userId === user.userId);
  const rate = fineRate();
  const active = loans.filter(l => l.status === 'ACTIVE');
  const { password, ...safe } = user;
  res.json({
    success: true,
    data: {
      ...safe,
      stats: {
        activeLoans: active.length,
        returnedLoans: loans.filter(l => l.status === 'RETURNED').length,
        currentFines: active.reduce((sum, l) => sum + currentFine(l, rate), 0),
        outstandingFines: loans.reduce((sum, l) => sum + outstandingFine(l, rate), 0),
        reservations: db.get('reservations').filter(r => r.userId === user.userId && ['PENDING', 'READY'].includes(r.status)).length
      }
    }
  });
});

app.post('/api/users', (req, res) => {
  if (!isStaff(req)) return deny(res);
  const { userId, name, email, role, course, password } = req.body || {};
  if (!userId) return res.status(400).json({ success: false, error: 'User ID is required.' });
  const users = db.get('users');
  if (users.some(u => u.userId.toLowerCase() === String(userId).toLowerCase())) {
    return res.status(409).json({ success: false, error: 'A user with this ID already exists.' });
  }
  const user = {
    userId: String(userId).trim(),
    name: name || userId,
    email: email || `${String(userId).toLowerCase().replace(/[^a-z0-9]+/g, '.')}@student.libborrow.local`,
    role: ['student', 'staff', 'admin'].includes(role) ? role : 'student',
    course: course || '',
    password: password || '1234',
    createdAt: new Date().toISOString()
  };
  users.push(user);
  db.save('users', users);
  const { password: _pw, ...safe } = user;
  const message = password
    ? 'User created successfully.'
    : 'User created successfully. Default password: 1234';
  res.status(201).json({ success: true, data: safe, message });
});

app.put('/api/users/:userId', (req, res) => {
  if (!isStaff(req)) return deny(res);
  const users = db.get('users');
  const user = users.find(u => u.userId === req.params.userId);
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
  for (const key of ['name', 'email', 'role', 'course', 'password']) {
    if (key in req.body && req.body[key] !== '') user[key] = req.body[key];
  }
  db.save('users', users);
  const { password: _pw, ...safe } = user;
  res.json({ success: true, data: safe, message: 'User updated successfully.' });
});

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */

app.get('/api/categories', (req, res) => {
  const books = db.get('books');
  const categories = db.get('categories').map(cat => {
    const owned = books.filter(b => b.category === cat.name);
    return {
      ...cat,
      bookCount: owned.length,
      copies: owned.reduce((sum, b) => sum + (Number(b.copies) || 0), 0),
      availableCopies: owned.reduce((sum, b) => sum + (Number(b.availableCopies) || 0), 0)
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  res.json({ success: true, count: categories.length, data: categories });
});

app.post('/api/categories', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can manage categories.');
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ success: false, error: 'Category name is required.' });
  const categories = db.get('categories');
  if (categories.some(c => c.name.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ success: false, error: 'This category already exists.' });
  }
  const category = {
    id: db.nextId('CAT', categories),
    name,
    description: req.body.description || `${name} collection`,
    color: req.body.color || 'Primary',
    createdAt: new Date().toISOString()
  };
  categories.push(category);
  db.save('categories', categories);
  res.status(201).json({ success: true, data: category, message: 'Category created successfully.' });
});

app.put('/api/categories/:id', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can manage categories.');
  const categories = db.get('categories');
  const category = categories.find(c => c.id === req.params.id);
  if (!category) return res.status(404).json({ success: false, error: 'Category not found.' });
  const oldName = category.name;
  if (req.body.name) {
    const name = String(req.body.name).trim();
    if (categories.some(c => c.id !== category.id && c.name.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ success: false, error: 'This category already exists.' });
    }
    category.name = name;
  }
  if ('description' in req.body) category.description = req.body.description;
  if ('color' in req.body) category.color = req.body.color;
  category.updatedAt = new Date().toISOString();
  db.save('categories', categories);
  if (category.name !== oldName) {
    const books = db.get('books');
    books.forEach(b => { if (b.category === oldName) b.category = category.name; });
    db.save('books', books);
  }
  res.json({ success: true, data: category, message: 'Category updated successfully.' });
});

app.delete('/api/categories/:id', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can manage categories.');
  const categories = db.get('categories');
  const idx = categories.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, error: 'Category not found.' });
  const inUse = db.get('books').some(b => b.category === categories[idx].name);
  if (inUse) {
    return res.status(409).json({ success: false, error: 'Cannot delete: books are still assigned to this category.' });
  }
  categories.splice(idx, 1);
  db.save('categories', categories);
  res.json({ success: true, message: 'Category deleted successfully.' });
});

/* ------------------------------------------------------------------ */
/* Books & inventory                                                   */
/* ------------------------------------------------------------------ */

app.get('/api/books', (req, res) => {
  const { title, author, status, category, q } = req.query;
  let filtered = db.get('books');
  if (title) filtered = filtered.filter(b => matchesQuery(b.title, String(title).toLowerCase()));
  if (author) filtered = filtered.filter(b => matchesQuery(b.author, String(author).toLowerCase()));
  if (status) filtered = filtered.filter(b => b.status === status);
  if (category) filtered = filtered.filter(b => b.category === category);
  if (q) {
    const needle = String(q).toLowerCase();
    filtered = filtered.filter(b =>
      matchesQuery(b.title, needle) || matchesQuery(b.author, needle) ||
      matchesQuery(b.bookId, needle) || matchesQuery(b.category, needle) ||
      matchesQuery(b.shelf, needle)
    );
  }
  res.json({ success: true, count: filtered.length, data: filtered });
});

app.get('/api/books/:bookId', (req, res) => {
  const book = findBook(db.get('books'), req.params.bookId);
  if (!book) return res.status(404).json({ success: false, error: 'Book not found.' });
  res.json({ success: true, data: book });
});

app.post('/api/books', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can add books.');
  const { title, author, category, copies, shelf, condition } = req.body || {};
  if (!title || !author) {
    return res.status(400).json({ success: false, error: 'Title and Author are required.' });
  }
  const books = db.get('books');
  const requested = String(req.body.bookId || '').trim().toUpperCase();
  const bookId = requested || generateBookId(books);
  if (findBook(books, bookId)) {
    return res.status(409).json({ success: false, error: 'A book with this Book ID already exists.' });
  }
  const copyCount = Math.max(1, parseInt(copies, 10) || 1);
  const newBook = {
    bookId,
    title,
    author,
    category: category || 'General',
    status: 'available',
    copies: copyCount,
    availableCopies: copyCount,
    shelf: shelf || 'Unassigned',
    condition: condition || 'good',
    damaged: 0,
    lost: 0,
    addedAt: new Date().toISOString()
  };
  books.push(newBook);
  db.save('books', books);
  db.syncCategories();
  res.status(201).json({ success: true, data: newBook, message: 'Book added successfully.' });
});

app.put('/api/books/:bookId', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can edit books.');
  const books = db.get('books');
  const book = findBook(books, req.params.bookId);
  if (!book) return res.status(404).json({ success: false, error: 'Book not found.' });
  const idx = books.indexOf(book);
  const { title, author, category, copies, shelf, condition } = req.body || {};
  if (!title || !author) {
    return res.status(400).json({ success: false, error: 'Title and Author are required.' });
  }
  const oldCopies = Number(books[idx].copies) || 0;
  const newCopies = Math.max(1, parseInt(copies, 10) || oldCopies);
  const borrowed = Math.max(0, oldCopies - (Number(books[idx].availableCopies) || 0));
  books[idx] = {
    ...books[idx],
    title,
    author,
    category: category || books[idx].category || 'General',
    copies: newCopies,
    availableCopies: Math.max(0, newCopies - borrowed),
    shelf: shelf || books[idx].shelf || 'Unassigned',
    condition: condition || books[idx].condition || 'good',
    updatedAt: new Date().toISOString()
  };
  books[idx].status = books[idx].availableCopies > 0 ? 'available' : 'checkedout';
  db.save('books', books);
  db.syncCategories();
  res.json({ success: true, message: 'Book updated successfully.', data: books[idx] });
});

app.delete('/api/books/:bookId', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can delete books.');
  const books = db.get('books');
  const book = findBook(books, req.params.bookId);
  if (!book) return res.status(404).json({ success: false, error: 'Book not found.' });
  const idx = books.indexOf(book);
  const active = db.get('loans').filter(l => String(l.bookId).toLowerCase() === String(book.bookId).toLowerCase() && l.status === 'ACTIVE');
  if (active.length > 0) {
    return res.status(409).json({ success: false, error: 'Cannot delete — this book is currently borrowed.' });
  }
  const reserved = db.get('reservations').filter(r => String(r.bookId).toLowerCase() === String(book.bookId).toLowerCase() && ['PENDING', 'READY'].includes(r.status));
  if (reserved.length > 0) {
    return res.status(409).json({ success: false, error: 'Cannot delete — this book has active reservations.' });
  }
  books.splice(idx, 1);
  db.save('books', books);
  res.json({ success: true, message: 'Book deleted successfully.' });
});

app.put('/api/books/:bookId/inventory', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can update inventory.');
  const books = db.get('books');
  const book = findBook(books, req.params.bookId);
  if (!book) return res.status(404).json({ success: false, error: 'Book not found.' });
  const copies = Math.max(0, parseInt(req.body.copies, 10));
  const availableCopies = Math.max(0, parseInt(req.body.availableCopies, 10));
  if (Number.isNaN(copies) || Number.isNaN(availableCopies)) {
    return res.status(400).json({ success: false, error: 'Copies and available copies must be numbers.' });
  }
  if (availableCopies > copies) {
    return res.status(400).json({ success: false, error: 'Available copies cannot exceed total copies.' });
  }
  book.copies = copies;
  book.availableCopies = availableCopies;
  if (req.body.shelf !== undefined) book.shelf = req.body.shelf || 'Unassigned';
  if (req.body.condition !== undefined) book.condition = req.body.condition;
  if (req.body.damaged !== undefined) book.damaged = Math.max(0, parseInt(req.body.damaged, 10) || 0);
  if (req.body.lost !== undefined) book.lost = Math.max(0, parseInt(req.body.lost, 10) || 0);
  book.status = book.availableCopies > 0 ? 'available' : 'checkedout';
  book.lastInventoryUpdate = new Date().toISOString();
  if (req.body.note) {
    book.inventoryNotes = book.inventoryNotes || [];
    book.inventoryNotes.push({ at: book.lastInventoryUpdate, note: req.body.note });
  }
  db.save('books', books);
  res.json({ success: true, data: book, message: 'Inventory updated successfully.' });
});

/* ------------------------------------------------------------------ */
/* Reservations                                                        */
/* ------------------------------------------------------------------ */

app.get('/api/reservations', (req, res) => {
  const { status, userId, bookId, q, mode, from, to } = req.query;
  let list = db.get('reservations');
  if (status) list = list.filter(r => r.status === String(status).toUpperCase());
  if (userId) list = list.filter(r => r.userId === userId);
  if (bookId) list = list.filter(r => String(r.bookId || '').toLowerCase() === String(bookId).toLowerCase());
  if (mode) list = list.filter(r => r.mode === mode);
  if (from || to) {
    const fromDate = from ? startOfDay(from) : new Date(0);
    const toDate = to ? new Date(to) : new Date();
    if (to) toDate.setHours(23, 59, 59, 999);
    list = list.filter(r => inRange(r.createdAt, fromDate, toDate));
  }
  list = filterTransactions(list, String(q || '').toLowerCase());
  list = list.map(enrichReservation).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ success: true, count: list.length, data: list });
});

app.get('/api/reservations/track/:code', (req, res) => {
  const needle = String(req.params.code || '').toLowerCase();
  const list = db.get('reservations')
    .filter(r => String(r.code).toLowerCase() === needle || String(r.userId).toLowerCase() === needle)
    .map(enrichReservation)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (list.length === 0) return res.status(404).json({ success: false, error: 'No reservation found for this code or user ID.' });
  res.json({ success: true, count: list.length, data: list });
});

app.get('/api/reservations/:id', (req, res) => {
  const reservation = db.get('reservations').find(r => r.id === req.params.id);
  if (!reservation) return res.status(404).json({ success: false, error: 'Reservation not found.' });
  res.json({ success: true, data: enrichReservation(reservation) });
});

app.post('/api/reservations', asyncHandler(async (req, res) => {
  const { userId, bookId: requestedBookId, mode, name, email, password } = req.body || {};
  const isLocal = mode === 'local';
  if (!userId || !requestedBookId) {
    return res.status(400).json({ success: false, error: 'User ID and Book ID are required.' });
  }
  if (isLocal && !isStaff(req)) {
    return deny(res, 'Only library staff can create on-site reservations.');
  }
  if (!isLocal && actorRole(req) === 'admin') {
    return deny(res, 'Administrators manage reservations; they do not reserve books.');
  }
  const books = db.get('books');
  const book = findBook(books, requestedBookId);
  if (!book) return res.status(404).json({ success: false, error: 'Book not found.' });
  const bookId = book.bookId;
  if (!isLocal && book.availableCopies <= 0) {
    return res.status(409).json({ success: false, error: 'No copies available for reservation right now.' });
  }

  const config = settings();
  const reservations = db.get('reservations');
  const activeForBook = reservations.filter(r => r.bookId === bookId && ['PENDING', 'READY'].includes(r.status)).length;
  // Online reservations cannot exceed the available copies. On-site reservations
  // may join a waitlist even when every copy is currently checked out.
  if (!isLocal && activeForBook >= book.availableCopies) {
    return res.status(409).json({ success: false, error: 'All available copies are already reserved. Please try again later.' });
  }
  const userActive = reservations.filter(r => r.userId === userId && ['PENDING', 'READY'].includes(r.status));
  if (userActive.length >= (Number(config.maxReservations) || 3)) {
    return res.status(409).json({ success: false, error: `Reservation limit reached — a student may reserve up to ${config.maxReservations || 3} books at a time.` });
  }
  if (userActive.some(r => r.bookId === bookId)) {
    return res.status(409).json({ success: false, error: 'You already have an active reservation for this book.' });
  }

  const user = notify.ensureUser(userId, isLocal ? { name, email, password } : {});
  const stamp = dateKey().replace(/-/g, '');
  const code = `RSV-${stamp}-${Math.floor(1000 + Math.random() * 9000)}`;
  const reservation = {
    id: `RSV-${Date.now()}`,
    code,
    userId,
    userName: user ? user.name : userId,
    bookId,
    title: book.title,
    author: book.author,
    category: book.category,
    mode: isLocal ? 'local' : 'online',
    status: 'PENDING',
    createdBy: isLocal ? String(req.get('X-User-Id') || 'staff') : null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: [{ status: 'PENDING', at: new Date().toISOString(), note: isLocal ? 'On-site reservation created at the desk' : 'Reservation submitted online' }]
  };
  reservations.push(reservation);
  db.save('reservations', reservations);

  await notify.notifyUser({
    userId,
    type: 'RESERVATION_CREATED',
    title: `${isLocal ? 'On-site reservation' : 'Reservation'} received: ${book.title}`,
    message: `Your reservation ${code} for "${book.title}" has been received${isLocal ? ' at the Circulation Desk' : ''}.\n\nWe will email you again once it is ready for pickup at the Circulation Desk.`,
    dedupeKey: `reservation-created:${reservation.id}`,
    emailSubject: `[${config.libraryName}] Reservation ${code} received`,
    meta: { reservationId: reservation.id, bookId }
  });

  res.status(201).json({
    success: true,
    data: enrichReservation(reservation),
    message: isLocal
      ? `On-site reservation ${code} created. The student is now in the queue.`
      : `Reservation ${code} submitted. You will receive an email when it is ready for pickup.`
  });
}));

app.put('/api/reservations/:id/status', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can update reservations.');
  const reservations = db.get('reservations');
  const reservation = reservations.find(r => r.id === req.params.id);
  if (!reservation) return res.status(404).json({ success: false, error: 'Reservation not found.' });

  const status = String(req.body.status || '').toUpperCase();
  if (!['PENDING', 'READY', 'CANCELLED', 'DECLINED', 'EXPIRED'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Invalid reservation status.' });
  }
  if (status === 'FULFILLED') {
    return res.status(400).json({ success: false, error: 'Use the fulfill endpoint to convert a reservation into a loan.' });
  }
  if (reservation.status === 'FULFILLED') {
    return res.status(409).json({ success: false, error: 'This reservation has already been fulfilled.' });
  }

  reservation.status = status;
  reservation.updatedAt = new Date().toISOString();
  if (status === 'READY') reservation.readyAt = reservation.updatedAt;
  addHistory(reservation, status, req.body.note || '');
  db.save('reservations', reservations);

  if (status === 'READY') {
    await notify.notifyReservationReady(reservation);
  } else if (status === 'CANCELLED' || status === 'DECLINED') {
    await notify.notifyUser({
      userId: reservation.userId,
      type: `RESERVATION_${status}`,
      title: `Reservation ${status.toLowerCase()}: ${reservation.title}`,
      message: `Your reservation ${reservation.code} for "${reservation.title}" was ${status.toLowerCase()}.${req.body.note ? `\n\nNote: ${req.body.note}` : ''}`,
      dedupeKey: `reservation-${status.toLowerCase()}:${reservation.id}`,
      emailSubject: `[${settings().libraryName}] Reservation ${reservation.code} ${status.toLowerCase()}`,
      meta: { reservationId: reservation.id, bookId: reservation.bookId }
    });
  }

  res.json({ success: true, data: enrichReservation(reservation), message: `Reservation marked as ${status}.` });
}));

app.post('/api/reservations/:id/fulfill', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can check out a reservation.');
  const reservations = db.get('reservations');
  const reservation = reservations.find(r => r.id === req.params.id);
  if (!reservation) return res.status(404).json({ success: false, error: 'Reservation not found.' });
  if (!['PENDING', 'READY'].includes(reservation.status)) {
    return res.status(409).json({ success: false, error: `Cannot check out a reservation that is ${reservation.status}.` });
  }

  const books = db.get('books');
  const book = findBook(books, reservation.bookId);
  if (!book) return res.status(404).json({ success: false, error: 'Book not found.' });
  if (book.availableCopies <= 0) {
    return res.status(409).json({ success: false, error: 'No copies available to check out.' });
  }

  const config = settings();
  const dueDate = req.body.dueDate
    ? new Date(req.body.dueDate)
    : new Date(Date.now() + (Number(config.loanDays) || 14) * 24 * 60 * 60 * 1000);
  if (Number.isNaN(dueDate.getTime())) {
    return res.status(400).json({ success: false, error: 'Invalid due date.' });
  }

  const loans = db.get('loans');
  const loan = {
    loanId: `LN-${Date.now()}`,
    userId: reservation.userId,
    bookId: reservation.bookId,
    title: book.title,
    category: book.category,
    borrowedAt: new Date().toISOString(),
    dueDate: dueDate.toISOString(),
    status: 'ACTIVE',
    renewalsLeft: 1,
    mode: reservation.mode || 'online',
    reservationId: reservation.id
  };
  loans.push(loan);
  book.availableCopies = Math.max(0, book.availableCopies - 1);
  book.status = book.availableCopies > 0 ? 'available' : 'checkedout';
  db.save('loans', loans);
  db.save('books', books);

  reservation.status = 'FULFILLED';
  reservation.fulfilledAt = new Date().toISOString();
  reservation.loanId = loan.loanId;
  reservation.updatedAt = reservation.fulfilledAt;
  addHistory(reservation, 'FULFILLED', `Checked out as ${loan.loanId}`);
  db.save('reservations', reservations);

  await notify.notifyUser({
    userId: reservation.userId,
    type: 'CHECKOUT',
    title: `Checked out: ${book.title}`,
    message: `You have checked out "${book.title}" (reservation ${reservation.code}).\n\nDue date: ${dueDate.toLocaleDateString('en-PH', { dateStyle: 'long' })}\nPlease return it on time to avoid a ${pesos(config.finePerDay)} per day fine.`,
    dedupeKey: `checkout:${loan.loanId}`,
    emailSubject: `[${config.libraryName}] Checked out — ${book.title}`,
    meta: { loanId: loan.loanId, reservationId: reservation.id }
  });

  res.json({ success: true, data: { reservation: enrichReservation(reservation), loan: enrichLoan(loan) }, message: 'Reservation checked out successfully.' });
}));

app.delete('/api/reservations/:id', asyncHandler(async (req, res) => {
  const reservations = db.get('reservations');
  const reservation = reservations.find(r => r.id === req.params.id);
  if (!reservation) return res.status(404).json({ success: false, error: 'Reservation not found.' });
  const role = actorRole(req);
  const requester = req.get('X-User-Id') || req.body.userId;
  if (role !== 'staff' && role !== 'admin' && requester !== reservation.userId) {
    return deny(res, 'You can only cancel your own reservation.');
  }
  if (!['PENDING', 'READY'].includes(reservation.status)) {
    return res.status(409).json({ success: false, error: `Cannot cancel a reservation that is ${reservation.status}.` });
  }
  reservation.status = 'CANCELLED';
  reservation.updatedAt = new Date().toISOString();
  addHistory(reservation, 'CANCELLED', 'Cancelled by user');
  db.save('reservations', reservations);
  await notify.notifyUser({
    userId: reservation.userId,
    type: 'RESERVATION_CANCELLED',
    title: `Reservation cancelled: ${reservation.title}`,
    message: `Your reservation ${reservation.code} for "${reservation.title}" was cancelled.`,
    dedupeKey: `reservation-cancelled:${reservation.id}:${Date.now()}`,
    emailSubject: `[${settings().libraryName}] Reservation ${reservation.code} cancelled`,
    meta: { reservationId: reservation.id }
  });
  res.json({ success: true, data: enrichReservation(reservation), message: 'Reservation cancelled.' });
}));

/* ------------------------------------------------------------------ */
/* Loans                                                               */
/* ------------------------------------------------------------------ */

app.get('/api/loans', (req, res) => {
  const { status, userId, q, mode, from, to } = req.query;
  let list = db.get('loans');
  if (userId) list = list.filter(l => l.userId === userId);
  if (mode) list = list.filter(l => l.mode === mode);
  if (status) {
    const s = String(status).toUpperCase();
    if (s === 'ACTIVE') list = list.filter(l => l.status === 'ACTIVE');
    else if (s === 'RETURNED') list = list.filter(l => l.status === 'RETURNED');
    else if (s === 'OVERDUE') list = list.filter(l => l.status === 'ACTIVE' && loanStatus(l) === 'OVERDUE');
    else if (s === 'DUE_SOON') list = list.filter(l => l.status === 'ACTIVE' && ['DUE_SOON', 'DUE_TODAY'].includes(loanStatus(l)));
  }
  if (from || to) {
    const fromDate = from ? startOfDay(from) : new Date(0);
    const toDate = to ? new Date(to) : new Date();
    if (to) toDate.setHours(23, 59, 59, 999);
    list = list.filter(l => inRange(l.borrowedAt, fromDate, toDate));
  }
  list = filterTransactions(list, String(q || '').toLowerCase());
  list = list.map(enrichLoan).sort((a, b) => new Date(b.borrowedAt) - new Date(a.borrowedAt));
  res.json({ success: true, count: list.length, data: list });
});

app.get('/api/loans/all', (req, res) => {
  const active = db.get('loans').filter(l => l.status === 'ACTIVE').map(enrichLoan);
  res.json({ success: true, count: active.length, data: active });
});

app.get('/api/loans/user/:userId', (req, res) => {
  const rate = fineRate();
  const userLoans = db.get('loans').filter(l => l.userId === req.params.userId).map(enrichLoan);
  const active = userLoans.filter(l => l.status === 'ACTIVE');
  const returned = userLoans.filter(l => l.status === 'RETURNED');
  const reservations = db.get('reservations')
    .filter(r => r.userId === req.params.userId)
    .map(enrichReservation)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const notifications = db.get('notifications').filter(n => n.userId === req.params.userId);
  res.json({
    success: true,
    data: {
      active,
      returned,
      reservations,
      notifications: notifications.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 20),
      summary: {
        activeCount: active.length,
        returnedCount: returned.length,
        totalFines: active.reduce((sum, l) => sum + currentFine(l, rate), 0),
        outstandingFines: userLoans.reduce((sum, l) => sum + outstandingFine(l, rate), 0),
        overdueCount: active.filter(l => loanStatus(l) === 'OVERDUE').length,
        dueSoonCount: active.filter(l => ['DUE_SOON', 'DUE_TODAY'].includes(loanStatus(l))).length,
        reservationCount: reservations.filter(r => ['PENDING', 'READY'].includes(r.status)).length,
        unreadNotifications: notifications.filter(n => !n.read).length
      }
    }
  });
});

// Backward-compatible alias
app.get('/api/loans/patron/:userId', (req, res) => {
  res.redirect(307, `/api/loans/user/${encodeURIComponent(req.params.userId)}`);
});

app.post('/api/loans', asyncHandler(async (req, res) => {
  if (!isStaff(req)) {
    return deny(res, 'Online borrowing is disabled for students. Please reserve the book online and borrow it at the Circulation Desk.');
  }
  const { userId, bookId: requestedBookId, borrowedAt, dueDate, mode } = req.body || {};
  if (!userId || !requestedBookId) {
    return res.status(400).json({ success: false, error: 'User ID and Book ID are required.' });
  }
  const config = settings();
  const books = db.get('books');
  const book = findBook(books, requestedBookId);
  if (!book || book.availableCopies <= 0) {
    return res.status(409).json({ success: false, error: 'Book not available.' });
  }
  const bookId = book.bookId;
  const loans = db.get('loans');
  const userActive = loans.filter(l => l.userId === userId && l.status === 'ACTIVE');
  if (userActive.length >= (Number(config.maxBooks) || 10)) {
    return res.status(409).json({ success: false, error: `Borrowing limit exceeded — maximum ${config.maxBooks || 10} books allowed.` });
  }
  if (userActive.some(l => l.bookId === bookId)) {
    return res.status(409).json({ success: false, error: 'This user already has an active loan for this book.' });
  }

  const due = dueDate ? new Date(dueDate) : new Date(Date.now() + (Number(config.loanDays) || 14) * 24 * 60 * 60 * 1000);
  if (Number.isNaN(due.getTime())) {
    return res.status(400).json({ success: false, error: 'Invalid due date.' });
  }

  notify.ensureUser(userId);
  const loan = {
    loanId: `LN-${Date.now()}`,
    userId,
    bookId,
    title: book.title,
    category: book.category,
    borrowedAt: borrowedAt ? new Date(borrowedAt).toISOString() : new Date().toISOString(),
    dueDate: due.toISOString(),
    status: 'ACTIVE',
    renewalsLeft: 1,
    mode: mode === 'online' ? 'online' : 'local'
  };
  loans.push(loan);
  book.availableCopies = Math.max(0, book.availableCopies - 1);
  book.status = book.availableCopies > 0 ? 'available' : 'checkedout';
  db.save('loans', loans);
  db.save('books', books);

  await notify.notifyUser({
    userId,
    type: 'CHECKOUT',
    title: `Checked out: ${book.title}`,
    message: `You have checked out "${book.title}".\n\nDue date: ${due.toLocaleDateString('en-PH', { dateStyle: 'long' })}\nPlease return it on time to avoid a ${pesos(config.finePerDay)} per day fine.`,
    dedupeKey: `checkout:${loan.loanId}`,
    emailSubject: `[${config.libraryName}] Checked out — ${book.title}`,
    meta: { loanId: loan.loanId, bookId }
  });

  res.status(201).json({ success: true, data: enrichLoan(loan), message: 'Book borrowed successfully.' });
}));

app.put('/api/loans/:loanId/update-due', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can change due dates.');
  const loans = db.get('loans');
  const loan = loans.find(l => l.loanId === req.params.loanId);
  if (!loan) return res.status(404).json({ success: false, error: 'Loan not found.' });
  if (loan.status === 'RETURNED') {
    return res.status(400).json({ success: false, error: 'Cannot update — this book was already returned.' });
  }
  const { dueDate } = req.body || {};
  if (!dueDate) return res.status(400).json({ success: false, error: 'Due date is required.' });
  const due = new Date(dueDate);
  if (Number.isNaN(due.getTime())) return res.status(400).json({ success: false, error: 'Invalid due date.' });
  loan.dueDate = due.toISOString();
  loan.updatedAt = new Date().toISOString();
  db.save('loans', loans);

  await notify.notifyUser({
    userId: loan.userId,
    type: 'DUE_DATE_CHANGED',
    title: `Due date updated: ${loan.title}`,
    message: `The due date for "${loan.title}" has been changed to ${due.toLocaleDateString('en-PH', { dateStyle: 'long' })}.`,
    dedupeKey: `due-changed:${loan.loanId}:${loan.dueDate}`,
    emailSubject: `[${settings().libraryName}] New due date — ${loan.title}`,
    meta: { loanId: loan.loanId }
  });

  res.json({ success: true, message: 'Due date updated successfully.', newDueDate: due.toLocaleDateString('en-PH'), data: enrichLoan(loan) });
}));

app.put('/api/loans/:loanId/renew', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can renew loans.');
  const loans = db.get('loans');
  const loan = loans.find(l => l.loanId === req.params.loanId);
  if (!loan) return res.status(404).json({ success: false, error: 'Loan not found.' });
  if (loan.status === 'RETURNED') return res.status(400).json({ success: false, error: 'This book was already returned.' });
  if (Number(loan.renewalsLeft) <= 0) return res.status(409).json({ success: false, error: 'No renewals left for this loan.' });
  const config = settings();
  const base = new Date(Math.max(Date.now(), new Date(loan.dueDate).getTime()));
  const due = new Date(base.getTime() + (Number(config.loanDays) || 14) * 24 * 60 * 60 * 1000);
  loan.dueDate = due.toISOString();
  loan.renewalsLeft = Number(loan.renewalsLeft) - 1;
  loan.renewedAt = new Date().toISOString();
  db.save('loans', loans);

  await notify.notifyUser({
    userId: loan.userId,
    type: 'RENEWED',
    title: `Loan renewed: ${loan.title}`,
    message: `Your loan for "${loan.title}" has been renewed. New due date: ${due.toLocaleDateString('en-PH', { dateStyle: 'long' })}.`,
    dedupeKey: `renewed:${loan.loanId}:${loan.renewedAt}`,
    emailSubject: `[${config.libraryName}] Loan renewed — ${loan.title}`,
    meta: { loanId: loan.loanId }
  });

  res.json({ success: true, data: enrichLoan(loan), message: `Loan renewed. New due date: ${due.toLocaleDateString('en-PH')}.` });
}));

app.put('/api/loans/:loanId/return', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Returns are processed at the Circulation Desk by library staff.');
  const loans = db.get('loans');
  const loan = loans.find(l => l.loanId === req.params.loanId);
  if (!loan) return res.status(404).json({ success: false, error: 'Loan not found.' });
  if (loan.status === 'RETURNED') {
    return res.json({ success: true, message: 'Already returned.', fine: Number(loan.fine) || 0 });
  }
  const rate = fineRate();
  const days = daysOverdue(loan);
  const fine = days * rate;
  loan.status = 'RETURNED';
  loan.returnedAt = new Date().toISOString();
  loan.fine = fine;
  loan.daysOverdue = days;
  const books = db.get('books');
  const book = findBook(books, loan.bookId);
  if (book) {
    book.availableCopies = Math.min(book.copies, (Number(book.availableCopies) || 0) + 1);
    book.status = book.availableCopies > 0 ? 'available' : 'checkedout';
    db.save('books', books);
  }
  db.save('loans', loans);

  await notify.notifyUser({
    userId: loan.userId,
    type: 'RETURNED',
    title: `Book returned: ${loan.title}`,
    message: `"${loan.title}" was returned successfully.${fine > 0 ? `\n\nOverdue fine: ${pesos(fine)} (${days} day(s) × ${pesos(rate)}). Please settle it at the Circulation Desk.` : '\n\nNo fine was charged. Thank you for returning on time!'}`,
    dedupeKey: `returned:${loan.loanId}`,
    emailSubject: `[${settings().libraryName}] Return receipt — ${loan.title}`,
    meta: { loanId: loan.loanId, fine, daysOverdue: days }
  });

  res.json({
    success: true,
    data: enrichLoan(loan),
    message: fine > 0 ? `Returned. Fine: ${pesos(fine)}` : 'Returned successfully. No fine.'
  });
}));

/* ------------------------------------------------------------------ */
/* Fines                                                               */
/* ------------------------------------------------------------------ */

app.get('/api/fines', (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  const status = String(req.query.status || '').toLowerCase();
  const rate = fineRate();
  let list = db.get('loans').filter(l => currentFine(l, rate) > 0 || outstandingFine(l, rate) > 0);
  list = list.map(loan => {
    const enriched = enrichLoan(loan);
    const user = db.get('users').find(u => u.userId === loan.userId);
    return { ...enriched, userName: user ? user.name : loan.userId, userEmail: user ? user.email : null, fineStatus: outstandingFine(loan, rate) > 0 ? 'UNPAID' : 'PAID' };
  });
  if (status === 'unpaid') list = list.filter(l => l.fineStatus === 'UNPAID');
  if (status === 'paid') list = list.filter(l => l.fineStatus === 'PAID');
  if (status === 'overdue') list = list.filter(l => l.status === 'ACTIVE' && l.computedStatus === 'OVERDUE');
  list = filterTransactions(list, q, ['userName', 'userEmail']);
  list.sort((a, b) => b.outstandingFine - a.outstandingFine);
  res.json({
    success: true,
    count: list.length,
    data: list,
    summary: {
      pending: list.reduce((sum, l) => sum + l.outstandingFine, 0),
      collected: db.get('loans').reduce((sum, l) => sum + (Number(l.finePaid) || 0), 0),
      unpaidCount: list.filter(l => l.outstandingFine > 0).length
    }
  });
});

app.put('/api/fines/:loanId/pay', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can record fine payments.');
  const loans = db.get('loans');
  const loan = loans.find(l => l.loanId === req.params.loanId);
  if (!loan) return res.status(404).json({ success: false, error: 'Loan not found.' });
  const rate = fineRate();
  const outstanding = outstandingFine(loan, rate);
  if (outstanding <= 0) return res.status(400).json({ success: false, error: 'This loan has no outstanding fine.' });
  const amount = req.body.amount === undefined ? outstanding : Number(req.body.amount);
  if (!(amount > 0)) return res.status(400).json({ success: false, error: 'Payment amount must be greater than zero.' });
  const applied = Math.min(amount, outstanding);
  loan.finePaid = (Number(loan.finePaid) || 0) + applied;
  loan.finePaidAt = new Date().toISOString();
  loan.paymentMethod = req.body.method || 'cash';
  db.save('loans', loans);

  await notify.notifyUser({
    userId: loan.userId,
    type: 'FINE_PAID',
    title: `Fine payment received: ${loan.title}`,
    message: `We received a fine payment of ${pesos(applied)} for "${loan.title}".\n\nRemaining balance: ${pesos(Math.max(0, outstanding - applied))}.`,
    dedupeKey: `fine-paid:${loan.loanId}:${loan.finePaidAt}`,
    emailSubject: `[${settings().libraryName}] Fine payment receipt — ${loan.title}`,
    meta: { loanId: loan.loanId, amount: applied }
  });

  res.json({ success: true, data: enrichLoan(loan), message: `Payment of ${pesos(applied)} recorded.` });
}));

/* ------------------------------------------------------------------ */
/* Notifications & email outbox                                        */
/* ------------------------------------------------------------------ */

app.get('/api/notifications', (req, res) => {
  const { userId, read, type, q, limit } = req.query;
  let list = db.get('notifications');
  if (userId) list = list.filter(n => n.userId === userId);
  if (read === 'true' || read === 'false') {
    const wantRead = read === 'true';
    list = list.filter(n => Boolean(n.read) === wantRead);
  }
  if (type) list = list.filter(n => n.type === type);
  if (q) {
    const needle = String(q).toLowerCase();
    list = list.filter(n => matchesQuery(n.title, needle) || matchesQuery(n.message, needle) || matchesQuery(n.userId, needle));
  }
  list = list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (limit) list = list.slice(0, parseInt(limit, 10) || 50);
  res.json({ success: true, count: list.length, data: list });
});

app.put('/api/notifications/read-all', (req, res) => {
  const userId = req.body.userId || req.query.userId;
  if (!userId) return res.status(400).json({ success: false, error: 'User ID is required.' });
  const notifications = db.get('notifications');
  let updated = 0;
  notifications.forEach(n => {
    if (n.userId === userId && !n.read) { n.read = true; n.readAt = new Date().toISOString(); updated++; }
  });
  db.save('notifications', notifications);
  res.json({ success: true, updated, message: `${updated} notification(s) marked as read.` });
});

app.put('/api/notifications/:id/read', (req, res) => {
  const notifications = db.get('notifications');
  const notification = notifications.find(n => n.id === req.params.id);
  if (!notification) return res.status(404).json({ success: false, error: 'Notification not found.' });
  notification.read = true;
  notification.readAt = new Date().toISOString();
  db.save('notifications', notifications);
  res.json({ success: true, data: notification });
});

app.post('/api/notifications/scan', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can run the notification scan.');
  const result = await notify.runScan();
  res.json({ success: true, data: result, message: `Scan complete — ${result.summary.notifications} new notification(s), ${result.summary.emails} email(s) sent.` });
}));

app.post('/api/notifications/send', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can send notifications.');
  const { userId, title, message } = req.body || {};
  if (!userId || !title || !message) {
    return res.status(400).json({ success: false, error: 'User ID, title, and message are required.' });
  }
  notify.ensureUser(userId);
  const notification = await notify.notifyUser({
    userId,
    type: 'MANUAL',
    title,
    message,
    dedupeKey: `manual:${Date.now()}:${userId}`,
    emailSubject: `[${settings().libraryName}] ${title}`,
    meta: { sentBy: req.get('X-User-Id') || 'staff' }
  });
  res.status(201).json({ success: true, data: notification, message: 'Notification sent.' });
}));

app.get('/api/emails', (req, res) => {
  if (!isStaff(req)) return deny(res, 'Only library staff can view the email outbox.');
  let list = db.get('emails').slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const limit = parseInt(req.query.limit, 10);
  if (limit > 0) list = list.slice(0, limit);
  res.json({ success: true, count: list.length, data: list });
});

app.post('/api/emails/test', asyncHandler(async (req, res) => {
  if (!isStaff(req)) return deny(res);
  const to = req.body.to || req.get('X-User-Email');
  if (!to) return res.status(400).json({ success: false, error: 'Recipient email is required.' });
  const record = await sendMail({
    to,
    subject: `[${settings().libraryName}] Test email`,
    text: 'This is a test email from the LibBorrow Library Management System. Email notifications are working.'
  });
  res.json({ success: true, data: record, message: `Test email processed (${record.transport}).` });
}));

/* ------------------------------------------------------------------ */
/* Announcements                                                       */
/* ------------------------------------------------------------------ */

app.get('/api/announcements', (req, res) => {
  const config = settings();
  let list = (config.announcements || []).slice();
  if (req.query.all !== '1') list = list.filter(a => a.active !== false);
  list.sort((a, b) => new Date(b.date) - new Date(a.date));
  res.json({ success: true, count: list.length, data: list });
});

app.post('/api/announcements', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can post announcements.');
  const { title, body, active } = req.body || {};
  if (!title || !body) return res.status(400).json({ success: false, error: 'Title and body are required.' });
  const config = settings();
  config.announcements = config.announcements || [];
  const announcement = {
    id: db.nextId('ANN', config.announcements),
    title,
    body,
    active: active !== false,
    date: new Date().toISOString(),
    postedBy: req.get('X-User-Id') || 'admin'
  };
  config.announcements.push(announcement);
  db.save('settings', config);
  res.status(201).json({ success: true, data: announcement, message: 'Announcement posted.' });
});

app.put('/api/announcements/:id', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can edit announcements.');
  const config = settings();
  const announcement = (config.announcements || []).find(a => a.id === req.params.id);
  if (!announcement) return res.status(404).json({ success: false, error: 'Announcement not found.' });
  if ('title' in req.body) announcement.title = req.body.title;
  if ('body' in req.body) announcement.body = req.body.body;
  if ('active' in req.body) announcement.active = Boolean(req.body.active);
  announcement.updatedAt = new Date().toISOString();
  db.save('settings', config);
  res.json({ success: true, data: announcement, message: 'Announcement updated.' });
});

app.delete('/api/announcements/:id', (req, res) => {
  if (!isAdmin(req)) return deny(res, 'Only administrators can delete announcements.');
  const config = settings();
  const list = config.announcements || [];
  const idx = list.findIndex(a => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, error: 'Announcement not found.' });
  list.splice(idx, 1);
  db.save('settings', config);
  res.json({ success: true, message: 'Announcement deleted.' });
});

/* ------------------------------------------------------------------ */
/* Reports                                                             */
/* ------------------------------------------------------------------ */

function buildReport({ from, to, q }) {
  const needle = String(q || '').toLowerCase();
  const rate = fineRate();
  const loans = db.get('loans');
  const reservations = db.get('reservations');

  const borrows = filterTransactions(loans.filter(l => inRange(l.borrowedAt, from, to)).map(enrichLoan), needle, ['userName']);
  const returns = filterTransactions(loans.filter(l => l.returnedAt && inRange(l.returnedAt, from, to)).map(enrichLoan), needle, ['userName']);
  const newReservations = filterTransactions(reservations.filter(r => inRange(r.createdAt, from, to)).map(enrichReservation), needle, ['userName']);
  const finePayments = filterTransactions(
    loans.filter(l => l.finePaidAt && inRange(l.finePaidAt, from, to)).map(l => ({ ...enrichLoan(l), paymentAmount: Number(l.finePaid) || 0 })),
    needle,
    ['userName']
  );
  const overdue = filterTransactions(
    loans.filter(l => l.status === 'ACTIVE' && loanStatus(l) === 'OVERDUE').map(enrichLoan),
    needle,
    ['userName']
  );

  const categoryCounts = {};
  borrows.forEach(l => { categoryCounts[l.category || 'Uncategorized'] = (categoryCounts[l.category || 'Uncategorized'] || 0) + 1; });
  const categoryBreakdown = Object.entries(categoryCounts)
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    query: q || '',
    summary: {
      borrowed: borrows.length,
      returned: returns.length,
      reservations: newReservations.length,
      finesCollected: finePayments.reduce((sum, l) => sum + l.paymentAmount, 0),
      overdue: overdue.length,
      outstandingFines: loans.reduce((sum, l) => sum + outstandingFine(l, rate), 0)
    },
    borrows,
    returns,
    reservations: newReservations,
    finePayments,
    overdue,
    categoryBreakdown
  };
}

app.get('/api/reports/daily', (req, res) => {
  const day = req.query.date ? new Date(`${req.query.date}T00:00:00`) : new Date();
  if (Number.isNaN(day.getTime())) return res.status(400).json({ success: false, error: 'Invalid date.' });
  const from = startOfDay(day);
  const to = new Date(from);
  to.setHours(23, 59, 59, 999);
  const report = buildReport({ from, to, q: req.query.q });
  report.type = 'daily';
  report.date = dateKey(from);
  report.label = from.toLocaleDateString('en-PH', { dateStyle: 'full' });
  res.json({ success: true, data: report });
});

app.get('/api/reports/monthly', (req, res) => {
  const month = req.query.month || monthKey();
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ success: false, error: 'Month must be in YYYY-MM format.' });
  const [year, mon] = month.split('-').map(Number);
  const from = new Date(year, mon - 1, 1, 0, 0, 0, 0);
  const to = new Date(year, mon, 0, 23, 59, 59, 999);
  const report = buildReport({ from, to, q: req.query.q });
  report.type = 'monthly';
  report.month = month;
  report.label = from.toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });

  const loans = db.get('loans');
  const daysInMonth = to.getDate();
  const daily = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dayFrom = new Date(year, mon - 1, d, 0, 0, 0, 0);
    const dayTo = new Date(year, mon - 1, d, 23, 59, 59, 999);
    daily.push({
      date: dateKey(dayFrom),
      label: dayFrom.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' }),
      borrowed: loans.filter(l => inRange(l.borrowedAt, dayFrom, dayTo)).length,
      returned: loans.filter(l => l.returnedAt && inRange(l.returnedAt, dayFrom, dayTo)).length,
      reservations: db.get('reservations').filter(r => inRange(r.createdAt, dayFrom, dayTo)).length,
      finesCollected: loans.filter(l => l.finePaidAt && inRange(l.finePaidAt, dayFrom, dayTo)).reduce((sum, l) => sum + (Number(l.finePaid) || 0), 0)
    });
  }
  report.daily = daily;

  const topBooks = {};
  report.borrows.forEach(l => { topBooks[l.title] = (topBooks[l.title] || 0) + 1; });
  report.topBooks = Object.entries(topBooks)
    .map(([title, count]) => ({ title, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  res.json({ success: true, data: report });
});

app.get('/api/reports/fines', (req, res) => {
  const rate = fineRate();
  const q = String(req.query.q || '').toLowerCase();
  const status = String(req.query.status || '').toLowerCase();
  const from = req.query.from ? startOfDay(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  if (to) to.setHours(23, 59, 59, 999);

  let records = db.get('loans').map(loan => {
    const user = db.get('users').find(u => u.userId === loan.userId);
    return { ...enrichLoan(loan), userName: user ? user.name : loan.userId, userEmail: user ? user.email : null };
  }).filter(l => l.fine > 0 || l.currentFine > 0 || l.finePaid > 0);

  if (from || to) {
    records = records.filter(l => {
      const stamp = l.finePaidAt || l.returnedAt || l.dueDate;
      return stamp && (!from || new Date(stamp) >= from) && (!to || new Date(stamp) <= to);
    });
  }
  if (status === 'unpaid') records = records.filter(l => l.outstandingFine > 0);
  if (status === 'paid') records = records.filter(l => l.outstandingFine <= 0 && (l.finePaid > 0 || l.fine > 0));
  records = filterTransactions(records, q, ['userName', 'userEmail']);
  records.sort((a, b) => new Date(b.returnedAt || b.dueDate) - new Date(a.returnedAt || a.dueDate));

  const collectedInRange = db.get('loans').filter(l => l.finePaidAt && (!from || new Date(l.finePaidAt) >= from) && (!to || new Date(l.finePaidAt) <= to));
  res.json({
    success: true,
    data: {
      records,
      summary: {
        collected: collectedInRange.reduce((sum, l) => sum + (Number(l.finePaid) || 0), 0),
        pending: records.reduce((sum, l) => sum + l.outstandingFine, 0),
        unpaidCount: records.filter(l => l.outstandingFine > 0).length,
        paidCount: records.filter(l => l.outstandingFine <= 0 && (l.finePaid > 0 || l.fine > 0)).length
      }
    }
  });
});

app.get('/api/reports/inventory', (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  const category = req.query.category;
  let books = db.get('books');
  if (category) books = books.filter(b => b.category === category);
  if (q) {
    books = books.filter(b => matchesQuery(b.title, q) || matchesQuery(b.author, q) || matchesQuery(b.bookId, q) || matchesQuery(b.category, q) || matchesQuery(b.shelf, q));
  }
  const totalCopies = books.reduce((sum, b) => sum + (Number(b.copies) || 0), 0);
  const availableCopies = books.reduce((sum, b) => sum + (Number(b.availableCopies) || 0), 0);
  res.json({
    success: true,
    data: {
      books,
      summary: {
        titles: books.length,
        totalCopies,
        availableCopies,
        borrowedCopies: totalCopies - availableCopies,
        damaged: books.reduce((sum, b) => sum + (Number(b.damaged) || 0), 0),
        lost: books.reduce((sum, b) => sum + (Number(b.lost) || 0), 0),
        categories: [...new Set(books.map(b => b.category))].length
      }
    }
  });
});

app.get('/api/reports/circulation', (req, res) => {
  const loans = db.get('loans').map(enrichLoan);
  const active = loans.filter(l => l.status === 'ACTIVE');
  const books = db.get('books');
  res.json({
    success: true,
    data: {
      totalLoans: loans.length,
      activeLoans: active.length,
      returnedLoans: loans.filter(l => l.status === 'RETURNED').length,
      overdueLoans: active.filter(l => l.computedStatus === 'OVERDUE').length,
      circulationRate: books.length > 0 ? ((active.length / books.length) * 100).toFixed(1) : 0,
      recentLoans: loans.sort((a, b) => new Date(b.borrowedAt) - new Date(a.borrowedAt)).slice(0, 10)
    }
  });
});

app.get('/api/reports/availability', (req, res) => {
  const books = db.get('books');
  const totalCopies = books.reduce((sum, b) => sum + (Number(b.copies) || 0), 0);
  const availableCopies = books.reduce((sum, b) => sum + (Number(b.availableCopies) || 0), 0);
  res.json({
    success: true,
    data: {
      totalBooks: books.length,
      totalCopies,
      availableCopies,
      unavailableCopies: totalCopies - availableCopies,
      fullyAvailable: books.filter(b => b.availableCopies === b.copies).length,
      partiallyAvailable: books.filter(b => b.availableCopies > 0 && b.availableCopies < b.copies).length,
      checkedOut: books.filter(b => b.availableCopies === 0).length,
      availabilityRate: totalCopies > 0 ? ((availableCopies / totalCopies) * 100).toFixed(1) : 0
    }
  });
});

/* ------------------------------------------------------------------ */
/* Dashboard stats                                                     */
/* ------------------------------------------------------------------ */

app.get('/api/stats', (req, res) => {
  const rate = fineRate();
  const books = db.get('books');
  const loans = db.get('loans');
  const reservations = db.get('reservations');
  const active = loans.filter(l => l.status === 'ACTIVE');
  const today = startOfDay(new Date());
  const todayEnd = new Date(today); todayEnd.setHours(23, 59, 59, 999);
  res.json({
    success: true,
    data: {
      totalBooks: books.length,
      totalCopies: books.reduce((sum, b) => sum + (Number(b.copies) || 0), 0),
      availableCopies: books.reduce((sum, b) => sum + (Number(b.availableCopies) || 0), 0),
      activeLoans: active.length,
      overdueLoans: active.filter(l => loanStatus(l) === 'OVERDUE').length,
      dueToday: active.filter(l => loanStatus(l) === 'DUE_TODAY').length,
      dueSoon: active.filter(l => loanStatus(l) === 'DUE_SOON').length,
      pendingReservations: reservations.filter(r => r.status === 'PENDING').length,
      readyReservations: reservations.filter(r => r.status === 'READY').length,
      totalReservations: reservations.filter(r => ['PENDING', 'READY'].includes(r.status)).length,
      outstandingFines: loans.reduce((sum, l) => sum + outstandingFine(l, rate), 0),
      collectedFines: loans.reduce((sum, l) => sum + (Number(l.finePaid) || 0), 0),
      categories: db.get('categories').length,
      users: db.get('users').length,
      borrowedToday: loans.filter(l => inRange(l.borrowedAt, today, todayEnd)).length,
      returnedToday: loans.filter(l => l.returnedAt && inRange(l.returnedAt, today, todayEnd)).length,
      reservationsToday: reservations.filter(r => inRange(r.createdAt, today, todayEnd)).length,
      emailsSent: db.get('emails').filter(e => e.status === 'sent').length,
      unreadNotifications: db.get('notifications').filter(n => !n.read).length
    }
  });
});

/* ------------------------------------------------------------------ */
/* Fallbacks & error handling                                          */
/* ------------------------------------------------------------------ */

app.use('/api', (req, res) => {
  res.status(404).json({ success: false, error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ success: false, error: err.message || 'Internal server error.' });
});

app.listen(PORT, () => {
  console.log(`LibBorrow running at http://localhost:${PORT}`);
  console.log(`Data folder: ${db.ROOT}`);
  console.log('Email mode: ' + (process.env.SMTP_HOST ? 'SMTP' : 'local outbox (emails.json)'));
  setTimeout(() => {
    notify.runScan()
      .then(result => console.log(`Startup notification scan: ${result.summary.notifications} notification(s), ${result.summary.emails} email(s).`))
      .catch(err => console.error('Notification scan failed:', err.message));
  }, 2500);
  setInterval(() => {
    notify.runScan().catch(err => console.error('Scheduled notification scan failed:', err.message));
  }, 60 * 60 * 1000);
});
