import { config } from './config.js';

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
    if (p && !seen.has(p.user)) {
      seen.add(p.user);
      out.push(p);
    }
  }
  return out;
}

const allowedSet = new Set(config.allowed);

export function isAllowedUser(user) {
  return allowedSet.has(user);
}

export function isAllowed(candidates) {
  return candidates.some((c) => allowedSet.has(c.user));
}

export const numberToJid = (num) => `${num}@s.whatsapp.net`;
