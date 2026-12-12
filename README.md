# v1.16.3 — Existing Student WhatsApp Services

See [DEPLOYMENT-v1.16.3.md](DEPLOYMENT-v1.16.3.md) for the current release, upgrade instructions and acceptance checklist. Previous release notes follow.

# Wayforward Studyhall v1.16.1

**Current instructions:** See [DEPLOYMENT-v1.16.1.md](DEPLOYMENT-v1.16.1.md). The release uses authenticated staff sessions; older instructions below describe previous versions and must not be used for current authentication settings.

---

# v1.15.0 release note

See DEPLOYMENT-v1.15.0.md for the new WhatsApp payment workflow, staging configuration and acceptance checklist. Older release notes below are retained for reference.

# Studyhall Node.js backend

This package is a separate Node.js API for the GoDaddy host. It uses the MySQL tables in `schema.sql`; it does not replace or modify the existing CRM process.

## Current API coverage

Implemented in this server release:

- Health check and MySQL connection check
- Public registration form data and registration submission
- Public daily walk-in form data and submission, including optional Aadhaar document upload
- Public payment receipt form data, member lookup by branch and seat, and receipt upload
- Printable member application details
- Daily walk-in report
- Branch dashboard with separate operating income, expenses, surplus, and refundable deposit balances
- Branch and consolidated accounting reports, including receipt details, deposit collections/returns, expenses, payment-mode totals, and month-wise summaries
- Staff-entered pending registrations, duplicate checks, review and rejection
- Transactional registration approval with seat allocation, member creation, initial fee receipt, refundable-deposit records and audit trail
- Month-wise subscription payment status with Paid, Partial, Not Paid and Overdue states
- One bill per member and month, with up to three payment transactions, individual modes/references, receipts, and remaining-balance checks
- UPI receipt review that records the verified amount as a payment part; member payment history lists each transaction
- Deposit register and member deposit history, with collection receipts and paid dates
- Exit-only refund, partial refund, adjustment and forfeiture entries with voucher numbers, running balances, and audit logs
- Deposit liability and pending return balances kept separate from subscription income
- Renewal intent lists generated from the 20th, with manual response updates and payment status linked to the monthly bill
- Expiry tracking with configurable 0–30 day grace period; expiry does not release seats or refund deposits
- Daily fee reminder queue with duplicate prevention, WhatsApp click-to-chat messages, and staff-recorded send status
- Expense entry and editing with branch/category/date filters, daily/monthly/filtered totals, payment mode and reference capture
- Expense cancellation with required reason, retained cancelled record, and audit log
- Member profile editing, duplicate-mobile checks, audited membership status changes, and seat release on exit
- Seat changes and inter-branch transfers with destination availability checks; operational deposit liability moves with the member while historical receipts remain assigned to the collecting branch
- Full database and uploaded-file backups in private server storage, backup history, and restore with a safety snapshot

The GitHub `index.html` now loads only data for the selected view. Dashboard, report, registration review, monthly payment, and deposit management operations are available from Node/MySQL, along with the public form operations listed above. Other admin API calls in the Apps Script project are not all migrated yet. The server returns `METHOD_NOT_MIGRATED` for those operations, so this remains a staged migration rather than a complete replacement.

The accounting summaries are cash-receipt reports: fee and other receipts are separated from refundable deposits; deposit returns reduce the deposit balance and are shown separately; active expenses are reported as cash outflows. These reports are not a complete accrual-basis, double-entry general ledger because the current data model does not record receivables, payables, or journal entries.

## Files

- `server.js` — Node.js/Express API
- `package.json` — GoDaddy install and start settings
- `.env.example` — environment variables to enter in GoDaddy
- `api-client.js` — compatibility bridge for the existing `google.script.run` call style
- `schema.sql` — MySQL tables created from the supplied Excel workbook
- `api-config.example.js` — frontend API URL configuration example

## GoDaddy setup

1. Create a separate Node.js application for Studyhall. Keep it separate from the CRM application and its webhook routes.
2. Create a separate MySQL database/user for Studyhall and import `schema.sql` into that database.
3. Upload `server.js`, `package.json`, and `.env.example` to the Studyhall application directory. Do not upload `.env.example` as active credentials; enter its values in GoDaddy's environment-variable settings.
4. Set the database connection values, `FRONTEND_ORIGINS`, and a long random `FILE_URL_SECRET` in GoDaddy. Set a separate random `BACKUP_RESTORE_KEY` of at least 32 characters to enable restore. `BACKUP_DIR` defaults to `./private_backups`; `PUBLIC_BASE_URL` is optional.
5. Set the app startup file to `server.js`, install dependencies from `package.json`, and start the app.
6. GoDaddy's site health monitor can check the root URL (`/`), which returns a simple HTTP 200 status. Then open `https://<your-api-host>/api/health`; a healthy response includes `"database":"connected"`.
7. In the GitHub frontend, copy `api-config.example.js` to `api-config.js`, set the API URL, then load `api-config.js` and `api-client.js` before the page's application script.

Uploaded photos and receipts are stored in `UPLOAD_DIR` with private file permissions. Full backups in `BACKUP_DIR` include all MySQL tables and those uploaded files. Backups stay private on the server; download or copy them using the hosting provider's file tools. Restore replaces database rows and uploaded files, requires typing `RESTORE` and entering `BACKUP_RESTORE_KEY`, and creates a full safety backup first. Keep `FILE_URL_SECRET` unchanged after deployment or previously saved file links will stop working.

The MySQL environment variable names now match `GoDaddy_DB_Connection_Test_v1.2.zip`: `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME`. This server also reads `DB_ALLOW_PUBLIC_KEY_RETRIEVAL` and `DB_CONNECT_TIMEOUT`; the example sets public-key retrieval to `true`, matching the connection diagnostic's setup.

## Important migration boundary

Some reminder automation still has operations that need to be ported from Apps Script to Node/MySQL before the full admin frontend can move. Member management, renewal intent, due and expiry tracking, manual WhatsApp reminder workflow, expenses, payments, deposits, and private full backups/restores listed above are available in this release. WhatsApp Cloud API templates, consent tracking, delivery webhooks, inbound YES/NO/STOP handling, and the walk-in customer chat flow are included in v1.13.2; see `WHATSAPP-INTEGRATION-GUIDE.md`. This package does not deploy anything automatically and does not change the running Google Apps Script app.


## v1.11.0 accounting exports

Accounts & Reports provides a double-entry ledger CSV, TallyPrime voucher XML, and a Tally CSV worksheet. Refundable deposit receipts are posted to a liability account, refunds reduce that liability, income and expenses remain separate, and unknown payment modes are flagged through unspecified clearing accounts. See `ACCOUNTING-EXPORT-GUIDE.md` in the release ZIP for ledger setup and import steps. This is a cash-transaction export, not a complete accrual-basis ledger; opening balances, receivables/payables, taxes and GST, and bank reconciliation are outside the available source data.


## v1.13.2 WhatsApp integration and walk-in chatbot

The backend supports opt-in based WhatsApp Cloud API template messages, delivery status callbacks, inbound renewal responses, an audit log, and click-to-chat fallbacks in the admin UI. WhatsApp tables are created automatically on first use and are also included in `schema.sql`. The integration remains disabled until the Meta credentials and approved template are configured.

The user-initiated WhatsApp flow now offers active branches, branch-specific prices, a daily walk-in form link, live monthly seat availability followed by a monthly registration link, and an enquiry capture queue in WhatsApp Centre. See `WHATSAPP-INTEGRATION-GUIDE.md` for the event map, environment variables, Meta webhook setup, template requirements, and operational notes.

## v1.14.1 staging override
For this release the older instructions requiring a manually configured FILE_URL_SECRET and staff key are superseded by DEPLOYMENT-v1.14.1.md. Use synthetic data only; staff APIs are unauthenticated. Preserve private_state/file-secret across deployments.
