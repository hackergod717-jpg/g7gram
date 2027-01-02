'use strict';
/* G7gram server v9 — original app, NOT Telegram. No Telegram servers/tokens.
   v2: groups, channels, login-first client, Python-friendly Bot API.
   v3: file sending (users + bots), 10MB limit.
   v4: file bytes live inside the saved state (Postgres JSONB), so uploaded
   files survive redeploys/restarts instead of dying with the temp disk.
   v5: emoji reactions on messages; edit/delete your own messages.
   v6: pinned message per chat (banner, real-time, clears on delete).
   v7: Telegram-style UI, voice messages, WebRTC voice calls.
   v8: reply with quote, forward, Saved Messages, in-chat search.
   v9: call fix (ICE queue client-side), ringing ack, offline-peer notice.
   v11: G7 Labs service orders saved in state/Postgres, awaiting payment.
   v12: forgot-password reset codes (hashed, 15 min, attempt limit). The code
   is emailed only when SMTP_* env vars are configured; otherwise the API
   says so plainly instead of pretending to send. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
let WebSocketServer;
try { ({ WebSocketServer } = require('ws')); } catch (e) {
  console.error('Missing dependency "ws". Run: npm install');
  process.exit(1);
}
const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ROOT = path.join(__dirname, '..');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB decoded
const UPLOAD_BODY_LIMIT = 15 * 1024 * 1024; // base64 inflates ~4/3
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

let db = { seq: { user: 100000000, chat: 500000000, bot: 700000000, msg: 1, order: 1 }, users: [], chats: [], messages: [], bots: [], sessions: [], files: [], orders: [], passwordResets: [] };
if (fs.existsSync(DB_FILE)) { try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { console.error('db parse error', e); } }
if (!Array.isArray(db.files)) db.files = []; // v3 backward compat
if (!Array.isArray(db.orders)) db.orders = [];
if (!Array.isArray(db.passwordResets)) db.passwordResets = [];
if (!db.seq.order) db.seq.order = 1;
let saveTimer = null, pgPool = null, pgSaving = Promise.resolve();
// Storage: DATABASE_URL (Postgres, e.g. Neon/Supabase/Render) = persistent.
// Without it: local JSON file — TESTING ONLY. On Render free the filesystem
// is ephemeral, so local data is lost on spin-down/redeploy/restart.
async function initStorage() {
  if (!process.env.DATABASE_URL) { console.log('Storage: local JSON file (testing only, ephemeral on Render free)'); return; }
  const { Pool } = require('pg');
  pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false } });
  await pgPool.query('CREATE TABLE IF NOT EXISTS g7gram_state (id INT PRIMARY KEY, data JSONB NOT NULL)');
  const r = await pgPool.query('SELECT data FROM g7gram_state WHERE id=1');
  if (r.rows[0]) { db = Object.assign(db, r.rows[0].data); if (!Array.isArray(db.files)) db.files = []; if (!Array.isArray(db.orders)) db.orders = []; if (!Array.isArray(db.passwordResets)) db.passwordResets = []; if (!db.seq.order) db.seq.order = 1; console.log('Storage: Postgres (loaded existing state)'); }
  else { await pgPool.query('INSERT INTO g7gram_state(id,data) VALUES(1,$1)', [JSON.stringify(db)]); console.log('Storage: Postgres (new state)'); }
}
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => {
  if (pgPool) { const snapshot = JSON.stringify(db);
    pgSaving = pgSaving.then(() => pgPool.query('INSERT INTO g7gram_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data', [snapshot])).catch(e => console.error('pg save error', e.message));
  } else { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db, null, 2)); fs.renameSync(tmp, DB_FILE); }
}, 50); }
const now = () => new Date().toISOString();
const rand = (n = 32) => crypto.randomBytes(n).toString('hex');
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function hashPassword(pw) { const salt = rand(16); const h = crypto.scryptSync(pw, salt, 64).toString('hex'); return salt + ':' + h; }
function checkPassword(pw, stored) { try { const [salt, h] = stored.split(':'); const c = crypto.scryptSync(pw, salt, 64).toString('hex'); return crypto.timingSafeEqual(Buffer.from(c), Buffer.from(h)); } catch { return false; } }
const pubUser = (u, self=false) => u && ({ id: u.id, chatId: u.chatId, username: u.username, displayName: u.displayName, ...(self?{email:u.email||'', emailVerified:!!u.emailVerified}:{}), phone: u.phone || '', pro: !!u.pro, isBot: !!u.isBot, createdAt: u.createdAt }); // email only shown to owner
const pubBot = b => ({ id: b.id, chatId: b.chatId, name: b.name, username: b.username, ownerId: b.ownerId, createdAt: b.createdAt });
const SERVICE_CATALOG = {
  'story-video': { name: 'فيديو قصصي كرتوني قصير', price: 8000 },
  'g7gram-bot': { name: 'بوت G7gram جاهز', price: 12000 },
  'small-app': { name: 'تطبيق أو موقع صغير', price: 40000 },
  'ad-video': { name: 'فيديو إعلاني قصير', price: 8000 },
  'whatsapp-telegram-bot': { name: 'بوت واتساب أو تيليجرام', price: 12000 },
  'logo-images': { name: 'شعار وصور لمشروعك', price: 5000 },
  'tiktok-management': { name: 'إدارة حساب تيك توك', price: 25000, period: 'شهرياً' },
  'shop-website': { name: 'موقع بسيط لمحلك', price: 25000 }
};
const orderRate = new Map(); // ip -> timestamps (spam guard only)
const ORDER_STATUSES = ['بانتظار الدفع', 'تم تأكيد الدفع', 'قيد التنفيذ', 'تم التسليم', 'ملغي'];
function isOrderAdmin(user) {
  if (!user) return false;
  const emails = String(process.env.G7_ADMIN_EMAILS || 'hackergod717@gmail.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const usernames = String(process.env.G7_ADMIN_USERNAMES || '').split(',').map(s => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);
  return emails.includes(String(user.email || '').toLowerCase()) || usernames.includes(String(user.username || '').toLowerCase());
}
function send(res, code, obj) { const body = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS' }); res.end(body); }
function readBody(req, limit = 1e6) { return new Promise((resolve) => { const chunks = []; let size = 0, tooLarge = false;
  req.on('data', c => { size += c.length; if (size > limit) { tooLarge = true; chunks.length = 0; } else if (!tooLarge) chunks.push(c); });
  req.on('end', () => { if (tooLarge) return resolve({ __tooLarge: true });
    const d = Buffer.concat(chunks).toString('utf8'); try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  req.on('error', () => resolve({})); }); }
function authUser(req, url) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || (url && url.searchParams.get('token')) || '';
  if (!t) return null;
  const s = db.sessions.find(x => x.tokenHash === hash(t));
  return s ? db.users.find(u => u.id === s.userId) : null;
}
function makeSession(user) { const token = 'g7sess_' + rand(32); db.sessions.push({ tokenHash: hash(token), userId: user.id, createdAt: now() }); save(); return token; }

// ---- password reset by emailed code (v12) ----
// Works only when SMTP is configured via env: SMTP_HOST, SMTP_PORT (587
// default, 465 = implicit TLS), SMTP_USER, SMTP_PASS, SMTP_FROM.
// Without them the forgot endpoint answers honestly that email sending
// still needs setup; the code is never shown in the UI or logged.
const smtpConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_FROM);
// Temporary one-time admin password-set (hash only; expires, single use).
const ONE_TIME_SET_HASH = '9a44e47d67edf61f2dccb211df22076664b50dbc3382f357ee3a731fc6402fd5';
const ONE_TIME_SET_EXPIRES = 1798925690676;
let oneTimeSetAttempts = 0;
const resetRate = new Map(); // ip|email -> timestamps
function sendResetEmail(to, code) {
  return new Promise((resolve, reject) => {
    const host = process.env.SMTP_HOST, port = Number(process.env.SMTP_PORT || 587);
    const user = process.env.SMTP_USER || '', pass = process.env.SMTP_PASS || '';
    const from = process.env.SMTP_FROM;
    const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
    let sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buf = '', step = 0, upgraded = secure;
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('smtp timeout')); }, 15000);
    const fail = (e) => { clearTimeout(timer); try { sock.destroy(); } catch {} reject(e); };
    const body = ['From: G7gram <' + from + '>', 'To: ' + to,
      'Subject: =?UTF-8?B?' + Buffer.from('رمز استرجاع كلمة سر G7gram').toString('base64') + '?=',
      'Content-Type: text/plain; charset=utf-8', '',
      'رمز استرجاع كلمة سر حسابك في G7gram هو: ' + code,
      'الرمز صالح 15 دقيقة. إذا لم تطلب الاسترجاع، تجاهل هذه الرسالة.'].join('\r\n');
    const steps = [
      () => 'EHLO g7gram\r\n',
      (line) => { if (!upgraded && /STARTTLS/i.test(line)) return 'STARTTLS\r\n'; step++; return steps[step](line); },
      () => { // after STARTTLS reply (or skipped): upgrade then EHLO again
        if (!upgraded) { upgraded = true; const plain = sock; sock = tls.connect({ socket: plain, servername: host }); bind(); }
        return 'EHLO g7gram\r\n'; },
      () => { if (user) return 'AUTH LOGIN\r\n'; step = 7; return steps[6](); },
      () => Buffer.from(user).toString('base64') + '\r\n',
      () => Buffer.from(pass).toString('base64') + '\r\n',
      () => 'MAIL FROM:<' + from + '>\r\n',
      () => 'RCPT TO:<' + to + '>\r\n',
      () => 'DATA\r\n',
      () => body.replace(/\n\./g, '\n..') + '\r\n.\r\n',
      () => 'QUIT\r\n'
    ];
    function bind() {
      sock.setEncoding('utf8');
      sock.on('error', fail);
      sock.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (/^\d{3}-/.test(line)) continue; // multiline reply continues
          const code3 = Number(line.slice(0, 3));
          if (code3 >= 400) return fail(new Error('smtp ' + code3));
          if (step >= steps.length) { clearTimeout(timer); try { sock.end(); } catch {} return resolve(true); }
          const cmd = steps[step++](line);
          if (cmd) sock.write(cmd);
          if (step >= steps.length) { clearTimeout(timer); try { sock.end(); } catch {} return resolve(true); }
        }
      });
    }
    bind();
  });
}
const clients = new Map(); // userId -> Set(ws)
function pushTo(userId, event) { const set = clients.get(userId); if (!set) return 0; const s = JSON.stringify(event); let n = 0; set.forEach(ws => { if (ws.readyState === 1) { ws.send(s); n++; } }); return n; }
function getOrCreateChat(aId, bId, type = 'private') {
  let chat = db.chats.find(c => c.type === type && c.members.length === 2 && c.members.includes(aId) && c.members.includes(bId));
  if (!chat) { chat = { id: ++db.seq.chat, type, members: [aId, bId], createdAt: now(), lastMessageAt: now() }; db.chats.push(chat); save(); }
  return chat;
}
function getOrCreateSaved(userId) {
  let chat = db.chats.find(c => c.type === 'saved' && c.members.length === 1 && c.members[0] === userId);
  if (!chat) { chat = { id: ++db.seq.chat, type: 'saved', members: [userId], createdAt: now(), lastMessageAt: now() }; db.chats.push(chat); save(); }
  return chat;
}
const personById = id => db.users.find(u => u.id === id) || db.bots.find(b => b.id === id);
const personName = id => { const p = personById(id); return p ? (p.displayName || p.name) : 'مستخدم'; };
// Group/channel public Chat ID (negative, Telegram-style numbering but our own system)
const groupChatId = chat => chat.chatId || (-(1000000000 + chat.id));
function msgView(m) { const p = personById(m.fromId); return { ...m, reactions: Array.isArray(m.reactions) ? m.reactions : [], fromName: personName(m.fromId), fromUsername: p ? p.username : '', isBot: !!(p && p.isBot) }; }
function sanitizeFileName(name) {
  const base = String(name || 'file').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim().slice(0, 180);
  return base && base !== '.' && base !== '..' ? base : 'file';
}
function storeFile(ownerId, name, mime, dataBase64) {
  if (typeof dataBase64 !== 'string' || !dataBase64) return { code: 400, error: 'dataBase64 required' };
  const b64 = dataBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { code: 400, error: 'invalid base64' };
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return { code: 400, error: 'empty file' };
  if (buf.length > MAX_FILE_BYTES) return { code: 413, error: 'file too large (max 10MB)' };
  const id = 'f' + rand(16);
  // v4: keep the bytes in the saved state itself (base64). With DATABASE_URL
  // that state is Postgres, so files persist across redeploys; the disk copy
  // is only a cache and is no longer required for downloads.
  try { fs.writeFileSync(path.join(UPLOAD_DIR, id), buf); } catch (e) { /* cache only */ }
  const file = { id, name: sanitizeFileName(name), size: buf.length,
    mime: String(mime || 'application/octet-stream').slice(0, 120), ownerId, createdAt: now(),
    dataBase64: buf.toString('base64') };
  db.files.push(file); save();
  return { file };
}
const fileMeta = f => ({ id: f.id, fileId: f.id, name: f.name, size: f.size, mime: f.mime, url: '/api/files/' + f.id });
const attachmentOf = f => ({ fileId: f.id, name: f.name, size: f.size, mime: f.mime });
function addMessage(chat, fromId, text, attachment = null, opts = {}) {
  const msg = { id: ++db.seq.msg, chatId: chat.id, fromId, text: String(text || '').slice(0, 4000),
    ...(attachment ? { attachment } : {}),
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    ...(opts.forwardedFrom ? { forwardedFrom: opts.forwardedFrom } : {}),
    reactions: [], createdAt: now(), readBy: [fromId] };
  db.messages.push(msg); chat.lastMessageAt = msg.createdAt; save();
  const view = msgView(msg);
  chat.members.forEach(mid => { if (mid !== fromId) pushTo(mid, { type: 'message', chatId: chat.id, message: view }); });
  return view;
}
function memberView(id) { const p = personById(id); return p ? { id: p.id, chatId: p.chatId, username: p.username, displayName: p.displayName || p.name, isBot: !!p.isBot, pro: !!p.pro } : { id, chatId: id, username: '', displayName: 'مستخدم', isBot: false, pro: false }; }
function chatView(chat, meId) {
  const isGroupLike = chat.type === 'group' || chat.type === 'channel';
  const isSaved = chat.type === 'saved';
  const otherId = (isGroupLike || isSaved) ? null : chat.members.find(m => m !== meId);
  const other = otherId ? personById(otherId) : null;
  const msgs = db.messages.filter(m => m.chatId === chat.id);
  const last = msgs[msgs.length - 1] || null;
  return { id: chat.id, chatId: isGroupLike ? groupChatId(chat) : (other ? other.chatId : chat.id),
    type: chat.type, members: chat.members, memberList: chat.members.map(memberView), memberCount: chat.members.length,
    ownerId: chat.ownerId || null, admins: chat.admins || [], isOwner: chat.ownerId === meId,
    isAdmin: chat.ownerId === meId || (chat.admins || []).includes(meId), isMember: chat.members.includes(meId),
    description: chat.description || '',
    title: isSaved ? 'الرسائل المحفوظة' : isGroupLike ? (chat.title || 'مجموعة') : (other ? (other.displayName || other.name) : 'محادثة'),
    username: isGroupLike ? (chat.username || '') : (other ? other.username : ''),
    otherId, otherChatId: other ? other.chatId : (isGroupLike ? groupChatId(chat) : null),
    isBot: !!(other && other.isBot), canPost: chat.type !== 'channel' || chat.ownerId === meId || (chat.admins || []).includes(meId),
    pinnedMessage: (() => { const pm = chat.pinnedMessageId ? db.messages.find(m => m.id === chat.pinnedMessageId && m.chatId === chat.id) : null; return pm ? msgView(pm) : null; })(),
    lastMessage: last ? msgView(last) : null,
    unread: msgs.filter(m => m.fromId !== meId && !m.readBy.includes(meId)).length, lastMessageAt: chat.lastMessageAt };
}
function newBotToken(bot) { const secret = rand(24); bot.tokenHash = hash(secret); return `G7GRAM-BOT-${bot.id}-${secret}`; }
function botFromToken(token) {
  const m = /^G7GRAM-BOT-(\d+)-([a-f0-9]+)$/.exec(token || ''); if (!m) return null;
  const bot = db.bots.find(b => b.id === Number(m[1]));
  return (bot && bot.tokenHash === hash(m[2])) ? bot : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 200, { ok: true });
  try {
    if (p === '/health') return send(res, 200, { ok: true, app: 'G7gram', version: 13, orders: (db.orders || []).length, passwordResetEmail: smtpConfigured(), filesPersistent: true, users: db.users.length, files: db.files.length,
      groups: db.chats.filter(c => c.type === 'group').length, channels: db.chats.filter(c => c.type === 'channel').length, time: now() });

    // ---- Bot API (our own system): /bot<token>/getMe | sendMessage | getUpdates
    const botMatch = /^\/bot([^/]+)\/(getMe|sendMessage|sendDocument|sendPhoto|getUpdates)$/.exec(p);
    if (botMatch) {
      const bot = botFromToken(decodeURIComponent(botMatch[1]));
      if (!bot) return send(res, 401, { ok: false, error: 'invalid bot token' });
      if (botMatch[2] === 'getMe') return send(res, 200, { ok: true, result: { ...pubBot(bot), is_bot: true, first_name: bot.name } });
      const botMsg = (m, chat) => { const from = personById(m.fromId); return {
        message_id: m.id, date: Math.floor(Date.parse(m.createdAt) / 1000), text: m.text,
        ...(m.attachment ? { document: { file_id: m.attachment.fileId, file_name: m.attachment.name,
          mime_type: m.attachment.mime, file_size: m.attachment.size },
          ...(/^audio\//.test(m.attachment.mime || '') ? { voice: { file_id: m.attachment.fileId,
            mime_type: m.attachment.mime, file_size: m.attachment.size } } : {}) } : {}),
        from: { id: m.fromId, is_bot: !!(from && from.isBot), first_name: personName(m.fromId), username: from ? from.username : '' },
        chat: { id: (chat.type === 'group' || chat.type === 'channel') ? groupChatId(chat)
                      : (chat.members.find(id => id !== bot.id) ?? m.fromId),
                type: chat.type, title: chat.title || personName(m.fromId), username: chat.username || (from ? from.username : '') } }; };
      if (botMatch[2] === 'getUpdates') {
        const offset = Number(url.searchParams.get('offset') || 0);
        const botChats = db.chats.filter(c => c.members.includes(bot.id));
        const byId = Object.fromEntries(botChats.map(c => [c.id, c]));
        const updates = db.messages
          .filter(m => byId[m.chatId] && m.fromId !== bot.id && m.id >= offset)
          .slice(-100)
          .map(m => ({ update_id: m.id, message: botMsg(m, byId[m.chatId]) }));
        return send(res, 200, { ok: true, result: updates });
      }
      // sendMessage/sendDocument/sendPhoto: chat_id = user Chat ID, or
      // group/channel Chat ID (negative). Files: {file_name, mime, dataBase64, caption}
      const isFile = botMatch[2] === 'sendDocument' || botMatch[2] === 'sendPhoto';
      const body = req.method === 'POST' ? await readBody(req, isFile ? UPLOAD_BODY_LIMIT : 1e6) : {};
      if (body.__tooLarge) return send(res, 413, { ok: false, error: 'file too large (max 10MB)' });
      const targetChatId = Number(body.chat_id ?? url.searchParams.get('chat_id'));
      const text = isFile ? (body.caption ?? '') : (body.text ?? url.searchParams.get('text'));
      if (!isFile && !text) return send(res, 400, { ok: false, error: 'text required' });
      let chat = null;
      if (targetChatId < 0) {
        chat = db.chats.find(c => (c.type === 'group' || c.type === 'channel') && groupChatId(c) === targetChatId);
        if (!chat) return send(res, 404, { ok: false, error: 'group/channel chat_id not found' });
        if (!chat.members.includes(bot.id)) return send(res, 403, { ok: false, error: 'bot is not a member of this group/channel — add it first from the app' });
        if (chat.type === 'channel' && chat.ownerId !== bot.ownerId && !(chat.admins || []).includes(bot.id))
          return send(res, 403, { ok: false, error: 'only the channel owner/admins can post' });
      } else {
        const user = db.users.find(u => u.chatId === targetChatId || u.id === targetChatId);
        if (!user) return send(res, 404, { ok: false, error: 'chat_id not found (use the user Chat ID shown in the app, e.g. from /id)' });
        chat = getOrCreateChat(bot.id, user.id, 'bot');
      }
      let attachment = null;
      if (isFile) {
        const stored = storeFile(bot.id, body.file_name || body.name || (botMatch[2] === 'sendPhoto' ? 'photo.jpg' : 'file'),
          body.mime || (botMatch[2] === 'sendPhoto' ? 'image/jpeg' : 'application/octet-stream'), body.dataBase64);
        if (stored.error) return send(res, stored.code, { ok: false, error: stored.error });
        attachment = attachmentOf(stored.file);
      }
      const msg = addMessage(chat, bot.id, text, attachment);
      return send(res, 200, { ok: true, result: botMsg(msg, chat) });
    }

    if (p === '/api/orders' && req.method === 'POST') {
      const b = await readBody(req, 20000);
      if (b.__tooLarge) return send(res, 413, { ok: false, error: 'الطلب كبير جداً' });
      if (String(b.website || '').trim()) return send(res, 400, { ok: false, error: 'تعذر إرسال الطلب' }); // honeypot
      const customerName = String(b.customerName || '').trim().replace(/\s+/g, ' ');
      const contact = String(b.contact || '').trim().replace(/\s+/g, ' ');
      const serviceId = String(b.serviceId || '').trim();
      const details = String(b.details || '').trim();
      const service = SERVICE_CATALOG[serviceId];
      if (customerName.length < 2 || customerName.length > 80) return send(res, 400, { ok: false, error: 'اكتب اسمك (من حرفين إلى 80 حرفاً)' });
      if (contact.length < 3 || contact.length > 120) return send(res, 400, { ok: false, error: 'اكتب وسيلة تواصل صحيحة (رقم أو حساب)' });
      if (!service) return send(res, 400, { ok: false, error: 'اختر خدمة من القائمة' });
      if (details.length < 5 || details.length > 2000) return send(res, 400, { ok: false, error: 'اكتب تفاصيل الطلب (من 5 إلى 2000 حرف)' });
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
      const cutoff = Date.now() - 60 * 60 * 1000;
      const recent = (orderRate.get(ip) || []).filter(t => t > cutoff);
      if (recent.length >= 5) return send(res, 429, { ok: false, error: 'وصلت طلبات كثيرة منك، انتظر قليلاً ثم حاول مرة أخرى' });
      recent.push(Date.now()); orderRate.set(ip, recent);
      if (!Array.isArray(db.orders)) db.orders = [];
      if (!db.seq.order) db.seq.order = 1;
      const order = { id: 'G7-' + String(db.seq.order++).padStart(6, '0'), customerName, contact,
        serviceId, serviceName: service.name, startingPrice: service.price, pricePeriod: service.period || '',
        priceNegotiable: true, details, status: 'بانتظار الدفع', createdAt: now() };
      db.orders.push(order); save();
      return send(res, 201, { ok: true, orderId: order.id, status: order.status,
        message: 'وصل طلبك. نرد عليك بوصف المنتج والسعر القابل للتفاوض، والتسليم الكامل بعد تأكيد الدفع.' });
    }

    if (p === '/api/orders' && req.method === 'GET') {
    const me = authUser(req, url);
      if (!me) return send(res, 401, { ok: false, error: 'سجّل دخولك إلى G7gram أولاً' });
      if (!isOrderAdmin(me)) return send(res, 403, { ok: false, error: 'هذه الصفحة خاصة بمدير G7 Labs' });
      const orders = [...(db.orders || [])].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return send(res, 200, { ok: true, orders, statuses: ORDER_STATUSES });
    }
    const orderStatusMatch = /^\/api\/orders\/(G7-\d{6})\/status$/.exec(p);
    if (orderStatusMatch && req.method === 'PATCH') {
      const me = authUser(req, url);
      if (!me) return send(res, 401, { ok: false, error: 'سجّل دخولك إلى G7gram أولاً' });
      if (!isOrderAdmin(me)) return send(res, 403, { ok: false, error: 'هذه الصفحة خاصة بمدير G7 Labs' });
      const b = await readBody(req, 5000);
      const status = String(b.status || '').trim();
      if (!ORDER_STATUSES.includes(status)) return send(res, 400, { ok: false, error: 'حالة طلب غير صحيحة' });
      const order = (db.orders || []).find(o => o.id === orderStatusMatch[1]);
      if (!order) return send(res, 404, { ok: false, error: 'الطلب غير موجود' });
      order.status = status;
      order.updatedAt = now();
      save();
      return send(res, 200, { ok: true, order });
    }

    if (p === '/api/register' && req.method === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim().replace(/^@/, '').toLowerCase();
      const email = String(b.email || '').trim().toLowerCase();
      // TODO(email-verification): send a verification code via an email provider
      // (e.g. Resend/SMTP) and set emailVerified=true after confirmation.
      // v1 registers without sending real email.
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { ok: false, error: 'valid email required' });
      if (!/^[a-z0-9_]{3,32}$/.test(username)) return send(res, 400, { ok: false, error: 'username: 3-32 chars a-z 0-9 _' });
      if (!b.password || String(b.password).length < 6) return send(res, 400, { ok: false, error: 'password at least 6 chars' });
      if (db.users.some(u => u.email === email)) return send(res, 409, { ok: false, error: 'email already registered' });
      if (db.users.some(u => u.username === username) || db.bots.some(x => x.username === username)) return send(res, 409, { ok: false, error: 'username taken' });
      const id = ++db.seq.user;
      const user = { id, chatId: id, username, displayName: String(b.displayName || username).slice(0, 64), email, emailVerified: false, phone: String(b.phone || ''), passwordHash: hashPassword(String(b.password)), pro: false, createdAt: now() };
      db.users.push(user); const token = makeSession(user); save();
      return send(res, 201, { ok: true, token, user: pubUser(user, true) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || b.username || '').trim().toLowerCase().replace(/^@/, '');
      const user = db.users.find(u => u.email === email || u.username === email);
      if (!user || !checkPassword(String(b.password || ''), user.passwordHash)) return send(res, 401, { ok: false, error: 'invalid email or password' });
      return send(res, 200, { ok: true, token: makeSession(user), user: pubUser(user, true) });
    }
    if (p === '/api/password/forgot' && req.method === 'POST') {
      const b = await readBody(req, 5000);
      const email = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { ok: false, error: 'valid email required' });
      if (!smtpConfigured()) return send(res, 503, { ok: false, error: 'email_not_configured',
        message: 'إرسال رمز الاسترجاع بالإيميل يحتاج تهيئة خدمة بريد على السيرفر (SMTP) بعد. الرمز لا يظهر هنا حمايةً لحسابك.' });
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
      const key = ip + '|' + email, cutoff = Date.now() - 60 * 60 * 1000;
      const recent = (resetRate.get(key) || []).filter(t => t > cutoff);
      if (recent.length >= 3) return send(res, 429, { ok: false, error: 'too many reset requests, try later' });
      recent.push(Date.now()); resetRate.set(key, recent);
      const user = db.users.find(u => u.email === email);
      if (user) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        if (!Array.isArray(db.passwordResets)) db.passwordResets = [];
        db.passwordResets = db.passwordResets.filter(r => r.userId !== user.id && r.expiresAt > Date.now());
        db.passwordResets.push({ userId: user.id, codeHash: hashPassword(code), expiresAt: Date.now() + 15 * 60 * 1000, attempts: 0, createdAt: now() });
        save();
        try { await sendResetEmail(email, code); }
        catch (e) { console.error('reset email failed:', e.message); } // never log the code
      }
      // Same answer whether or not the email is registered.
      return send(res, 200, { ok: true, message: 'إذا كان هذا الإيميل مسجلاً، وصلك رمز استرجاع من 6 أرقام صالح 15 دقيقة.' });
    }
    if (p === '/api/password/reset' && req.method === 'POST') {
      const b = await readBody(req, 5000);
      const email = String(b.email || '').trim().toLowerCase();
      const code = String(b.code || '').trim();
      if (!b.newPassword || String(b.newPassword).length < 6) return send(res, 400, { ok: false, error: 'password at least 6 chars' });
      const user = db.users.find(u => u.email === email);
      const rec = user && (db.passwordResets || []).find(r => r.userId === user.id);
      if (!user || !rec || rec.expiresAt <= Date.now() || rec.attempts >= 5)
        return send(res, 400, { ok: false, error: 'invalid or expired reset code' });
      if (!checkPassword(code, rec.codeHash)) {
        rec.attempts++; save();
        return send(res, 400, { ok: false, error: 'invalid or expired reset code' });
      }
      user.passwordHash = hashPassword(String(b.newPassword));
      db.passwordResets = db.passwordResets.filter(r => r.userId !== user.id);
      db.sessions = db.sessions.filter(s => s.userId !== user.id); // old sessions revoked
      save();
      return send(res, 200, { ok: true, message: 'تم تغيير كلمة السر. سجّل دخولك بالكلمة الجديدة.' });
    }

    if (p === '/api/password/set-once' && req.method === 'POST') {
      const b = await readBody(req, 5000);
      const email = String(b.email || '').trim().toLowerCase();
      const tokenHash = hash(String(b.token || ''));
      const tokenOk = crypto.timingSafeEqual(Buffer.from(tokenHash), Buffer.from(ONE_TIME_SET_HASH));
      if (Date.now() > ONE_TIME_SET_EXPIRES || db.oneTimePasswordSetUsed || oneTimeSetAttempts >= 5 || !tokenOk || email !== 'hackergod717@gmail.com') {
        oneTimeSetAttempts++;
        return send(res, 403, { ok: false, error: 'invalid or expired one-time link' });
      }
      if (!b.newPassword || String(b.newPassword).length < 6) return send(res, 400, { ok: false, error: 'password at least 6 chars' });
      const user = db.users.find(u => u.email === email);
      if (!user) return send(res, 404, { ok: false, error: 'account not found' });
      user.passwordHash = hashPassword(String(b.newPassword));
      db.oneTimePasswordSetUsed = true;
      db.passwordResets = (db.passwordResets || []).filter(r => r.userId !== user.id);
      db.sessions = db.sessions.filter(s => s.userId !== user.id);
      save();
      return send(res, 200, { ok: true, message: 'password set' });
    }


    const me = authUser(req, url);
    if (p.startsWith('/api/')) {
      if (!me) return send(res, 401, { ok: false, error: 'login required' });
      if (p === '/api/me' && req.method === 'GET') return send(res, 200, { ok: true, user: pubUser(me, true) });
      if (p === '/api/me/pro' && req.method === 'POST') { const b = await readBody(req); me.pro = !!b.pro; save(); return send(res, 200, { ok: true, user: pubUser(me, true), note: 'UI toggle only, no payment' }); }
      if (p === '/api/upload' && req.method === 'POST') {
        const b = await readBody(req, UPLOAD_BODY_LIMIT);
        if (b.__tooLarge) return send(res, 413, { ok: false, error: 'file too large (max 10MB)' });
        const stored = storeFile(me.id, b.name, b.mime, b.dataBase64);
        if (stored.error) return send(res, stored.code, { ok: false, error: stored.error });
        return send(res, 201, { ok: true, file: fileMeta(stored.file) });
      }
      const fileDl = /^\/api\/files\/([A-Za-z0-9_-]+)$/.exec(p);
      if (fileDl && req.method === 'GET') {
        const f = db.files.find(x => x.id === fileDl[1]);
        if (!f) return send(res, 404, { ok: false, error: 'file not found' });
        // v4: serve from saved state first; fall back to the old disk copy
        // for files uploaded before v4, and backfill them into the state.
        let buf = f.dataBase64 ? Buffer.from(f.dataBase64, 'base64') : null;
        if (!buf) {
          const fp = path.join(UPLOAD_DIR, f.id);
          if (!fs.existsSync(fp)) return send(res, 404, { ok: false, error: 'file not found' });
          buf = fs.readFileSync(fp);
          f.dataBase64 = buf.toString('base64'); save();
        }
        const inline = /^image\//.test(f.mime);
        res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': buf.length,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${f.name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
          'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*' });
        return res.end(buf);
      }
      if (p === '/api/users' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').toLowerCase();
        const users = db.users.filter(u => u.id !== me.id && (!q || u.username.includes(q) || u.displayName.toLowerCase().includes(q))).map(u => pubUser(u)); // not .map(pubUser): index would leak email
        const bots = db.bots.filter(x => !q || x.username.includes(q) || x.name.toLowerCase().includes(q)).map(b => ({ ...pubBot(b), isBot: true, displayName: b.name }));
        return send(res, 200, { ok: true, users, bots });
      }
      if (p === '/api/chats' && req.method === 'GET') {
        const chats = db.chats.filter(c => c.members.includes(me.id)).map(c => chatView(c, me.id)).sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
        return send(res, 200, { ok: true, chats });
      }
      if (p === '/api/saved' && req.method === 'GET') {
        return send(res, 200, { ok: true, chat: chatView(getOrCreateSaved(me.id), me.id) });
      }
      if (p === '/api/chats' && req.method === 'POST') {
        const b = await readBody(req); const otherId = Number(b.userId);
        const other = db.users.find(u => u.id === otherId) || db.bots.find(x => x.id === otherId);
        if (!other || otherId === me.id) return send(res, 404, { ok: false, error: 'user not found' });
        const chat = getOrCreateChat(me.id, otherId, other.isBot || db.bots.includes(other) ? 'bot' : 'private');
        return send(res, 201, { ok: true, chat: chatView(chat, me.id) });
      }
      // ---- Groups & channels (v2) ----
      if ((p === '/api/groups' || p === '/api/channels') && req.method === 'POST') {
        const b = await readBody(req);
        const type = p === '/api/groups' ? 'group' : 'channel';
        const title = String(b.title || '').trim().slice(0, 80);
        if (!title) return send(res, 400, { ok: false, error: 'title required' });
        const username = String(b.username || '').trim().replace(/^@/, '').toLowerCase();
        if (username && !/^[a-z0-9_]{3,32}$/.test(username)) return send(res, 400, { ok: false, error: 'username: 3-32 chars a-z 0-9 _' });
        if (username && (db.users.some(u => u.username === username) || db.bots.some(x => x.username === username) || db.chats.some(c => c.username === username)))
          return send(res, 409, { ok: false, error: 'username taken' });
        const wanted = Array.isArray(b.memberIds) ? b.memberIds.map(Number) : [];
        const members = [...new Set([me.id, ...wanted.filter(id => id !== me.id && personById(id))])];
        const chat = { id: ++db.seq.chat, type, title, username, description: String(b.description || '').slice(0, 300),
          members, ownerId: me.id, admins: [me.id], createdAt: now(), lastMessageAt: now() };
        chat.chatId = groupChatId(chat);
        db.chats.push(chat); save();
        addMessage(chat, me.id, type === 'group' ? `تم إنشاء المجموعة «${title}» 🎉` : `تم إنشاء القناة «${title}» 📣`);
        return send(res, 201, { ok: true, chat: chatView(chat, me.id) });
      }
      if (p === '/api/channels' && req.method === 'GET') {
        const channels = db.chats.filter(c => c.type === 'channel').map(c => chatView(c, me.id))
          .sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
        return send(res, 200, { ok: true, channels });
      }
      const chatOp = /^\/api\/chats\/(\d+)(?:\/(join|leave|members))?$/.exec(p);
      if (chatOp && !p.endsWith('/messages')) {
        const chat = db.chats.find(c => c.id === Number(chatOp[1]));
        if (!chat) return send(res, 404, { ok: false, error: 'chat not found' });
        const op = chatOp[2];
        const isGroupLike = chat.type === 'group' || chat.type === 'channel';
        if (!op && req.method === 'GET') {
          if (!chat.members.includes(me.id) && chat.type !== 'channel') return send(res, 403, { ok: false, error: 'not a member' });
          return send(res, 200, { ok: true, chat: chatView(chat, me.id) });
        }
        if (!op && req.method === 'PATCH') {
          if (!isGroupLike) return send(res, 400, { ok: false, error: 'only groups/channels can be edited' });
          if (chat.ownerId !== me.id && !(chat.admins || []).includes(me.id)) return send(res, 403, { ok: false, error: 'owner/admin only' });
          const b = await readBody(req);
          if (b.title !== undefined) { const t = String(b.title).trim().slice(0, 80); if (!t) return send(res, 400, { ok: false, error: 'title required' }); chat.title = t; }
          if (b.description !== undefined) chat.description = String(b.description).slice(0, 300);
          save();
          chat.members.forEach(mid => pushTo(mid, { type: 'chat_updated', chatId: chat.id }));
          return send(res, 200, { ok: true, chat: chatView(chat, me.id) });
        }
        if (op === 'join' && req.method === 'POST') {
          if (chat.type !== 'channel') return send(res, 400, { ok: false, error: 'only channels can be joined directly; ask a group admin to add you' });
          if (!chat.members.includes(me.id)) { chat.members.push(me.id); save(); }
          return send(res, 200, { ok: true, chat: chatView(chat, me.id) });
        }
        if (op === 'leave' && req.method === 'POST') {
          if (!isGroupLike) return send(res, 400, { ok: false, error: 'only groups/channels can be left' });
          if (chat.ownerId === me.id) return send(res, 400, { ok: false, error: 'owner cannot leave (delete/transfer is a later step)' });
          chat.members = chat.members.filter(m => m !== me.id);
          chat.admins = (chat.admins || []).filter(m => m !== me.id); save();
          return send(res, 200, { ok: true });
        }
        if (op === 'members' && req.method === 'POST') {
          if (!isGroupLike) return send(res, 400, { ok: false, error: 'only groups/channels have members to add' });
          if (chat.ownerId !== me.id && !(chat.admins || []).includes(me.id)) return send(res, 403, { ok: false, error: 'owner/admin only' });
          const b = await readBody(req);
          const ids = (Array.isArray(b.memberIds) ? b.memberIds : [b.userId]).map(Number).filter(id => personById(id));
          if (!ids.length) return send(res, 404, { ok: false, error: 'user not found' });
          ids.forEach(id => { if (!chat.members.includes(id)) chat.members.push(id); });
          save();
          ids.forEach(id => pushTo(id, { type: 'chat_updated', chatId: chat.id }));
          return send(res, 200, { ok: true, chat: chatView(chat, me.id) });
        }
        return send(res, 405, { ok: false, error: 'method not allowed' });
      }
      const chatMsg = /^\/api\/chats\/(\d+)\/messages$/.exec(p);
      if (chatMsg) {
        const chat = db.chats.find(c => c.id === Number(chatMsg[1]));
        if (!chat || (!chat.members.includes(me.id) && chat.type !== 'channel'))
          return send(res, 404, { ok: false, error: 'chat not found' });
        if (req.method === 'GET') {
          db.messages.forEach(m => { if (m.chatId === chat.id && !m.readBy.includes(me.id)) m.readBy.push(me.id); }); save();
          return send(res, 200, { ok: true, chat: chatView(chat, me.id),
            messages: db.messages.filter(m => m.chatId === chat.id).map(msgView) });
        }
        if (req.method === 'POST') {
          if (!chat.members.includes(me.id)) return send(res, 403, { ok: false, error: 'join/subscribe first' });
          if (chat.type === 'channel' && chat.ownerId !== me.id && !(chat.admins || []).includes(me.id))
            return send(res, 403, { ok: false, error: 'only the channel owner/admins can post' });
          const b = await readBody(req);
          let attachment = null;
          if (b.attachment && b.attachment.fileId) {
            const f = db.files.find(x => x.id === String(b.attachment.fileId));
            if (!f) return send(res, 404, { ok: false, error: 'file not found' });
            attachment = attachmentOf(f);
          }
          if (!String(b.text || '').trim() && !attachment) return send(res, 400, { ok: false, error: 'text or attachment required' });
          let replyTo = null;
          if (b.replyToId) {
            const orig = db.messages.find(m => m.id === Number(b.replyToId) && m.chatId === chat.id);
            if (!orig) return send(res, 404, { ok: false, error: 'reply target not found' });
            replyTo = { id: orig.id, fromId: orig.fromId, fromName: personName(orig.fromId),
              text: (orig.text || (orig.attachment ? '📎 ' + orig.attachment.name : '')).slice(0, 200) };
          }
          const msg = addMessage(chat, me.id, b.text || '', attachment, { replyTo });
          // Built-in bot commands in a private bot chat. Other text is left
          // for the owner's own program (e.g. Python via getUpdates) to handle.
          const bot = chat.type === 'bot' ? db.bots.find(x => chat.members.includes(x.id)) : null;
          if (bot) {
            const t = String(b.text || '').trim();
            const reply = t.startsWith('/start') ? `أهلاً! أنا ${bot.name}. اكتب /help لعرض الأوامر.` :
              t.startsWith('/help') ? 'الأوامر: /start /help /id /echo نص' :
              t.startsWith('/id') ? `Chat ID مالك: ${me.chatId}\nBot ID: ${bot.id}\nاسم البوت: @${bot.username}` :
              t.startsWith('/echo ') ? t.slice(6) :
              attachment ? `وصلني الملف «${attachment.name}» 📎` : null;
            if (reply) setTimeout(() => addMessage(chat, bot.id, reply), 400);
          }
          return send(res, 201, { ok: true, message: msg });
        }
      }
      // ---- v8: in-chat search ----
      const searchOp = /^\/api\/chats\/(\d+)\/messages\/search$/.exec(p);
      if (searchOp && req.method === 'GET') {
        const chat = db.chats.find(c => c.id === Number(searchOp[1]));
        if (!chat || (!chat.members.includes(me.id) && chat.type !== 'channel'))
          return send(res, 404, { ok: false, error: 'chat not found' });
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const results = q ? db.messages.filter(m => m.chatId === chat.id &&
          (String(m.text || '').toLowerCase().includes(q) ||
           String(m.attachment && m.attachment.name || '').toLowerCase().includes(q))).map(msgView) : [];
        return send(res, 200, { ok: true, q, results });
      }
      // ---- v5: reactions + edit/delete own messages ----
      const msgOp = /^\/api\/chats\/(\d+)\/messages\/(\d+)(?:\/(react|pin|forward))?$/.exec(p);
      if (msgOp) {
        const chat = db.chats.find(c => c.id === Number(msgOp[1]));
        const msg = db.messages.find(m => m.id === Number(msgOp[2]) && m.chatId === Number(msgOp[1]));
        if (!chat || !msg || (!chat.members.includes(me.id) && chat.type !== 'channel'))
          return send(res, 404, { ok: false, error: 'message not found' });
        const broadcast = (type) => chat.members.forEach(mid => { if (mid !== me.id) pushTo(mid, { type, chatId: chat.id, message: msgView(msg) }); });
        if (msgOp[3] === 'pin' && req.method === 'POST') {
          if (!chat.members.includes(me.id)) return send(res, 403, { ok: false, error: 'join/subscribe first' });
          if (chat.type === 'channel' && chat.ownerId !== me.id && !(chat.admins || []).includes(me.id))
            return send(res, 403, { ok: false, error: 'only channel owner/admins can pin' });
          chat.pinnedMessageId = chat.pinnedMessageId === msg.id ? null : msg.id;
          save();
          const pinned = chat.pinnedMessageId ? msgView(msg) : null;
          chat.members.forEach(mid => { if (mid !== me.id) pushTo(mid, { type: 'pinned', chatId: chat.id, pinnedMessage: pinned }); });
          return send(res, 200, { ok: true, pinnedMessage: pinned });
        }
        if (msgOp[3] === 'forward' && req.method === 'POST') {
          if (!chat.members.includes(me.id) && chat.type !== 'channel') return send(res, 403, { ok: false, error: 'not a member' });
          const b = await readBody(req);
          const target = db.chats.find(c => c.id === Number(b.toChatId));
          if (!target || !target.members.includes(me.id)) return send(res, 404, { ok: false, error: 'target chat not found' });
          if (target.type === 'channel' && target.ownerId !== me.id && !(target.admins || []).includes(me.id))
            return send(res, 403, { ok: false, error: 'only the channel owner/admins can post' });
          const forwardedFrom = msg.forwardedFrom || { fromId: msg.fromId, fromName: personName(msg.fromId) };
          const copy = addMessage(target, me.id, msg.text || '', msg.attachment || null, { forwardedFrom });
          return send(res, 201, { ok: true, message: copy, chat: chatView(target, me.id) });
        }
        if (msgOp[3] === 'react' && req.method === 'POST') {
          if (!chat.members.includes(me.id)) return send(res, 403, { ok: false, error: 'join/subscribe first' });
          const b = await readBody(req);
          const emoji = String(b.emoji || '').trim().slice(0, 16);
          if (!Array.isArray(msg.reactions)) msg.reactions = [];
          const i = msg.reactions.findIndex(r => r.userId === me.id);
          if (!emoji || (i >= 0 && msg.reactions[i].emoji === emoji)) { if (i >= 0) msg.reactions.splice(i, 1); }
          else if (i >= 0) msg.reactions[i].emoji = emoji;
          else msg.reactions.push({ userId: me.id, emoji });
          save(); broadcast('reaction');
          return send(res, 200, { ok: true, message: msgView(msg) });
        }
        if (!msgOp[3] && req.method === 'PATCH') {
          if (msg.fromId !== me.id) return send(res, 403, { ok: false, error: 'you can only edit your own messages' });
          const b = await readBody(req);
          const text = String(b.text || '').trim().slice(0, 4000);
          if (!text && !msg.attachment) return send(res, 400, { ok: false, error: 'text required' });
          msg.text = text; msg.editedAt = now(); save(); broadcast('message_updated');
          return send(res, 200, { ok: true, message: msgView(msg) });
        }
        if (!msgOp[3] && req.method === 'DELETE') {
          if (msg.fromId !== me.id) return send(res, 403, { ok: false, error: 'you can only delete your own messages' });
          db.messages = db.messages.filter(m => m.id !== msg.id); if (chat.pinnedMessageId === msg.id) chat.pinnedMessageId = null; save(); broadcast('message_deleted');
          return send(res, 200, { ok: true, deletedId: msg.id });
        }
        return send(res, 405, { ok: false, error: 'method not allowed' });
      }
      if (p === '/api/bots' && req.method === 'GET') return send(res, 200, { ok: true, bots: db.bots.filter(b => b.ownerId === me.id).map(pubBot) });
      if (p === '/api/bots' && req.method === 'POST') {
        const b = await readBody(req);
        const username = String(b.username || '').trim().replace(/^@/, '').toLowerCase();
        if (!b.name) return send(res, 400, { ok: false, error: 'bot name required' });
        if (!/^[a-z0-9_]{5,32}bot$/.test(username)) return send(res, 400, { ok: false, error: 'bot username must end with bot, 5-32 chars a-z 0-9 _' });
        if (db.users.some(u => u.username === username) || db.bots.some(x => x.username === username)) return send(res, 409, { ok: false, error: 'username taken' });
        const id = ++db.seq.bot;
        const bot = { id, chatId: id, name: String(b.name).slice(0, 64), username, ownerId: me.id, isBot: true, createdAt: now(), tokenHash: '' };
        const token = newBotToken(bot); db.bots.push(bot); save();
        return send(res, 201, { ok: true, bot: pubBot(bot), token, note: 'احفظ التوكن، لن يظهر كاملاً مرة أخرى إلا عند التجديد' });
      }
      const botOp = /^\/api\/bots\/(\d+)\/(revoke)$/.exec(p);
      if (botOp && req.method === 'POST') {
        const bot = db.bots.find(b => b.id === Number(botOp[1]) && b.ownerId === me.id);
        if (!bot) return send(res, 404, { ok: false, error: 'bot not found' });
        const token = newBotToken(bot); save();
        return send(res, 200, { ok: true, bot: pubBot(bot), token });
      }
      const botDel = /^\/api\/bots\/(\d+)$/.exec(p);
      if (botDel && req.method === 'DELETE') {
        const i = db.bots.findIndex(b => b.id === Number(botDel[1]) && b.ownerId === me.id);
        if (i < 0) return send(res, 404, { ok: false, error: 'bot not found' });
        db.bots.splice(i, 1); save(); return send(res, 200, { ok: true });
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }

    // App download (APK stored base64-encoded so it ships as text)
    if (p === '/G7gram.apk' || p === '/download') {
      const fp = path.join(ROOT, 'G7gram.apk.b64');
      if (fs.existsSync(fp)) {
        const buf = Buffer.from(fs.readFileSync(fp, 'utf8'), 'base64');
        res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="G7gram.apk"', 'Content-Length': buf.length, 'Access-Control-Allow-Origin': '*' });
        return res.end(buf);
      }
    }

    // Static client (same-origin deploy)
    const files = { '/': 'index.html', '/index.html': 'index.html', '/logo.svg': 'logo.svg', '/logo.png': 'logo.png', '/services': 'services.html', '/services.html': 'services.html', '/orders-admin': 'orders-admin.html', '/orders-admin.html': 'orders-admin.html', '/set-password-once': 'set-password.html' };
    if (files[p]) {
      const fp = path.join(ROOT, files[p]);
      if (fs.existsSync(fp)) {
        const type = fp.endsWith('.svg') ? 'image/svg+xml' : fp.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8';
        res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }); return res.end(fs.readFileSync(fp));
      }
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) { console.error(e); return send(res, 500, { ok: false, error: 'server error' }); }
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const me = authUser(req, url);
  if (!me) { ws.close(4401, 'login required'); return; }
  if (!clients.has(me.id)) clients.set(me.id, new Set());
  clients.get(me.id).add(ws);
  ws.send(JSON.stringify({ type: 'hello', user: pubUser(me, true) }));
  ws.on('message', (data) => {
    try { const ev = JSON.parse(data);
      if (typeof ev.type === 'string' && ev.type.startsWith('call_') && ev.chatId) {
        const chat = db.chats.find(c => c.id === Number(ev.chatId) && c.type === 'private' && c.members.includes(me.id));
        if (chat) {
          let delivered = 0;
          chat.members.forEach(mid => { if (mid !== me.id) delivered += pushTo(mid, { ...ev, chatId: chat.id, fromId: me.id, fromName: personName(me.id) }); });
          if (ev.type === 'call_offer' && delivered === 0) ws.send(JSON.stringify({ type: 'call_unavailable', chatId: chat.id }));
        } else if (ev.type === 'call_offer') ws.send(JSON.stringify({ type: 'call_unavailable', chatId: Number(ev.chatId) }));
      }
      if (ev.type === 'typing' && ev.chatId) {
        const chat = db.chats.find(c => c.id === Number(ev.chatId) && c.members.includes(me.id));
        if (chat) chat.members.forEach(mid => { if (mid !== me.id) pushTo(mid, { type: 'typing', chatId: chat.id, fromId: me.id }); });
      }
    } catch {}
  });
  ws.on('close', () => { const s = clients.get(me.id); if (s) s.delete(ws); });
});
initStorage().then(() => server.listen(PORT, () => console.log(`G7gram server on http://localhost:${PORT}`))).catch(e => { console.error('storage init failed', e); process.exit(1); });
