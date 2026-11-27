import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import cron from 'node-cron';
import { config, log } from './config.js';
import {
  createBackupSnapshot,
  getUserById,
  getUserByPhone,
  listActiveUsers,
  listDueOneOffReminders,
  listOneOffReminders,
  markOneOffReminderSent,
  normalizePhone,
  recordUserReminderResult,
  updateUserReminders,
} from './db.js';
import { formatOneOffDelivery, pendingReminder } from './bot.js';
import { numberToJid } from './jid.js';
import { currentJakartaCutoffIso, jakartaParts } from './time.js';
import { sendDocument, sendToUser } from './whatsapp.js';

let reminderJob = null;
let backupJob = null;
let lastTickKey = '';
let tickRunning = false;

function currentJakartaSlot(date = new Date()) {
  const p = jakartaParts(date);
  return { hhmm: p.hhmm, key: `${p.ymd} ${p.hhmm}`, stamp: p.stamp };
}

// Jeda acak 3.000 - 8.000 ms antar pengiriman pesan untuk mencegah deteksi spam WhatsApp.
export function randomAntiBanDelayMs() {
  return Math.floor(3000 + Math.random() * 5001);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function getUserReminderState(userId) {
  const user = getUserById(userId);
  if (!user) throw new Error('Pengguna tidak ditemukan.');
  return {
    userId: user.id,
    name: user.name,
    phone: user.phone,
    chat_jid: user.chat_jid || numberToJid(user.phone),
    is_active: user.is_active,
    enabled: user.reminder_enabled,
    times: user.reminder_times,
    last: user.reminder_last,
    oneOffReminders: listOneOffReminders(user.id),
    timezone: config.timezone,
  };
}

export function saveUserReminderSettings(userId, { enabled, times }) {
  updateUserReminders(userId, { enabled, times });
  return getUserReminderState(userId);
}

export async function runUserReminder(userId, { label, force = false, sendFn = sendToUser } = {}) {
  const user = getUserById(userId);
  if (!user) return { sent: false, reason: 'Pengguna tidak ditemukan.' };
  if (!force && !user.is_active) return { sent: false, reason: 'Akses pengguna sedang nonaktif.' };
  if (!force && !user.reminder_enabled) return { sent: false, reason: 'Pengingat pengguna dimatikan.' };

  const text = pendingReminder(user.id, label);
  if (!text) return { sent: false, reason: 'Tidak ada tugas pending di sesi aktif pengguna ini.' };

  const targetJid = user.chat_jid || numberToJid(user.phone);
  const record = { at: new Date().toISOString(), label, target: targetJid, ok: true, error: null };
  try {
    await sendFn(user, text);
  } catch (err) {
    record.ok = false;
    record.error = err.message;
  }
  recordUserReminderResult(user.id, record);
  if (!record.ok) {
    log.warn({ userId: user.id, phone: user.phone, err: record.error }, 'pengingat gagal terkirim');
    return { sent: false, reason: record.error };
  }
  log.info({ userId: user.id, phone: user.phone, label }, 'pengingat terkirim');
  return { sent: true };
}

export async function processDueOneOffReminders({
  nowDate = new Date(),
  initialDispatched = 0,
  sendFn = sendToUser,
  delayFn = async () => sleep(randomAntiBanDelayMs()),
} = {}) {
  const cutoff = currentJakartaCutoffIso(nowDate);
  const dueItems = listDueOneOffReminders(cutoff);
  let dispatched = initialDispatched;
  let sentCount = 0;

  for (const item of dueItems) {
    const user = getUserById(item.user_id);
    if (!user || !user.is_active) continue;

    if (dispatched > 0) {
      await delayFn(item);
    }

    try {
      await sendFn(user, formatOneOffDelivery(item));
      markOneOffReminderSent(item.id);
      dispatched++;
      sentCount++;
      log.info({ reminderId: item.id, userId: user.id, phone: user.phone }, 'pengingat sekali jalan terkirim');
    } catch (err) {
      dispatched++;
      log.warn(
        { reminderId: item.id, userId: user.id, phone: user.phone, err: err.message },
        'pengingat sekali jalan gagal terkirim, akan dicoba lagi saat terhubung',
      );
    }
  }

  return { checked: dueItems.length, sent: sentCount, dispatched };
}

function resolveBackupRecipient() {
  const envPhone = normalizePhone(config.backupTarget);
  if (envPhone) {
    const matched = getUserByPhone(envPhone);
    return {
      jid: matched?.chat_jid || numberToJid(envPhone),
      label: matched ? `${matched.name} (+${matched.phone})` : `+${envPhone}`,
    };
  }
  const firstActive = listActiveUsers()[0];
  if (!firstActive) return null;
  return {
    jid: firstActive.chat_jid || numberToJid(firstActive.phone),
    label: `${firstActive.name} (+${firstActive.phone})`,
  };
}

export async function runWeeklyBackup() {
  const recipient = resolveBackupRecipient();
  if (!recipient) {
    log.warn('auto-backup mingguan dilewati: tidak ada BACKUP_TARGET maupun pengguna aktif');
    return { sent: false, reason: 'Tidak ada nomor tujuan backup.' };
  }

  const { stamp } = currentJakartaSlot();
  const fileName = `arashiey-bot-backup-${stamp}.db`;
  const tempPath = path.join(os.tmpdir(), `${fileName}-${process.pid}-${Date.now()}`);

  try {
    await createBackupSnapshot(tempPath);
    await sendDocument(
      recipient.jid,
      tempPath,
      fileName,
      `Backup otomatis mingguan database Arashiey Bot (${stamp} WIB).`,
    );
    log.info({ target: recipient.label, fileName }, 'auto-backup mingguan terkirim');
    return { sent: true, target: recipient.label, fileName };
  } catch (err) {
    log.error({ err, target: recipient.label }, 'auto-backup mingguan gagal');
    return { sent: false, reason: err.message };
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function tick() {
  const nowDate = new Date();
  const { hhmm, key } = currentJakartaSlot(nowDate);
  if (key === lastTickKey || tickRunning) return;
  lastTickKey = key;
  tickRunning = true;

  try {
    const dueUsers = listActiveUsers().filter(
      (user) => user.reminder_enabled && user.reminder_times.includes(hhmm),
    );

    let sentOrAttempted = 0;
    for (const user of dueUsers) {
      if (sentOrAttempted > 0 && pendingReminder(user.id, `${hhmm} WIB`)) {
        const delay = randomAntiBanDelayMs();
        log.info({ nextUserId: user.id, delayMs: delay }, 'jeda anti-ban sebelum pengingat berikutnya');
        await sleep(delay);
      }
      try {
        const result = await runUserReminder(user.id, { label: `${hhmm} WIB` });
        if (result.sent || result.reason === 'WhatsApp belum terhubung') {
          sentOrAttempted++;
        }
      } catch (err) {
        log.error({ err, userId: user.id }, 'pengingat pengguna gagal dijalankan');
      }
    }

    await processDueOneOffReminders({
      nowDate,
      initialDispatched: sentOrAttempted,
      delayFn: async (item) => {
        const delay = randomAntiBanDelayMs();
        log.info({ reminderId: item.id, userId: item.user_id, delayMs: delay }, 'jeda anti-ban sebelum pengingat sekali jalan');
        await sleep(delay);
      },
    });
  } finally {
    tickRunning = false;
  }
}

export function applySchedule() {
  if (reminderJob) reminderJob.stop();
  if (backupJob) backupJob.stop();

  reminderJob = cron.schedule(
    '* * * * *',
    () => {
      tick().catch((err) => log.error({ err }, 'tick scheduler error'));
    },
    { timezone: config.timezone },
  );

  // Auto-backup mingguan setiap hari Minggu pukul 03:00 WIB.
  backupJob = cron.schedule(
    '0 3 * * 0',
    () => {
      runWeeklyBackup().catch((err) => log.error({ err }, 'weekly backup error'));
    },
    { timezone: config.timezone },
  );

  log.info({ timezone: config.timezone }, 'scheduler pengingat harian, sekali jalan & auto-backup mingguan aktif');
}
