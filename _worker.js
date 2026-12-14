/**
 * Ngobrol — aplikasi chat pribadi (Cloudflare Pages, Advanced Mode)
 *
 * CATATAN: nama file "_worker.js" memang bagian resmi dari Cloudflare Pages
 * (https://developers.cloudflare.com/pages/functions/advanced-mode/).
 * Ini BUKAN membuat Worker terpisah — tetap satu project Pages yang di-upload
 * lewat dashboard (Direct Upload). Semua request /api/* ditangani di sini,
 * sisanya (index.html, sw.js, manifest.json, icons) dilayani otomatis
 * melalui env.ASSETS.
 *
 * Database: Turso (libSQL) via HTTP API v2 (/v2/pipeline).
 * Environment variables yang harus diisi di dashboard Pages:
 *   - TURSO_DATABASE_URL  (mis. libsql://ngobrol-xxx.turso.io)
 *   - TURSO_AUTH_TOKEN    (token database Turso)
 * Tabel dibuat otomatis saat pertama kali diakses — tidak perlu migrasi manual.
 */

/* ================= Konfigurasi ================= */
const MAX_IMAGE = 5 * 1024 * 1024;    // maks. ukuran gambar 5 MB
const MAX_VIDEO = 12 * 1024 * 1024;   // maks. ukuran video 12 MB
const MSG_MAX_LEN = 4000;             // maks. panjang pesan
const PAGE_LIMIT = 60;                // pesan per halaman awal
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // sesi 30 hari
const PBKDF2_ITERATIONS = 100000;
const NAME_MAX = 40;
const BIO_MAX = 160;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    avatar_id INTEGER,
    bio TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_a INTEGER NOT NULL,
    user_b INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(user_a, user_b)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id INTEGER NOT NULL,
    sender_id INTEGER NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    media_id INTEGER,
    media_type TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER,
    type TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS read_state (
    conv_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    last_read_msg_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conv_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner_id)`,
];

/* ================= Error ================= */
class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ================= Helper Turso ================= */

function tursoEndpoint(env) {
  let u = String(env.TURSO_DATABASE_URL || '').trim();
  if (!u) throw new ApiError(503,
    'Environment variable TURSO_DATABASE_URL belum diatur. Buka project Pages → Settings → Environment variables, isi TURSO_DATABASE_URL dan TURSO_AUTH_TOKEN, lalu buat deployment baru.');
  if (!String(env.TURSO_AUTH_TOKEN || '').trim()) throw new ApiError(503,
    'Environment variable TURSO_AUTH_TOKEN belum diatur. Buka project Pages → Settings → Environment variables, lalu buat deployment baru.');
  if (u.startsWith('libsql://')) u = 'https://' + u.slice('libsql://'.length);
  if (!/^https?:\/\//i.test(u)) throw new ApiError(503,
    'TURSO_DATABASE_URL tidak valid. Gunakan URL libsql://... atau https://... dari dashboard Turso.');
  return u.replace(/\/+$/, '');
}

// Enkode argumen ke format Hrana v2 (Turso HTTP API).
function encArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number') {
    return Number.isInteger(v)
      ? { type: 'integer', value: String(v) }
      : { type: 'float', value: v };
  }
  if (typeof v === 'string') return { type: 'text', value: v };
  if (v instanceof Uint8Array) return { type: 'blob', base64: bytesToB64(v) };
  throw new ApiError(500, 'Tipe argumen SQL tidak didukung: ' + typeof v);
}

// Dekode nilai hasil query (integer kembali sebagai string, blob sebagai {base64}).
function decodeVal(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object') return v;
  const t = v.type;
  if (t === 'null') return null;
  if (t === 'integer') {
    const n = Number(v.value);
    return Number.isSafeInteger(n) ? n : v.value;
  }
  if (t === 'float') return typeof v.value === 'number' ? v.value : Number(v.value);
  if (t === 'text') return v.value;
  if (t === 'blob') return b64ToBytes(v.base64 || '');
  if ('base64' in v) return b64ToBytes(v.base64 || '');
  if ('value' in v) return v.value;
  return null;
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

function bytesToB64(u8) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(bin);
}

let schemaOk = false; // memo per-isolate; CREATE IF NOT EXISTS aman diulang

async function ensureSchema(env) {
  if (schemaOk) return;
  await pipeline(env, SCHEMA.map(sql => ({ sql, args: [] })));
  schemaOk = true;
}

async function pipeline(env, stmts) {
  const body = {
    requests: stmts.map(s => ({
      type: 'execute',
      stmt: { sql: s.sql, args: (s.args || []).map(encArg) },
    })).concat([{ type: 'close' }]),
  };
  const res = await fetch(tursoEndpoint(env) + '/v2/pipeline', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + String(env.TURSO_AUTH_TOKEN).trim(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new ApiError(502, 'Turso merespons HTTP ' + res.status + ': ' + t.slice(0, 200));
  }
  const j = await res.json();
  const out = [];
  for (const r of (j.results || [])) {
    if (r.type === 'error') throw new ApiError(500, 'Turso: ' + (r.error && r.error.message || 'unknown error'));
    if (r.type !== 'ok') throw new ApiError(500, 'Turso: hasil tidak dikenal');
    const resp = r.response;
    if (!resp) throw new ApiError(500, 'Turso: respons kosong');
    if (resp.type === 'close') { out.push(null); continue; }
    if (resp.type === 'error') throw new ApiError(500, 'Turso: ' + (resp.error && resp.error.message || 'unknown error'));
    const res0 = resp.result;
    if (!res0 || res0.type === 'error') {
      throw new ApiError(500, 'Turso: ' + (res0 && res0.error && res0.error.message || 'hasil execute tidak valid'));
    }
    const rr = res0.results || res0; // kompatibel beberapa bentuk respons
    out.push({
      cols: (rr.cols || []).map(c => (typeof c === 'string' ? c : (c && c.name) || '')),
      rows: rr.rows || [],
      affected: rr.affected_row_count || 0,
      rowid: (rr.last_insert_rowid !== undefined && rr.last_insert_rowid !== null)
        ? Number(rr.last_insert_rowid) : null,
    });
  }
  return out;
}

// Jalankan satu statement SELECT, kembalikan baris sebagai array of object.
async function query(env, sql, args = []) {
  const [r] = await pipeline(env, [{ sql, args }]);
  return rowsToObjects(r);
}

// Jalankan beberapa statement sekaligus (1 HTTP call), kembalikan array of object-rows.
async function queries(env, stmts) {
  const rs = await pipeline(env, stmts);
  return rs.map(r => rowsToObjects(r));
}

function rowsToObjects(r) {
  if (!r || !r.cols) return [];
  return r.rows.map(row => {
    const o = {};
    r.cols.forEach((c, i) => { o[c] = decodeVal(row[i]); });
    return o;
  });
}

async function exec(env, sql, args = []) {
  const [r] = await pipeline(env, [{ sql, args }]);
  return r;
}

/* ================= Kriptografi ================= */

function randB64(nBytes) {
  const u8 = new Uint8Array(nBytes);
  crypto.getRandomValues(u8);
  return bytesToB64(u8);
}

function randToken() {
  const u8 = new Uint8Array(24);
  crypto.getRandomValues(u8);
  return bytesToB64(u8).replace(/[^a-zA-Z0-9]/g, '').slice(0, 40).padEnd(40, 'x');
}

async function hashPassword(password, saltB64) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64ToBytes(saltB64), iterations: PBKDF2_ITERATIONS },
    keyMaterial, 256);
  return bytesToB64(new Uint8Array(bits));
}

/* ================= HTTP helpers ================= */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function readJson(request) {
  return request.json().catch(() => {
    throw new ApiError(400, 'Body JSON tidak valid');
  });
}

function isSecureReq(request) {
  const proto = request.headers.get('x-forwarded-proto');
  if (proto) return proto.split(',')[0].trim() === 'https';
  try { return new URL(request.url).protocol === 'https:'; } catch (e) { return false; }
}

function withCookie(resp, request, token, clear = false) {
  const secure = isSecureReq(request) ? '; Secure' : '';
  const c = clear
    ? `sid=; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=0`
    : `sid=${token}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`;
  resp.headers.append('Set-Cookie', c);
  return resp;
}

/* ================= Sesi ================= */

async function getSessionUser(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)sid=([A-Za-z0-9]+)/);
  if (!m) return null;
  const rows = await query(env,
    `SELECT u.id, u.username, u.display_name, u.role, u.avatar_id, u.bio, u.created_at, s.expires_at, s.token
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, [m[1]]);
  if (!rows.length) return null;
  const row = rows[0];
  if ((row.expires_at || 0) < Date.now()) {
    await exec(env, 'DELETE FROM sessions WHERE token = ?', [m[1]]);
    return null;
  }
  return row;
}

async function createSession(env, userId) {
  const token = randToken();
  const now = Date.now();
  await exec(env,
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)',
    [token, userId, now, now + SESSION_TTL_MS]);
  return token;
}

function publicUser(u, self = false) {
  const o = {
    id: u.id, username: u.username, display_name: u.display_name,
    role: u.role || 'user', avatar_id: u.avatar_id || null,
    bio: u.bio || '', created_at: u.created_at,
  };
  if (self) o.email = null;
  return o;
}

function validUsername(s) { return /^[a-z0-9._]{3,24}$/.test(s); }

/* ================= Router utama ================= */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith('/api/')) {
      if (!env.ASSETS) {
        return new Response('Binding ASSETS tidak tersedia. Pastikan file ini bernama _worker.js di root project Pages.', { status: 500 });
      }
      return env.ASSETS.fetch(request);
    }
    try {
      return await route(request, env, path.slice('/api'.length));
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      if (status === 500) console.error('API error:', e && e.stack || e);
      return json({ error: (e && e.message) || 'Terjadi kesalahan internal' }, status);
    }
  },
};

async function route(request, env, path) {
  const method = request.method;
  const seg = path.split('/').filter(Boolean);

  /* --- Endpoint publik --- */
  if (path === '/bootstrap' && method === 'GET') return handleBootstrap(request, env);
  if (path === '/setup' && method === 'POST') return handleSetup(request, env);
  if (path === '/login' && method === 'POST') return handleLogin(request, env);

  /* --- Dari sini wajib login & skema DB --- */
  await ensureSchema(env);
  const me = await getSessionUser(request, env);
  if (!me) return json({ error: 'Sesi berakhir. Silakan login kembali.' }, 401);

  if (path === '/logout' && method === 'POST') {
    await exec(env, 'DELETE FROM sessions WHERE token = ?', [me.token]);
    return withCookie(json({ ok: true }), request, '', true);
  }
  if (path === '/conversations' && method === 'GET') return handleConversations(env, me);
  if (path === '/conversations' && method === 'POST') return handleOpenConversation(request, env, me);
  if (seg[0] === 'messages' && seg.length === 2 && method === 'GET') return handleGetMessages(request, env, me, intId(seg[1]));
  if (path === '/messages' && method === 'POST') return handleSendMessage(request, env, me);
  if (path === '/read' && method === 'POST') return handleRead(request, env, me);
  if (seg[0] === 'media' && seg.length === 2 && method === 'GET') return handleMedia(request, env, intId(seg[1]));
  if (path === '/me' && method === 'POST') return handleUpdateMe(request, env, me);
  if (path === '/me/avatar' && method === 'POST') return handleAvatar(request, env, me);
  if (path === '/me/password' && method === 'POST') return handleChangePassword(request, env, me);
  /* --- Admin --- */
  if (path === '/admin/users' && method === 'GET') return handleAdminList(env, me);
  if (path === '/admin/users' && method === 'POST') return handleAdminCreate(request, env, me);
  if (seg[0] === 'admin' && seg[1] === 'users' && seg[3] === 'password' && method === 'POST') {
    return handleAdminResetPassword(request, env, me, intId(seg[2]));
  }
  if (seg[0] === 'admin' && seg[1] === 'users' && seg.length === 3 && method === 'DELETE') {
    return handleAdminDelete(env, me, intId(seg[2]));
  }
  return json({ error: 'Endpoint tidak ditemukan' }, 404);
}

function intId(s) {
  const n = parseInt(s, 10);
  if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, 'ID tidak valid');
  return n;
}

/* ================= Endpoint publik ================= */

async function handleBootstrap(request, env) {
  // Perlu env var — cek tanpa menyentuh Turso.
  if (!String(env.TURSO_DATABASE_URL || '').trim() || !String(env.TURSO_AUTH_TOKEN || '').trim()) {
    return json({
      db_ok: false,
      message: 'Environment variables belum diatur. Isi TURSO_DATABASE_URL dan TURSO_AUTH_TOKEN di Settings → Environment variables project Pages ini, lalu buat deployment baru.',
    });
  }
  await ensureSchema(env);
  const cnt = await query(env, 'SELECT COUNT(*) AS n FROM users');
  const count = cnt.length ? cnt[0].n : 0;
  const me = await getSessionUser(request, env);
  return json({
    db_ok: true,
    need_setup: count === 0,
    me: me ? publicUser(me, true) : null,
    limits: { image: MAX_IMAGE, video: MAX_VIDEO, message: MSG_MAX_LEN },
  });
}

async function handleSetup(request, env) {
  const b = await readJson(request);
  const cnt = await query(env, 'SELECT COUNT(*) AS n FROM users');
  if ((cnt[0] ? cnt[0].n : 0) > 0) {
    return json({ error: 'Akun admin sudah dibuat sebelumnya. Silakan login.' }, 403);
  }
  const username = String(b.username || '').toLowerCase().trim();
  const displayName = String(b.display_name || '').trim();
  const password = String(b.password || '');
  validateAccount(username, displayName, password);
  const salt = randB64(16);
  const hash = await hashPassword(password, salt);
  const r = await exec(env,
    `INSERT INTO users (username, display_name, password_hash, salt, role, avatar_id, bio, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    [username, displayName, hash, salt, 'admin', null, '', Date.now()]);
  const me = await getUserRow(env, r.rowid);
  const token = await createSession(env, r.rowid);
  return withCookie(json({ me: publicUser(me, true) }), request, token);
}

function validateAccount(username, displayName, password) {
  if (!validUsername(username)) {
    throw new ApiError(400, 'Username 3-24 karakter, hanya huruf kecil, angka, titik, atau underscore.');
  }
  if (!displayName || displayName.length > NAME_MAX) {
    throw new ApiError(400, 'Nama tampilan wajib diisi (maks. ' + NAME_MAX + ' karakter).');
  }
  if (password.length < 6) throw new ApiError(400, 'Password minimal 6 karakter.');
  if (password.length > 128) throw new ApiError(400, 'Password terlalu panjang.');
}

async function getUserRow(env, id) {
  const rows = await query(env, 'SELECT * FROM users WHERE id = ?', [id]);
  if (!rows.length) throw new ApiError(500, 'Gagal memuat pengguna');
  return rows[0];
}

async function handleLogin(request, env) {
  const b = await readJson(request);
  const username = String(b.username || '').toLowerCase().trim();
  const password = String(b.password || '');
  if (!username || !password) return json({ error: 'Username dan password wajib diisi.' }, 400);
  const rows = await query(env, 'SELECT * FROM users WHERE username = ?', [username]);
  if (!rows.length) return json({ error: 'Username atau password salah.' }, 401);
  const u = rows[0];
  const hash = await hashPassword(password, u.salt);
  if (hash !== u.password_hash) return json({ error: 'Username atau password salah.' }, 401);
  await exec(env, 'DELETE FROM sessions WHERE expires_at < ?', [Date.now()]);
  const token = await createSession(env, u.id);
  return withCookie(json({ me: publicUser(u, true) }), request, token);
}

/* ================= Conversations & messages ================= */

const CONV_SELECT = `
  SELECT c.id AS conv_id,
    CASE WHEN c.user_a = ? THEN c.user_b ELSE c.user_a END AS other_id,
    (SELECT m.body FROM messages m WHERE m.conv_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_body,
    (SELECT m.media_type FROM messages m WHERE m.conv_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_media,
    (SELECT m.created_at FROM messages m WHERE m.conv_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_at,
    (SELECT COUNT(*) FROM messages m
       WHERE m.conv_id = c.id AND m.sender_id <> ?
         AND m.id > COALESCE((SELECT r.last_read_msg_id FROM read_state r
                               WHERE r.conv_id = c.id AND r.user_id = ?), 0)) AS unread
  FROM conversations c
  WHERE c.user_a = ? OR c.user_b = ?
  ORDER BY last_at DESC, c.id DESC`;

async function handleConversations(env, me) {
  const uid = me.id;
  const [convRows, userRows] = await queries(env, [
    { sql: CONV_SELECT, args: [uid, uid, uid, uid, uid] },
    { sql: 'SELECT id, username, display_name, role, avatar_id, bio FROM users WHERE id <> ? ORDER BY display_name COLLATE NOCASE ASC', args: [uid] },
  ]);
  const umap = new Map(userRows.map(u => [u.id, u]));
  const convs = convRows.map(c => {
    const u = umap.get(c.other_id);
    return {
      conv_id: c.conv_id,
      other_id: c.other_id,
      unread: c.unread || 0,
      last_body: c.last_body || '',
      last_media: c.last_media || null,
      last_at: c.last_at || null,
      other: u ? publicUser(u) : { id: c.other_id, username: null, display_name: 'Akun dihapus', role: 'user', avatar_id: null, bio: '' },
    };
  });
  return json({ users: userRows.map(u => publicUser(u)), convs });
}

async function getOrCreateConversation(env, me, otherId) {
  const a = Math.min(me.id, otherId);
  const b = Math.max(me.id, otherId);
  const rows = await query(env, 'SELECT id FROM conversations WHERE user_a = ? AND user_b = ?', [a, b]);
  if (rows.length) return rows[0].id;
  try {
    const r = await exec(env, 'INSERT INTO conversations (user_a, user_b, created_at) VALUES (?,?,?)', [a, b, Date.now()]);
    return r.rowid;
  } catch (e) {
    // Balapan dengan request lain: UNIQUE violation → ambil yang sudah ada.
    const rows2 = await query(env, 'SELECT id FROM conversations WHERE user_a = ? AND user_b = ?', [a, b]);
    if (rows2.length) return rows2[0].id;
    throw e;
  }
}

async function handleOpenConversation(request, env, me) {
  const b = await readJson(request);
  const otherId = intId(b.with_user_id);
  if (otherId === me.id) throw new ApiError(400, 'Tidak bisa membuat chat dengan diri sendiri.');
  const ex = await query(env, 'SELECT id FROM users WHERE id = ?', [otherId]);
  if (!ex.length) throw new ApiError(404, 'Pengguna tidak ditemukan.');
  const convId = await getOrCreateConversation(env, me, otherId);
  return json({ conv_id: convId });
}

const MSG_SELECT = `
  SELECT m.id, m.conv_id, m.sender_id, m.body, m.media_id, m.media_type, m.created_at,
         u.display_name AS sender_name, u.username AS sender_username, u.avatar_id AS sender_avatar
  FROM messages m LEFT JOIN users u ON u.id = m.sender_id`;

async function assertParticipant(env, me, convId) {
  const rows = await query(env,
    'SELECT id FROM conversations WHERE id = ? AND (user_a = ? OR user_b = ?)', [convId, me.id, me.id]);
  if (!rows.length) throw new ApiError(404, 'Percakapan tidak ditemukan.');
}

async function handleGetMessages(request, env, me, convId) {
  await assertParticipant(env, me, convId);
  const url = new URL(request.url);
  const after = parseInt(url.searchParams.get('after') || '0', 10) || 0;
  const limit = Math.min(parseInt(url.searchParams.get('limit') || String(PAGE_LIMIT), 10) || PAGE_LIMIT, 200);
  let rows;
  if (after > 0) {
    rows = await query(env,
      `${MSG_SELECT} WHERE m.conv_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`,
      [convId, after, limit]);
  } else {
    rows = await query(env,
      `SELECT * FROM ( ${MSG_SELECT} WHERE m.conv_id = ? ORDER BY m.id DESC LIMIT ? ) sub ORDER BY id ASC`,
      [convId, limit]);
  }
  return json({ messages: rows });
}

async function handleSendMessage(request, env, me) {
  const fd = await request.formData().catch(() => { throw new ApiError(400, 'Data form tidak valid'); });
  const toId = intId(String(fd.get('to') || ''));
  const body = String(fd.get('body') || '').slice(0, MSG_MAX_LEN);
  const file = fd.get('file');
  if (toId === me.id) throw new ApiError(400, 'Tidak bisa mengirim pesan ke diri sendiri.');
  const ex = await query(env, 'SELECT id FROM users WHERE id = ?', [toId]);
  if (!ex.length) throw new ApiError(404, 'Pengguna tidak ditemukan.');
  if (!file || !file.size) {
    if (!body.trim()) throw new ApiError(400, 'Pesan tidak boleh kosong.');
  }

  // Buat/ambil percakapan dulu, lalu insert media (jika ada) dan pesan.
  const convId = await getOrCreateConversation(env, me, toId);

  let mediaId = null, mediaType = null;
  if (file && file.size) {
    const mime = String(file.type || 'application/octet-stream').toLowerCase();
    const isImage = mime.startsWith('image/');
    const isVideo = mime.startsWith('video/');
    if (!isImage && !isVideo) throw new ApiError(400, 'Hanya file gambar atau video yang didukung.');
    const max = isImage ? MAX_IMAGE : MAX_VIDEO;
    if (file.size > max) {
      throw new ApiError(413, (isImage ? 'Gambar' : 'Video') + ' terlalu besar (maks. ' + Math.round(max / 1024 / 1024) + ' MB).');
    }
    mediaType = isImage ? 'image' : 'video';
    const bytes = new Uint8Array(await file.arrayBuffer());
    const rMedia = await exec(env,
      'INSERT INTO media (owner_id, type, mime, size, data, created_at) VALUES (?,?,?,?,?,?)',
      [me.id, mediaType, mime, file.size, bytes, Date.now()]);
    mediaId = rMedia.rowid;
  }
  const rMsg = await exec(env,
    'INSERT INTO messages (conv_id, sender_id, body, media_id, media_type, created_at) VALUES (?,?,?,?,?,?)',
    [convId, me.id, body, mediaId, mediaType, Date.now()]);
  return json({
    id: rMsg.rowid, conv_id: convId, sender_id: me.id, body,
    media_id: mediaId, media_type: mediaType, created_at: Date.now(),
    sender_name: me.display_name, sender_username: me.username, sender_avatar: me.avatar_id || null,
  });
}

async function handleRead(request, env, me) {
  const b = await readJson(request);
  const convId = intId(b.conv_id);
  await assertParticipant(env, me, convId);
  await exec(env,
    `INSERT INTO read_state (conv_id, user_id, last_read_msg_id)
     VALUES (?, ?, (SELECT COALESCE(MAX(id), 0) FROM messages WHERE conv_id = ?))
     ON CONFLICT(conv_id, user_id) DO UPDATE SET last_read_msg_id = excluded.last_read_msg_id`,
    [convId, me.id, convId]);
  return json({ ok: true });
}

/* ================= Media ================= */

async function handleMedia(request, env, id) {
  const rows = await query(env, 'SELECT mime, size, data FROM media WHERE id = ?', [id]);
  if (!rows.length) return json({ error: 'Media tidak ditemukan' }, 404);
  const row = rows[0];
  const bytes = row.data instanceof Uint8Array ? row.data : new Uint8Array(0);
  const total = bytes.length;
  const headers = {
    'Content-Type': row.mime || 'application/octet-stream',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
  };
  const range = request.headers.get('Range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] === '' ? null : parseInt(m[1], 10);
      let end = m[2] === '' ? null : parseInt(m[2], 10);
      if (start === null && end !== null) { start = total - end; end = total - 1; } // suffix "bytes=-N"
      if (end === null || end >= total) end = total - 1;
      if (start === null || start < 0 || start >= total || start > end) {
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
      }
      return new Response(bytes.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(end - start + 1) },
      });
    }
  }
  return new Response(bytes, { status: 200, headers: { ...headers, 'Content-Length': String(total) } });
}

/* ================= Profil ================= */

async function handleUpdateMe(request, env, me) {
  const b = await readJson(request);
  const displayName = String(b.display_name !== undefined ? b.display_name : me.display_name).trim();
  const bio = String(b.bio !== undefined ? b.bio : me.bio || '').trim().slice(0, BIO_MAX);
  if (!displayName || displayName.length > NAME_MAX) {
    throw new ApiError(400, 'Nama tampilan wajib diisi (maks. ' + NAME_MAX + ' karakter).');
  }
  await exec(env, 'UPDATE users SET display_name = ?, bio = ? WHERE id = ?', [displayName, bio, me.id]);
  const row = await getUserRow(env, me.id);
  return json({ me: publicUser(row, true) });
}

async function handleAvatar(request, env, me) {
  const fd = await request.formData().catch(() => { throw new ApiError(400, 'Data form tidak valid'); });
  const file = fd.get('file');
  if (!file || !file.size) throw new ApiError(400, 'File avatar tidak ada.');
  const mime = String(file.type || '').toLowerCase();
  if (!mime.startsWith('image/')) throw new ApiError(400, 'Avatar harus berupa gambar.');
  if (file.size > MAX_IMAGE) throw new ApiError(413, 'Avatar terlalu besar (maks. 5 MB).');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const rMedia = await exec(env,
    'INSERT INTO media (owner_id, type, mime, size, data, created_at) VALUES (?,?,?,?,?,?)',
    [me.id, 'avatar', mime, file.size, bytes, Date.now()]);
  const avatarId = rMedia.rowid;
  await exec(env, 'UPDATE users SET avatar_id = ? WHERE id = ?', [avatarId, me.id]);
  return json({ avatar_id: avatarId });
}

async function handleChangePassword(request, env, me) {
  const b = await readJson(request);
  const current = String(b.current_password || '');
  const next = String(b.new_password || '');
  if (next.length < 6) throw new ApiError(400, 'Password baru minimal 6 karakter.');
  const rows = await query(env, 'SELECT password_hash, salt FROM users WHERE id = ?', [me.id]);
  const hash = await hashPassword(current, rows[0].salt);
  if (hash !== rows[0].password_hash) throw new ApiError(401, 'Password lama salah.');
  const salt = randB64(16);
  const newHash = await hashPassword(next, salt);
  await exec(env, 'UPDATE users SET password_hash = ?, salt = ? WHERE id = ?', [newHash, salt, me.id]);
  return json({ ok: true });
}

/* ================= Admin ================= */

function assertAdmin(me) {
  if (me.role !== 'admin') throw new ApiError(403, 'Hanya admin yang bisa melakukan aksi ini.');
}

async function handleAdminList(env, me) {
  assertAdmin(me);
  const rows = await query(env,
    'SELECT id, username, display_name, role, avatar_id, bio, created_at FROM users ORDER BY created_at ASC, id ASC');
  return json({ users: rows.map(u => publicUser(u)) });
}

async function handleAdminCreate(request, env, me) {
  assertAdmin(me);
  const b = await readJson(request);
  const username = String(b.username || '').toLowerCase().trim();
  const displayName = String(b.display_name || '').trim();
  const password = String(b.password || '');
  validateAccount(username, displayName, password);
  const ex = await query(env, 'SELECT id FROM users WHERE username = ?', [username]);
  if (ex.length) throw new ApiError(409, 'Username sudah dipakai.');
  const salt = randB64(16);
  const hash = await hashPassword(password, salt);
  const r = await exec(env,
    `INSERT INTO users (username, display_name, password_hash, salt, role, avatar_id, bio, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    [username, displayName, hash, salt, 'user', null, '', Date.now()]);
  const row = await getUserRow(env, r.rowid);
  return json({ user: publicUser(row) });
}

async function handleAdminResetPassword(request, env, me, userId) {
  assertAdmin(me);
  const b = await readJson(request);
  const password = String(b.password || '');
  if (password.length < 6) throw new ApiError(400, 'Password minimal 6 karakter.');
  const ex = await query(env, 'SELECT id FROM users WHERE id = ?', [userId]);
  if (!ex.length) throw new ApiError(404, 'Pengguna tidak ditemukan.');
  const salt = randB64(16);
  const hash = await hashPassword(password, salt);
  await pipeline(env, [
    { sql: 'UPDATE users SET password_hash = ?, salt = ? WHERE id = ?', args: [hash, salt, userId] },
    { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [userId] },
  ]);
  return json({ ok: true });
}

async function handleAdminDelete(env, me, userId) {
  assertAdmin(me);
  if (userId === me.id) throw new ApiError(400, 'Tidak bisa menghapus akun sendiri.');
  const ex = await query(env, 'SELECT id FROM users WHERE id = ?', [userId]);
  if (!ex.length) throw new ApiError(404, 'Pengguna tidak ditemukan.');
  await pipeline(env, [
    { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [userId] },
    { sql: 'DELETE FROM read_state WHERE user_id = ?', args: [userId] },
    { sql: 'DELETE FROM users WHERE id = ?', args: [userId] },
  ]);
  return json({ ok: true });
}
