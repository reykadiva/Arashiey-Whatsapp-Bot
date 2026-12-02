import fs from 'node:fs/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { config, log } from './config.js';
import { MAX_INCOMING_TEXT, handleText, pruneServiceGateCooldowns } from './bot.js';
import { getUserByPhone, updateUserChatJid } from './db.js';
import { findUserForCandidates, numberToJid, senderCandidates } from './jid.js';
import { describeSubscription } from './time.js';

export const status = { state: 'starting', qr: null, me: null, updatedAt: Date.now() };

export const FLOOD_WINDOW_MS = 15 * 1000;
export const FLOOD_MAX_MESSAGES = 6;
export const FLOOD_MUTE_MS = 5 * 60 * 1000;
export const MAX_MESSAGE_AGE_MS = 60 * 1000;
const SEEN_ID_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5000;
const PERSONAL_JID_SERVERS = new Set(['s.whatsapp.net', 'c.us', 'lid']);

// Versi WA Web dipakai pada payload handshake. Nomor revisi client yang terlalu tua ditolak server
// dengan status 405, jadi versi selalu diambil ulang secara berkala dan dibuang setiap kali 405 terjadi.
const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_405 = 5;
const BACKOFF_405_BASE_MS = 15_000;
const BACKOFF_405_MAX_MS = 15 * 60 * 1000;

let sock = null;
let generation = 0;
let retries = 0;
let retryTimer = null;
let consecutive405 = 0;
let cachedVersion = null;
let cachedVersionAt = 0;
const seenIds = new Map();
const rateLimits = new Map();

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

export function isIgnoredMessageSource(key) {
  if (!key || !key.remoteJid || key.fromMe) return true;
  const remote = String(key.remoteJid);
  if (remote === 'status@broadcast') return true;
  if (remote.endsWith('@g.us') || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) return true;

  const atIdx = remote.indexOf('@');
  const server = atIdx >= 0 ? remote.slice(atIdx + 1) : '';
  if (!PERSONAL_JID_SERVERS.has(server)) return true;

  if (key.remoteJidAlt) {
    const alt = String(key.remoteJidAlt);
    if (alt === 'status@broadcast' || alt.endsWith('@g.us') || alt.endsWith('@broadcast') || alt.endsWith('@newsletter')) {
      return true;
    }
  }
  return false;
}

export function extractMessageTimestampMs(m) {
  const raw = m?.messageTimestamp;
  if (raw == null) return null;
  let tsNum;
  if (typeof raw === 'number') {
    tsNum = raw;
  } else if (typeof raw === 'string') {
    tsNum = Number(raw);
  } else if (typeof raw === 'object') {
    if (typeof raw.toNumber === 'function') {
      tsNum = raw.toNumber();
    } else if ('low' in raw) {
      tsNum = (Number(raw.high) || 0) * 4294967296 + (raw.low >>> 0);
    }
  }
  if (!Number.isFinite(tsNum) || tsNum <= 0) return null;
  return tsNum > 1e12 ? tsNum : tsNum * 1000;
}

export function isStaleMessage(m, nowMs = Date.now()) {
  const tsMs = extractMessageTimestampMs(m);
  if (tsMs === null) return true;
  return nowMs - tsMs > MAX_MESSAGE_AGE_MS;
}

export function senderRateKey(key) {
  const candidates = senderCandidates(key);
  const phoneFirst = candidates.find((c) => c.server === 's.whatsapp.net' || c.server === 'c.us');
  const chosen = phoneFirst || candidates[0];
  return chosen ? `${chosen.user}@${chosen.server}` : String(key.remoteJid || '');
}

export function checkRateLimit(jid, nowMs = Date.now()) {
  const entry = rateLimits.get(jid);
  if (entry && entry.mutedUntil > nowMs) {
    entry.lastSeen = nowMs;
    return { allowed: false, muted: true, newlyMuted: false, mutedUntil: entry.mutedUntil };
  }

  let timestamps = [];
  if (entry) {
    if (entry.mutedUntil > 0 && entry.mutedUntil <= nowMs) {
      timestamps = [];
    } else {
      timestamps = entry.timestamps.filter((ts) => nowMs - ts < FLOOD_WINDOW_MS);
    }
  }

  if (timestamps.length >= FLOOD_MAX_MESSAGES) {
    const mutedUntil = nowMs + FLOOD_MUTE_MS;
    rateLimits.set(jid, { timestamps: [], mutedUntil, lastSeen: nowMs });
    return { allowed: false, muted: true, newlyMuted: true, mutedUntil };
  }

  timestamps.push(nowMs);
  if (!entry && rateLimits.size >= MAX_CACHE_ENTRIES) {
    pruneCaches(nowMs);
    if (rateLimits.size >= MAX_CACHE_ENTRIES) {
      rateLimits.delete(rateLimits.keys().next().value);
    }
  }
  rateLimits.set(jid, { timestamps, mutedUntil: 0, lastSeen: nowMs });
  return { allowed: true, muted: false, newlyMuted: false, count: timestamps.length };
}

export function pruneCaches(nowMs = Date.now()) {
  for (const [jid, entry] of rateLimits.entries()) {
    const muteExpired = !entry.mutedUntil || entry.mutedUntil <= nowMs;
    const windowIdle = nowMs - entry.lastSeen >= FLOOD_WINDOW_MS;
    if (muteExpired && windowIdle) {
      rateLimits.delete(jid);
    }
  }
  for (const [id, expiresAt] of seenIds.entries()) {
    if (expiresAt <= nowMs) seenIds.delete(id);
  }
  pruneServiceGateCooldowns(nowMs);
}

export function clearRateLimits() {
  rateLimits.clear();
  seenIds.clear();
}

const cleanupTimer = setInterval(() => pruneCaches(), 60_000);
cleanupTimer.unref();

export async function processIncomingMessage(s, m, { nowMs = Date.now(), sendFn } = {}) {
  const key = m?.key;
  if (isIgnoredMessageSource(key)) return { processed: false, reason: 'ignored_source' };
  if (isStaleMessage(m, nowMs)) return { processed: false, reason: 'stale' };

  if (key.id) {
    const prevExpiry = seenIds.get(key.id);
    if (prevExpiry && prevExpiry > nowMs) return { processed: false, reason: 'duplicate' };
    if (seenIds.size >= 500) {
      for (const [id, exp] of seenIds.entries()) {
        if (exp <= nowMs) seenIds.delete(id);
      }
      if (seenIds.size >= 500) seenIds.delete(seenIds.keys().next().value);
    }
    seenIds.set(key.id, nowMs + SEEN_ID_TTL_MS);
  }

  const trimmed = extractText(m.message).trim();
  if (!trimmed) return { processed: false, reason: 'empty' };

  const rateKey = senderRateKey(key);
  const limit = checkRateLimit(rateKey, nowMs);
  if (!limit.allowed) {
    if (limit.newlyMuted) {
      log.warn({ jid: rateKey }, 'anti-flood aktif: pengirim dibisukan sementara 5 menit');
    }
    return { processed: false, reason: 'rate_limited', muted: true };
  }

  const candidates = senderCandidates(key);
  const user = await resolveUser(s, candidates);
  if (!user) {
    log.info(
      { sender: candidates.map((c) => `${c.user}@${c.server}`) },
      'pesan ditolak: pengirim tidak terdaftar',
    );
    return { processed: false, reason: 'unregistered' };
  }

  // Pengguna permanen yang dinonaktifkan admin ditolak senyap. Pengguna berlangganan dijawab bot.js dengan cooldown 12 jam.
  if (!user.is_active && user.subscription_type === 'permanent') {
    log.info({ phone: user.phone }, 'pesan ditolak: pengguna permanen nonaktif');
    return { processed: false, reason: 'inactive_permanent' };
  }

  const nowDate = new Date(nowMs);
  const reply = handleText(user.id, trimmed, { nowDate, jid: rateKey });

  // Jangan tulis ke DB (termasuk update chat_jid) saat pengguna nonaktif/expired atau pesan melewati batas 2000 karakter.
  const canPersistMeta =
    trimmed.length <= MAX_INCOMING_TEXT && user.is_active && !describeSubscription(user, nowDate).expired;
  if (canPersistMeta) {
    const chatJid = resolveUserChatJid(key, user);
    if (chatJid && chatJid !== user.chat_jid) {
      updateUserChatJid(user.id, chatJid);
    }
  }

  if (reply) {
    const deliver = sendFn || ((target, payload) => s.sendMessage(target, payload));
    await deliver(key.remoteJid, { text: reply });
  }
  return { processed: true, reply };
}

async function onMessage(s, m) {
  await processIncomingMessage(s, m);
}

function isValidVersion(version) {
  return Array.isArray(version) && version.length === 3 && version.every((n) => Number.isInteger(n) && n >= 0);
}

// Sumber pertama membaca revisi client langsung dari web.whatsapp.com (paling akurat),
// sumber kedua dari repo Baileys, lalu versi terakhir yang tersimpan, terakhir bawaan paket.
async function resolveWebVersion({ force = false } = {}) {
  if (!force && cachedVersion && Date.now() - cachedVersionAt < VERSION_TTL_MS) {
    return { version: cachedVersion, source: 'cache' };
  }

  const sources = [
    ['wa-web', fetchLatestWaWebVersion],
    ['baileys-master', fetchLatestBaileysVersion],
  ];

  for (const [source, fetcher] of sources) {
    try {
      const result = await fetcher();
      if (result?.error || !isValidVersion(result?.version)) {
        log.warn({ source, err: result?.error }, 'gagal mengambil versi WA Web terbaru, coba sumber lain');
        continue;
      }
      cachedVersion = result.version;
      cachedVersionAt = Date.now();
      return { version: cachedVersion, source };
    } catch (err) {
      log.warn({ err, source }, 'gagal mengambil versi WA Web terbaru, coba sumber lain');
    }
  }

  if (cachedVersion) {
    log.warn({ version: cachedVersion }, 'semua sumber versi gagal, memakai versi WA Web terakhir yang tersimpan');
    return { version: cachedVersion, source: 'cache-stale' };
  }

  log.warn('semua sumber versi gagal, memakai versi bawaan paket Baileys');
  return { version: null, source: 'package-default' };
}

function backoff405(attempt) {
  const base = Math.min(BACKOFF_405_MAX_MS, BACKOFF_405_BASE_MS * 2 ** (attempt - 1));
  return base + Math.floor(base * 0.2 * Math.random());
}

async function connect({ freshVersion = false } = {}) {
  clearTimeout(retryTimer);
  const id = ++generation;
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  if (id !== generation) return;

  const { version, source } = await resolveWebVersion({ force: freshVersion });
  if (id !== generation) return;
  log.info({ version: version ? version.join('.') : null, source }, 'versi WA Web untuk handshake');

  const s = makeWASocket({
    auth: state,
    logger: log.child({ mod: 'baileys' }, { level: 'warn' }),
    browser: Browsers.ubuntu('Archie ToDo'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    ...(version ? { version } : {}),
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
      consecutive405 = 0;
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

      // 405: server menolak versi WA Web pada handshake. Versi tersimpan dibuang agar percobaan
      // berikutnya mengambil revisi client terbaru, dengan backoff panjang dan batas percobaan.
      if (code === 405) {
        consecutive405++;
        cachedVersion = null;
        cachedVersionAt = 0;

        if (consecutive405 > MAX_CONSECUTIVE_405) {
          setStatus('blocked', { qr: null, me: null });
          log.error(
            { code, attempts: consecutive405 },
            'handshake 405 berulang lebih dari 5 kali: reconnect otomatis dihentikan. ' +
              'Reset sesi dengan menghapus folder auth_info lalu scan QR ulang, atau perbarui paket ' +
              '@whiskeysockets/baileys ke versi yang lebih baru. Setelah itu tekan Sambung ulang di dashboard.',
          );
          return;
        }

        const delay = backoff405(consecutive405);
        setStatus('reconnecting', { qr: null });
        log.warn(
          { code, attempt: consecutive405, delay },
          'handshake ditolak 405: mengambil ulang versi WA Web terbaru lalu menyambung ulang',
        );
        retryTimer = setTimeout(
          () => connect({ freshVersion: true }).catch((err) => log.error({ err }, 'reconnect 405 gagal')),
          delay,
        );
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
  consecutive405 = 0;
  cachedVersion = null;
  cachedVersionAt = 0;
  setStatus('starting', { qr: null });
  await connect({ freshVersion: true });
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
