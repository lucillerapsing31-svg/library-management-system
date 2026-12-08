# 📚 LibBorrow — Library Management System

A mini-capstone library system with a student portal, circulation desk, and administrator panel. Students reserve books online; borrowing and returning happen at the library. Email and in-app notifications are sent automatically for due dates, overdue books, fines, and reservations.

## Quick start

```powershell
npm install
npm start
```

Open <http://localhost:3000>.

### Sample accounts

| Role | User ID | Password |
| --- | --- | --- |
| Student | `USR-2026-001` | `1234` |
| Student | `JAY-001` | `1234` |
| Student | `MEF-201-21` | `1234` |
| Staff | `STAFF-001` | `staff123` |
| Admin | `admin` | `admin123` |

> These are sample credentials for testing. The login page does not display them; the role is detected automatically from the account.

## What each role can do

### Student — Home (`dashboard.html`)
- Student home with library information: hours, contact, location, fine policy, rules, and announcements.
- Summary cards for active loans, due/overdue items, fines, and reservations.
- Quick search, email/in-app notification inbox, and reservation tracking.
- **No online borrowing.** Students reserve a book and claim it at the Circulation Desk.

### Student — Catalog (`catalog.html`)
- Search by title, author, Book ID, category, or shelf.
- Filter by category and availability.
- **Reserve** a book (online). The system checks copy availability, per-student reservation limits, and duplicate reservations.

### Student — My Loans & Reservations (`myloans.html`)
- Active loans with due dates, overdue status, and current fines.
- Reservation tracking with reservation code, queue position, and cancel action.
- Returned-book history with fines paid/balance.
- Notification inbox with email indicators.

### Staff — Circulation Desk (`staff.html`)
- Reservation queue: mark ready (sends email), check out, decline, or cancel.
- **On-site reservations**: reserve at the desk for walk-in students, including books that are currently unavailable (waitlist). Optional name and email capture; new accounts receive the default password `1234`.
- Walk-in / on-site checkout with custom due date.
- Active loans: change due date, renew, process returns.
- Fines: record full or partial payments; receipts are emailed.
- Manual notifications and the email outbox.

### Admin — Admin Panel (`admin.html`)
- Overview dashboard with today’s activity.
- **Inventory** per book: copies, available copies, shelf, condition, damaged, lost.
- **Categories**: create, edit, delete (with usage protection). Common genres such as Horror, Science Fiction, Mystery, Thriller, and Fantasy are preloaded.
- **Books**: add, edit, delete, assign categories and shelves. Book IDs look like `BK-001` and are auto-suggested when adding a new title.
- **Reservation tracking** with search and status actions.
- **Separate Daily and Monthly reports**, each with its own date/month picker, search bar, summary cards, category breakdown, transaction tables, and CSV export.
- **Announcements** shown on the student home.
- **Settings**: fine rate, loan period, borrowing/reservation limits, hold period, library hours, contact, rules, and email toggle.
- **Email outbox** and test-email tool.

## Email notifications

The system scans for due/overdue loans hourly (and at startup):

- Due in 3 days → reminder
- Due today → reminder
- Overdue → notice with the current fine
- Reservation ready / expired / cancelled → update
- Checkout, return, renewal, due-date change, fine payment → receipt/notice

### Offline mode (default)

No setup is needed. Emails are written to `emails.json` and shown in the **Email Outbox** in the admin/staff pages. This keeps the system fully functional offline for demos.

### Real SMTP delivery

Install the optional mailer and set environment variables before starting:

```powershell
npm install nodemailer
$env:SMTP_HOST="smtp.gmail.com"
$env:SMTP_PORT="587"
$env:SMTP_SECURE="false"
$env:SMTP_USER="your-address@gmail.com"
$env:SMTP_PASS="your-app-password"
$env:SMTP_FROM="LibBorrow Library <your-address@gmail.com>"
npm start
```

If SMTP is configured but delivery fails, the error is recorded in the outbox and the app keeps running.

## Fine policy

- Default: **₱5.00 per overdue day** (configurable in Admin → Settings).
- Fines are calculated when a book is returned and shown live for active overdue loans.
- Staff can record partial or full payments; each payment sends an email receipt.

## Data files

All data is stored as JSON in the project root and created automatically:

| File | Contents |
| --- | --- |
| `books.json` | Book catalog and inventory |
| `loans.json` | Loans, returns, and fine payments |
| `reservations.json` | Online/on-site reservations and history |
| `categories.json` | Book categories |
| `notifications.json` | In-app notifications |
| `users.json` | Student/staff/admin profiles and emails |
| `settings.json` | Library settings and announcements |
| `emails.json` | Email outbox (SMTP or offline) |

## Key API endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| POST | `/api/auth/login` | Sign in |
| GET | `/api/books?q=` | Search catalog |
| POST | `/api/reservations` | Online reservation (student) or on-site reservation (`mode: "local"`, staff) |
| GET | `/api/reservations/track/:code` | Public reservation tracking |
| PUT | `/api/reservations/:id/status` | Mark ready / cancel |
| POST | `/api/reservations/:id/fulfill` | Convert reservation to loan |
| POST | `/api/loans` | Staff-only checkout |
| PUT | `/api/loans/:id/return` | Staff-only return |
| PUT | `/api/fines/:loanId/pay` | Record fine payment |
| POST | `/api/notifications/scan` | Run email/notification scan |
| GET | `/api/reports/daily?date=&q=` | Daily report with search |
| GET | `/api/reports/monthly?month=&q=` | Monthly report with search |
| GET | `/api/reports/inventory` | Inventory report |
| GET | `/api/emails` | Email outbox |

## Project structure

```
server.js              Express server and REST API
lib/db.js              JSON data store and seeding
lib/mailer.js          SMTP / offline outbox mailer
lib/notify.js          Notification rules and email scan
lib/utils.js           Date and fine helpers
public/
  index.html           Login + public reservation tracking
  dashboard.html       Student home
  catalog.html         Search and reserve
  myloans.html         Loans, reservations, fines, notifications
  staff.html           Circulation desk
  admin.html           Inventory, categories, reports, settings
  js/common.js         Shared frontend helpers
  styles.css           Shared styles
  vendor/              Bootstrap CSS/JS bundled locally (works offline)
```
