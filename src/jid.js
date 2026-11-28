import { getActiveUserByPhone, getUserByPhone, normalizePhone } from './db.js';

const PERSON_SERVERS = new Set(['s.whatsapp.net', 'c.us', 'lid']);

function parse(jid) {
  if (typeof jid !== 'string') return null;
  const [left, server] = jid.split('@');
  if (!left || !PERSON_SERVERS.has(server)) return null;
  // Buang suffix device (":12") dan agent ("_1").
  return { user: left.split(':')[0].split('_')[0], server };
}

// Baileys v7 mengirim LID di remoteJid/participant dan nomor telepon di field *Alt.
export function senderCandidates(key) {
  const raw = [key.participantAlt, key.participant, key.remoteJidAlt, key.remoteJid];
  const seen = new Set();
  const out = [];
  for (const jid of raw) {
    const p = parse(jid);
    if (p && !seen.has(`${p.user}@${p.server}`)) {
      seen.add(`${p.user}@${p.server}`);
      out.push(p);
    }
  }
  return out;
}

// Cari pengguna aktif di SQLite berdasarkan daftar kandidat JID (fail-closed jika tidak ada yang cocok).
export function findActiveUserForCandidates(candidates) {
  for (const c of candidates) {
    const user = getActiveUserByPhone(c.user);
    if (user) return user;
  }
  return null;
}

// Termasuk pengguna nonaktif: pengguna berlangganan yang habis masa aktifnya tetap perlu menerima balasan status.
export function findUserForCandidates(candidates) {
  for (const c of candidates) {
    const user = getUserByPhone(c.user);
    if (user) return user;
  }
  return null;
}

export const numberToJid = (num) => `${normalizePhone(num)}@s.whatsapp.net`;
