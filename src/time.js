const TZ = 'Asia/Jakarta';
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

const partsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const humanDayDateFmt = new Intl.DateTimeFormat('id-ID', {
  timeZone: TZ,
  weekday: 'long',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const pad2 = (n) => String(n).padStart(2, '0');

export function jakartaParts(date = new Date()) {
  const map = Object.fromEntries(partsFmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    ymd: `${map.year}-${map.month}-${map.day}`,
    hhmm: `${map.hour}:${map.minute}`,
    stamp: `${map.year}${map.month}${map.day}-${map.hour}${map.minute}`,
  };
}

// Konversi komponen kalender Asia/Jakarta (UTC+7 tetap) ke objek Date & ISO +07:00 presisi menit.
export function jakartaWallToIso({ year, month, day, hour, minute }) {
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - JAKARTA_OFFSET_MS;
  const p = jakartaParts(new Date(utcMs));
  return {
    date: new Date(utcMs),
    iso: `${p.ymd}T${pad2(p.hour)}:${pad2(p.minute)}:00+07:00`,
  };
}

export function toJakartaMinuteIso(date = new Date()) {
  const p = jakartaParts(date);
  return `${p.ymd}T${pad2(p.hour)}:${pad2(p.minute)}:00+07:00`;
}

// Batas akhir menit berjalan di Asia/Jakarta untuk query jatuh tempo di SQLite.
export function currentJakartaCutoffIso(date = new Date()) {
  const p = jakartaParts(date);
  return `${p.ymd}T${pad2(p.hour)}:${pad2(p.minute)}:59+07:00`;
}

export function formatJakartaReminderLabel(isoOrDate, nowDate = new Date()) {
  const target = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  const tp = jakartaParts(target);
  const np = jakartaParts(nowDate);
  const tomorrowParts = jakartaParts(new Date(nowDate.getTime() + 24 * 60 * 60 * 1000));
  const dayDate = humanDayDateFmt.format(target);

  if (tp.ymd === np.ymd) {
    return `hari ini (${dayDate}) pukul ${tp.hhmm} WIB`;
  }
  if (tp.ymd === tomorrowParts.ymd) {
    return `besok (${dayDate}) pukul ${tp.hhmm} WIB`;
  }
  return `${dayDate} pukul ${tp.hhmm} WIB`;
}

// Mendukung durasi relatif (30m, 2j, 1j30m), jam WIB (16:30 / 16.30), atau tanggal+jam (YYYY-MM-DD HH:MM).
export function parseOneOffSchedule(rawSpec, nowDate = new Date()) {
  const spec = String(rawSpec || '').trim();
  if (!spec) {
    throw new Error('Waktu pengingat wajib diisi.');
  }

  // 1. Durasi relatif: 30m, 2j, 1j30m, 1j 30m, 45menit, 2jam
  const relHoursMatch = spec.match(/^(\d{1,3})\s*(?:j|jam|h)(?:\s*(\d{1,3})\s*(?:m|mnt|menit))?$/i);
  const relMinsOnlyMatch = !relHoursMatch && spec.match(/^(\d{1,4})\s*(?:m|mnt|menit)$/i);

  if (relHoursMatch || relMinsOnlyMatch) {
    const hours = relHoursMatch ? Number(relHoursMatch[1]) : 0;
    const mins = relHoursMatch ? Number(relHoursMatch[2] || 0) : Number(relMinsOnlyMatch[1]);
    if (relHoursMatch && relHoursMatch[2] !== undefined && mins >= 60) {
      throw new Error('Menit pada kombinasi jam+menit harus antara 0 sampai 59 (misalnya 1j30m).');
    }
    const totalMinutes = hours * 60 + mins;
    if (totalMinutes < 1) {
      throw new Error('Durasi pengingat minimal 1 menit.');
    }
    if (totalMinutes > 43200) {
      throw new Error('Durasi pengingat maksimal 30 hari.');
    }
    const targetDate = new Date(nowDate.getTime() + totalMinutes * 60 * 1000);
    const tp = jakartaParts(targetDate);
    const { iso, date } = jakartaWallToIso(tp);
    return {
      remindAt: iso,
      date,
      mode: 'relative',
      isTomorrow: tp.ymd !== jakartaParts(nowDate).ymd,
      label: formatJakartaReminderLabel(date, nowDate),
    };
  }

  // 2. Tanggal & jam eksplisit WIB: YYYY-MM-DD HH:MM atau YYYY-MM-DDTHH:MM (untuk form dashboard)
  const fullMatch = spec.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2})[:.](\d{2})$/);
  if (fullMatch) {
    const year = Number(fullMatch[1]);
    const month = Number(fullMatch[2]);
    const day = Number(fullMatch[3]);
    const hour = Number(fullMatch[4]);
    const minute = Number(fullMatch[5]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
      throw new Error('Tanggal atau jam tidak valid.');
    }
    const { iso, date } = jakartaWallToIso({ year, month, day, hour, minute });
    if (iso <= toJakartaMinuteIso(nowDate)) {
      throw new Error('Waktu pengingat harus berada di masa depan.');
    }
    return {
      remindAt: iso,
      date,
      mode: 'datetime',
      isTomorrow: false,
      label: formatJakartaReminderLabel(date, nowDate),
    };
  }

  // 3. Jam spesifik WIB: 16:30 atau 16.30 (otomatis besok jika sudah lewat/sama dengan menit ini)
  const clockLookalike = spec.match(/^(\d{1,2})[:.](\d{1,2})$/);
  if (clockLookalike) {
    const hour = Number(clockLookalike[1]);
    const minute = Number(clockLookalike[2]);
    if (clockLookalike[2].length !== 2 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error('Format jam tidak valid. Gunakan format 24 jam HH:MM (00:00 sampai 23:59), misalnya 16:30.');
    }
    const np = jakartaParts(nowDate);
    const nowTotal = np.hour * 60 + np.minute;
    const reqTotal = hour * 60 + minute;
    const addDay = reqTotal <= nowTotal ? 1 : 0;
    const { iso, date } = jakartaWallToIso({
      year: np.year,
      month: np.month,
      day: np.day + addDay,
      hour,
      minute,
    });
    return {
      remindAt: iso,
      date,
      mode: 'clock',
      isTomorrow: addDay === 1,
      label: formatJakartaReminderLabel(date, nowDate),
    };
  }

  throw new Error(
    'Format waktu tidak dikenali. Gunakan durasi seperti 30m, 2j, 1j30m, atau jam WIB seperti 16:30 / 16.30.',
  );
}

/* Langganan */

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MONTH_DAYS = 30;
export const RENEWAL_NOTICE_MS = 48 * 60 * 60 * 1000;

// Format waktu langganan: presisi detik dengan offset tetap +07:00, sehingga urutan teks sama dengan urutan waktu.
export function toJakartaIso(date = new Date()) {
  const p = jakartaParts(date);
  return `${p.ymd}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}+07:00`;
}

// Menerima "YYYY-MM-DD HH:MM" atau "YYYY-MM-DDTHH:MM" (nilai input datetime-local) sebagai waktu WIB.
export function parseCustomExpiry(rawSpec, nowDate = new Date()) {
  const invalid = 'Tanggal berakhir tidak valid. Gunakan tanggal dan jam WIB, misalnya 2026-12-31 23:59.';
  const m = String(rawSpec || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) throw new Error(invalid);
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  const second = Number(m[6] || 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(invalid);
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second) - JAKARTA_OFFSET_MS);
  const p = jakartaParts(date);
  // Tanggal yang tidak ada di kalender (31 Februari) bergeser ke bulan lain, jadi ditolak di sini.
  if (p.year !== year || p.month !== month || p.day !== day || p.hour !== hour || p.minute !== minute) {
    throw new Error(invalid);
  }
  if (date.getTime() <= nowDate.getTime()) throw new Error('Waktu berakhir harus berada di masa depan.');
  return { date, iso: toJakartaIso(date) };
}

export function formatRemaining(ms) {
  const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMinutes < 1) return 'kurang dari 1 menit';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days} hari`);
  if (hours) parts.push(`${hours} jam`);
  if (minutes) parts.push(`${minutes} menit`);
  return parts.join(' ');
}

export function formatJakartaDateTime(isoOrDate) {
  const target = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  return `${humanDayDateFmt.format(target)} pukul ${jakartaParts(target).hhmm} WIB`;
}

const STATUS_LABELS = {
  permanent: 'Permanen',
  active: 'Aktif',
  trial: 'Trial',
  h2: 'H-2',
  off: 'Off',
  expired: 'Expired',
};

// Status murni dari waktu dan flag is_active. Paket tanpa expires_at diperlakukan permanen agar tidak terkunci.
export function describeSubscription(user, nowDate = new Date()) {
  const type = user.subscription_type || 'permanent';
  const expiresAt = user.expires_at || null;
  const permanent = type === 'permanent' || !expiresAt;
  const info = {
    type,
    permanent,
    months: user.subscription_months ?? null,
    days: user.subscription_days ?? null,
    subscribed_at: user.subscribed_at || null,
    expires_at: permanent ? null : expiresAt,
    renewal_notified_at: user.renewal_notified_at || null,
    expired_notified_at: user.expired_notified_at || null,
    expired: false,
    remaining_ms: null,
  };

  let status;
  if (permanent) {
    status = user.is_active ? 'permanent' : 'off';
  } else {
    const remaining = Date.parse(expiresAt) - nowDate.getTime();
    info.remaining_ms = remaining;
    // Tanggal rusak (NaN) dianggap habis supaya fail-closed.
    info.expired = !(remaining > 0);
    if (info.expired) status = 'expired';
    else if (!user.is_active) status = 'off';
    else if (remaining <= RENEWAL_NOTICE_MS) status = 'h2';
    else status = type === 'custom' ? 'trial' : 'active';
  }
  return { ...info, status, label: STATUS_LABELS[status] };
}

export function serviceAvailable(user, nowDate = new Date()) {
  return Boolean(user.is_active) && !describeSubscription(user, nowDate).expired;
}
