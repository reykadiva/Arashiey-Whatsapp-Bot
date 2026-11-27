const TZ = 'Asia/Jakarta';
const $ = (selector) => document.querySelector(selector);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, value);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('Sesi login berakhir');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Permintaan gagal (${res.status})`);
  return data;
}

const dateFmt = new Intl.DateTimeFormat('id-ID', {
  timeZone: TZ,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const fmtDate = (iso) => `${dateFmt.format(new Date(iso)).replace(/\./g, ':').replace(':', '.')} WIB`;

function toast(message, tone = 'info') {
  const el = h('div', { class: 'toast', 'data-tone': tone }, message);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), tone === 'bad' ? 7000 : 4000);
}

const dialog = $('#confirm');
function confirmDialog({ title, body, confirmLabel }) {
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = body;
  $('#confirm-ok').textContent = confirmLabel;
  return new Promise((resolve) => {
    let answer = false;
    const ok = () => {
      answer = true;
      dialog.close();
    };
    const cancel = () => dialog.close();
    const backdrop = (e) => {
      if (e.target === dialog) dialog.close();
    };
    dialog.addEventListener('close', () => {
      $('#confirm-ok').removeEventListener('click', ok);
      $('#confirm-cancel').removeEventListener('click', cancel);
      dialog.removeEventListener('click', backdrop);
      resolve(answer);
    }, { once: true });
    $('#confirm-ok').addEventListener('click', ok);
    $('#confirm-cancel').addEventListener('click', cancel);
    dialog.addEventListener('click', backdrop);
    dialog.showModal();
    $('#confirm-cancel').focus();
  });
}

// Render ulang tidak boleh membuang fokus keyboard.
function keepFocus(render) {
  const key = document.activeElement?.dataset?.focus;
  render();
  if (key) document.querySelector(`[data-focus="${key}"]`)?.focus();
}

async function guarded(button, work) {
  button.disabled = true;
  try {
    await work();
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    button.disabled = false;
  }
}

/* Koneksi WhatsApp */

const WA_COPY = {
  starting: ['Memulai', 'Menyiapkan koneksi WhatsApp.', 'warn'],
  connecting: ['Menyambung', 'Menghubungi server WhatsApp.', 'warn'],
  qr: ['Menunggu scan QR', 'Di ponsel: WhatsApp, Perangkat tertaut, Tautkan perangkat, lalu arahkan kamera ke kode ini.', 'warn'],
  open: ['Terhubung', 'Bot menerima dan membalas pesan dari nomor whitelist.', 'ok'],
  reconnecting: ['Menyambung ulang', 'Koneksi terputus. Bot mencoba lagi otomatis.', 'warn'],
  logged_out: ['Sudah logout', 'Sesi dihapus dari server. Tekan Sambung ulang untuk mendapat QR baru.', 'bad'],
};

let lastWaKey = '';

function renderWa(data) {
  const { state, qr, me } = data.wa;
  const key = JSON.stringify([state, qr, me, data.allowedCount]);
  if (key === lastWaKey) return;
  lastWaKey = key;

  const [title, detail, tone] = WA_COPY[state] || [state, '', 'warn'];
  const connected = state === 'open';
  const showQr = state === 'qr' && qr;

  const info = h(
    'div',
    { class: 'grid gap-3 content-start' },
    h('p', { class: 'wa-state' }, h('span', { class: 'dot', 'data-tone': tone, 'aria-hidden': 'true' }), title),
    h('p', { class: 'muted small' }, connected && me ? `Masuk sebagai +${me}. ${detail}` : detail),
    data.allowedCount === 0
      ? h(
          'p',
          { class: 'notice' },
          h('strong', {}, 'Whitelist kosong. '),
          'Bot menolak semua pesan sampai ALLOWED_NUMBERS di .env diisi dan server dijalankan ulang.',
        )
      : h('p', { class: 'muted small' }, `Whitelist: ${data.allowedCount} nomor.`),
    h(
      'div',
      { class: 'flex flex-wrap gap-2' },
      h(
        'button',
        {
          class: 'btn',
          type: 'button',
          'data-focus': 'wa-reconnect',
          onclick: (e) =>
            guarded(e.currentTarget, async () => {
              await api('/api/wa/reconnect', { method: 'POST' });
              toast('Menyambung ulang WhatsApp.');
              await refreshStatus();
            }),
        },
        'Sambung ulang',
      ),
      state === 'logged_out'
        ? null
        : h(
            'button',
            {
              class: 'btn btn-danger',
              type: 'button',
              'data-focus': 'wa-logout',
              onclick: (e) => {
                const btn = e.currentTarget;
                confirmDialog({
                  title: 'Logout WhatsApp?',
                  body: 'Perangkat ditautkan lagi lewat QR baru. Bot berhenti membalas sampai itu selesai.',
                  confirmLabel: 'Logout WhatsApp',
                }).then((yes) => {
                  if (!yes) return;
                  guarded(btn, async () => {
                    await api('/api/wa/logout', { method: 'POST' });
                    toast('WhatsApp sudah logout.');
                    await refreshStatus();
                  });
                });
              },
            },
            'Logout WhatsApp',
          ),
    ),
  );

  const qrBlock = showQr
    ? h(
        'div',
        { class: 'qr-frame' },
        h('img', { src: qr, width: 320, height: 320, alt: 'Kode QR untuk menautkan akun WhatsApp ke bot' }),
      )
    : null;

  keepFocus(() => {
    const body = $('#wa-body');
    body.replaceChildren(h('div', { class: `wa-layout${showQr ? ' has-qr' : ''}` }, qrBlock, info));
  });
}

async function refreshStatus() {
  try {
    renderWa(await api('/api/status'));
  } catch (err) {
    lastWaKey = '';
    $('#wa-body').replaceChildren(
      h('p', { class: 'error-text' }, `Status koneksi tidak terbaca: ${err.message}. Dicoba lagi otomatis.`),
    );
  }
}

/* Tugas aktif */

let taskData = null;
let lastTaskKey = '';

function taskRow(task) {
  const done = task.status === 'done';
  return h(
    'li',
    { class: 'task', 'data-status': task.status },
    h('span', { class: 'task-n', 'aria-hidden': 'true' }, String(task.n)),
    h(
      'label',
      { class: 'task-main' },
      h('input', {
        type: 'checkbox',
        checked: done,
        'data-focus': `check-${task.id}`,
        onchange: (e) => setTaskStatus(task, e.currentTarget.checked ? 'done' : 'pending', e.currentTarget),
      }),
      h('span', { class: 'task-text' }, h('span', { class: 'sr-only' }, `Tugas ${task.n}: `), task.text),
    ),
    h(
      'div',
      { class: 'task-side' },
      h('span', { class: `tag ${done ? 'tag-done' : 'tag-pending'}` }, done ? 'Selesai' : 'Belum'),
      h(
        'button',
        {
          class: 'btn btn-quiet',
          type: 'button',
          'aria-label': `Hapus tugas ${task.n}`,
          'data-focus': `del-${task.id}`,
          onclick: (e) => removeTask(task, e.currentTarget),
        },
        'Hapus',
      ),
    ),
  );
}

function renderTasks(data, force = false) {
  taskData = data;
  const key = JSON.stringify(data);
  if (key === lastTaskKey && !force) return;
  lastTaskKey = key;

  const pending = data.tasks.filter((t) => t.status === 'pending').length;
  const done = data.tasks.length - pending;
  $('#session-title').textContent = `Sesi aktif #${data.session.id}`;
  $('#session-meta').textContent = data.tasks.length
    ? `Dimulai ${fmtDate(data.session.created_at)}. ${done} dari ${data.tasks.length} tugas selesai.`
    : `Dimulai ${fmtDate(data.session.created_at)}.`;
  $('#reset-session').disabled = data.tasks.length === 0;

  const badge = $('#pending-count');
  badge.hidden = pending === 0;
  badge.textContent = pending;
  badge.setAttribute('aria-label', `${pending} belum selesai`);

  const list = $('#task-list');
  list.setAttribute('aria-busy', 'false');
  keepFocus(() => {
    if (data.tasks.length === 0) {
      list.replaceChildren(
        h(
          'div',
          { class: 'state-box' },
          h('h3', {}, 'Belum ada tugas di sesi ini'),
          h(
            'p',
            { class: 'muted' },
            'Ketik tugas di kolom atas, atau kirim pesan (termasuk pesan forward) dari nomor whitelist ke bot. Pesan itu otomatis masuk sebagai tugas pending.',
          ),
        ),
      );
    } else {
      list.replaceChildren(h('ol', { class: 'tasks' }, data.tasks.map(taskRow)));
    }
  });
}

async function refreshTasks() {
  try {
    renderTasks(await api('/api/tasks'));
  } catch (err) {
    if (taskData) return;
    $('#task-list').setAttribute('aria-busy', 'false');
    $('#task-list').replaceChildren(
      h(
        'div',
        { class: 'state-box' },
        h('h3', {}, 'Tugas gagal dimuat'),
        h('p', { class: 'muted' }, err.message),
        h('button', { class: 'btn', type: 'button', style: 'margin-top: 1rem', onclick: refreshTasks }, 'Coba lagi'),
      ),
    );
  }
}

async function setTaskStatus(task, status, input) {
  input.disabled = true;
  try {
    renderTasks(await api(`/api/tasks/${task.id}`, { method: 'PATCH', body: { status } }), true);
  } catch (err) {
    toast(err.message, 'bad');
    await refreshTasks();
  }
}

async function removeTask(task, button) {
  await guarded(button, async () => {
    renderTasks(await api(`/api/tasks/${task.id}`, { method: 'DELETE' }), true);
    toast(`Tugas ${task.n} dihapus.`);
  });
}

$('#task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#task-input');
  const errorEl = $('#task-form-error');
  errorEl.textContent = '';
  const text = input.value.trim();
  if (!text) {
    errorEl.textContent = 'Tulis isi tugas dulu.';
    input.focus();
    return;
  }
  const button = event.submitter || event.currentTarget.querySelector('button[type="submit"]');
  await guarded(button, async () => {
    try {
      renderTasks(await api('/api/tasks', { method: 'POST', body: { text } }), true);
      input.value = '';
      input.focus();
    } catch (err) {
      errorEl.textContent = err.message;
    }
  });
});

$('#reset-session').addEventListener('click', async (event) => {
  if (!taskData?.tasks.length) return;
  const button = event.currentTarget;
  const pending = taskData.tasks.filter((t) => t.status === 'pending').length;
  const yes = await confirmDialog({
    title: 'Reset sesi ini?',
    body: `${taskData.tasks.length} tugas (${pending} belum selesai) dipindah ke riwayat dan daftar dimulai dari kosong.`,
    confirmLabel: 'Reset sesi',
  });
  if (!yes) return;
  await guarded(button, async () => {
    const result = await api('/api/session/reset', { method: 'POST' });
    renderTasks(result, true);
    toast('Sesi lama diarsipkan, sesi baru dimulai.', 'ok');
    archiveLoaded = false;
  });
});

/* Pengingat */

let reminder = null;

function nextReminderText() {
  if (!reminder) return '';
  if (!reminder.enabled) return 'Pengingat otomatis mati, tidak ada jadwal berikutnya.';
  const nowJakarta = new Date(Date.now() + 7 * 3600 * 1000);
  const nowMin = nowJakarta.getUTCHours() * 60 + nowJakarta.getUTCMinutes();
  const mins = reminder.times.map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const upcoming = mins.find((m) => m > nowMin);
  const target = upcoming ?? mins[0] + 1440;
  const diff = target - nowMin;
  const label = reminder.times[mins.indexOf(upcoming ?? mins[0])];
  const wait = diff >= 60 ? `${Math.floor(diff / 60)} jam ${diff % 60} menit` : `${diff} menit`;
  return `Pengingat berikutnya ${upcoming == null ? 'besok ' : ''}pukul ${label} WIB, sekitar ${wait} lagi.`;
}

function lastReminderText() {
  const last = reminder?.last;
  if (!last) return 'Belum ada pengingat yang dikirim.';
  return last.ok
    ? `Terakhir terkirim ${fmtDate(last.at)} (${last.label}).`
    : `Pengiriman terakhir gagal ${fmtDate(last.at)}: ${last.error}`;
}

function renderReminders() {
  const draft = reminder;
  const body = $('#reminder-body');
  body.setAttribute('aria-busy', 'false');

  const hasTargets = draft.targets.length > 0;
  const times = draft.times;

  keepFocus(() => {
    body.replaceChildren(
      h(
        'label',
        { class: 'switch' },
        h('input', {
          type: 'checkbox',
          role: 'switch',
          checked: draft.enabled,
          'data-focus': 'rem-enabled',
          onchange: (e) => {
            draft.enabled = e.currentTarget.checked;
            $('#switch-state').textContent = draft.enabled ? 'Aktif' : 'Mati';
            $('#next-reminder').textContent = nextReminderText();
          },
        }),
        'Pengingat otomatis: ',
        h('span', { id: 'switch-state' }, draft.enabled ? 'Aktif' : 'Mati'),
      ),

      h(
        'fieldset',
        { class: 'mt-6' },
        h('legend', { class: 'label' }, 'Jam pengingat (WIB)'),
        times.map((time, i) =>
          h(
            'div',
            { class: 'time-row' },
            h('label', { class: 'sr-only', for: `time-${i}` }, `Jam pengingat ${i + 1}`),
            h('input', {
              class: 'field',
              id: `time-${i}`,
              type: 'time',
              value: time,
              required: true,
              'data-focus': `time-${i}`,
              onchange: (e) => {
                times[i] = e.currentTarget.value;
              },
            }),
            h(
              'button',
              {
                class: 'btn btn-quiet',
                type: 'button',
                disabled: times.length === 1,
                'aria-label': `Hapus jam ${time}`,
                onclick: () => {
                  times.splice(i, 1);
                  renderReminders();
                },
              },
              'Hapus jam',
            ),
          ),
        ),
        h(
          'button',
          {
            class: 'btn',
            type: 'button',
            'data-focus': 'rem-add',
            onclick: () => {
              times.push('12:00');
              renderReminders();
              document.querySelector(`[data-focus="time-${times.length - 1}"]`)?.focus();
            },
          },
          'Tambah jam',
        ),
      ),

      h(
        'div',
        { class: 'mt-6' },
        h('label', { class: 'label', for: 'rem-target' }, 'Kirim ke nomor'),
        h(
          'select',
          {
            class: 'field',
            id: 'rem-target',
            disabled: !hasTargets,
            style: 'max-width: 20rem',
            onchange: (e) => {
              draft.target = e.currentTarget.value;
            },
          },
          draft.targets.map((t) => h('option', { value: t.value, selected: t.value === draft.target }, t.label)),
        ),
        h(
          'p',
          { class: 'hint' },
          hasTargets
            ? 'Hanya nomor di ALLOWED_NUMBERS yang bisa dipilih. Nomor ditampilkan sebagian.'
            : 'Belum ada nomor. Isi ALLOWED_NUMBERS di .env lalu jalankan ulang server.',
        ),
      ),

      h(
        'div',
        { class: 'mt-6 grid gap-1' },
        h('p', { id: 'next-reminder' }, nextReminderText()),
        h('p', { class: 'muted small', id: 'last-reminder' }, lastReminderText()),
      ),

      h(
        'div',
        { class: 'mt-6 flex flex-wrap gap-2' },
        h(
          'button',
          {
            class: 'btn btn-primary',
            type: 'button',
            onclick: (e) =>
              guarded(e.currentTarget, async () => {
                const times = [...new Set(draft.times)];
                reminder = await api('/api/reminders', {
                  method: 'PUT',
                  body: { enabled: draft.enabled, times, target: draft.target },
                });
                renderReminders();
                toast('Jadwal pengingat disimpan.', 'ok');
              }),
          },
          'Simpan jadwal',
        ),
        h(
          'button',
          {
            class: 'btn',
            type: 'button',
            disabled: !hasTargets,
            onclick: (e) =>
              guarded(e.currentTarget, async () => {
                const result = await api('/api/reminders/test', { method: 'POST' });
                const { sent, reason, ...state } = result;
                reminder = { ...reminder, last: state.last };
                $('#last-reminder').textContent = lastReminderText();
                toast(sent ? 'Pengingat tes terkirim.' : `Tidak terkirim: ${reason}`, sent ? 'ok' : 'bad');
              }),
          },
          'Kirim tes pengingat',
        ),
      ),
      h(
        'p',
        { class: 'hint' },
        'Tes memakai jadwal dan nomor yang sudah disimpan, dan hanya terkirim jika ada tugas pending.',
      ),
    );
  });
}

async function loadReminders() {
  try {
    reminder = await api('/api/reminders');
    renderReminders();
  } catch (err) {
    $('#reminder-body').setAttribute('aria-busy', 'false');
    $('#reminder-body').replaceChildren(
      h(
        'div',
        { class: 'state-box' },
        h('h3', {}, 'Jadwal gagal dimuat'),
        h('p', { class: 'muted' }, err.message),
        h('button', { class: 'btn', type: 'button', style: 'margin-top: 1rem', onclick: loadReminders }, 'Coba lagi'),
      ),
    );
  }
}

/* Riwayat */

let archiveLoaded = false;

function archiveItem(session) {
  return h(
    'details',
    { class: 'archive' },
    h(
      'summary',
      {},
      h('span', { class: 'font-semibold' }, `Sesi #${session.id}`),
      h(
        'span',
        { class: 'muted small block' },
        `${fmtDate(session.created_at)} sampai ${fmtDate(session.archived_at)}. ${session.done} dari ${session.tasks.length} tugas selesai${
          session.deleted ? `, ${session.deleted} dihapus` : ''
        }.`,
      ),
    ),
    h(
      'ol',
      { class: 'tasks' },
      session.tasks.map((task) =>
        h(
          'li',
          { class: 'task', 'data-status': task.status },
          h('span', { class: 'task-n', 'aria-hidden': 'true' }, String(task.n)),
          h(
            'div',
            { class: 'task-main' },
            h(
              'span',
              { class: 'task-text' },
              h('span', { class: 'sr-only' }, `Tugas ${task.n}, ${task.status === 'done' ? 'selesai' : 'belum selesai'}: `),
              task.text,
            ),
          ),
          h(
            'div',
            { class: 'task-side' },
            h('span', { class: `tag ${task.status === 'done' ? 'tag-done' : 'tag-pending'}` }, task.status === 'done' ? 'Selesai' : 'Belum'),
          ),
        ),
      ),
    ),
  );
}

async function loadArchive() {
  const body = $('#archive-body');
  try {
    const { sessions } = await api('/api/sessions/archived');
    body.setAttribute('aria-busy', 'false');
    archiveLoaded = true;
    if (sessions.length === 0) {
      body.replaceChildren(
        h(
          'div',
          { class: 'state-box' },
          h('h3', {}, 'Belum ada sesi yang diarsipkan'),
          h('p', { class: 'muted' }, 'Sesi masuk ke sini setelah Anda menekan Reset sesi atau mengirim perintah reset ke bot.'),
        ),
      );
      return;
    }
    body.replaceChildren(...sessions.map(archiveItem));
  } catch (err) {
    body.setAttribute('aria-busy', 'false');
    body.replaceChildren(
      h(
        'div',
        { class: 'state-box' },
        h('h3', {}, 'Riwayat gagal dimuat'),
        h('p', { class: 'muted' }, err.message),
        h('button', { class: 'btn', type: 'button', style: 'margin-top: 1rem', onclick: loadArchive }, 'Coba lagi'),
      ),
    );
  }
}

/* Tab */

const TABS = ['tugas', 'pengingat', 'riwayat'];

function showTab(name, { focus = false } = {}) {
  if (!TABS.includes(name)) name = 'tugas';
  for (const t of TABS) {
    const selected = t === name;
    const tab = $(`#tab-${t}`);
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(`#panel-${t}`).hidden = !selected;
    if (selected && focus) tab.focus();
  }
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (name === 'pengingat') loadReminders();
  if (name === 'riwayat') loadArchive();
}

for (const t of TABS) {
  $(`#tab-${t}`).addEventListener('click', () => showTab(t));
  $(`#tab-${t}`).addEventListener('keydown', (e) => {
    const i = TABS.indexOf(t);
    const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (move) {
      e.preventDefault();
      showTab(TABS[(i + move + TABS.length) % TABS.length], { focus: true });
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      showTab(e.key === 'Home' ? TABS[0] : TABS.at(-1), { focus: true });
    }
  });
}

$('#logout-dashboard').addEventListener('click', async (e) => {
  await guarded(e.currentTarget, async () => {
    await api('/api/auth/logout', { method: 'POST' });
    location.href = '/login';
  });
});

/* Mulai */

showTab(location.hash.slice(1));
refreshStatus();
refreshTasks();

setInterval(() => {
  if (document.hidden) return;
  refreshStatus();
  refreshTasks();
  if (!$('#panel-pengingat').hidden && reminder) {
    const el = $('#next-reminder');
    if (el) el.textContent = nextReminderText();
  }
}, 3000);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refreshStatus();
    refreshTasks();
  }
});
