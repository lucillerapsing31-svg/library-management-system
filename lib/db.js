const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const FILES = {
  books: 'books.json',
  loans: 'loans.json',
  reservations: 'reservations.json',
  categories: 'categories.json',
  notifications: 'notifications.json',
  users: 'users.json',
  settings: 'settings.json',
  emails: 'emails.json'
};

const cache = {};

const PRESET_CATEGORIES = [
  'Horror', 'Science Fiction', 'Mystery', 'Thriller', 'Historical Fiction',
  'Classics', 'Young Adult', 'Dystopian', 'Biography', 'Self-Help',
  'Poetry', 'Drama', 'Non-Fiction', 'Graphic Novels', 'Manga', 'Humor',
  'Crime', 'Science', 'Mathematics', 'Health', 'Technology', 'Arts',
  'Music', 'Philosophy', 'Psychology', 'Business', 'Education'
];

function defaultCategories(books) {
  const names = [...new Set([
    ...PRESET_CATEGORIES,
    ...(books || []).map(b => b.category).filter(Boolean)
  ])];
  const palette = ['Primary', 'Fiction', 'Science', 'Technology', 'Reference'];
  return names.map((name, i) => ({
    id: `CAT-${String(i + 1).padStart(3, '0')}`,
    name,
    description: `${name} collection`,
    color: palette[i % palette.length],
    createdAt: new Date().toISOString()
  }));
}

const DEFAULTS = {
  reservations: [],
  categories: null, // derived from books on first run
  notifications: [],
  users: [
    { userId: 'USR-2026-001', name: 'Maria Santos', email: 'maria.santos@example.com', role: 'student', course: 'BS Information Technology', password: '1234', createdAt: '2026-01-15T08:00:00.000Z' },
    { userId: 'JAY-001', name: 'Jay Rivera', email: 'jay.rivera@example.com', role: 'student', course: 'BS Computer Science', password: '1234', createdAt: '2026-02-02T08:00:00.000Z' },
    { userId: 'MEF-201-21', name: 'Mark Flores', email: 'mark.flores@example.com', role: 'student', course: 'BS Education', password: '1234', createdAt: '2026-02-10T08:00:00.000Z' },
    { userId: 'staff', name: 'Liza Cruz', email: 'liza.cruz@example.com', role: 'staff', password: 'staff123', createdAt: '2026-01-05T08:00:00.000Z' },
    { userId: 'admin', name: 'System Administrator', email: 'admin@libborrow.local', role: 'admin', password: 'admin123', createdAt: '2026-01-01T08:00:00.000Z' }
  ],
  settings: {
    libraryName: 'LibBorrow',
    tagline: 'Connecting Knowledge, Simplifying Access',
    finePerDay: 5,
    loanDays: 14,
    maxBooks: 10,
    maxReservations: 3,
    reservationHoldDays: 3,
    emailNotifications: true,
    libraryEmail: 'library@libborrow.local',
    hours: 'Monday to Friday: 8:00 AM – 5:00 PM\nSaturday: 8:00 AM – 12:00 NN\nSunday & Holidays: Closed',
    contact: '(02) 8123-4567 · library@libborrow.local',
    address: '2nd Floor, Learning Resource Center, Main Campus',
    rules: [
      'Students may reserve up to 3 books online at a time.',
      'Online reservations are held for 3 days after they are marked ready.',
      'Borrowing and returning are processed at the Circulation Desk.',
      'A fine of ₱5.00 per day is charged for every overdue book.',
      'Take care of borrowed materials. Lost or damaged books must be replaced.'
    ],
    announcements: [
      {
        id: 'ANN-001',
        title: 'Welcome to LibBorrow!',
        body: 'Browse the catalog, reserve a book online, and pick it up at the Circulation Desk. You no longer need to borrow online — reserve here and borrow on site.',
        date: '2026-12-01T08:00:00.000Z',
        active: true
      },
      {
        id: 'ANN-002',
        title: 'Finals Week Extended Hours',
        body: 'The library will be open until 7:00 PM from December 8 to December 19 to support finals week.',
        date: '2026-12-03T08:00:00.000Z',
        active: true
      }
    ]
  },
  emails: []
};

function filePath(name) {
  return path.join(ROOT, FILES[name]);
}

function readFile(name) {
  const fp = filePath(name);
  if (!fs.existsSync(fp)) return undefined;
  try {
    const raw = fs.readFileSync(fp, 'utf8').trim();
    if (!raw) return undefined;
    return JSON.parse(raw);
  } catch (err) {
    console.log(`Warning: ${FILES[name]} is empty or invalid. Re-seeding.`);
    return undefined;
  }
}

function seed(name) {
  if (name === 'categories') {
    const books = cache.books || readFile('books') || [];
    return defaultCategories(books);
  }
  const value = DEFAULTS[name];
  return value === undefined ? [] : JSON.parse(JSON.stringify(value));
}

function normalizeUsers() {
  const users = cache.users;
  if (!Array.isArray(users)) return;
  let changed = false;
  for (const user of users) {
    if (!user.password) {
      user.password = '1234';
      changed = true;
    }
  }
  if (changed) write('users', users);
}

function init() {
  for (const name of Object.keys(FILES)) {
    let value = readFile(name);
    if (value === undefined) {
      value = seed(name);
      write(name, value);
    }
    cache[name] = value;
  }
  // Accounts created without a password get the library default so students
  // and staff can still sign in.
  normalizeUsers();
  // Make sure the category list covers every category already used by books.
  syncCategories();
  return cache;
}

function get(name) {
  if (!(name in cache)) {
    let value = readFile(name);
    if (value === undefined) {
      value = seed(name);
      write(name, value);
    }
    cache[name] = value;
  }
  return cache[name];
}

function write(name, value) {
  fs.writeFileSync(filePath(name), JSON.stringify(value, null, 2), 'utf8');
}

function save(name, value) {
  cache[name] = value;
  write(name, value);
}

function syncCategories() {
  const books = get('books');
  const categories = get('categories');
  let changed = false;
  for (const book of books) {
    if (!book.category) continue;
    if (!categories.some(c => c.name.toLowerCase() === book.category.toLowerCase())) {
      categories.push({
        id: `CAT-${Date.now()}-${categories.length}`,
        name: book.category,
        description: `${book.category} collection`,
        color: 'Primary',
        createdAt: new Date().toISOString()
      });
      changed = true;
    }
  }
  if (changed) save('categories', categories);
}

function nextId(prefix, list, key = 'id') {
  const n = list.length + 1;
  let id = `${prefix}-${String(n).padStart(3, '0')}`;
  while (list.some(item => item[key] === id)) {
    id = `${prefix}-${String(++n).padStart(3, '0')}`;
  }
  return id;
}

module.exports = { init, get, save, write, syncCategories, nextId, ROOT };
