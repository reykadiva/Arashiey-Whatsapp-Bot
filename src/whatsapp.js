import fs from 'node:fs/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { config, log } from './config.js';
import { handleText } from './bot.js';
import { getUserByPhone, updateUserChatJid } from './db.js';
import { findUserForCandidates, numberToJid, senderCandidates } from './jid.js';

export const status = { state: 'starting', qr: null, me: null, updatedAt: Date.now() };

let sock = null;
let generation = 0;
let retries = 0;
let retryTimer = null;
const seenIds = new Set();

function setStatus(state, patch = {}) {
  Object.assign(status, { state, updatedAt: Date.now() }, patch);
}

async function wipeAuth() {
  await fs.rm(config.authDir, { recursive: true, force: true });
}

function dropSocket() {
  clearTimeout(retryTimer);
  generation++;
  const old = sock;
  sock = null;
  try {
    old?.end(undefined);
  } catch {
    // Socket sudah tertutup.
  }
}

function extractText(message) {
  const c = normalizeMessageContent(message);
  return (
    c?.conversation ||
    c?.extendedTextMessage?.text ||
    c?.imageMessage?.caption ||
    c?.videoMessage?.caption ||
    c?.documentMessage?.caption ||
    ''
  );
}

async function resolveUser(s, candidates) {
  const direct = findUserForCandidates(candidates);
  if (direct) return direct;

  // Pesan hanya membawa LID: cari nomor telepon dari pemetaan LID bawaan Baileys.
  for (const c of candidates.filter((x) => x.server === 'lid')) {
    try {
      const pn = await s.signalRepository?.lidMapping?.getPNForLID?.(`${c.user}@lid`);
      if (pn) {
        const cleanPn = pn.split('@')[0].split(':')[0];
        const user = getUserByPhone(cleanPn);
        if (user) return user;
      }
    } catch (err) {
      log.debug({ err }, 'lookup LID gagal');
    }
  }
  return null;
}

function resolveUserChatJid(key, user) {
  const remote = key.remoteJid || '';
  // Jika pesan berasal dari chat pribadi (s.whatsapp.net / lid / c.us), simpan JID chat pribadi tersebut.
  if (remote && !remote.endsWith('@g.us') && remote !== 'status@broadcast') {
    const alt = key.remoteJidAlt || '';
    if (alt.endsWith('@s.whatsapp.net')) return alt;
    return remote;
  }
  return user.chat_jid || numberToJid(user.phone);
}

async function onMessage(s, m) {
  const { key } = m;
  if (!key?.remoteJid || key.fromMe || key.remoteJid === 'status@broadcast') return;
  if (key.id) {
    if (seenIds.has(key.id)) return;
    seenIds.add(key.id);
    if (seenIds.size > 500) seenIds.delete(seenIds.values().next().value);
  }

  const text = extractText(m.message);
  if (!text.trim()) return;

  const candidates = senderCandidates(key);
  const user = await resolveUser(s, candidates);
  if (!user) {
    log.info(
      { sender: candidates.map((c) => `${c.user}@${c.server}`) },
      'pesan ditolak: pengirim tidak terdaftar',
    );
    return;
  }

  // Pengguna permanen yang dinonaktifkan admin ditolak senyap. Pengguna berlangganan dijawab bot.js dengan status layanan.
  if (!user.is_active && user.subscription_type === 'permanent') {
    log.info({ phone: user.phone }, 'pesan ditolak: pengguna permanen nonaktif');
    return;
  }

  const chatJid = resolveUserChatJid(key, user);
  if (chatJid && chatJid !== user.chat_jid) {
    updateUserChatJid(user.id, chatJid);
  }

  const reply = handleText(user.id, text);
  if (reply) await s.sendMessage(key.remoteJid, { text: reply });
}

async function connect() {
  clearTimeout(retryTimer);
  const id = ++generation;
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  if (id !== generation) return;

  const s = makeWASocket({
    auth: state,
    logger: log.child({ mod: 'baileys' }, { level: 'warn' }),
    browser: Browsers.ubuntu('Arashiey Bot'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock = s;

  s.ev.on('creds.update', saveCreds);

  s.ev.on('connection.update', async (update) => {
    if (id !== generation) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        const dataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 320 });
        setStatus('qr', { qr: dataUrl });
        console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
        log.info('QR baru siap, scan dari dashboard atau terminal');
      } catch (err) {
        log.error({ err }, 'gagal membuat QR');
      }
    }

    if (connection === 'connecting' && status.state !== 'qr') setStatus('connecting');

    if (connection === 'open') {
      retries = 0;
      setStatus('open', { qr: null, me: s.user?.id ? s.user.id.split(':')[0].split('@')[0] : null });
      log.info({ me: status.me }, 'WhatsApp terhubung');
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      sock = null;
      if (code === DisconnectReason.loggedOut) {
        await wipeAuth();
        setStatus('logged_out', { qr: null, me: null });
        log.warn('sesi WhatsApp keluar (logged out), tidak menyambung otomatis');
        return;
      }
      retries++;
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30_000, 2000 * retries);
      setStatus('reconnecting', { qr: null });
      log.warn({ code, delay }, 'koneksi putus, menyambung ulang');
      retryTimer = setTimeout(() => connect().catch((err) => log.error({ err }, 'reconnect gagal')), delay);
    }
  });

  s.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) onMessage(s, m).catch((err) => log.error({ err }, 'gagal memproses pesan'));
  });
}

export function start() {
  return connect();
}

export async function reconnect() {
  dropSocket();
  retries = 0;
  setStatus('starting', { qr: null });
  await connect();
}

export async function logout() {
  const s = sock;
  try {
    await s?.logout();
  } catch {
    // Jika sudah terputus, hapus sesi lokal saja.
  }
  dropSocket();
  await wipeAuth();
  setStatus('logged_out', { qr: null, me: null });
}

export async function sendText(jid, text) {
  if (!sock || status.state !== 'open') throw new Error('WhatsApp belum terhubung');
  await sock.sendMessage(jid, { text });
}

export async function sendToUser(user, text) {
  const targetJid = user.chat_jid || numberToJid(user.phone);
  await sendText(targetJid, text);
}

export async function sendDocument(jid, filePath, fileName, caption = '') {
  if (!sock || status.state !== 'open') throw new Error('WhatsApp belum terhubung');
  const buffer = await fs.readFile(filePath);
  await sock.sendMessage(jid, {
    document: buffer,
    fileName,
    mimetype: 'application/x-sqlite3',
    caption,
  });
}
