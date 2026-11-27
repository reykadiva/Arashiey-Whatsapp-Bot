const form = document.getElementById('login-form');
const input = document.getElementById('password');
const button = document.getElementById('login-btn');
const errorEl = document.getElementById('login-error');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorEl.textContent = '';
  if (!input.value) {
    errorEl.textContent = 'Isi password dulu.';
    input.focus();
    return;
  }
  button.disabled = true;
  button.textContent = 'Memeriksa password...';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: input.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Login gagal (${res.status})`);
    location.href = '/';
  } catch (err) {
    errorEl.textContent = err.message;
    input.select();
    button.disabled = false;
    button.textContent = 'Masuk ke dashboard';
  }
});
