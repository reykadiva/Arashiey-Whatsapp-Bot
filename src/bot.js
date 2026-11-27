import {
  addTask,
  getUserById,
  listTasks,
  resetSession,
  setTaskStatus,
  softDeleteTask,
  taskByNumber,
  updateTaskText,
  updateUserReminders,
} from './db.js';

const MARK = { pending: '❌', done: '✅' };
const MAX_TEXT = 1000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const SHORT_HELP = [
  'Perintah:',
  '`1 ok` selesai · `1 batal` batal selesai',
  '`1 edit teks baru` ubah · `1 hapus` hapus',
  '`list` daftar · `reset` sesi baru · `jam` pengingat · `menu` bantuan',
].join('\n');

const FULL_MENU = [
  '*Panduan Perintah Arashiey Bot*',
  '',
  '*Pencatatan Tugas*',
  '• Kirim teks atau forward pesan apa saja untuk menambah tugas baru.',
  '• `list` menampilkan daftar tugas sesi aktif.',
  '• `1 ok` atau `1 oke` menandai tugas nomor 1 selesai.',
  '• `1 batal` mengembalikan tugas nomor 1 menjadi belum selesai.',
  '• `1 edit beli kopi susu` mengubah isi tugas nomor 1.',
  '• `1 hapus` menghapus tugas nomor 1.',
  '• `reset` mengarsipkan sesi saat ini dan memulai sesi baru.',
  '',
  '*Pengingat Otomatis (WIB)*',
  '• `jam` melihat status dan jadwal pengingat Anda.',
  '• `jam on` menyalakan pengingat otomatis.',
  '• `jam off` mematikan pengingat otomatis.',
  '• `jam 08:00 13:30 20:00` mengatur jam pengingat (format 24 jam HH:MM, pisahkan dengan spasi).',
  '',
  '• `menu` atau `help` menampilkan panduan ini.',
].join('\n');

const line = (t) => `${t.n}. ${MARK[t.status]} ${t.text}`;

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

function formatReminderStatus(user) {
  const stateLabel = user.reminder_enabled ? 'Aktif' : 'Mati';
  const timesLabel = user.reminder_times.join(', ');
  return [
    '*Pengaturan Pengingat Anda*',
    `Status: *${stateLabel}*`,
    `Jadwal (WIB): *${timesLabel}*`,
    '',
    'Perintah pengingat:',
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

export function handleText(userId, raw) {
  const text = raw.trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  if (lower === 'menu' || lower === 'help') return FULL_MENU;
  if (lower === 'list') return recap(userId);

  if (lower === 'reset') {
    const result = resetSession(userId);
    const note = result.archived
      ? `Sesi lama (${result.count} tugas) diarsipkan. Sesi baru dimulai.`
      : 'Sesi ini masih kosong, jadi tidak ada yang diarsipkan.';
    return `${note}\n\n${recap(userId)}`;
  }

  // Perintah jam: "jam", "jam on", "jam off", atau "jam 08:00 13:30 20:00"
  if (lower === 'jam' || /^jam\s+/i.test(text)) {
    const argText = text.slice(3);
    return handleJamCommand(userId, argText);
  }

  // Perintah edit: "<nomor> edit <teks baru>"
  const editMatch = text.match(/^(\d{1,4})\s+edit(?:\s+([\s\S]*))?$/i);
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

  // Perintah status/hapus: "<nomor> ok|oke|batal|hapus"
  const cmd = lower.match(/^(\d{1,4})\s*(ok|oke|batal|hapus)$/);
  if (cmd) {
    const n = Number(cmd[1]);
    const action = cmd[2];
    const task = taskByNumber(userId, n);
    if (!task) return `Tugas nomor ${n} tidak ada.\n\n${recap(userId)}`;
    if (action === 'hapus') {
      softDeleteTask(userId, task.id);
      return `Tugas ${n} dihapus.\n\n${recap(userId)}`;
    }
    if (action === 'batal') {
      setTaskStatus(userId, task.id, 'pending');
      return `Tugas ${n} dikembalikan ke belum selesai.\n\n${recap(userId)}`;
    }
    setTaskStatus(userId, task.id, 'done');
    return `Tugas ${n} selesai.\n\n${recap(userId)}`;
  }

  addTask(userId, text.slice(0, MAX_TEXT), 'whatsapp');
  return recap(userId);
}
