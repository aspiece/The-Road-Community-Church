// MERGE meal signups — Cloudflare Worker + public CSV in GitHub repo.
// Public CSV (data/merge-signups.csv) holds ONLY date, first name, meal details.
// Emails + hashed manage tokens live in Workers KV (PRIVATE_CONTACTS), never in repo.
// Secrets (wrangler secret put): GITHUB_TOKEN, MANAGE_SECRET (optional pepper),
//   RESEND_API_KEY (optional, Resend; EMAIL_API_KEY accepted as legacy alias),
//   TURNSTILE_SECRET (optional).
// Vars (wrangler.toml): GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH, CSV_PATH,
//   ALLOWED_ORIGINS, SITE_URL, FROM_EMAIL (optional).

const COLUMNS = ['date_iso', 'first_name', 'meal', 'allergy', 'serves', 'dropoff'];
const FALLBACK_DEFAULTS = { serves: '15', allergy: 'No known allergies at this time' };
const DEFAULTS_KV_KEY = 'signup-defaults';
// Defaults for NEW public signups, editable in admin and stored in KV.
// Existing rows keep their own serves/allergy values.
async function getDefaults(env) {
  try {
    const raw = env.PRIVATE_CONTACTS ? await env.PRIVATE_CONTACTS.get(DEFAULTS_KV_KEY) : null;
    if (raw) {
      const d = JSON.parse(raw);
      const serves = Number(d.serves);
      if (Number.isInteger(serves) && serves >= 1 && serves <= 200 && clean(d.allergy, 160))
        return { serves: String(serves), allergy: clean(d.allergy, 160) };
    }
  } catch {}
  return { ...FALLBACK_DEFAULTS };
}

export function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const s = String(text).replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [header, ...data] = rows.filter(r => r.some(v => v !== ''));
  if (!header) return [];
  return data.map(r => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}

export function toCSV(rows) {
  const esc = v => {
    v = String(v ?? '');
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  const sorted = [...rows].sort((a, b) => a.date_iso.localeCompare(b.date_iso));
  return [COLUMNS.join(','), ...sorted.map(r => COLUMNS.map(c => esc(r[c])).join(','))].join('\n') + '\n';
}

function corsHeaders(env, request) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://theroadcc.com').split(',').map(x => x.trim());
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
  };
}
const json = (env, req, obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(env, req) } });

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function gh(env, path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'merge-meal-signups-worker',
      ...(init.headers || {}),
    },
  });
  return res;
}

async function readCSV(env) {
  const path = env.CSV_PATH || 'data/merge-signups.csv';
  const res = await gh(env, `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}?ref=${env.GITHUB_BRANCH || 'master'}`);
  if (!res.ok) throw new Error(`GitHub read failed (${res.status})`);
  const data = await res.json();
  const text = new TextDecoder().decode(Uint8Array.from(atob(data.content.replace(/\n/g, '')), c => c.charCodeAt(0)));
  return { rows: parseCSV(text), sha: data.sha };
}

async function writeCSV(env, rows, sha, message) {
  const path = env.CSV_PATH || 'data/merge-signups.csv';
  const content = btoa(String.fromCharCode(...new TextEncoder().encode(toCSV(rows))));
  const res = await gh(env, `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({ message, content, sha, branch: env.GITHUB_BRANCH || 'master' }),
  });
  if (res.status === 409 || res.status === 422) return { conflict: true };
  if (!res.ok) throw new Error(`GitHub write failed (${res.status})`);
  return { ok: true };
}

// Read-modify-write with retry so two simultaneous claims cannot both win.
async function mutate(env, message, fn) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { rows, sha } = await readCSV(env);
    const result = fn(rows); // may throw {status,error}; returns new rows array
    if (result && result.error) return result;
    const written = await writeCSV(env, result, sha, message);
    if (written.ok) return { ok: true };
  }
  return { error: 'That Sunday was just updated by someone else. Please try again.', status: 409 };
}

function validSunday(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return false;
  const d = new Date(iso + 'T12:00:00Z');
  if (isNaN(d) || d.toISOString().slice(0, 10) !== iso || d.getUTCDay() !== 0) return false;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  return d >= today;
}
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true; // optional
  if (!token) return false;
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
  });
  const data = await res.json().catch(() => ({}));
  return data.success === true;
}

const emailKey = env => env.RESEND_API_KEY || env.EMAIL_API_KEY;
const emailConfigured = env => Boolean(emailKey(env) && env.FROM_EMAIL);

async function sendEmail(env, to, subject, text) {
  if (!emailConfigured(env) || !to) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${emailKey(env)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.FROM_EMAIL, to: [to], subject, text }),
    });
    if (!res.ok) {
      // Never fail silently: log provider status/reason (no recipient/key)
      // so Cloudflare logs show e.g. unverified-domain rejections.
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      console.error(`Resend send failed: ${res.status} ${detail}`);
    }
    return res.ok;
  } catch (err) {
    console.error(`Resend send error: ${err && err.message}`);
    return false;
  }
}

function manageLink(env, date, token) {
  const base = env.SITE_URL || 'https://theroadcc.com/merge-meal-signups.html';
  return `${base}?manage=${encodeURIComponent(date)}&token=${encodeURIComponent(token)}`;
}

async function getContact(env, date) {
  if (!env.PRIVATE_CONTACTS) return null;
  const raw = await env.PRIVATE_CONTACTS.get(`contact:${date}`);
  return raw ? JSON.parse(raw) : null;
}
async function checkToken(env, date, token) {
  const contact = await getContact(env, date);
  if (!contact || !token) return null;
  const hash = await sha256hex((env.MANAGE_SECRET || '') + token);
  return hash === contact.token_hash ? contact : null;
}

async function handleClaim(env, req, body) {
  const date = clean(body.date, 10);
  const firstName = clean(body.first_name, 40);
  const email = clean(body.email, 120);
  if (body.website) return json(env, req, { ok: true }); // honeypot
  if (!validSunday(date)) return json(env, req, { error: 'Pick an upcoming Sunday.' }, 400);
  if (!firstName || firstName.toLowerCase() === 'no') return json(env, req, { error: 'First name is required.' }, 400);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(env, req, { error: 'That email does not look right.' }, 400);
  if (!(await verifyTurnstile(env, body.turnstile_token, req.headers.get('CF-Connecting-IP'))))
    return json(env, req, { error: 'Please complete the verification and try again.' }, 400);

  const defaults = await getDefaults(env);
  const row = {
    date_iso: date, first_name: firstName,
    meal: clean(body.meal, 120), allergy: defaults.allergy,
    serves: defaults.serves, dropoff: '5:45 PM', // arrival fixed 5:45 PM; meal optional; people/allergy from admin defaults
  };
  const result = await mutate(env, `MERGE meal signup: ${date}`, rows => {
    if (rows.some(r => r.date_iso === date)) return { error: 'That Sunday is already taken.', status: 409 };
    return [...rows, row];
  });
  if (result.error) return json(env, req, { error: result.error }, result.status || 400);

  const token = randomToken();
  let emailed = false;
  if (env.PRIVATE_CONTACTS) {
    await env.PRIVATE_CONTACTS.put(`contact:${date}`, JSON.stringify({
      email, first_name: firstName,
      token_hash: await sha256hex((env.MANAGE_SECRET || '') + token),
      created_at: new Date().toISOString(),
    }));
  }
  if (email) {
    emailed = await sendEmail(env, email, `MERGE meal signup confirmed: ${date}`,
      `Thank you, ${firstName}! You are signed up to provide the MERGE youth meal on ${date}. Meal for ${row.serves} people. Arrival / drop-off is 5:45 PM. Allergies: ${row.allergy}.\n\nNeed to cancel or swap Sundays? Use your private manage link:\n${manageLink(env, date, token)}\n\nThe Road Community Church`);
  }
  return json(env, req, {
    ok: true, date, emailed, email_provided: Boolean(email), signup: row,
    // Shown once on screen; also emailed when email is configured.
    manage_url: manageLink(env, date, token),
    contact_stored: Boolean(env.PRIVATE_CONTACTS),
  });
}

async function handleCancel(env, req, body) {
  const date = clean(body.date, 10);
  if (!(await checkToken(env, date, body.token)))
    return json(env, req, { error: 'This manage link is not valid for that Sunday.' }, 403);
  const result = await mutate(env, `MERGE meal signup cancelled: ${date}`, rows =>
    rows.filter(r => r.date_iso !== date));
  if (result.error) return json(env, req, { error: result.error }, result.status || 400);
  if (env.PRIVATE_CONTACTS) await env.PRIVATE_CONTACTS.delete(`contact:${date}`);
  return json(env, req, { ok: true, date });
}

async function handleSwap(env, req, body) {
  const date = clean(body.date, 10), newDate = clean(body.new_date, 10);
  if (!validSunday(newDate)) return json(env, req, { error: 'Pick an upcoming Sunday to swap to.' }, 400);
  const contact = await checkToken(env, date, body.token);
  if (!contact) return json(env, req, { error: 'This manage link is not valid for that Sunday.' }, 403);
  const result = await mutate(env, `MERGE meal signup swapped: ${date} to ${newDate}`, rows => {
    const mine = rows.find(r => r.date_iso === date);
    if (!mine) return { error: 'That signup was not found.', status: 404 };
    if (rows.some(r => r.date_iso === newDate)) return { error: 'That Sunday is already taken.', status: 409 };
    return rows.map(r => r.date_iso === date ? { ...r, date_iso: newDate } : r);
  });
  if (result.error) return json(env, req, { error: result.error }, result.status || 400);
  if (env.PRIVATE_CONTACTS) {
    await env.PRIVATE_CONTACTS.put(`contact:${newDate}`, JSON.stringify(contact));
    await env.PRIVATE_CONTACTS.delete(`contact:${date}`);
  }
  return json(env, req, { ok: true, date: newDate, manage_url: manageLink(env, newDate, body.token) });
}

// Admin: passcode verified server-side only. Initial passcode is secret
// ADMIN_PASSCODE in Cloudflare; after an in-page update, a salted PBKDF2
// hash in KV (admin-passcode) takes precedence. Never log/store plaintext.
const ADMIN_KV_KEY = 'admin-passcode';
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
async function passcodeHash(passcode, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(passcode), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}
function constantTimeEqual(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}
async function verifyAdminPasscode(env, given) {
  if (!given) return false;
  const stored = env.PRIVATE_CONTACTS ? await env.PRIVATE_CONTACTS.get(ADMIN_KV_KEY) : null;
  if (stored) {
    try {
      const rec = JSON.parse(stored);
      const hash = await passcodeHash(given, unb64(rec.salt), rec.iterations || 100000);
      return constantTimeEqual(hash, unb64(rec.hash));
    } catch { return false; }
  }
  if (!env.ADMIN_PASSCODE) return null;
  const [a, b] = await Promise.all([sha256hex(given), sha256hex(String(env.ADMIN_PASSCODE))]);
  return constantTimeEqual(new TextEncoder().encode(a), new TextEncoder().encode(b));
}
async function adminAuth(env, req, body) {
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  const rlKey = 'admin-rl:' + await sha256hex(ip);
  let fails = 0;
  if (env.PRIVATE_CONTACTS) fails = parseInt(await env.PRIVATE_CONTACTS.get(rlKey) || '0', 10) || 0;
  if (fails >= 10) return { error: 'Too many tries. Wait 15 minutes.', status: 429 };
  const given = String(body.current_passcode || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') || body.passcode || '');
  const valid = await verifyAdminPasscode(env, given);
  if (valid === null) return { error: 'Admin passcode is not set up yet.', status: 503 };
  if (!valid) {
    if (env.PRIVATE_CONTACTS) await env.PRIVATE_CONTACTS.put(rlKey, String(fails + 1), { expirationTtl: 900 });
    return { error: 'Passcode is not valid.', status: 403 };
  }
  if (env.PRIVATE_CONTACTS && fails) await env.PRIVATE_CONTACTS.delete(rlKey);
  return { ok: true };
}
async function handleAdmin(env, req, body, action) {
  const auth = await adminAuth(env, req, body);
  if (auth.error) return json(env, req, { error: auth.error }, auth.status);
  if (action === 'change-passcode') {
    if (!env.PRIVATE_CONTACTS) return json(env, req, { error: 'Passcode storage is not available.' }, 503);
    const next = String(body.new_passcode || ''), confirm = String(body.confirm_passcode || '');
    if (next.length < 8) return json(env, req, { error: 'New passcode must be at least 8 characters.' }, 400);
    if (next !== confirm) return json(env, req, { error: 'New passcodes do not match.' }, 400);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iterations = 100000;
    const hash = await passcodeHash(next, salt, iterations);
    await env.PRIVATE_CONTACTS.put(ADMIN_KV_KEY, JSON.stringify({ salt: b64(salt), hash: b64(hash), iterations, updated_at: new Date().toISOString() }));
    return json(env, req, { ok: true, message: 'Passcode updated.' });
  }
  if (action === 'list') { const { rows } = await readCSV(env); return json(env, req, { ok: true, signups: rows, defaults: await getDefaults(env) }); }
  if (action === 'update-defaults') {
    if (!env.PRIVATE_CONTACTS) return json(env, req, { error: 'Settings storage is not available.' }, 503);
    const servesNum = Number(body.serves);
    if (!Number.isInteger(servesNum) || servesNum < 1 || servesNum > 200) return json(env, req, { error: 'Default number of people must be between 1 and 200.' }, 400);
    const allergy = clean(body.allergy, 160);
    if (!allergy) return json(env, req, { error: 'Default allergy note is required.' }, 400);
    const defaults = { serves: String(servesNum), allergy };
    await env.PRIVATE_CONTACTS.put(DEFAULTS_KV_KEY, JSON.stringify({ ...defaults, updated_at: new Date().toISOString() }));
    return json(env, req, { ok: true, defaults });
  }
  const date = clean(body.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(env, req, { error: 'Pick a date.' }, 400);
  if (action === 'clear') {
    let cleared = null;
    const result = await mutate(env, `MERGE meal signup cleared by admin: ${date}`, rows => {
      cleared = rows.find(r => r.date_iso === date) || null;
      if (!cleared) return { error: 'No signup found for that date.', status: 404 };
      return rows.filter(r => r.date_iso !== date);
    });
    if (result.error) return json(env, req, { error: result.error }, result.status || 400);
    if (env.PRIVATE_CONTACTS) await env.PRIVATE_CONTACTS.delete(`contact:${date}`);
    return json(env, req, { ok: true, date, cleared_name: cleared.first_name });
  }
  const firstName = clean(body.first_name, 40), meal = clean(body.meal, 120);
  // Admin overrides; blank values fall back to the current admin defaults.
  const defaults = await getDefaults(env);
  const servesRaw = body.serves === undefined || body.serves === '' ? Number(defaults.serves) : Number(body.serves);
  if (!Number.isInteger(servesRaw) || servesRaw < 1 || servesRaw > 200) return json(env, req, { error: 'Number of people must be between 1 and 200.' }, 400);
  const serves = String(servesRaw);
  const allergy = clean(body.allergy, 160) || defaults.allergy;
  if (!firstName) return json(env, req, { error: 'First name is required.' }, 400);
  if (action === 'add') {
    if (!validSunday(date)) return json(env, req, { error: 'Pick an upcoming Sunday.' }, 400);
    const row = { date_iso: date, first_name: firstName, meal, allergy, serves, dropoff: '5:45 PM' };
    const result = await mutate(env, `MERGE meal signup added by admin: ${date}`, rows =>
      rows.some(r => r.date_iso === date) ? { error: 'That Sunday is already taken.', status: 409 } : [...rows, row]);
    if (result.error) return json(env, req, { error: result.error }, result.status || 400);
    return json(env, req, { ok: true, signup: row });
  }
  if (action === 'edit') {
    let updated = null;
    const result = await mutate(env, `MERGE meal signup edited by admin: ${date}`, rows => {
      if (!rows.some(r => r.date_iso === date)) return { error: 'No signup found for that date.', status: 404 };
      return rows.map(r => r.date_iso === date ? (updated = { ...r, first_name: firstName, meal, allergy, serves }) : r);
    });
    if (result.error) return json(env, req, { error: result.error }, result.status || 400);
    return json(env, req, { ok: true, signup: updated });
  }
  return json(env, req, { error: 'Not found' }, 404);
}

async function reminders(env) {
  if (!env.PRIVATE_CONTACTS || !emailConfigured(env)) return;
  const { rows } = await readCSV(env);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  for (const daysOut of [3, 1]) {
    const target = new Date(today.getTime() + daysOut * 86400000).toISOString().slice(0, 10);
    const row = rows.find(r => r.date_iso === target && r.first_name.toLowerCase() !== 'no');
    if (!row) continue;
    const contact = await getContact(env, target);
    if (!contact?.email) continue;
    const key = `reminder:${target}:${daysOut}`;
    if (await env.PRIVATE_CONTACTS.get(key)) continue;
    const sent = await sendEmail(env, contact.email,
      `Reminder: MERGE meal this Sunday (${target})`,
      `Hi ${row.first_name}, friendly reminder that you are providing the MERGE youth meal on ${target}. Meal for ${row.serves || '15'} people. Arrival / drop-off is 5:45 PM. Allergies: ${row.allergy || 'No known allergies at this time'}.${row.meal ? `\nYou planned: ${row.meal}` : ''}\n\nThank you!\nThe Road Community Church`);
    if (sent) await env.PRIVATE_CONTACTS.put(key, 'sent', { expirationTtl: 60 * 60 * 24 * 14 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(env, request) });
    try {
      if (request.method === 'GET' && url.pathname === '/api/health')
        return json(env, request, { ok: true, kv: Boolean(env.PRIVATE_CONTACTS), email: emailConfigured(env) });
      if (request.method === 'GET' && url.pathname === '/api/defaults')
        return json(env, request, await getDefaults(env));
      if (request.method === 'GET' && url.pathname === '/api/signups') {
        const { rows } = await readCSV(env);
        return json(env, request, rows);
      }
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (url.pathname === '/api/claim') return handleClaim(env, request, body);
        if (url.pathname === '/api/cancel') return handleCancel(env, request, body);
        if (url.pathname === '/api/swap') return handleSwap(env, request, body);
        if (url.pathname.startsWith('/api/admin/')) return handleAdmin(env, request, body, url.pathname.slice('/api/admin/'.length));
      }
      return json(env, request, { error: 'Not found' }, 404);
    } catch (err) {
      return json(env, request, { error: 'Something went wrong. Please try again.' }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(reminders(env));
  },
};
