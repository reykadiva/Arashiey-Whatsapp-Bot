import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config, log } from './src/config.js';
import * as db from './src/db.js';
import { isAuthed, lockedFor, login, logout as authLogout, sessionCookie } from './src/auth.js';
import * as wa from './src/whatsapp.js';
import { applySchedule, getReminderSettings, runReminder, saveReminderSettings } from './src/scheduler.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PUBLIC_PATHS = new Set(['/login', '/login.js', '/app.css', '/favicon.ico']);
const MAX_TASK_TEXT = 1000;

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
  });
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '16kb' }));

app.get('/favicon.ico', (req, res) => res.status(204).end());

app.post('/api/auth/login', (req, res) => {
  const wait = lockedFor(req.ip);
  if (wait) return res.status(429).json({ error: `Terlalu banyak percobaan. Coba lagi dalam ${wait} detik.` });
  if (!config.password) {
    return res.status(503).json({ error: 'DASHBOARD_PASSWORD belum diisi di .env, login dinonaktifkan.' });
  }
  const token = login(req.ip, req.body?.password);
  if (!token) return res.status(401).json({ error: 'Password salah.' });
  res.set('Set-Cookie', sessionCookie(token));
  res.json({ ok: true });
});

app.use((req, res, next) => {
  if (PUBLIC_PATHS.has(req.path)) return next();
  if (isAuthed(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Belum login' });
  res.redirect('/login');
});

app.get('/login', (req, res) => {
  if (isAuthed(req)) return res.redirect('/');
  res.sendFile(path.join(publicDir, 'login.html'));
});

app.post('/api/auth/logout', (req, res) => {
  authLogout(req);
  res.set('Set-Cookie', sessionCookie('', 0));
  res.json({ ok: true });
});

const maskNumber = (d) => `+${d.slice(0, 4)}****${d.slice(-3)}`;

app.get('/api/status', (req, res) => {
  const { state, qr, me, updatedAt } = wa.status;
  res.json({ wa: { state, qr, me, updatedAt }, allowedCount: config.allowed.length });
});

app.post('/api/wa/logout', async (req, res) => {
  await wa.logout();
  res.json({ ok: true });
});

app.post('/api/wa/reconnect', async (req, res) => {
  await wa.reconnect();
  res.json({ ok: true });
});

function taskState() {
  const session = db.activeSession();
  const tasks = db.listTasks(session.id);
  return { session: { id: session.id, created_at: session.created_at }, tasks };
}

app.get('/api/tasks', (req, res) => res.json(taskState()));

app.post('/api/tasks', (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'Tulis isi tugas dulu.' });
  if (text.length > MAX_TASK_TEXT) return res.status(400).json({ error: `Maksimal ${MAX_TASK_TEXT} karakter.` });
  db.addTask(text, 'dashboard');
  res.status(201).json(taskState());
});

app.patch('/api/tasks/:id', (req, res) => {
  const task = db.taskById(Number(req.params.id));
  const status = req.body?.status;
  if (!task) return res.status(404).json({ error: 'Tugas tidak ditemukan di sesi aktif.' });
  if (status !== 'done' && status !== 'pending') return res.status(400).json({ error: 'Status tidak valid.' });
  db.setTaskStatus(task.id, status);
  res.json(taskState());
});

app.delete('/api/tasks/:id', (req, res) => {
  const task = db.taskById(Number(req.params.id));
  if (!task) return res.status(404).json({ error: 'Tugas tidak ditemukan di sesi aktif.' });
  db.softDeleteTask(task.id);
  res.json(taskState());
});

app.post('/api/session/reset', (req, res) => {
  const result = db.resetSession();
  res.json({ ...result, ...taskState() });
});

app.get('/api/sessions/archived', (req, res) => res.json({ sessions: db.archivedSessions() }));

function reminderState() {
  return {
    ...getReminderSettings(),
    timezone: config.timezone,
    targets: config.allowed.map((value) => ({ value, label: maskNumber(value) })),
  };
}

app.get('/api/reminders', (req, res) => res.json(reminderState()));

app.put('/api/reminders', (req, res) => {
  try {
    saveReminderSettings({
      enabled: req.body?.enabled,
      times: req.body?.times,
      target: req.body?.target || '',
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  res.json(reminderState());
});

app.post('/api/reminders/test', async (req, res) => {
  const result = await runReminder({ label: 'tes', force: true });
  res.json({ ...result, ...reminderState() });
});

app.use(express.static(publicDir, { index: 'index.html' }));

app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ada.' }));

app.use((err, req, res, next) => {
  log.error({ err }, 'request gagal');
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Terjadi kesalahan di server.' });
});

if (!config.password) log.warn('DASHBOARD_PASSWORD kosong: login dashboard ditolak untuk semua orang');
if (config.allowed.length === 0) log.warn('ALLOWED_NUMBERS kosong: bot menolak semua pesan (fail-closed)');

applySchedule();
wa.start().catch((err) => log.error({ err }, 'WhatsApp gagal dimulai'));

const server = app.listen(config.port, '0.0.0.0', () => log.info(`dashboard di port ${config.port}`));

function shutdown() {
  log.info('berhenti');
  server.close();
  db.closeDb();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
