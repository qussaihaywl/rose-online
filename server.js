const http = require('http');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const qrcode = require('qrcode');
const Pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DB_FILE = process.env.ROSE_DB_FILE
  ? path.resolve(process.env.ROSE_DB_FILE)
  : path.join(__dirname, 'rose.db');
const WA_AUTH_DIR = process.env.WA_AUTH_DIR
  ? path.resolve(process.env.WA_AUTH_DIR)
  : (process.platform !== 'win32' && fs.existsSync('/var/data')
    ? '/var/data/wa_auth'
    : path.join(__dirname, 'wa_auth'));

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS merchants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  source TEXT DEFAULT 'واتساب',
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  merchant_id TEXT DEFAULT '',
  cost_price REAL DEFAULT 0,
  sell_price REAL DEFAULT 0,
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS reps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  commission REAL DEFAULT 0,
  notes TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  source TEXT DEFAULT 'واتساب',
  source_detail TEXT DEFAULT '',
  merchant_id TEXT DEFAULT '',
  product_id TEXT DEFAULT '',
  rep_id TEXT DEFAULT '',
  customer_name TEXT DEFAULT '',
  customer_phone TEXT DEFAULT '',
  governorate TEXT DEFAULT '',
  customer_address TEXT DEFAULT '',
  item_name TEXT DEFAULT '',
  color TEXT DEFAULT '',
  weight TEXT DEFAULT '',
  size TEXT DEFAULT '',
  qty REAL DEFAULT 1,
  cost_price REAL DEFAULT 0,
  sell_price REAL DEFAULT 0,
  delivery_fee REAL DEFAULT 0,
  company_commission REAL DEFAULT 0,
  rep_commission REAL DEFAULT 0,
  total REAL DEFAULT 0,
  profit REAL DEFAULT 0,
  status TEXT DEFAULT 'جديد',
  notes TEXT DEFAULT '',
  order_date TEXT DEFAULT '',
  delivery_date TEXT DEFAULT '',
  message_id TEXT DEFAULT '',
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE SET NULL,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
  FOREIGN KEY (rep_id) REFERENCES reps(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL, -- whatsapp | facebook
  direction TEXT NOT NULL, -- in | out
  external_id TEXT DEFAULT '',
  sender_name TEXT DEFAULT '',
  sender_phone TEXT DEFAULT '',
  body TEXT DEFAULT '',
  status TEXT DEFAULT '',
  raw_json TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
`);

const messageColumns = db.prepare("PRAGMA table_info(messages)").all();
if (!messageColumns.some(column => column.name === 'rep_id')) {
  db.exec("ALTER TABLE messages ADD COLUMN rep_id TEXT DEFAULT ''");
}

const repColumns = db.prepare("PRAGMA table_info(reps)").all();
if (!repColumns.some(column => column.name === 'active')) {
  db.exec("ALTER TABLE reps ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
}

const orderColumnDefinitions = {
  governorate: "TEXT NOT NULL DEFAULT ''",
  item_name: "TEXT NOT NULL DEFAULT ''",
  color: "TEXT NOT NULL DEFAULT ''",
  weight: "TEXT NOT NULL DEFAULT ''",
  size: "TEXT NOT NULL DEFAULT ''",
  delivery_fee: 'REAL NOT NULL DEFAULT 0',
  company_commission: 'REAL NOT NULL DEFAULT 0',
  rep_commission: 'REAL NOT NULL DEFAULT 0',
  order_date: "TEXT NOT NULL DEFAULT ''",
  delivery_date: "TEXT NOT NULL DEFAULT ''",
  message_id: "TEXT NOT NULL DEFAULT ''"
};
const orderColumns = new Set(db.prepare('PRAGMA table_info(orders)').all().map(column => column.name));
for (const [name, definition] of Object.entries(orderColumnDefinitions)) {
  if (!orderColumns.has(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
}
db.exec(`
UPDATE orders SET order_date=substr(created_at,1,10)
WHERE order_date='' AND created_at<>'';
CREATE INDEX IF NOT EXISTS idx_orders_rep_id ON orders(rep_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_message_id
  ON orders(message_id) WHERE message_id<>'';
CREATE INDEX IF NOT EXISTS idx_messages_rep_id ON messages(rep_id);
CREATE VIEW IF NOT EXISTS order_details AS
  SELECT orders.*, reps.name AS rep_name, reps.phone AS rep_whatsapp,
         messages.sender_phone AS whatsapp_sender_phone, messages.body AS whatsapp_message
  FROM orders
  LEFT JOIN reps ON reps.id=orders.rep_id
  LEFT JOIN messages ON messages.id=orders.message_id;
`);

const defaultSettings = {
  storeName: 'روز أونلاين',
  markup: '2',
  currency: 'دينار',
  // WhatsApp (QR / Baileys) local session
  wa_connection_mode: 'qr',
  wa_keep_alive: '1',
  wa_last_qr_at: '',
  wa_last_connected_at: '',
  wa_last_disconnected_at: '',
  wa_last_seen_at: '',
  wa_last_error: '',
  wa_last_incoming_at: '',
  wa_last_sent_at: '',
  wa_last_status_check_at: '',
  wa_last_status_ok: '0',
  wa_last_status_message: 'غير متصل. امسح رمز QR لبدء الربط.',
  wa_last_status_name: '',
  wa_last_status_phone: '',
  wa_last_status_quality: '',
  // legacy meta fields (kept for compatibility)
  wa_phone_number_id: '',
  wa_access_token: '',
  wa_verify_token: 'rose_whatsapp_verify',
  wa_business_account_id: '',
  wa_api_version: 'v20.0',
  wa_last_webhook_at: '',
  // facebook
  fb_page_id: '',
  fb_page_access_token: '',
  fb_verify_token: 'rose_facebook_verify'
};
const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k,v] of Object.entries(defaultSettings)) insSetting.run(k, String(v));

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = { ...defaultSettings };
  for (const r of rows) s[r.key] = r.value;
  // numeric convenience
  s.markupNum = Number(s.markup) || 0;
  return s;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value ?? ''));
}

// ---------------- WhatsApp (QR / Baileys) ----------------
const wa = {
  sock: null,
  qr: null,
  qrDataUrl: '',
  status: 'disconnected', // disconnected | connecting | qr | connected
  statusMessage: 'غير متصل. امسح رمز QR لبدء الربط.',
  lastError: '',
  connecting: false,
  shouldRun: true,
  reconnectTimer: null,
  keepAliveTimer: null,
  presenceTimer: null,
  reconnectAttempts: 0,
  me: null,
  saveCreds: null,
  qrStartedAt: 0
};

function waPublicStatus() {
  const s = getSettings();
  return {
    ok: true,
    mode: 'qr',
    configured: true,
    status: wa.status,
    connected: wa.status === 'connected',
    needsQr: wa.status === 'qr' && !!wa.qrDataUrl,
    qrDataUrl: wa.status === 'qr' ? wa.qrDataUrl : '',
    message: wa.statusMessage,
    lastError: wa.lastError || '',
    me: wa.me || null,
    lastQrAt: s.wa_last_qr_at || '',
    lastConnectedAt: s.wa_last_connected_at || '',
    lastDisconnectedAt: s.wa_last_disconnected_at || '',
    lastSeenAt: s.wa_last_seen_at || '',
    lastIncomingAt: s.wa_last_incoming_at || '',
    lastSentAt: s.wa_last_sent_at || '',
    lastStatusCheckAt: s.wa_last_status_check_at || nowISO(),
    lastStatusOk: wa.status === 'connected',
    lastStatusMessage: wa.statusMessage,
    lastStatusName: (wa.me && (wa.me.name || wa.me.notify)) || s.wa_last_status_name || '',
    lastStatusPhone: (wa.me && wa.me.id) ? String(wa.me.id).split(':')[0].split('@')[0] : (s.wa_last_status_phone || ''),
    keepAlive: s.wa_keep_alive !== '0'
  };
}

function setWAStatus(status, message, extra = {}) {
  wa.status = status;
  wa.statusMessage = message || wa.statusMessage;
  if (extra.lastError !== undefined) wa.lastError = extra.lastError;
  if (extra.me !== undefined) wa.me = extra.me;
  setSetting('wa_last_status_check_at', nowISO());
  setSetting('wa_last_status_ok', status === 'connected' ? '1' : '0');
  setSetting('wa_last_status_message', wa.statusMessage);
  if (status === 'connected') {
    setSetting('wa_last_connected_at', nowISO());
    if (wa.me) {
      const phone = wa.me.id ? String(wa.me.id).split(':')[0].split('@')[0] : '';
      const name = wa.me.name || wa.me.notify || '';
      if (phone) setSetting('wa_last_status_phone', phone);
      if (name) setSetting('wa_last_status_name', name);
    }
  }
  if (status === 'disconnected') setSetting('wa_last_disconnected_at', nowISO());
}

function clearWATimers() {
  if (wa.reconnectTimer) { clearTimeout(wa.reconnectTimer); wa.reconnectTimer = null; }
}

function scheduleWAReconnect(reason = '') {
  if (!wa.shouldRun) return;
  if (wa.reconnectTimer) return;
  wa.reconnectAttempts = Math.min(wa.reconnectAttempts + 1, 12);
  const baseDelay = Math.min(60000, 1500 * (2 ** Math.min(wa.reconnectAttempts - 1, 6)));
  const jitter = Math.floor(Math.random() * 1500);
  const delay = baseDelay + jitter;
  setWAStatus('connecting', `انقطع الاتصال. إعادة المحاولة خلال ${Math.round(delay/1000)} ثانية...`, { lastError: reason || wa.lastError });
  wa.reconnectTimer = setTimeout(() => {
    wa.reconnectTimer = null;
    startWhatsApp().catch(err => {
      wa.lastError = err?.message || String(err);
      setWAStatus('disconnected', 'فشل إعادة الاتصال: ' + wa.lastError, { lastError: wa.lastError });
      scheduleWAReconnect(wa.lastError);
    });
  }, delay);
}

function normalizeWARecipient(to) {
  let v = String(to || '').trim();
  if (!v) throw new Error('رقم المستلم مطلوب');
  if (v.includes('@')) return v;
  v = v.replace(/[^\d]/g, '');
  if (!v) throw new Error('رقم المستلم غير صالح');
  // Jordan/local convenience: if starts with 0 and length 10, keep as-is user may include country code; better require country code
  // If starts with 00, remove
  if (v.startsWith('00')) v = v.slice(2);
  return v + '@s.whatsapp.net';
}

function extractMessageText(msg) {
  if (!msg) return '';
  const m = msg.message || {};
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  if (m.documentMessage?.caption) return m.documentMessage.caption;
  if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return m.listResponseMessage.singleSelectReply.selectedRowId;
  if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;
  if (m.reactionMessage?.text) return m.reactionMessage.text;
  const type = Object.keys(m)[0];
  return type ? `[${type}]` : '';
}

async function startWhatsApp(forceNew = false) {
  if (wa.connecting) return waPublicStatus();
  if (wa.status === 'connected' && wa.sock) return waPublicStatus();
  wa.shouldRun = true;
  wa.connecting = true;
  clearWATimers();
  try {
    if (wa.sock) {
      try { wa.sock.ev.removeAllListeners(); } catch {}
      try { wa.sock.end(undefined); } catch {}
      wa.sock = null;
    }
    if (forceNew && fs.existsSync(WA_AUTH_DIR)) {
      fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true });
    }
    if (!fs.existsSync(WA_AUTH_DIR)) fs.mkdirSync(WA_AUTH_DIR, { recursive: true });
    const credsFile = path.join(WA_AUTH_DIR, 'creds.json');
    const backupFile = path.join(WA_AUTH_DIR, 'creds.json.bak');
    if (!fs.existsSync(credsFile) && fs.existsSync(backupFile)) {
      fs.copyFileSync(backupFile, credsFile);
      console.log('[wa] restored credentials backup');
    }

    setWAStatus('connecting', 'جاري بدء الاتصال بواتساب...', { lastError: '' });
    const { state, saveCreds } = await useMultiFileAuthState(WA_AUTH_DIR);
    wa.saveCreds = saveCreds;
    let version;
    try {
      const v = await fetchLatestBaileysVersion();
      version = v.version;
    } catch {
      version = undefined;
    }
    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('RoseOnline'),
      syncFullHistory: false,
      markOnlineOnConnect: true,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000,
      emitOwnEvents: false,
      logger: Pino({ level: 'silent' })
    });
    wa.sock = sock;

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        const credsFile = path.join(WA_AUTH_DIR, 'creds.json');
        const backupFile = path.join(WA_AUTH_DIR, 'creds.json.bak');
        if (fs.existsSync(credsFile)) fs.copyFileSync(credsFile, backupFile);
      } catch (e) { console.error('[wa] saveCreds error', e.message); }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        try {
          wa.qr = qr;
          wa.qrStartedAt = Date.now();
          wa.qrDataUrl = await qrcode.toDataURL(qr, { margin: 1, width: 320 });
          setSetting('wa_last_qr_at', nowISO());
          setWAStatus('qr', 'امسح رمز QR من واتساب على الهاتف لربط الحساب.');
          console.log('[wa] QR ready');
        } catch (e) {
          wa.lastError = e.message;
          setWAStatus('qr', 'تم إنشاء QR لكن تعذر عرضه: ' + e.message, { lastError: e.message });
        }
      }

      if (connection === 'open') {
        wa.qr = null;
        wa.qrDataUrl = '';
        wa.qrStartedAt = 0;
        wa.reconnectAttempts = 0;
        const me = sock.user || {};
        wa.me = { id: me.id || '', name: me.name || me.verifiedName || '', notify: me.notify || '' };
        setWAStatus('connected', 'واتساب متصل ويعمل.', { me: wa.me, lastError: '' });
        setSetting('wa_last_seen_at', nowISO());
        console.log('[wa] connected as', wa.me.id || wa.me.name || 'unknown');
        try { await sock.sendPresenceUpdate('available'); } catch {}
      }

      if (connection === 'close') {
        const err = lastDisconnect?.error;
        const statusCode = err?.output?.statusCode || err?.status || 0;
        const reason = err?.message
          ? `${statusCode}:${err.message}`
          : String(statusCode || 'unknown');
        const loggedOut = statusCode === DisconnectReason.loggedOut
          || statusCode === 401;
        wa.sock = null;
        wa.qr = null;
        wa.qrDataUrl = '';
        if (loggedOut) {
          wa.shouldRun = true;
          try {
            if (fs.existsSync(WA_AUTH_DIR)) fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true });
            fs.mkdirSync(WA_AUTH_DIR, { recursive: true });
          } catch (e) {
            console.error('[wa] failed to reset expired auth:', e.message);
          }
          setWAStatus('disconnected', 'انتهت صلاحية جلسة واتساب. يتم إنشاء رمز QR جديد للربط.', { lastError: 'logged_out', me: null });
          console.log('[wa] session expired, reset auth and requesting a fresh QR');
          scheduleWAReconnect('session_expired');
        } else {
          setWAStatus('disconnected', 'انقطع الاتصال وسيتم إعادة المحاولة تلقائيًا.', { lastError: `close:${reason}` });
          console.log('[wa] disconnected', reason);
          scheduleWAReconnect(`close:${reason}`);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      try {
        for (const msg of messages || []) {
          if (!msg || !msg.message) continue;
          if (msg.key?.remoteJid === 'status@broadcast') continue;
          const fromMe = !!msg.key?.fromMe;
          const remote = msg.key?.remoteJid || msg.key?.participant || '';
          const phone = String(remote).split('@')[0].split(':')[0];
          const name = msg.pushName || '';
          const text = extractMessageText(msg);
          const externalId = msg.key?.id || '';
          const ts = msg.messageTimestamp ? new Date(Number(msg.messageTimestamp) * 1000).toISOString() : nowISO();
          // avoid duplicates by external_id + direction
          if (externalId) {
            const exists = db.prepare('SELECT id FROM messages WHERE channel=? AND external_id=? AND direction=? LIMIT 1').get('whatsapp', externalId, fromMe ? 'out' : 'in');
            if (exists) continue;
          }
          const rep = !fromMe ? findRepByPhone(phone) : null;
          db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,rep_id,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
            .run(uid('msg'), 'whatsapp', fromMe ? 'out' : 'in', clean(externalId), clean(fromMe ? (wa.me?.name || 'Rose Online') : name), clean(phone), clean(text), fromMe ? 'sent' : 'received', JSON.stringify({ key: msg.key, type, pushName: msg.pushName }), rep?.id || '', ts);
          if (!fromMe) {
            setSetting('wa_last_incoming_at', ts);
            setSetting('wa_last_seen_at', nowISO());
          }
        }
      } catch (e) {
        console.error('[wa] messages.upsert error', e.message);
      }
    });

    // keep alive presence
    if (wa.presenceTimer) clearInterval(wa.presenceTimer);
    wa.presenceTimer = setInterval(async () => {
      try {
        if (wa.sock && wa.status === 'connected') {
          await wa.sock.sendPresenceUpdate('available');
          setSetting('wa_last_seen_at', nowISO());
        }
      } catch (e) {
        // ignore; connection.update will handle real disconnects
      }
    }, 20000);

    return waPublicStatus();
  } catch (e) {
    wa.lastError = e?.message || String(e);
    setWAStatus('disconnected', 'فشل بدء اتصال واتساب: ' + wa.lastError, { lastError: wa.lastError });
    scheduleWAReconnect(wa.lastError);
    throw e;
  } finally {
    wa.connecting = false;
  }
}

async function stopWhatsApp(logout = false) {
  wa.shouldRun = false;
  clearWATimers();
  if (wa.presenceTimer) { clearInterval(wa.presenceTimer); wa.presenceTimer = null; }
  const sock = wa.sock;
  wa.sock = null;
  wa.qr = null;
  wa.qrDataUrl = '';
  try {
    if (sock && logout) {
      try { await sock.logout(); } catch (e) { console.error('[wa] logout error', e.message); }
    }
  } finally {
    try { sock?.ev?.removeAllListeners?.(); } catch {}
    try { sock?.end?.(undefined); } catch {}
  }
  if (logout) {
    try { if (fs.existsSync(WA_AUTH_DIR)) fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true }); } catch (e) { console.error('[wa] clear auth error', e.message); }
    wa.me = null;
    setWAStatus('disconnected', 'تم تسجيل الخروج وحذف جلسة واتساب. يمكنك المسح من جديد.', { lastError: '', me: null });
  } else {
    setWAStatus('disconnected', 'تم إيقاف اتصال واتساب مؤقتًا.', { lastError: '' });
  }
  return waPublicStatus();
}

async function sendWhatsAppMessage(to, text) {
  if (!wa.sock || wa.status !== 'connected') throw new Error('واتساب غير متصل حالياً. امسح رمز QR أولاً.');
  const jid = normalizeWARecipient(to);
  const body = String(text || '').trim();
  if (!body) throw new Error('نص الرسالة مطلوب');
  const result = await wa.sock.sendMessage(jid, { text: body });
  const externalId = result?.key?.id || '';
  const sentAt = nowISO();
  const phone = jid.split('@')[0];
  db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(uid('msg'), 'whatsapp', 'out', clean(externalId), (wa.me?.name || 'Rose Online'), clean(phone), body, 'sent', JSON.stringify(result || {}), sentAt);
  setSetting('wa_last_sent_at', sentAt);
  setSetting('wa_last_seen_at', nowISO());
  setSetting('wa_last_status_ok', '1');
  setSetting('wa_last_status_message', 'تم إرسال الرسالة بنجاح. الاتصال نشط.');
  return { ok: true, id: externalId, to: phone };
}


function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Access-Control-Allow-Origin': '*', ...headers });
  res.end(body);
}
function sendJSON(res, status, obj) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 10 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); }
      catch (e) { resolve({ __raw: body }); }
    });
    req.on('error', reject);
  });
}
function uid(prefix) { return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,8); }
function nowISO() { return new Date().toISOString(); }
function num(v, def=0) { const n = Number(v); return Number.isFinite(n) ? n : def; }
function clean(s) { return String(s ?? '').trim(); }

function normalizePhoneDigits(phone) {
  let digits = String(phone || '').replace(/[^\d]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length >= 10) digits = '962' + digits.slice(1);
  return digits;
}

function findRepByPhone(phone) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return null;
  const reps = db.prepare('SELECT * FROM reps WHERE active=1').all();
  return reps.find(rep => {
    const repDigits = normalizePhoneDigits(rep.phone);
    return repDigits && (repDigits === digits || repDigits.endsWith(digits) || digits.endsWith(repDigits));
  }) || null;
}

function all(table, orderBy='created_at DESC') {
  // whitelist table names to be safe
  const allowed = { merchants:'created_at DESC', products:'created_at DESC', reps:'created_at DESC', orders:'created_at DESC', messages:'created_at DESC' };
  if (!allowed[table]) throw new Error('bad table');
  return db.prepare(`SELECT * FROM ${table} ORDER BY ${allowed[table]}`).all();
}

function computeStats() {
  const row = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM merchants) as merchants,
      (SELECT COUNT(*) FROM products) as products,
      (SELECT COUNT(*) FROM reps) as reps,
      (SELECT COUNT(*) FROM orders) as orders,
      (SELECT COUNT(*) FROM orders WHERE status='تم التسليم') as delivered,
      (SELECT COALESCE(SUM(total),0) FROM orders WHERE status!='ملغي') as revenue,
      (SELECT COALESCE(SUM(cost_price * qty),0) FROM orders WHERE status!='ملغي') as cost,
      (SELECT COALESCE(SUM(profit),0) FROM orders WHERE status!='ملغي') as profit
  `).get();
  return row;
}

function normalizeOrderInput(b, existing=null) {
  const s = getSettings();
  const qty = Math.max(1, num(b.qty, existing ? existing.qty : 1));
  const costPrice = b.costPrice !== undefined && b.costPrice !== '' ? num(b.costPrice, 0) : (existing ? existing.cost_price : 0);
  const sellPrice = b.sellPrice !== undefined && b.sellPrice !== '' ? num(b.sellPrice, 0) : (existing ? existing.sell_price : (costPrice + s.markupNum));
  const total = sellPrice * qty;
  const profit = (sellPrice - costPrice) * qty;
  const textField = (camel, snake, column) => {
    const value = b[camel] !== undefined ? b[camel] : b[snake];
    return clean(value === undefined ? (existing ? existing[column] : '') : value);
  };
  const numberField = (camel, snake, column) => {
    const value = b[camel] !== undefined ? b[camel] : b[snake];
    return value === undefined || value === ''
      ? (existing ? num(existing[column], 0) : 0)
      : num(value, 0);
  };
  const orderDate = textField('orderDate', 'order_date', 'order_date') || (existing ? existing.order_date : nowISO().slice(0,10));
  return {
    source: clean(b.source) || (existing ? existing.source : 'واتساب'),
    source_detail: clean(b.sourceDetail ?? b.source_detail) || (existing ? existing.source_detail : ''),
    merchant_id: clean(b.merchantId ?? b.merchant_id) || (existing ? existing.merchant_id : ''),
    product_id: clean(b.productId ?? b.product_id) || (existing ? existing.product_id : ''),
    rep_id: clean(b.repId ?? b.rep_id) || (existing ? existing.rep_id : ''),
    customer_name: clean(b.customerName ?? b.customer_name),
    customer_phone: clean(b.customerPhone ?? b.customer_phone),
    governorate: textField('governorate', 'governorate', 'governorate'),
    customer_address: clean(b.customerAddress ?? b.customer_address),
    item_name: textField('itemName', 'item_name', 'item_name'),
    color: textField('color', 'color', 'color'),
    weight: textField('weight', 'weight', 'weight'),
    size: textField('size', 'size', 'size'),
    qty, cost_price: costPrice, sell_price: sellPrice, total, profit,
    delivery_fee: numberField('deliveryFee', 'delivery_fee', 'delivery_fee'),
    company_commission: numberField('companyCommission', 'company_commission', 'company_commission'),
    rep_commission: numberField('repCommission', 'rep_commission', 'rep_commission'),
    status: clean(b.status) || (existing ? existing.status : 'جديد'),
    notes: textField('notes', 'notes', 'notes'),
    order_date: orderDate,
    delivery_date: textField('deliveryDate', 'delivery_date', 'delivery_date'),
    message_id: textField('messageId', 'message_id', 'message_id')
  };
}

function normalizeOrderLabel(value) {
  return String(value || '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/[ى]/g, 'ي')
    .replace(/[ة]/g, 'ه')
    .replace(/[^\u0600-\u06FFa-zA-Z0-9]+/g, ' ')
    .trim();
}

function parseOrderAmount(value) {
  const westernDigits = String(value || '').replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)));
  const numeric = westernDigits.replace(/[٫]/g, '.').replace(/,/g, '.').replace(/[^\d.-]/g, '');
  return num(numeric, 0);
}

function parseOrderDate(value) {
  const text = clean(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const dayFirst = text.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
  if (dayFirst) return `${dayFirst[3]}-${dayFirst[2].padStart(2,'0')}-${dayFirst[1].padStart(2,'0')}`;
  return text;
}

function parseOrderTemplate(body) {
  const labels = new Map([
    ['اسم الزبون', 'customer_name'], ['الاسم الزبون', 'customer_name'],
    ['رقم الزبون', 'customer_phone'],
    ['المحافظه', 'governorate'], ['العنوان', 'customer_address'],
    ['السعر', 'sell_price'], ['التوصيل', 'delivery_fee'],
    ['عموله الشركه', 'company_commission'], ['عموله المندوبه', 'rep_commission'],
    ['اسم المندوبه', 'rep_name'], ['طلب', 'item_name'], ['الطلب', 'item_name'],
    ['الون', 'color'], ['اللون', 'color'], ['الوزن', 'weight'], ['الحجم', 'size'],
    ['تاريخ الطلب', 'order_date'], ['ملاحظات الطلب', 'notes'], ['موعد التسليم', 'delivery_date']
  ]);
  const parsed = {};
  let pendingField = '';
  for (const rawLine of String(body || '').split(/\r?\n/)) {
    const line = rawLine.replace(/^[^0-9A-Za-z\u0600-\u06FF]+/u, '').trim();
    if (!line) continue;
    const separator = line.search(/[:：/]/u);
    const label = normalizeOrderLabel(separator >= 0 ? line.slice(0, separator) : line);
    const field = labels.get(label);
    if (field) {
      const value = separator >= 0 ? clean(line.slice(separator + 1)) : '';
      if (value) parsed[field] = field === 'order_date' || field === 'delivery_date'
        ? parseOrderDate(value)
        : (field === 'sell_price' || field === 'delivery_fee' || field === 'company_commission' || field === 'rep_commission'
          ? parseOrderAmount(value)
          : value);
      pendingField = value ? '' : field;
      continue;
    }
    if (pendingField) {
      parsed[pendingField] = pendingField === 'order_date' || pendingField === 'delivery_date'
        ? parseOrderDate(line)
        : (pendingField === 'sell_price' || pendingField === 'delivery_fee' || pendingField === 'company_commission' || pendingField === 'rep_commission'
          ? parseOrderAmount(line)
          : line);
      pendingField = '';
    }
  }
  return parsed;
}

function insertOrderRow(id, createdAt, order) {
  db.prepare(`INSERT INTO orders (
    id,created_at,source,source_detail,merchant_id,product_id,rep_id,
    customer_name,customer_phone,governorate,customer_address,item_name,color,weight,size,
    qty,cost_price,sell_price,delivery_fee,company_commission,rep_commission,total,profit,
    status,notes,order_date,delivery_date,message_id
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      id, createdAt, order.source, order.source_detail, order.merchant_id, order.product_id, order.rep_id,
      order.customer_name, order.customer_phone, order.governorate, order.customer_address, order.item_name,
      order.color, order.weight, order.size, order.qty, order.cost_price, order.sell_price, order.delivery_fee,
      order.company_commission, order.rep_commission, order.total, order.profit, order.status, order.notes,
      order.order_date, order.delivery_date, order.message_id
    );
}

function shapeOrderRow(r) {
  // convert snake_case to camelCase for frontend convenience
  return {
    id: r.id,
    created: r.created_at,
    source: r.source,
    sourceDetail: r.source_detail,
    merchantId: r.merchant_id,
    productId: r.product_id,
    repId: r.rep_id,
    customerName: r.customer_name,
    customerPhone: r.customer_phone,
    governorate: r.governorate,
    customerAddress: r.customer_address,
    itemName: r.item_name,
    color: r.color,
    weight: r.weight,
    size: r.size,
    qty: r.qty,
    costPrice: r.cost_price,
    sellPrice: r.sell_price,
    deliveryFee: r.delivery_fee,
    companyCommission: r.company_commission,
    repCommission: r.rep_commission,
    total: r.total,
    profit: r.profit,
    status: r.status,
    notes: r.notes,
    orderDate: r.order_date,
    deliveryDate: r.delivery_date,
    messageId: r.message_id || ''
  };
}
function shapeProductRow(r){
  return { id:r.id, name:r.name, merchantId:r.merchant_id, costPrice:r.cost_price, sellPrice:r.sell_price, notes:r.notes, created:r.created_at };
}
function shapeMerchantRow(r){
  return { id:r.id, name:r.name, phone:r.phone, source:r.source, notes:r.notes, created:r.created_at };
}
function shapeRepRow(r){
  return { id:r.id, name:r.name, phone:r.phone, commission:r.commission, notes:r.notes, active:r.active !== 0, created:r.created_at };
}
function shapeMessageRow(r){
  const repId = r.rep_id || (r.direction === 'in' ? findRepByPhone(r.sender_phone)?.id : '') || '';
  return { id:r.id, channel:r.channel, direction:r.direction, externalId:r.external_id, senderName:r.sender_name, senderPhone:r.sender_phone, body:r.body, status:r.status, repId, created:r.created_at };
}

async function handleWhatsAppWebhookPost(body) {
  // Store incoming messages from WhatsApp Cloud API webhook payload
  try {
    const entries = Array.isArray(body.entry) ? body.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change.value || {};
        const contacts = Array.isArray(value.contacts) ? value.contacts : [];
        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const msg of messages) {
          const contact = contacts.find(c => c.wa_id === msg.from) || contacts[0] || {};
          const name = (contact.profile && contact.profile.name) || '';
          let text = '';
          if (msg.type === 'text') text = msg.text?.body || '';
          else if (msg.type === 'button') text = msg.button?.text || '';
          else if (msg.type === 'interactive') text = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '';
          else text = '[' + (msg.type || 'message') + ']';
          const rep = findRepByPhone(msg.from);
          db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,rep_id,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
            .run(uid('msg'), 'whatsapp', 'in', clean(msg.id), clean(name), clean(msg.from), clean(text), 'received', JSON.stringify(msg), rep?.id || '', nowISO());
        }
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const st of statuses) {
          db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(uid('msg'), 'whatsapp', 'out', clean(st.id), '', clean(st.recipient_id), '', clean(st.status), JSON.stringify(st), nowISO());
        }
      }
    }
  } catch (e) {
    db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(uid('msg'), 'whatsapp', 'in', '', '', '', ' webhook parse error: ' + e.message, 'error', JSON.stringify(body).slice(0,50000), nowISO());
  }
}

async function handleFacebookWebhookPost(body) {
  try {
    const entries = Array.isArray(body.entry) ? body.entry : [];
    for (const entry of entries) {
      const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
      for (const ev of messaging) {
        const senderId = ev.sender?.id || '';
        if (ev.message) {
          const text = ev.message.text || (ev.message.attachments ? '[مرفق]' : '');
          db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(uid('msg'), 'facebook', 'in', clean(ev.message.mid), '', clean(senderId), clean(text), 'received', JSON.stringify(ev), nowISO());
        }
        if (ev.delivery) {
          db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(uid('msg'), 'facebook', 'out', '', '', clean(senderId), '', 'delivered', JSON.stringify(ev), nowISO());
        }
      }
    }
  } catch (e) {
    db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(uid('msg'), 'facebook', 'in', '', '', '', 'خطأ في قراءة webhook: ' + e.message, 'error', JSON.stringify(body).slice(0,50000), nowISO());
  }
}

async function sendFacebookMessage(recipientId, text) {
  const s = getSettings();
  const token = s.fb_page_access_token;
  if (!token) throw new Error('إعدادات فيسبوك غير مكتملة (Page Access Token)');
  const url = `https://graph.facebook.com/v20.0/me/messages?access_token=${encodeURIComponent(token)}`;
  const payload = { recipient: { id: clean(recipientId) }, message: { text: String(text || '') } };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const data = await res.json().catch(()=>({}));
  const ok = res.ok;
  db.prepare(`INSERT INTO messages (id,channel,direction,external_id,sender_name,sender_phone,body,status,raw_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(uid('msg'), 'facebook', 'out', clean(data?.message_id), 'Rose Online', clean(recipientId), String(text||''), ok ? 'sent' : 'failed', JSON.stringify(data), nowISO());
  if (!ok) throw new Error(data?.error?.message || 'فشل إرسال رسالة فيسبوك');
  return data;
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = u.pathname;
  const method = req.method;

  if (method === 'OPTIONS') {
    return send(res, 204, '', {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
  }

  // Static
  if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
    } catch (e) {
      return send(res, 500, 'index.html not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }

  // Health / bootstrap
  if (pathname === '/api/health' && method === 'GET') {
    const s = getSettings();
    return sendJSON(res, 200, { ok: true, name: s.storeName, stats: computeStats() });
  }
  if (pathname === '/api/bootstrap' && method === 'GET') {
    const s = getSettings();
    return sendJSON(res, 200, {
      ok: true,
      settings: {
        storeName: s.storeName,
        markup: num(s.markup, 2),
        currency: s.currency,
        whatsapp: waPublicStatus(),
        facebook: { pageId: s.fb_page_id, pageAccessToken: s.fb_page_access_token, verifyToken: s.fb_verify_token }
      },
      merchants: all('merchants').map(shapeMerchantRow),
      products: all('products').map(shapeProductRow),
      reps: all('reps').map(shapeRepRow),
      orders: all('orders').map(shapeOrderRow),
      messages: all('messages').slice(0, 100).map(shapeMessageRow),
      stats: computeStats()
    });
  }

  // Settings
  if (pathname === '/api/settings' && method === 'PUT') {
    try {
      const b = await readBody(req);
      if (b.storeName !== undefined) setSetting('storeName', clean(b.storeName) || 'روز أونلاين');
      if (b.markup !== undefined) setSetting('markup', String(num(b.markup, 2)));
      if (b.currency !== undefined) setSetting('currency', clean(b.currency) || 'دينار');
      // whatsapp (QR mode settings)
      if (b.whatsapp) {
        if (b.whatsapp.keepAlive !== undefined) setSetting('wa_keep_alive', b.whatsapp.keepAlive ? '1' : '0');
        if (b.whatsapp.storeName !== undefined) setSetting('storeName', clean(b.whatsapp.storeName) || getSettings().storeName);
      }
      // facebook
      if (b.facebook) {
        if (b.facebook.pageId !== undefined) setSetting('fb_page_id', clean(b.facebook.pageId));
        if (b.facebook.pageAccessToken !== undefined) setSetting('fb_page_access_token', clean(b.facebook.pageAccessToken));
        if (b.facebook.verifyToken !== undefined) setSetting('fb_verify_token', clean(b.facebook.verifyToken));
      }
      const s = getSettings();
      return sendJSON(res, 200, { ok: true, settings: { storeName: s.storeName, markup: num(s.markup,2), currency: s.currency } });
    } catch (e) { return sendJSON(res, 400, { ok:false, error: e.message }); }
  }

  // Merchants CRUD
  if (pathname === '/api/merchants' && method === 'GET') {
    return sendJSON(res, 200, all('merchants').map(shapeMerchantRow));
  }
  if (pathname === '/api/merchants' && method === 'POST') {
    try {
      const b = await readBody(req);
      const name = clean(b.name);
      if (!name) return sendJSON(res, 400, { ok:false, error:'اسم التاجر مطلوب' });
      const item = { id: uid('m'), name, phone: clean(b.phone), source: clean(b.source) || 'واتساب', notes: clean(b.notes), created_at: nowISO() };
      db.prepare('INSERT INTO merchants (id,name,phone,source,notes,created_at) VALUES (?,?,?,?,?,?)')
        .run(item.id, item.name, item.phone, item.source, item.notes, item.created_at);
      return sendJSON(res, 200, { ok:true, item: shapeMerchantRow(item) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/merchants/') && method === 'PUT') {
    try {
      const id = pathname.split('/')[3];
      const b = await readBody(req);
      const ex = db.prepare('SELECT * FROM merchants WHERE id=?').get(id);
      if (!ex) return sendJSON(res,404,{ok:false,error:'غير موجود'});
      const name = clean(b.name) || ex.name;
      db.prepare('UPDATE merchants SET name=?, phone=?, source=?, notes=? WHERE id=?')
        .run(name, clean(b.phone), clean(b.source)||ex.source, clean(b.notes), id);
      return sendJSON(res,200,{ok:true, item: shapeMerchantRow(db.prepare('SELECT * FROM merchants WHERE id=?').get(id)) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/merchants/') && method === 'DELETE') {
    const id = pathname.split('/')[3];
    db.prepare('DELETE FROM merchants WHERE id=?').run(id);
    db.prepare("UPDATE products SET merchant_id='' WHERE merchant_id=?").run(id);
    db.prepare("UPDATE orders SET merchant_id='' WHERE merchant_id=?").run(id);
    return sendJSON(res,200,{ok:true});
  }

  // Products CRUD
  if (pathname === '/api/products' && method === 'GET') {
    return sendJSON(res, 200, all('products').map(shapeProductRow));
  }
  if (pathname === '/api/products' && method === 'POST') {
    try {
      const b = await readBody(req);
      const name = clean(b.name);
      if (!name) return sendJSON(res, 400, { ok:false, error:'اسم المنتج مطلوب' });
      const s = getSettings();
      const costPrice = num(b.costPrice, 0);
      const sellPrice = (b.sellPrice === '' || b.sellPrice === undefined || b.sellPrice === null)
        ? costPrice + num(s.markup, 2) : num(b.sellPrice, 0);
      const item = { id: uid('p'), name, merchant_id: clean(b.merchantId), cost_price: costPrice, sell_price: sellPrice, notes: clean(b.notes), created_at: nowISO() };
      db.prepare('INSERT INTO products (id,name,merchant_id,cost_price,sell_price,notes,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(item.id, item.name, item.merchant_id, item.cost_price, item.sell_price, item.notes, item.created_at);
      return sendJSON(res, 200, { ok:true, item: shapeProductRow(item) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/products/') && method === 'PUT') {
    try {
      const id = pathname.split('/')[3];
      const b = await readBody(req);
      const ex = db.prepare('SELECT * FROM products WHERE id=?').get(id);
      if (!ex) return sendJSON(res,404,{ok:false,error:'غير موجود'});
      const s = getSettings();
      const costPrice = b.costPrice !== undefined && b.costPrice !== '' ? num(b.costPrice, 0) : ex.cost_price;
      let sellPrice;
      if (b.sellPrice !== undefined && b.sellPrice !== '') sellPrice = num(b.sellPrice, 0);
      else if (b.costPrice !== undefined && b.costPrice !== '') sellPrice = costPrice + num(s.markup, 2);
      else sellPrice = ex.sell_price;
      db.prepare('UPDATE products SET name=?, merchant_id=?, cost_price=?, sell_price=?, notes=? WHERE id=?')
        .run(clean(b.name)||ex.name, clean(b.merchantId), costPrice, sellPrice, clean(b.notes), id);
      return sendJSON(res,200,{ok:true, item: shapeProductRow(db.prepare('SELECT * FROM products WHERE id=?').get(id)) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/products/') && method === 'DELETE') {
    const id = pathname.split('/')[3];
    db.prepare('DELETE FROM products WHERE id=?').run(id);
    db.prepare("UPDATE orders SET product_id='' WHERE product_id=?").run(id);
    return sendJSON(res,200,{ok:true});
  }

  // Reps CRUD
  if (pathname === '/api/reps' && method === 'GET') {
    return sendJSON(res, 200, all('reps').map(shapeRepRow));
  }
  if (pathname === '/api/reps' && method === 'POST') {
    try {
      const b = await readBody(req);
      const name = clean(b.name);
      if (!name) return sendJSON(res, 400, { ok:false, error:'اسم المندوبة مطلوب' });
      const item = { id: uid('r'), name, phone: clean(b.phone), commission: num(b.commission,0), notes: clean(b.notes), active: b.active === false ? 0 : 1, created_at: nowISO() };
      db.prepare('INSERT INTO reps (id,name,phone,commission,notes,active,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(item.id, item.name, item.phone, item.commission, item.notes, item.active, item.created_at);
      return sendJSON(res, 200, { ok:true, item: shapeRepRow(item) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/reps/') && method === 'PUT') {
    try {
      const id = pathname.split('/')[3];
      const b = await readBody(req);
      const ex = db.prepare('SELECT * FROM reps WHERE id=?').get(id);
      if (!ex) return sendJSON(res,404,{ok:false,error:'غير موجود'});
      const active = b.active !== undefined ? (b.active ? 1 : 0) : ex.active;
      db.prepare('UPDATE reps SET name=?, phone=?, commission=?, notes=?, active=? WHERE id=?')
        .run(clean(b.name)||ex.name, clean(b.phone), num(b.commission, ex.commission), clean(b.notes), active, id);
      return sendJSON(res,200,{ok:true, item: shapeRepRow(db.prepare('SELECT * FROM reps WHERE id=?').get(id)) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/reps/') && method === 'DELETE') {
    const id = pathname.split('/')[3];
    db.prepare('DELETE FROM reps WHERE id=?').run(id);
    db.prepare("UPDATE orders SET rep_id='' WHERE rep_id=?").run(id);
    return sendJSON(res,200,{ok:true});
  }

  // Orders CRUD
  if (pathname === '/api/orders' && method === 'GET') {
    return sendJSON(res, 200, all('orders').map(shapeOrderRow));
  }
  if (pathname === '/api/orders/from-message' && method === 'POST') {
    try {
      const b = await readBody(req);
      const message = db.prepare('SELECT * FROM messages WHERE id=?').get(clean(b.messageId));
      if (!message) return sendJSON(res,404,{ok:false,error:'الرسالة غير موجودة'});
      if (message.direction !== 'in') return sendJSON(res,400,{ok:false,error:'يمكن تحويل الرسائل الواردة فقط إلى طلب'});
      const rep = message.rep_id ? db.prepare('SELECT * FROM reps WHERE id=? AND active=1').get(message.rep_id) : findRepByPhone(message.sender_phone);
      if (!rep) return sendJSON(res,400,{ok:false,error:'المرسل غير مسجل كمندوبة نشطة'});
      const existingOrder = db.prepare('SELECT id FROM orders WHERE message_id=?').get(message.id);
      if (existingOrder) return sendJSON(res,200,{ok:true,item:shapeOrderRow(db.prepare('SELECT * FROM orders WHERE id=?').get(existingOrder.id)),duplicate:true});
      const parsed = parseOrderTemplate(message.body);
      const order = normalizeOrderInput({
        source: 'مندوبة',
        sourceDetail: message.body,
        repId: rep.id,
        customerName: clean(b.customerName) || parsed.customer_name || '',
        customerPhone: clean(b.customerPhone) || parsed.customer_phone || '',
        governorate: clean(b.governorate) || parsed.governorate || '',
        customerAddress: clean(b.customerAddress) || parsed.customer_address || '',
        itemName: clean(b.itemName) || parsed.item_name || '',
        color: clean(b.color) || parsed.color || '',
        weight: clean(b.weight) || parsed.weight || '',
        size: clean(b.size) || parsed.size || '',
        costPrice: num(b.costPrice,0),
        sellPrice: b.sellPrice !== undefined ? b.sellPrice : (parsed.sell_price !== undefined ? parsed.sell_price : 0),
        deliveryFee: b.deliveryFee !== undefined ? b.deliveryFee : (parsed.delivery_fee || 0),
        companyCommission: b.companyCommission !== undefined ? b.companyCommission : (parsed.company_commission || 0),
        repCommission: b.repCommission !== undefined ? b.repCommission : (parsed.rep_commission || 0),
        orderDate: parsed.order_date || nowISO().slice(0,10),
        deliveryDate: parsed.delivery_date || '',
        notes: clean(b.notes) || parsed.notes || '',
        messageId: message.id,
        qty: num(b.qty,1)
      }, null);
      const id = uid('o');
      insertOrderRow(id, nowISO(), order);
      return sendJSON(res,200,{ok:true,item:shapeOrderRow(db.prepare('SELECT * FROM orders WHERE id=?').get(id))});
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname === '/api/orders' && method === 'POST') {
    try {
      const b = await readBody(req);
      const o = normalizeOrderInput(b, null);
      if (!o.customer_name && !o.product_id) return sendJSON(res,400,{ok:false,error:'أدخل اسم الزبون أو اختر منتج'});
      if (o.rep_id) {
        const rep = db.prepare('SELECT active FROM reps WHERE id=?').get(o.rep_id);
        if (!rep || rep.active === 0) return sendJSON(res,400,{ok:false,error:'لا يمكن اختيار مندوبة موقوفة'});
      }
      const id = uid('o');
      const created_at = nowISO();
      insertOrderRow(id, created_at, o);
      return sendJSON(res, 200, { ok:true, item: shapeOrderRow(db.prepare('SELECT * FROM orders WHERE id=?').get(id)) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/orders/') && method === 'PUT') {
    try {
      const id = pathname.split('/')[3];
      const b = await readBody(req);
      const ex = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
      if (!ex) return sendJSON(res,404,{ok:false,error:'غير موجود'});
      const o = normalizeOrderInput(b, ex);
      if (o.rep_id) {
        const rep = db.prepare('SELECT active FROM reps WHERE id=?').get(o.rep_id);
        if (!rep || rep.active === 0) return sendJSON(res,400,{ok:false,error:'لا يمكن اختيار مندوبة موقوفة'});
      }
      db.prepare(`UPDATE orders SET source=?,source_detail=?,merchant_id=?,product_id=?,rep_id=?,customer_name=?,customer_phone=?,governorate=?,customer_address=?,item_name=?,color=?,weight=?,size=?,qty=?,cost_price=?,sell_price=?,delivery_fee=?,company_commission=?,rep_commission=?,total=?,profit=?,status=?,notes=?,order_date=?,delivery_date=? WHERE id=?`)
        .run(o.source,o.source_detail,o.merchant_id,o.product_id,o.rep_id,o.customer_name,o.customer_phone,o.governorate,o.customer_address,o.item_name,o.color,o.weight,o.size,o.qty,o.cost_price,o.sell_price,o.delivery_fee,o.company_commission,o.rep_commission,o.total,o.profit,o.status,o.notes,o.order_date,o.delivery_date,id);
      return sendJSON(res,200,{ok:true, item: shapeOrderRow(db.prepare('SELECT * FROM orders WHERE id=?').get(id)) });
    } catch(e){ return sendJSON(res,400,{ok:false,error:e.message}); }
  }
  if (pathname.startsWith('/api/orders/') && method === 'DELETE') {
    const id = pathname.split('/')[3];
    db.prepare('DELETE FROM orders WHERE id=?').run(id);
    return sendJSON(res,200,{ok:true});
  }

  // Messages (from webhooks / sends) - stored in SQL
  if (pathname === '/api/messages' && method === 'GET') {
    const limit = Math.min(200, Math.max(1, num(u.searchParams.get('limit'), 100)));
    const rows = db.prepare('SELECT * FROM messages ORDER BY created_at DESC LIMIT ?').all(limit);
    return sendJSON(res, 200, rows.map(shapeMessageRow));
  }

  // WhatsApp Webhook verification + receive
  if (pathname === '/webhook/whatsapp' && method === 'GET') {
    const mode = u.searchParams.get('hub.mode');
    const token = u.searchParams.get('hub.verify_token');
    const challenge = u.searchParams.get('hub.challenge');
    const s = getSettings();
    if (mode === 'subscribe' && token && token === s.wa_verify_token) {
      return send(res, 200, challenge || '', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  if (pathname === '/webhook/whatsapp' && method === 'POST') {
    try {
      const b = await readBody(req);
      setSetting('wa_last_webhook_at', nowISO());
      await handleWhatsAppWebhookPost(b);
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      setSetting('wa_last_webhook_at', nowISO());
      return sendJSON(res, 200, { ok: false }); // acknowledge to avoid retries storm
    }
  }

  // Facebook Webhook verification + receive
  if (pathname === '/webhook/facebook' && method === 'GET') {
    const mode = u.searchParams.get('hub.mode');
    const token = u.searchParams.get('hub.verify_token');
    const challenge = u.searchParams.get('hub.challenge');
    const s = getSettings();
    if (mode === 'subscribe' && token && token === s.fb_verify_token) {
      return send(res, 200, challenge || '', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  if (pathname === '/webhook/facebook' && method === 'POST') {
    try {
      const b = await readBody(req);
      await handleFacebookWebhookPost(b);
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 200, { ok: false });
    }
  }

  // Send APIs
  if (pathname === '/api/integrations/whatsapp/send' && method === 'POST') {
    try {
      const b = await readBody(req);
      const to = clean(b.to || b.phone);
      const text = String(b.text || b.message || '');
      if (!to || !text) return sendJSON(res, 400, { ok:false, error:'رقم المستلم ونص الرسالة مطلوبان' });
      const data = await sendWhatsAppMessage(to, text);
      return sendJSON(res, 200, { ok:true, data });
    } catch (e) { return sendJSON(res, 400, { ok:false, error: e.message }); }
  }
  if (pathname === '/api/integrations/facebook/send' && method === 'POST') {
    try {
      const b = await readBody(req);
      const recipientId = clean(b.recipientId || b.to);
      const text = String(b.text || b.message || '');
      if (!recipientId || !text) return sendJSON(res, 400, { ok:false, error:'recipientId والنص مطلوبان' });
      const data = await sendFacebookMessage(recipientId, text);
      return sendJSON(res, 200, { ok:true, data });
    } catch (e) { return sendJSON(res, 400, { ok:false, error: e.message }); }
  }

  // Connection status
  if (pathname === '/api/integrations/status' && method === 'GET') {
    const s = getSettings();
    return sendJSON(res, 200, {
      ok: true,
      whatsapp: waPublicStatus(),
      facebook: { configured: !!(s.fb_page_access_token), pageIdSet: !!s.fb_page_id, tokenSet: !!s.fb_page_access_token, verifyToken: s.fb_verify_token }
    });
  }

  // WhatsApp QR/session status
  if (pathname === '/api/integrations/whatsapp/status' && method === 'GET') {
    return sendJSON(res, 200, waPublicStatus());
  }
  if (pathname === '/api/integrations/whatsapp/qr' && method === 'GET') {
    return sendJSON(res, 200, waPublicStatus());
  }
  if (pathname === '/api/integrations/whatsapp/connect' && method === 'POST') {
    try {
      await startWhatsApp(false);
      return sendJSON(res, 200, waPublicStatus());
    } catch (e) {
      return sendJSON(res, 500, { ok:false, error: e.message, ...waPublicStatus() });
    }
  }
  if (pathname === '/api/integrations/whatsapp/restart' && method === 'POST') {
    try {
      wa.shouldRun = true;
      await stopWhatsApp(false);
      await startWhatsApp(false);
      return sendJSON(res, 200, waPublicStatus());
    } catch (e) {
      return sendJSON(res, 500, { ok:false, error: e.message, ...waPublicStatus() });
    }
  }
  if (pathname === '/api/integrations/whatsapp/logout' && method === 'POST') {
    try {
      const st = await stopWhatsApp(true);
      return sendJSON(res, 200, st);
    } catch (e) {
      return sendJSON(res, 500, { ok:false, error: e.message });
    }
  }
  if (pathname === '/api/integrations/whatsapp/disconnect' && method === 'POST') {
    try {
      const st = await stopWhatsApp(false);
      return sendJSON(res, 200, st);
    } catch (e) {
      return sendJSON(res, 500, { ok:false, error: e.message });
    }
  }

  return sendJSON(res, 404, { ok:false, error:'Not found' });
});

// Auto-start WhatsApp QR session + keepalive monitor
function startWAKeepAlive() {
  if (wa.keepAliveTimer) clearInterval(wa.keepAliveTimer);
  wa.keepAliveTimer = setInterval(async () => {
    try {
      const s = getSettings();
      if (s.wa_keep_alive === '0' || !wa.shouldRun) return;
      if (wa.status === 'connected' && wa.sock) {
        const readyState = wa.sock.ws?.readyState;
        if (readyState !== undefined && readyState !== 1) {
          wa.sock = null;
          setWAStatus('disconnected', 'انقطع اتصال الواتساب وسيتم استعادته تلقائيًا.', { lastError: `socket:${readyState}` });
          scheduleWAReconnect(`socket:${readyState}`);
          return;
        }
        try {
          await wa.sock.sendPresenceUpdate('available');
          setSetting('wa_last_seen_at', nowISO());
        } catch (e) {
          wa.sock = null;
          setWAStatus('disconnected', 'انقطع نبض اتصال واتساب وسيتم استعادته تلقائيًا.', { lastError: e.message });
          scheduleWAReconnect(`heartbeat:${e.message}`);
        }
        return;
      }
      if (!wa.connecting && !wa.reconnectTimer && wa.status !== 'qr') {
        console.log('[wa] keepalive: attempting reconnect...');
        startWhatsApp(false).catch(e => console.log('[wa] keepalive reconnect failed:', e.message));
      }
      if (!wa.connecting && !wa.reconnectTimer && wa.status === 'qr' && wa.qrStartedAt && Date.now() - wa.qrStartedAt > 90000) {
        console.log('[wa] keepalive: refreshing expired QR');
        startWhatsApp(false).catch(e => console.log('[wa] QR refresh failed:', e.message));
      }
    } catch (e) {
      console.log('[wa] keepalive error:', e.message);
    }
  }, 30000);
}

server.listen(PORT, HOST, () => {
  console.log(`Rose Online running on http://localhost:${PORT}`);
  console.log('Database:', DB_FILE);
  const s = getSettings();
  if (s.wa_keep_alive !== '0') {
    startWhatsApp(false).catch(e => console.log('[wa] initial start failed:', e.message));
  } else {
    setWAStatus('disconnected', 'الاتصال التلقائي متوقف. اضغط ربط واتساب للبدء.');
  }
  startWAKeepAlive();
});
