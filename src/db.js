import Database from 'better-sqlite3';
import { config } from './config.js';

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_session ON sessions(status) WHERE status = 'active';

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
    source TEXT NOT NULL DEFAULT 'whatsapp',
    created_at TEXT NOT NULL,
    done_at TEXT,
    deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS tasks_by_session ON tasks(session_id, deleted_at);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

const now = () => new Date().toISOString();

export function activeSession() {
  let row = db.prepare(`SELECT * FROM sessions WHERE status = 'active'`).get();
  if (!row) {
    const info = db.prepare(`INSERT INTO sessions (status, created_at) VALUES ('active', ?)`).run(now());
    row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(info.lastInsertRowid);
  }
  return row;
}

function numbered(rows) {
  return rows.map((row, i) => ({ ...row, n: i + 1 }));
}

const taskColumns = 'id, text, status, source, created_at, done_at';

export function listTasks(sessionId = activeSession().id) {
  const rows = db
    .prepare(`SELECT ${taskColumns} FROM tasks WHERE session_id = ? AND deleted_at IS NULL ORDER BY id`)
    .all(sessionId);
  return numbered(rows);
}

export function addTask(text, source = 'whatsapp') {
  const session = activeSession();
  db.prepare(`INSERT INTO tasks (session_id, text, source, created_at) VALUES (?, ?, ?, ?)`).run(
    session.id,
    text,
    source,
    now(),
  );
}

export function taskByNumber(n) {
  return listTasks().find((t) => t.n === n) || null;
}

export function taskById(id) {
  return listTasks().find((t) => t.id === id) || null;
}

export function setTaskStatus(id, status) {
  db.prepare(`UPDATE tasks SET status = ?, done_at = ? WHERE id = ?`).run(
    status,
    status === 'done' ? now() : null,
    id,
  );
}

export function softDeleteTask(id) {
  db.prepare(`UPDATE tasks SET deleted_at = ? WHERE id = ?`).run(now(), id);
}

// Sesi kosong tidak diarsipkan: tidak ada riwayat yang berguna untuk disimpan.
export const resetSession = db.transaction(() => {
  const session = activeSession();
  const count = listTasks(session.id).length;
  if (count === 0) return { archived: false, count: 0 };
  db.prepare(`UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ?`).run(now(), session.id);
  db.prepare(`INSERT INTO sessions (status, created_at) VALUES ('active', ?)`).run(now());
  return { archived: true, count };
});

export function archivedSessions(limit = 50) {
  const sessions = db
    .prepare(`SELECT id, created_at, archived_at FROM sessions WHERE status = 'archived' ORDER BY id DESC LIMIT ?`)
    .all(limit);
  const deletedCount = db.prepare(
    `SELECT COUNT(*) AS c FROM tasks WHERE session_id = ? AND deleted_at IS NOT NULL`,
  );
  return sessions.map((s) => {
    const tasks = listTasks(s.id);
    return {
      ...s,
      tasks,
      done: tasks.filter((t) => t.status === 'done').length,
      deleted: deletedCount.get(s.id).c,
    };
  });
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

activeSession();
