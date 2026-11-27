import cron from 'node-cron';
import { config, log } from './config.js';
import { getSetting, setSetting } from './db.js';
import { pendingReminder } from './bot.js';
import { sendToNumber } from './whatsapp.js';

const DEFAULT_TIMES = ['08:30', '14:00', '20:00'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_TIMES = 12;

let jobs = [];

function resolveTarget(saved) {
  if (saved && config.allowed.includes(saved)) return saved;
  if (config.reminderTarget && config.allowed.includes(config.reminderTarget)) return config.reminderTarget;
  return config.allowed[0] || '';
}

export function getReminderSettings() {
  let times = DEFAULT_TIMES;
  try {
    const parsed = JSON.parse(getSetting('reminder_times', 'null'));
    if (Array.isArray(parsed) && parsed.every((t) => TIME_RE.test(t))) times = parsed;
  } catch {
    // Nilai rusak di DB: pakai jadwal default.
  }
  let last = null;
  try {
    last = JSON.parse(getSetting('reminder_last', 'null'));
  } catch {
    last = null;
  }
  return {
    enabled: getSetting('reminder_enabled', '1') === '1',
    times,
    target: resolveTarget(getSetting('reminder_target', '')),
    last,
  };
}

export function saveReminderSettings({ enabled, times, target }) {
  if (typeof enabled !== 'boolean') throw new Error('Status pengingat tidak valid');
  if (!Array.isArray(times) || times.length === 0) throw new Error('Isi minimal satu jam pengingat');
  if (!times.every((t) => typeof t === 'string' && TIME_RE.test(t))) throw new Error('Format jam harus HH:MM');
  const unique = [...new Set(times)].sort();
  if (unique.length > MAX_TIMES) throw new Error(`Maksimal ${MAX_TIMES} jam pengingat`);
  if (target && !config.allowed.includes(target)) throw new Error('Nomor tujuan tidak ada di whitelist');

  setSetting('reminder_enabled', enabled ? '1' : '0');
  setSetting('reminder_times', JSON.stringify(unique));
  setSetting('reminder_target', target || '');
  applySchedule();
}

export async function runReminder({ label, force = false }) {
  const settings = getReminderSettings();
  if (!force && !settings.enabled) return { sent: false, reason: 'Pengingat dimatikan' };

  const text = pendingReminder(label);
  if (!text) return { sent: false, reason: 'Tidak ada tugas pending di sesi aktif' };
  if (!settings.target) return { sent: false, reason: 'Belum ada nomor tujuan. Isi ALLOWED_NUMBERS di .env' };

  const record = { at: new Date().toISOString(), label, ok: true, error: null };
  try {
    await sendToNumber(settings.target, text);
  } catch (err) {
    record.ok = false;
    record.error = err.message;
  }
  setSetting('reminder_last', JSON.stringify(record));
  if (!record.ok) {
    log.warn({ err: record.error }, 'pengingat gagal terkirim');
    return { sent: false, reason: record.error };
  }
  return { sent: true };
}

export function applySchedule() {
  for (const job of jobs) job.stop();
  jobs = [];
  const { times } = getReminderSettings();
  for (const time of times) {
    const [hh, mm] = time.split(':').map(Number);
    jobs.push(
      cron.schedule(
        `${mm} ${hh} * * *`,
        () => runReminder({ label: `${time} WIB` }).catch((err) => log.error({ err }, 'pengingat error')),
        { timezone: config.timezone },
      ),
    );
  }
  log.info({ times }, 'jadwal pengingat aktif');
}
