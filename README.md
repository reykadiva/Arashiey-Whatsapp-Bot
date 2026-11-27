# Arashiey Bot

A lightweight multi-user WhatsApp task automation bot and dark-mode web dashboard running in a single Node.js process. Built for low-memory environments and Pterodactyl panels without heavy frontend bundlers.

## Overview & Workflow

Arashiey Bot connects to WhatsApp via `@whiskeysockets/baileys` (v7) and persists per-user task sessions, reminder schedules, and access controls in SQLite (`better-sqlite3`).

1. **Multi-User Isolation:** Each registered user has an isolated active session, task list, reminder schedule, and session archive. Users can be added, renamed, enabled/disabled, or deleted live from the Web Dashboard without editing `.env` or restarting the server.
2. **Capture:** Any regular or forwarded message (including media captions) from an active registered user is automatically recorded as a `pending` task in that user's active session.
3. **Recap & Self-Service Chat Commands:** The bot replies immediately with a numbered task list (`❌` for pending, `✅` for done). Users can complete, undo (`batal`), edit (`edit`), delete (`hapus`), reset sessions, or configure their own reminder times (`jam`) directly via WhatsApp chat.
4. **Anti-Ban Scheduled Reminders:** A timezone-aware (`Asia/Jakarta` / WIB) scheduler checks per-user schedules every minute. When multiple users share the same reminder minute, messages are sent sequentially with a randomized 3 to 8 second delay between users.
5. **WAL-Safe Database Backup:** Admins can download an instant SQLite snapshot (`db.backup`) from the dashboard, and an automated weekly job sends a snapshot every Sunday at `03:00` WIB as a WhatsApp document to `BACKUP_TARGET` (or the first active user).

## Key Features

### WhatsApp Bot
- **Baileys v7 Bridge:** Uses `useMultiFileAuthState` in `auth_info/` with automatic reconnection (stops only on `loggedOut`) and live QR code generation (Data URL for the dashboard + terminal fallback).
- **Baileys v7 JID Normalization & `chat_jid` Tracking:** Supports `remoteJid`, `remoteJidAlt`, `participant`, and `participantAlt` for private and group chats, with LID-to-phone-number lookup fallback. Automatically stores each user's latest `chat_jid` for reliable reminder delivery.
- **Dynamic SQLite Whitelist (Fail-Closed):** Evaluates `is_active = 1` directly from the `users` table on every incoming message. If no active users exist, all incoming messages are rejected.
- **Automatic Legacy Migration & Initial Seed:** Safe automatic schema migration for older single-user `bot.db` files. Seeds initial users from `ALLOWED_NUMBERS` in `.env` when the `users` table is empty on startup.
- **Self-Service Chat UX:** Full Indonesian command set for task editing, undoing completion, help menu, and personal reminder configuration (`jam`, `jam on`, `jam off`, `jam HH:MM ...`).
- **Anti-Ban Staggered Delivery:** Sequential reminder dispatch with a random 3-8 second delay between users scheduled at the same minute.

### Web Dashboard
- **Password-Protected with Login Rate Limiting:** Guarded by `DASHBOARD_PASSWORD` using `HttpOnly`, `SameSite=Strict` session cookies. Limits failed login attempts to a maximum of 5 per IP within a 15-minute window (`HTTP 429`), resetting automatically on a successful login or after the window expires.
- **Multi-User Management (`Pengguna` Tab):** Add users with automatic phone normalization (`08xxx` or `+628xxx` to `628xxx`), edit user names, toggle active access instantly, or delete users.
- **Account Switcher:** Switch between registered users to inspect and manage their active tasks, personal reminder schedules (including manual test reminders), and archived session history.
- **One-Click & Weekly Automated Backup:** Download a WAL-safe SQLite snapshot directly via the `Unduh Backup` button in the top bar, plus automated weekly WhatsApp document backups every Sunday at `03:00` WIB.
- **Zero-Bundler Dark UI:** Served directly by Express from `public/` using semantic HTML, custom CSS, Tailwind CSS CDN, and vanilla JavaScript.

## Tech Stack

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Runtime** | Node.js `>=20` (ESM) | Single-process execution |
| **Web Server** | `express` (`^5.3.0`) | Static hosting & REST API |
| **WhatsApp** | `@whiskeysockets/baileys` (`^7.0.0-rc14`) | WhatsApp Web socket & auth state |
| **Database** | `better-sqlite3` (`^13.2.0`) | Synchronous SQLite persistence & `db.backup()` snapshots |
| **Scheduler** | `node-cron` (`^4.6.0`) | Timezone-aware (`Asia/Jakarta`) reminders & weekly backup |
| **QR Code** | `qrcode` (`^1.5.4`) | Data URL & terminal QR rendering |
| **Logging** | `pino` (`^10.4.0`) | Structured JSON logging |
| **Config** | `dotenv` (`^18.0.10`) | `.env` environment loading |
| **Frontend** | HTML, Tailwind CSS CDN, Vanilla JS | Lightweight permanent dark-mode UI |

## Project Structure

```text
.
├── public/                 # Static frontend served by Express
│   ├── app.css             # Dark-mode design tokens and layout styles
│   ├── app.js              # Multi-user dashboard state, polling, and API handlers
│   ├── index.html          # Main dashboard shell
│   ├── login.html          # Login page
│   └── login.js            # Login form handler
├── src/                    # Backend modules
│   ├── auth.js             # Cookie session store and 15-minute IP login rate limiter
│   ├── bot.js              # Per-user Indonesian command parser and recap formatter
│   ├── config.js           # Environment config and Pino logger
│   ├── db.js               # SQLite schema, auto-migration, users, sessions, tasks, backup
│   ├── jid.js              # Baileys v7 JID normalization and dynamic SQLite user lookup
│   ├── scheduler.js        # Anti-ban per-user reminder cron & Sunday 03:00 WIB auto-backup
│   └── whatsapp.js         # Baileys socket lifecycle, QR, message listener, document sender
├── .env.example            # Environment variable template
├── .gitignore              # Ignores dependencies, secrets, auth, and DB/backup files
├── package.json            # Dependencies and start scripts
└── server.js               # Express app entry point and API routes
```

## WhatsApp Commands

Send messages from an active registered user's WhatsApp number (messages from the bot's own number with `fromMe: true` are ignored):

| Command | Example | Description |
| :--- | :--- | :--- |
| *Any text / forward* | `Beli token listrik` | Adds a new `pending` task to the user's active session and replies with the numbered recap. |
| `<nomor> ok` / `<nomor> oke` | `1 ok` | Marks task #1 as `done` (`✅`) and sends the updated recap. |
| `<nomor> batal` | `1 batal` | Reverts task #1 from `done` back to `pending` (`❌`) and sends the updated recap. |
| `<nomor> edit <teks baru>` | `1 edit beli kopi susu` | Updates the text of task #1 and sends the updated recap. |
| `<nomor> hapus` | `2 hapus` | Soft-deletes task #2 from the active session and sends the updated recap. |
| `list` | `list` | Displays the user's current active session task recap. |
| `reset` | `reset` | Archives the user's current non-empty session and starts a fresh empty session. |
| `jam` | `jam` | Shows the user's current reminder status (`Aktif` / `Mati`) and `HH:MM` schedule (WIB). |
| `jam on` / `jam off` | `jam on` | Enables or disables automatic reminders for the user. |
| `jam <HH:MM ...>` | `jam 08:00 13:30 20:00` | Updates the user's personal reminder schedule (24-hour `HH:MM` format, validated). |
| `menu` / `help` | `menu` | Displays the complete Indonesian command guide. |

## Environment Variables

Copy `.env.example` to `.env` and configure the values below:

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SERVER_PORT` | No | `3000` | HTTP server port (`PORT` is also supported; Pterodactyl sets `SERVER_PORT` automatically). |
| `DASHBOARD_PASSWORD` | Yes | *(empty)* | Password required to log into the web dashboard. Protected by a 5-attempt / 15-minute IP rate limit (`HTTP 429`). Login is disabled if empty. |
| `ALLOWED_NUMBERS` | No | *(empty)* | Comma-separated phone numbers seeded as initial active users when the `users` table is empty on startup. Subsequent user management is done via the Web Dashboard. |
| `BACKUP_TARGET` | No | First active user | Target phone number (`08xxx` / `628xxx`) to receive the automated weekly SQLite backup document every Sunday at `03:00` WIB. |
| `REMINDER_TARGET` | No | *(empty)* | Optional fallback phone number used only when migrating legacy single-user databases without `ALLOWED_NUMBERS`. |
| `DB_PATH` | No | `./bot.db` | Path to the SQLite database file. |
| `AUTH_DIR` | No | `./auth_info` | Directory for Baileys multi-file authentication state. |
| `LOG_LEVEL` | No | `info` | Pino logging level (`debug`, `info`, `warn`, `error`). |
| `COOKIE_SECURE` | No | `false` | Set to `true` when serving the dashboard behind an HTTPS reverse proxy. |

## Local Installation & Usage

1. **Clone the repository and install dependencies:**
   ```bash
   git clone https://github.com/reykadiva/Arashiey-Whatsapp-Bot.git
   cd Arashiey-Whatsapp-Bot
   npm install
   ```

2. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and set a strong `DASHBOARD_PASSWORD` (and optionally initial `ALLOWED_NUMBERS` and `BACKUP_TARGET`).

3. **Start the application:**
   ```bash
   npm start
   ```
   For development with auto-restart on file changes:
   ```bash
   npm run dev
   ```

4. **Pair WhatsApp & Manage Users:**
   Open `http://localhost:3000` in your browser, log in with `DASHBOARD_PASSWORD`, scan the live QR code, and manage users in the **Pengguna** tab.

## Deploying on Pterodactyl Panel

This project runs out of the box on a Node.js Pterodactyl egg:

1. **Node.js Version:** Use a Node.js `>=20` Docker image (`engines.node >= 20`).
2. **Startup Command:** Set the startup command to `npm start`.
3. **Port Binding:** The server automatically reads `process.env.SERVER_PORT` injected by Pterodactyl and binds to `0.0.0.0`.
4. **Environment Configuration:** Upload your `.env` file (or configure variables if your egg maps them into `.env`).
5. **Persistent Storage:** Ensure the `auth_info/` directory and the SQLite database files (`bot.db`, `bot.db-wal`, `bot.db-shm`) reside in the server's persistent container directory (`/home/container`) so your WhatsApp login session, registered users, and task history survive restarts. You can also download manual backups anytime from the **Unduh Backup** button in the dashboard.

## Security Notes

Never commit or share sensitive runtime files. The included `.gitignore` excludes:
- `node_modules/`
- `.env` (contains `DASHBOARD_PASSWORD`, `ALLOWED_NUMBERS`, and `BACKUP_TARGET`)
- `auth_info/` (contains live WhatsApp session keys)
- `*.db`, `*.db-wal`, `*.db-shm`, `*.sqlite`, `*.sqlite3`, `*.sqlite-wal`, `*.sqlite-shm`, `*backup*.db*`, `*.tmp` (SQLite database, WAL/SHM journals, and temporary backup snapshots)
- `*.log`, `*.zip`

If you expose the dashboard over a public domain using a reverse proxy (Nginx, Caddy, or Cloudflare), terminate TLS at the proxy and set `COOKIE_SECURE=true` in `.env`.
