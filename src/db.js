import Database from 'better-sqlite3';
import { config } from './config.js';

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = OFF');

const DEFAULT_REMINDER_TIMES = ['08:30', '14:00', '20:00'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const now = () => new Date().toISOString();

export function normalizePhone(raw = '') {
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('08')) return `62${digits.slice(1)}`;
  if (digits.startsWith('8')) return `62${digits}`;
  return digits;
}

export function isValidPhone(phone) {
  return /^628\d{7,13}$/.test(phone);
}

function parseTimes(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((t) => typeof t === 'string' && TIME_RE.test(t))) {
      return [...new Set(parsed)].sort();
    }
  } catch {
    // Gunakan jadwal default bila format JSON tidak valid.
  }
  return [...DEFAULT_REMINDER_TIMES];
}

function parseLastReminder(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hydrateUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    chat_jid: row.chat_jid || null,
    is_active: row.is_active === 1,
    reminder_enabled: row.reminder_enabled === 1,
    reminder_times: parseTimes(row.reminder_times),
    reminder_last: parseLastReminder(row.reminder_last),
    created_at: row.created_at,
  };
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      chat_jid TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      reminder_enabled INTEGER NOT NULL DEFAULT 1 CHECK (reminder_enabled IN (0, 1)),
      reminder_times TEXT NOT NULL DEFAULT '["08:30","14:00","20:00"]',
      reminder_last TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const userCols = db.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name);
  if (!userCols.includes('reminder_last')) {
    db.exec(`ALTER TABLE users ADD COLUMN reminder_last TEXT`);
  }

  // Ambil pengaturan pengingat lama dari tabel settings jika pernah disimpan di versi single-user.
  const legacyEnabledRow = db.prepare(`SELECT value FROM settings WHERE key = 'reminder_enabled'`).get();
  const legacyTimesRow = db.prepare(`SELECT value FROM settings WHERE key = 'reminder_times'`).get();
  const legacyLastRow = db.prepare(`SELECT value FROM settings WHERE key = 'reminder_last'`).get();
  const initialEnabled = legacyEnabledRow ? (legacyEnabledRow.value === '1' ? 1 : 0) : 1;
  const initialTimes = JSON.stringify(parseTimes(legacyTimesRow?.value));
  const initialLast = legacyLastRow?.value || null;

  // Jika tabel users masih kosong saat startup, seed otomatis dari ALLOWED_NUMBERS di .env.
  const userCount = db.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
  if (userCount === 0 && config.allowed.length > 0) {
    const insertUser = db.prepare(`
      INSERT OR IGNORE INTO users (name, phone, is_active, reminder_enabled, reminder_times, reminder_last, created_at)
      VALUES (?, ?, 1, ?, ?, ?, ?)
    `);
    config.allowed.forEach((rawPhone, idx) => {
      const phone = normalizePhone(rawPhone);
      if (phone) {
        insertUser.run(`Pengguna ${idx + 1}`, phone, initialEnabled, initialTimes, idx === 0 ? initialLast : null, now());
      }
    });
  }

  const sessionsTable = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`)
    .get();

  if (!sessionsTable) {
    db.exec(`
      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        archived_at TEXT
      );
      CREATE UNIQUE INDEX one_active_session_per_user ON sessions(user_id, status) WHERE status = 'active';
      CREATE INDEX sessions_by_user ON sessions(user_id, status, id);
    `);
  } else {
    const sessionCols = db.prepare(`PRAGMA table_info(sessions)`).all().map((c) => c.name);
    const oldIndex = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'one_active_session'`)
      .get();

    if (!sessionCols.includes('user_id') || oldIndex) {
      let firstUser = db.prepare(`SELECT id FROM users ORDER BY id ASC LIMIT 1`).get();
      const existingSessionCount = db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get().c;

      // Jika ada sesi lama namun belum ada user sama sekali, buat pengguna awal agar riwayat tidak hilang.
      if (!firstUser && existingSessionCount > 0) {
        const fallbackPhone = normalizePhone(config.allowed[0] || config.reminderTarget || '628000000000');
        const info = db
          .prepare(
            `INSERT INTO users (name, phone, is_active, reminder_enabled, reminder_times, reminder_last, created_at)
             VALUES (?, ?, 1, ?, ?, ?, ?)`,
          )
          .run('Pengguna Awal', fallbackPhone, initialEnabled, initialTimes, initialLast, now());
        firstUser = { id: Number(info.lastInsertRowid) };
      }

      db.exec(`
        DROP INDEX IF EXISTS one_active_session;
        DROP INDEX IF EXISTS one_active_session_per_user;
        DROP INDEX IF EXISTS sessions_by_user;
        CREATE TABLE sessions_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
          created_at TEXT NOT NULL,
          archived_at TEXT
        );
      `);

      if (firstUser) {
        if (sessionCols.includes('user_id')) {
          db.prepare(
            `INSERT INTO sessions_new (id, user_id, status, created_at, archived_at)
             SELECT id, COALESCE(user_id, ?), status, created_at, archived_at FROM sessions`,
          ).run(firstUser.id);
        } else {
          db.prepare(
            `INSERT INTO sessions_new (id, user_id, status, created_at, archived_at)
             SELECT id, ?, status, created_at, archived_at FROM sessions`,
          ).run(firstUser.id);
        }
      }

      db.exec(`
        DROP TABLE sessions;
        ALTER TABLE sessions_new RENAME TO sessions;
        CREATE UNIQUE INDEX one_active_session_per_user ON sessions(user_id, status) WHERE status = 'active';
        CREATE INDEX sessions_by_user ON sessions(user_id, status, id);
      `);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
      source TEXT NOT NULL DEFAULT 'whatsapp',
      created_at TEXT NOT NULL,
      done_at TEXT,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS tasks_by_session ON tasks(session_id, deleted_at);
  `);

  const taskCols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name);
  if (!taskCols.includes('user_id')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
  }
  db.exec(`
    UPDATE tasks
    SET user_id = (SELECT user_id FROM sessions WHERE sessions.id = tasks.session_id)
    WHERE user_id IS NULL;
    CREATE INDEX IF NOT EXISTS tasks_by_user ON tasks(user_id, session_id);

    CREATE TABLE IF NOT EXISTS one_off_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      remind_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'cancelled')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS one_off_by_status_time ON one_off_reminders(status, remind_at);
    CREATE INDEX IF NOT EXISTS one_off_by_user ON one_off_reminders(user_id, status, remind_at);
  `);
}

db.transaction(migrate)();
db.pragma('foreign_keys = ON');

/* Manajemen Pengguna */

export function listUsers() {
  const rows = db.prepare(`SELECT * FROM users ORDER BY id ASC`).all();
  const pendingCountStmt = db.prepare(`
    SELECT COUNT(*) AS c
    FROM tasks t
    JOIN sessions s ON s.id = t.session_id
    WHERE s.user_id = ? AND s.status = 'active' AND t.deleted_at IS NULL AND t.status = 'pending'
  `);
  const oneOffCountStmt = db.prepare(`
    SELECT COUNT(*) AS c
    FROM one_off_reminders
    WHERE user_id = ? AND status = 'pending'
  `);
  return rows.map((r) => ({
    ...hydrateUser(r),
    pending_count: pendingCountStmt.get(r.id).c,
    one_off_count: oneOffCountStmt.get(r.id).c,
  }));
}

export function listActiveUsers() {
  return db
    .prepare(`SELECT * FROM users WHERE is_active = 1 ORDER BY id ASC`)
    .all()
    .map(hydrateUser);
}

export function getUserById(id) {
  const row = db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(id));
  return hydrateUser(row);
}

export function getUserByPhone(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return null;
  const row = db.prepare(`SELECT * FROM users WHERE phone = ?`).get(phone);
  return hydrateUser(row);
}

export function getActiveUserByPhone(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return null;
  const row = db.prepare(`SELECT * FROM users WHERE phone = ? AND is_active = 1`).get(phone);
  return hydrateUser(row);
}

export function createUser({ name, phone: rawPhone }) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) throw new Error('Nama pengguna wajib diisi.');
  if (cleanName.length > 80) throw new Error('Nama maksimal 80 karakter.');

  const phone = normalizePhone(rawPhone);
  if (!isValidPhone(phone)) {
    throw new Error('Nomor WhatsApp tidak valid. Gunakan format 08xxx, +628xxx, atau 628xxx (10-15 digit).');
  }

  const exists = db.prepare(`SELECT id FROM users WHERE phone = ?`).get(phone);
  if (exists) throw new Error(`Nomor ${phone} sudah terdaftar.`);

  const info = db
    .prepare(
      `INSERT INTO users (name, phone, is_active, reminder_enabled, reminder_times, created_at)
       VALUES (?, ?, 1, 1, ?, ?)`,
    )
    .run(cleanName, phone, JSON.stringify(DEFAULT_REMINDER_TIMES), now());

  const user = getUserById(info.lastInsertRowid);
  activeSession(user.id);
  return user;
}

export function updateUser(id, patch = {}) {
  const current = getUserById(id);
  if (!current) throw new Error('Pengguna tidak ditemukan.');

  const nextName = patch.name !== undefined ? String(patch.name).trim() : current.name;
  if (!nextName) throw new Error('Nama pengguna tidak boleh kosong.');
  if (nextName.length > 80) throw new Error('Nama maksimal 80 karakter.');

  let nextPhone = current.phone;
  if (patch.phone !== undefined) {
    nextPhone = normalizePhone(patch.phone);
    if (!isValidPhone(nextPhone)) {
      throw new Error('Nomor WhatsApp tidak valid. Gunakan format 08xxx, +628xxx, atau 628xxx.');
    }
    const conflict = db.prepare(`SELECT id FROM users WHERE phone = ? AND id != ?`).get(nextPhone, current.id);
    if (conflict) throw new Error(`Nomor ${nextPhone} sudah dipakai pengguna lain.`);
  }

  const nextActive =
    patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : current.is_active ? 1 : 0;

  db.prepare(`UPDATE users SET name = ?, phone = ?, is_active = ? WHERE id = ?`).run(
    nextName,
    nextPhone,
    nextActive,
    current.id,
  );
  return getUserById(current.id);
}

export function updateUserChatJid(userId, chatJid) {
  if (!userId || !chatJid || typeof chatJid !== 'string') return;
  db.prepare(`UPDATE users SET chat_jid = ? WHERE id = ?`).run(chatJid, Number(userId));
}

export function updateUserReminders(userId, { enabled, times }) {
  const current = getUserById(userId);
  if (!current) throw new Error('Pengguna tidak ditemukan.');
  if (typeof enabled !== 'boolean') throw new Error('Status pengingat tidak valid.');
  if (!Array.isArray(times) || times.length === 0) throw new Error('Isi minimal satu jam pengingat.');
  if (!times.every((t) => typeof t === 'string' && TIME_RE.test(t))) {
    throw new Error('Format jam harus HH:MM.');
  }
  const unique = [...new Set(times)].sort();
  if (unique.length > 12) throw new Error('Maksimal 12 jam pengingat.');

  db.prepare(`UPDATE users SET reminder_enabled = ?, reminder_times = ? WHERE id = ?`).run(
    enabled ? 1 : 0,
    JSON.stringify(unique),
    current.id,
  );
  return getUserById(current.id);
}

export function recordUserReminderResult(userId, record) {
  db.prepare(`UPDATE users SET reminder_last = ? WHERE id = ?`).run(JSON.stringify(record), Number(userId));
}

export const deleteUser = db.transaction((id) => {
  const userId = Number(id);
  const current = getUserById(userId);
  if (!current) throw new Error('Pengguna tidak ditemukan.');
  db.prepare(`DELETE FROM one_off_reminders WHERE user_id = ?`).run(userId);
  db.prepare(`DELETE FROM tasks WHERE user_id = ? OR session_id IN (SELECT id FROM sessions WHERE user_id = ?)`).run(
    userId,
    userId,
  );
  db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
  db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
  return current;
});

/* Sesi & Tugas Per Pengguna */

export function activeSession(userId) {
  const uid = Number(userId);
  if (!uid) throw new Error('user_id wajib diisi.');
  let row = db.prepare(`SELECT * FROM sessions WHERE user_id = ? AND status = 'active'`).get(uid);
  if (!row) {
    const info = db
      .prepare(`INSERT INTO sessions (user_id, status, created_at) VALUES (?, 'active', ?)`)
      .run(uid, now());
    row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(info.lastInsertRowid);
  }
  return row;
}

function numbered(rows) {
  return rows.map((row, i) => ({ ...row, n: i + 1 }));
}

const taskColumns = 'id, user_id, session_id, text, status, source, created_at, done_at';

export function listTasks(userId, sessionId = activeSession(userId).id) {
  const rows = db
    .prepare(`SELECT ${taskColumns} FROM tasks WHERE session_id = ? AND deleted_at IS NULL ORDER BY id`)
    .all(sessionId);
  return numbered(rows);
}

export function addTask(userId, text, source = 'whatsapp') {
  const session = activeSession(userId);
  db.prepare(`INSERT INTO tasks (user_id, session_id, text, source, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    Number(userId),
    session.id,
    text,
    source,
    now(),
  );
}

export const addTasksBatch = db.transaction((userId, texts, source = 'whatsapp') => {
  const uid = Number(userId);
  const session = activeSession(uid);
  const stmt = db.prepare(
    `INSERT INTO tasks (user_id, session_id, text, source, created_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const createdAt = now();
  for (const text of texts) {
    stmt.run(uid, session.id, text, source, createdAt);
  }
  return texts.length;
});

export function taskByNumber(userId, n) {
  return listTasks(userId).find((t) => t.n === n) || null;
}

export function taskById(userId, id) {
  return listTasks(userId).find((t) => t.id === Number(id)) || null;
}

export function setTaskStatus(userId, id, status) {
  const task = taskById(userId, id);
  if (!task) return null;
  db.prepare(`UPDATE tasks SET status = ?, done_at = ? WHERE id = ?`).run(
    status,
    status === 'done' ? now() : null,
    task.id,
  );
  return task;
}

export function updateTaskText(userId, id, newText) {
  const task = taskById(userId, id);
  if (!task) return null;
  const clean = typeof newText === 'string' ? newText.trim() : '';
  if (!clean) return null;
  db.prepare(`UPDATE tasks SET text = ? WHERE id = ?`).run(clean, task.id);
  return { ...task, text: clean };
}

export function softDeleteTask(userId, id) {
  const task = taskById(userId, id);
  if (!task) return null;
  db.prepare(`UPDATE tasks SET deleted_at = ? WHERE id = ?`).run(now(), task.id);
  return task;
}

// Eksekusi perintah borongan (ok/oke, batal, hapus) dalam satu transaksi SQLite berdasarkan nomor tampilan awal.
export const batchTaskAction = db.transaction((userId, numbers, action) => {
  const uid = Number(userId);
  const uniqueNums = [...new Set(numbers.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const currentTasks = listTasks(uid);
  const byNumber = new Map(currentTasks.map((t) => [t.n, t]));

  const validNums = [];
  const invalidNums = [];
  const targetTasks = [];

  for (const n of uniqueNums) {
    const found = byNumber.get(n);
    if (found) {
      validNums.push(n);
      targetTasks.push(found);
    } else {
      invalidNums.push(n);
    }
  }

  if (targetTasks.length > 0) {
    const ts = now();
    if (action === 'hapus') {
      const delStmt = db.prepare(`UPDATE tasks SET deleted_at = ? WHERE id = ?`);
      for (const t of targetTasks) delStmt.run(ts, t.id);
    } else {
      const nextStatus = action === 'batal' ? 'pending' : 'done';
      const doneAt = nextStatus === 'done' ? ts : null;
      const statusStmt = db.prepare(`UPDATE tasks SET status = ?, done_at = ? WHERE id = ?`);
      for (const t of targetTasks) statusStmt.run(nextStatus, doneAt, t.id);
    }
  }

  return { valid: validNums, invalid: invalidNums };
});

// Arsipkan sesi saat ini beserta tugas done, lalu pindahkan semua tugas pending ke sesi baru mulai dari nomor 1.
export const tidySession = db.transaction((userId) => {
  const uid = Number(userId);
  const session = activeSession(uid);
  const tasks = listTasks(uid, session.id);
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const pendingCount = tasks.length - doneCount;

  if (doneCount === 0) {
    return { tidied: false, doneCount: 0, movedCount: pendingCount };
  }

  const ts = now();
  db.prepare(`UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ?`).run(ts, session.id);
  const info = db
    .prepare(`INSERT INTO sessions (user_id, status, created_at) VALUES (?, 'active', ?)`)
    .run(uid, ts);
  const newSessionId = Number(info.lastInsertRowid);

  db.prepare(
    `UPDATE tasks SET session_id = ? WHERE session_id = ? AND status = 'pending' AND deleted_at IS NULL`,
  ).run(newSessionId, session.id);

  return { tidied: true, doneCount, movedCount: pendingCount };
});

// Sesi kosong tidak diarsipkan: tidak ada riwayat yang berguna untuk disimpan.
export const resetSession = db.transaction((userId) => {
  const uid = Number(userId);
  const session = activeSession(uid);
  const count = listTasks(uid, session.id).length;
  if (count === 0) return { archived: false, count: 0 };
  db.prepare(`UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ?`).run(now(), session.id);
  db.prepare(`INSERT INTO sessions (user_id, status, created_at) VALUES (?, 'active', ?)`).run(uid, now());
  return { archived: true, count };
});

export function archivedSessions(userId, limit = 50) {
  const uid = Number(userId);
  const sessions = db
    .prepare(
      `SELECT id, user_id, created_at, archived_at
       FROM sessions
       WHERE user_id = ? AND status = 'archived'
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(uid, limit);
  const deletedCount = db.prepare(
    `SELECT COUNT(*) AS c FROM tasks WHERE session_id = ? AND deleted_at IS NOT NULL`,
  );
  return sessions.map((s) => {
    const tasks = listTasks(uid, s.id);
    return {
      ...s,
      tasks,
      done: tasks.filter((t) => t.status === 'done').length,
      deleted: deletedCount.get(s.id).c,
    };
  });
}

/* Pengingat Sekali Jalan (One-Off Reminders) */

export function listOneOffReminders(userId) {
  const rows = db
    .prepare(
      `SELECT id, user_id, text, remind_at, status, created_at
       FROM one_off_reminders
       WHERE user_id = ? AND status = 'pending'
       ORDER BY remind_at ASC, id ASC`,
    )
    .all(Number(userId));
  return numbered(rows);
}

export function createOneOffReminder(userId, { text, remindAt }) {
  const uid = Number(userId);
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!cleanText) throw new Error('Isi pesan pengingat wajib diisi.');
  if (cleanText.length > 500) throw new Error('Pesan pengingat maksimal 500 karakter.');

  const info = db
    .prepare(
      `INSERT INTO one_off_reminders (user_id, text, remind_at, status, created_at)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(uid, cleanText, remindAt, now());

  return db
    .prepare(`SELECT id, user_id, text, remind_at, status, created_at FROM one_off_reminders WHERE id = ?`)
    .get(info.lastInsertRowid);
}

export function cancelOneOffReminderById(userId, id) {
  const uid = Number(userId);
  const rid = Number(id);
  const row = db
    .prepare(`SELECT id, user_id, text, remind_at, status FROM one_off_reminders WHERE id = ? AND user_id = ? AND status = 'pending'`)
    .get(rid, uid);
  if (!row) return null;
  db.prepare(`UPDATE one_off_reminders SET status = 'cancelled' WHERE id = ?`).run(rid);
  return row;
}

export const cancelOneOffRemindersByNumbers = db.transaction((userId, numbers) => {
  const uid = Number(userId);
  const uniqueNums = [...new Set(numbers.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const active = listOneOffReminders(uid);
  const byNumber = new Map(active.map((r) => [r.n, r]));

  const valid = [];
  const invalid = [];
  const stmt = db.prepare(`UPDATE one_off_reminders SET status = 'cancelled' WHERE id = ?`);

  for (const n of uniqueNums) {
    const item = byNumber.get(n);
    if (item) {
      stmt.run(item.id);
      valid.push(n);
    } else {
      invalid.push(n);
    }
  }

  return { valid, invalid };
});

export function listDueOneOffReminders(cutoffJakartaIso) {
  return db
    .prepare(
      `SELECT r.id, r.user_id, r.text, r.remind_at, r.status, r.created_at
       FROM one_off_reminders r
       JOIN users u ON u.id = r.user_id
       WHERE r.status = 'pending' AND u.is_active = 1 AND r.remind_at <= ?
       ORDER BY r.remind_at ASC, r.id ASC`,
    )
    .all(cutoffJakartaIso);
}

export function markOneOffReminderSent(id) {
  db.prepare(`UPDATE one_off_reminders SET status = 'sent' WHERE id = ? AND status = 'pending'`).run(Number(id));
}

export async function createBackupSnapshot(destPath) {
  await db.backup(destPath);
  return destPath;
}

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(value));
}

export function closeDb() {
  db.close();
}
