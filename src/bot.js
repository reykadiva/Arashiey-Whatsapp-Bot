import { addTask, listTasks, resetSession, setTaskStatus, softDeleteTask, taskByNumber } from './db.js';

const MARK = { pending: '❌', done: '✅' };
const MAX_TEXT = 1000;

const HELP = [
  'Perintah:',
  '`1 ok` tandai tugas 1 selesai',
  '`1 hapus` hapus tugas 1',
  '`list` tampilkan daftar',
  '`reset` arsipkan sesi, mulai sesi baru',
].join('\n');

const line = (t) => `${t.n}. ${MARK[t.status]} ${t.text}`;

export function recap() {
  const tasks = listTasks();
  if (tasks.length === 0) {
    return `*Daftar tugas*\nBelum ada tugas. Kirim pesan apa saja untuk menambahkannya.\n\n${HELP}`;
  }
  return `*Daftar tugas*\n${tasks.map(line).join('\n')}\n\n${HELP}`;
}

// Nomor tampilan asli dipertahankan walau tugas selesai di sela-selanya.
export function pendingReminder(label) {
  const pending = listTasks().filter((t) => t.status === 'pending');
  if (pending.length === 0) return null;
  const head = `*Pengingat ${label}*\nAda ${pending.length} tugas belum selesai:`;
  return `${head}\n${pending.map(line).join('\n')}\n\nBalas \`nomor ok\` jika sudah selesai, misalnya \`${pending[0].n} ok\`.`;
}

export function handleText(raw) {
  const text = raw.trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  if (lower === 'list') return recap();

  if (lower === 'reset') {
    const result = resetSession();
    const note = result.archived
      ? `Sesi lama (${result.count} tugas) diarsipkan. Sesi baru dimulai.`
      : 'Sesi ini masih kosong, jadi tidak ada yang diarsipkan.';
    return `${note}\n\n${recap()}`;
  }

  const cmd = lower.match(/^(\d{1,4})\s*(ok|oke|hapus)$/);
  if (cmd) {
    const n = Number(cmd[1]);
    const task = taskByNumber(n);
    if (!task) return `Tugas nomor ${n} tidak ada.\n\n${recap()}`;
    if (cmd[2] === 'hapus') {
      softDeleteTask(task.id);
      return `Tugas ${n} dihapus.\n\n${recap()}`;
    }
    setTaskStatus(task.id, 'done');
    return `Tugas ${n} selesai.\n\n${recap()}`;
  }

  addTask(text.slice(0, MAX_TEXT), 'whatsapp');
  return recap();
}
