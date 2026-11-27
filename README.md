# Arashiey Bot

A lightweight WhatsApp task automation bot and dark-mode web dashboard running in a single Node.js process. Built for low-memory environments and Pterodactyl panels without heavy frontend bundlers.

## Overview & Workflow

Arashiey Bot connects to WhatsApp via `@whiskeysockets/baileys` (v7) and persists task sessions in SQLite (`better-sqlite3`).

1. **Capture:** Any regular or forwarded message (including media captions) from a whitelisted number is automatically recorded as a `pending` task in the active session.
2. **Recap:** The bot replies immediately with a numbered task list (`❌` for pending, `✅` for done) and a short command reference.
3. **Manage:** Tasks can be completed, soft-deleted, listed, or archived into a new session directly from WhatsApp or through the web dashboard.
4. **Remind:** Scheduled cron jobs in `Asia/Jakarta` (WIB) check for remaining `pending` tasks and send a reminder to the target number using each task's original display number.

## Key Features

### WhatsApp Bot
- **Baileys v7 Bridge:** Uses `useMultiFileAuthState` in `auth_info/` with automatic reconnection (stops only on `loggedOut`) and live QR code generation (Data URL for the dashboard + terminal fallback).
- **Baileys v7 JID Normalization:** Supports `remoteJid`, `remoteJidAlt`, `participant`, and `participantAlt` for both private and group chats, with LID-to-phone-number lookup fallback.
- **Strict Fail-Closed Whitelist:** Only processes messages from numbers listed in `ALLOWED_NUMBERS`. If empty, all incoming messages are rejected.
- **Noise Filtering:** Ignores self-sent messages (`fromMe`) and `status@broadcast`.
- **Multi-Format Text Extraction:** Reads `conversation`, `extendedTextMessage.text`, and `imageMessage` / `videoMessage` / `documentMessage` captions so forwarded messages and captioned media are captured.
- **SQLite Session & Task Tracking:** Auto-creates `sessions`, `tasks`, and `settings` tables on startup with WAL mode enabled and soft deletion (`deleted_at`).

### Web Dashboard
- **Password-Protected Access:** All dashboard routes and API endpoints are guarded by `DASHBOARD_PASSWORD` using `HttpOnly`, `SameSite=Strict` session cookies and rate-limited login attempts.
- **WhatsApp Connection Panel:** Displays live connection status, scannable QR code when awaiting pairing, and `Sambung ulang` (reconnect) / `Logout WhatsApp` controls.
- **Active Task Management:** Add tasks, toggle completion status, delete tasks, or archive the current session via `Reset sesi`.
- **Reminder Scheduler:** Toggle automatic reminders on/off, customize `HH:MM` schedules (default `08:30`, `14:00`, `20:00` WIB), choose the target number from whitelisted numbers, and trigger a manual test reminder.
- **Session History:** Browse up to 50 previously archived sessions with their completion counts and original task numbers.
- **Zero-Bundler Dark UI:** Served directly by Express from `public/` using semantic HTML, custom CSS, Tailwind CSS CDN, and vanilla JavaScript.

## Tech Stack

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Runtime** | Node.js `>=20` (ESM) | Single-process execution |
| **Web Server** | `express` (`^5.3.0`) | Static hosting & REST API |
| **WhatsApp** | `@whiskeysockets/baileys` (`^7.0.0-rc14`) | WhatsApp Web socket & auth state |
| **Database** | `better-sqlite3` (`^13.2.0`) | Synchronous SQLite persistence |
| **Scheduler** | `node-cron` (`^4.6.0`) | Timezone-aware (`Asia/Jakarta`) cron jobs |
| **QR Code** | `qrcode` (`^1.5.4`) | Data URL & terminal QR rendering |
| **Logging** | `pino` (`^10.4.0`) | Structured JSON logging |
| **Config** | `dotenv` (`^18.0.10`) | `.env` environment loading |
| **Frontend** | HTML, Tailwind CSS CDN, Vanilla JS | Lightweight permanent dark-mode UI |

## Project Structure

```text
.
├── public/                 # Static frontend served by Express
│   ├── app.css             # Dark-mode design tokens and layout styles
│   ├── app.js              # Dashboard state, polling, and API handlers
│   ├── index.html          # Main dashboard shell
│   ├── login.html          # Login page
│   └── login.js            # Login form handler
├── src/                    # Backend modules
│   ├── auth.js             # Cookie session store and login rate limiting
│   ├── bot.js              # Indonesian command parser and recap formatter
│   ├── config.js           # Environment config and Pino logger
│   ├── db.js               # SQLite schema, sessions, tasks, and settings
│   ├── jid.js              # Baileys v7 JID normalization and whitelist check
│   ├── scheduler.js        # node-cron reminder scheduler (Asia/Jakarta)
│   └── whatsapp.js         # Baileys socket lifecycle, QR, and message listener
├── .env.example            # Environment variable template
├── .gitignore              # Ignores dependencies, secrets, auth, and DB files
├── package.json            # Dependencies and start scripts
└── server.js               # Express app entry point and API routes
```

## WhatsApp Commands

Send messages from a whitelisted number (messages from the bot's own number with `fromMe: true` are ignored):

| Command | Example | Description |
| :--- | :--- | :--- |
| *Any text / forward* | `Beli token listrik` | Adds a new `pending` task to the active session and replies with the numbered recap. |
| `<nomor> ok` / `<nomor> oke` | `1 ok` | Marks task #1 as `done` (`✅`) and sends the updated recap. |
| `<nomor> hapus` | `2 hapus` | Soft-deletes task #2 from the active session and sends the updated recap. |
| `list` | `list` | Displays the current active session task recap. |
| `reset` | `reset` | Archives the current non-empty session and starts a fresh empty session. |

## Environment Variables

Copy `.env.example` to `.env` and configure the values below:

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SERVER_PORT` | No | `3000` | HTTP server port (`PORT` is also supported; Pterodactyl sets `SERVER_PORT` automatically). |
| `DASHBOARD_PASSWORD` | Yes | *(empty)* | Password required to log into the web dashboard. Login is disabled for everyone if left empty. |
| `ALLOWED_NUMBERS` | Yes | *(empty)* | Comma-separated phone numbers in international format without `+` (e.g. `6281234567890,6285111222333`). Fail-closed if empty. |
| `REMINDER_TARGET` | No | First allowed number | Initial target number for scheduled reminders. Must be included in `ALLOWED_NUMBERS`. |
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
   Edit `.env` and set a strong `DASHBOARD_PASSWORD` along with your `ALLOWED_NUMBERS`.

3. **Start the application:**
   ```bash
   npm start
   ```
   For development with auto-restart on file changes:
   ```bash
   npm run dev
   ```

4. **Pair WhatsApp:**
   Open `http://localhost:3000` in your browser, log in with `DASHBOARD_PASSWORD`, and scan the live QR code (or scan directly from the terminal).

## Deploying on Pterodactyl Panel

This project is designed to run out of the box on a Node.js Pterodactyl egg:

1. **Node.js Version:** Use a Node.js `>=20` Docker image (`engines.node >= 20`).
2. **Startup Command:** Set the startup command to `npm start`.
3. **Port Binding:** The server automatically reads `process.env.SERVER_PORT` injected by Pterodactyl and binds to `0.0.0.0`.
4. **Environment Configuration:** Upload your `.env` file (or configure variables if your egg maps them into `.env`).
5. **Persistent Storage:** Ensure the `auth_info/` directory and the SQLite database files (`bot.db`, `bot.db-wal`, `bot.db-shm`) reside in the server's persistent container directory (`/home/container`) so your WhatsApp login session and task history survive restarts and updates.

## Security Notes

Never commit or share sensitive runtime files. The included `.gitignore` already excludes:
- `node_modules/`
- `.env` (contains `DASHBOARD_PASSWORD` and `ALLOWED_NUMBERS`)
- `auth_info/` (contains live WhatsApp session keys)
- `*.db`, `*.db-wal`, `*.db-shm`, `*.sqlite`, `*.sqlite3`, `*.sqlite-wal`, `*.sqlite-shm` (SQLite database and WAL/SHM journal files)
- `*.log`

If you expose the dashboard over a public domain using a reverse proxy (Nginx, Caddy, or Cloudflare), terminate TLS at the proxy and set `COOKIE_SECURE=true` in `.env`.
