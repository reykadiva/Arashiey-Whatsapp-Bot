import {
  addTasksBatch,
  batchTaskAction,
  cancelOneOffRemindersByNumbers,
  createOneOffReminder,
  getUserById,
  listOneOffReminders,
  listTasks,
  resetSession,
  taskByNumber,
  tidySession,
  updateTaskText,
  updateUserReminders,
} from './db.js';
import { formatJakartaReminderLabel, parseOneOffSchedule } from './time.js';

const MARK = { pending: '❌', done: '✅' };
const MAX_TEXT = 1000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const LIST_PREFIX_RE = /^(?:[-*•‣⁃+\u2013\u2014]|\[\s?\]|\d{1,3}[.)]|\(\d{1,3}\))\s+/;

const SHORT_HELP = [
  'Perintah:',
  '`1 ok` / `1 2 3 ok` selesai · `1 batal` batal selesai',
  '`1 edit teks` ubah · `1 hapus` / `1,2 hapus` hapus',
  '`rapihin` arsip yg selesai · `reset` sesi baru · `list` daftar',
  '`ingetin 30m teks` / `jam` pengingat · `menu` bantuan',
].join('\n');

const FULL_MENU = [
  '*Panduan Perintah Arashiey Bot*',
  '',
  '*Pencatatan & Tugas Borongan*',
  '• Kirim teks (1 baris atau banyak baris/daftar belanjaan) atau forward pesan untuk menambah tugas.',
  '• `list` menampilkan daftar tugas sesi aktif.',
  '• `1 ok` atau `1 2 3 ok` atau `1,2,3 oke` menandai satu/banyak tugas selesai.',
  '• `1 batal` atau `1 2 batal` mengembalikan status tugas ke belum selesai.',
  '• `1 edit beli kopi susu` mengubah isi tugas nomor 1.',
  '• `1 hapus` atau `1 2 hapus` menghapus satu/banyak tugas.',
  '• `rapihin` mengarsipkan tugas yang sudah selesai dan menomori ulang sisa tugas pending mulai dari 1.',
  '• `reset` mengarsipkan seluruh sesi saat ini dan memulai sesi baru.',
  '',
  '*Pengingat Sekali Jalan (WIB)*',
  '• `ingetin 30m angkat jemuran` pengingat 30 menit lagi (`m` menit, `j` jam, misal `2j`, `1j30m`).',
  '• `ingetin 16:30 bayar listrik` atau `ingetin 16.30 bayar listrik` pengingat jam spesifik WIB (otomatis besok jika sudah lewat).',
  '• `ingetin` atau `ingetin list` melihat daftar pengingat sekali jalan yang aktif.',
  '• `ingetin hapus 1` atau `ingetin hapus 1 2` membatalkan pengingat sekali jalan.',
  '',
  '*Pengingat Harian Rutin (WIB)*',
  '• `jam` melihat status dan jadwal pengingat harian Anda.',
  '• `jam on` / `jam off` menyalakan atau mematikan pengingat harian.',
  '• `jam 08:00 13:30 20:00` mengatur jam pengingat harian (format 24 jam HH:MM).',
  '',
  '• `menu` atau `help` menampilkan panduan ini.',
].join('\n');

const line = (t) => `${t.n}. ${MARK[t.status]} ${t.text}`;

export function parseTaskLines(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim().replace(LIST_PREFIX_RE, '').trim())
    .filter(Boolean)
    .map((l) => l.slice(0, MAX_TEXT));
}

export function recap(userId) {
  const tasks = listTasks(userId);
  if (tasks.length === 0) {
    return `*Daftar tugas*\nBelum ada tugas. Kirim pesan apa saja untuk menambahkannya.\n\n${SHORT_HELP}`;
  }
  return `*Daftar tugas*\n${tasks.map(line).join('\n')}\n\n${SHORT_HELP}`;
}

// Nomor tampilan asli dipertahankan walau tugas selesai di sela-selanya.
export function pendingReminder(userId, label) {
  const pending = listTasks(userId).filter((t) => t.status === 'pending');
  if (pending.length === 0) return null;
  const head = `*Pengingat ${label}*\nAda ${pending.length} tugas belum selesai:`;
  return `${head}\n${pending.map(line).join('\n')}\n\nBalas \`nomor ok\` jika sudah selesai, misalnya \`${pending[0].n} ok\`.`;
}

export function formatOneOffDelivery(item) {
  return `*Pengingat Sekali Jalan*\n⏰ ${item.text}`;
}

function formatOneOffList(userId, nowDate = new Date()) {
  const items = listOneOffReminders(userId);
  const hint = [
    'Perintah:',
    '• `ingetin 30m angkat jemuran` atau `ingetin 16:30 bayar listrik`',
    '• `ingetin hapus 1` untuk membatalkan',
  ].join('\n');

  if (items.length === 0) {
    return `*Pengingat Sekali Jalan*\nBelum ada pengingat aktif.\n\n${hint}`;
  }
  const rows = items.map(
    (r) => `${r.n}. ⏰ *${r.text}*\n   Jadwal: ${formatJakartaReminderLabel(r.remind_at, nowDate)}`,
  );
  return `*Pengingat Sekali Jalan Aktif*\n${rows.join('\n')}\n\n${hint}`;
}

function formatReminderStatus(user) {
  const stateLabel = user.reminder_enabled ? 'Aktif' : 'Mati';
  const timesLabel = user.reminder_times.join(', ');
  return [
    '*Pengaturan Pengingat Harian Anda*',
    `Status: *${stateLabel}*`,
    `Jadwal (WIB): *${timesLabel}*`,
    '',
    'Perintah pengingat harian:',
    '• `jam on` atau `jam off` untuk menyalakan/mematikan.',
    '• `jam 08:00 13:30 20:00` untuk mengubah jadwal (format HH:MM).',
  ].join('\n');
}

function handleJamCommand(userId, argText) {
  const user = getUserById(userId);
  if (!user) return 'Pengguna tidak ditemukan.';

  const arg = argText.trim();
  if (!arg) {
    return formatReminderStatus(user);
  }

  const lowerArg = arg.toLowerCase();
  if (lowerArg === 'on') {
    const updated = updateUserReminders(userId, { enabled: true, times: user.reminder_times });
    return `Pengingat otomatis dinyalakan.\n\n${formatReminderStatus(updated)}`;
  }

  if (lowerArg === 'off') {
    const updated = updateUserReminders(userId, { enabled: false, times: user.reminder_times });
    return `Pengingat otomatis dimatikan.\n\n${formatReminderStatus(updated)}`;
  }

  const tokens = arg.split(/[\s,]+/).filter(Boolean);
  const invalid = tokens.filter((t) => !TIME_RE.test(t));
  if (tokens.length === 0 || invalid.length > 0) {
    return [
      `Format jam tidak valid: ${invalid.join(', ') || arg}`,
      'Gunakan format 24 jam `HH:MM` (00:00 sampai 23:59), misalnya:',
      '`jam 08:00 13:30 20:00`',
      'Atau gunakan `jam on` / `jam off`.',
    ].join('\n');
  }

  try {
    const updated = updateUserReminders(userId, { enabled: user.reminder_enabled, times: tokens });
    return `Jadwal pengingat diperbarui.\n\n${formatReminderStatus(updated)}`;
  } catch (err) {
    return err.message;
  }
}

function handleIngetinCommand(userId, argText, nowDate = new Date()) {
  const arg = argText.trim();
  if (!arg || arg.toLowerCase() === 'list') {
    return formatOneOffList(userId, nowDate);
  }

  // Batal pengingat: "ingetin hapus 1" atau "ingetin hapus 1 2" / "ingetin hapus 1,2"
  if (/^hapus(?:\s+|$)/i.test(arg)) {
    const rest = arg.slice(5).trim();
    if (!rest || !/^\d{1,4}(?:[\s,]+\d{1,4})*$/.test(rest)) {
      return 'Tulis nomor pengingat yang ingin dibatalkan, misalnya: `ingetin hapus 1` atau `ingetin hapus 1 2`.';
    }
    const nums = rest.split(/[\s,]+/).filter(Boolean).map(Number);
    const { valid, invalid } = cancelOneOffRemindersByNumbers(userId, nums);
    const notes = [];
    if (valid.length > 0) notes.push(`Pengingat nomor ${valid.join(', ')} dibatalkan.`);
    if (invalid.length > 0) {
      notes.push(
        valid.length > 0
          ? `Nomor tidak ditemukan: ${invalid.join(', ')}.`
          : `Pengingat nomor ${invalid.join(', ')} tidak ditemukan.`,
      );
    }
    return `${notes.join(' ')}\n\n${formatOneOffList(userId, nowDate)}`;
  }

  // Pisahkan spesifikasi waktu di awal ("1j 30m ..." atau token tunggal "30m ...", "1j30m ...", "16:30 ...") dan teks pesan.
  let whenSpec = '';
  let reminderText = '';
  const twoPartRel = arg.match(/^(\d{1,3}\s*(?:j|jam|h)\s+\d{1,3}\s*(?:m|mnt|menit))(?:\s+([\s\S]*))?$/i);
  if (twoPartRel) {
    whenSpec = twoPartRel[1];
    reminderText = (twoPartRel[2] || '').trim();
  } else {
    const firstSplit = arg.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    whenSpec = firstSplit ? firstSplit[1] : '';
    reminderText = (firstSplit?.[2] || '').trim();
  }

  let parsed;
  try {
    parsed = parseOneOffSchedule(whenSpec, nowDate);
  } catch (err) {
    return [
      err.message,
      '',
      'Contoh penggunaan:',
      '• `ingetin 30m angkat jemuran`',
      '• `ingetin 2j minum obat`',
      '• `ingetin 1j30m cek oven`',
      '• `ingetin 16:30 bayar listrik`',
      '• `ingetin list` atau `ingetin hapus 1`',
    ].join('\n');
  }

  if (!reminderText) {
    return `Tulis pesan yang ingin diingatkan setelah waktu, misalnya: \`ingetin ${whenSpec} angkat jemuran\`.`;
  }

  const cleanMsg = reminderText.replace(/\s+/g, ' ').trim().slice(0, 500);
  createOneOffReminder(userId, { text: cleanMsg, remindAt: parsed.remindAt });
  return [
    '*Pengingat Sekali Jalan Dijadwalkan*',
    `⏰ *${cleanMsg}*`,
    `Jadwal: ${parsed.label}`,
    '',
    'Ketik `ingetin list` untuk melihat daftar pengingat aktif.',
  ].join('\n');
}

function formatBatchResult(action, valid, invalid) {
  if (valid.length === 0) {
    return `Tugas nomor ${invalid.join(', ')} tidak ada.`;
  }
  const listStr = valid.join(', ');
  let mainMsg = '';
  if (action === 'hapus') {
    mainMsg = `Tugas ${listStr} dihapus.`;
  } else if (action === 'batal') {
    mainMsg = `Tugas ${listStr} dikembalikan ke belum selesai.`;
  } else {
    mainMsg = `Tugas ${listStr} selesai.`;
  }
  if (invalid.length > 0) {
    return `${mainMsg} Nomor tidak ditemukan: ${invalid.join(', ')}.`;
  }
  return mainMsg;
}

export function handleText(userId, raw, { nowDate = new Date() } = {}) {
  const text = raw.trim();
  if (!text) return null;
  const isSingleLine = !/[\r\n]/.test(text);
  const lower = text.toLowerCase();

  if (isSingleLine) {
    if (lower === 'menu' || lower === 'help') return FULL_MENU;
    if (lower === 'list') return recap(userId);

    if (lower === 'rapihin') {
      const result = tidySession(userId);
      if (!result.tidied) {
        return `Belum ada tugas selesai yang perlu dirapikan.\n\n${recap(userId)}`;
      }
      const note = `Sesi dirapikan: ${result.doneCount} tugas selesai diarsipkan ke riwayat, ${result.movedCount} tugas belum selesai dipindah ke sesi baru.`;
      return `${note}\n\n${recap(userId)}`;
    }

    if (lower === 'reset') {
      const result = resetSession(userId);
      const note = result.archived
        ? `Sesi lama (${result.count} tugas) diarsipkan. Sesi baru dimulai.`
        : 'Sesi ini masih kosong, jadi tidak ada yang diarsipkan.';
      return `${note}\n\n${recap(userId)}`;
    }

    // Perintah pengingat harian: "jam", "jam on", "jam off", atau "jam 08:00 13:30 20:00"
    if (lower === 'jam' || /^jam[ \t]+/i.test(text)) {
      return handleJamCommand(userId, text.slice(3));
    }

    // Perintah pengingat sekali jalan: "ingetin", "ingetin list", "ingetin hapus ...", "ingetin 30m ..."
    if (lower === 'ingetin' || /^ingetin[ \t]+/i.test(text)) {
      return handleIngetinCommand(userId, text.slice(7), nowDate);
    }

    // Perintah edit satu tugas: "<nomor> edit <teks baru>"
    const editMatch = text.match(/^(\d{1,4})[ \t]+edit(?:[ \t]+(.+))?$/i);
    if (editMatch) {
      const n = Number(editMatch[1]);
      const newText = (editMatch[2] || '').trim();
      if (!newText) {
        return `Tulis teks baru setelah perintah edit, misalnya: \`${n} edit beli kopi susu\`.`;
      }
      const task = taskByNumber(userId, n);
      if (!task) return `Tugas nomor ${n} tidak ada.\n\n${recap(userId)}`;
      updateTaskText(userId, task.id, newText.slice(0, MAX_TEXT));
      return `Tugas ${n} diubah.\n\n${recap(userId)}`;
    }

    // Perintah tunggal atau borongan: "1 ok", "1 2 3 ok", "1,2,3 oke", "1 2 hapus", "1 2 batal"
    const bulkMatch = lower.match(/^(\d{1,4}(?:[ \t,]+\d{1,4})*)[ \t]*(ok|oke|batal|hapus)$/);
    if (bulkMatch) {
      const nums = bulkMatch[1].split(/[ \t,]+/).filter(Boolean).map(Number);
      const action = bulkMatch[2];
      const { valid, invalid } = batchTaskAction(userId, nums, action);
      return `${formatBatchResult(action, valid, invalid)}\n\n${recap(userId)}`;
    }
  }

  // Pesan biasa atau pesan multi-baris (daftar belanjaan / pesan forward): pecah per baris tidak kosong.
  const lines = parseTaskLines(text);
  if (lines.length === 0) return null;

  addTasksBatch(userId, lines, 'whatsapp');
  const prefix = lines.length > 1 ? `${lines.length} tugas ditambahkan.\n\n` : '';
  return `${prefix}${recap(userId)}`;
}
