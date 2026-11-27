import crypto from 'node:crypto';
import { config } from './config.js';

const COOKIE = 'ab_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FAILS = 5;
const WINDOW_MS = 15 * 60 * 1000;

const sessions = new Map();
const fails = new Map();

const digest = (s) => crypto.createHash('sha256').update(s).digest();

function readCookie(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=');
  }
  return null;
}

export function isAuthed(req) {
  const token = readCookie(req);
  const expires = token && sessions.get(token);
  if (!expires) return false;
  if (expires < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

export function lockedFor(ip) {
  const f = fails.get(ip);
  if (!f) return 0;
  const left = f.until - Date.now();
  if (left <= 0) {
    fails.delete(ip);
    return 0;
  }
  if (f.count < MAX_FAILS) return 0;
  return Math.ceil(left / 1000);
}

// Password kosong di .env berarti tidak ada yang bisa masuk.
export function login(ip, password) {
  if (!config.password || typeof password !== 'string') return null;
  const now = Date.now();
  const prev = fails.get(ip);
  if (prev && prev.until <= now) {
    fails.delete(ip);
  }

  const ok = crypto.timingSafeEqual(digest(password), digest(config.password));
  if (!ok) {
    const f = fails.get(ip) || { count: 0, until: now + WINDOW_MS };
    f.count++;
    // Jendela 15 menit dimulai sejak gagal pertama, atau diperpanjang 15 menit saat mencapai batas 5x gagal.
    if (f.count >= MAX_FAILS) f.until = now + WINDOW_MS;
    fails.set(ip, f);
    return null;
  }
  fails.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, now + SESSION_MS);
  return token;
}

export function logout(req) {
  const token = readCookie(req);
  if (token) sessions.delete(token);
}

export function sessionCookie(token, maxAgeSec = SESSION_MS / 1000) {
  const flags = ['HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${maxAgeSec}`];
  if (config.cookieSecure) flags.push('Secure');
  return `${COOKIE}=${token}; ${flags.join('; ')}`;
}
