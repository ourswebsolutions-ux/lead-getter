'use strict';

// WhatsApp connection through Baileys (WhatsApp Web protocol), running in
// the main process. The user links their own account by scanning a QR
// code; the session stays on this computer, encrypted.
//
// States: 'disconnected' | 'connecting' | 'qr' | 'qr_expired' | 'open' |
//         'reconnecting' | 'logged_out' | 'error'

const { EventEmitter } = require('node:events');
const QRCode = require('qrcode');
const { useEncryptedAuthState, hasSession, wipeSession } = require('./auth-state');
const { normalizeMessage, normalizeStatus, isPersonJid, phoneOfJid, jidOfPhone, toMs, mediaOf } = require('./messages');

const RECONNECT_DELAYS = [2000, 5000, 15_000, 30_000, 60_000];

// Silent logger: Baileys logs protocol details that may include message
// content or keys, so nothing is written anywhere.
const silentLogger = {
  level: 'silent',
  child() {
    return silentLogger;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
};

// Did WhatsApp itself end the link? Only its own answer counts. Baileys gives
// code 500 ("badSession") to every error it does not know and a refused
// websocket its HTTP status (a proxy's or firewall's 401 / 403): the phone
// still shows the device as linked then, so the session is kept.
function unlinkedBy(error, R) {
  const code = error?.output?.statusCode;
  return (code === R.loggedOut || code === R.forbidden) && !/^WebSocket Error/.test(error?.message || '');
}

class WhatsAppClient extends EventEmitter {
  // dir: session folder; cipher: { encrypt, decrypt };
  // loadBaileys: () => Promise<module> (injected for tests).
  constructor({ dir, cipher, loadBaileys = () => import('baileys'), delays = RECONNECT_DELAYS }) {
    super();
    this.dir = dir;
    this.cipher = cipher;
    this.loadBaileys = loadBaileys;
    this.delays = delays;
    this.sock = null;
    this.state = 'disconnected';
    this.qr = null; // data: URL of the current QR image
    this.account = null; // { id, name }
    this.error = null;
    this.attempt = 0;
    this.timer = null;
    this.wanted = false; // the user asked to be connected
    this.auth = null; // the open session's files
    this.gen = 0; // counts disconnects and unlinks: a connect started before one is dropped
    this.opening = null; // the connect under way
  }

  snapshot() {
    return { state: this.state, qr: this.state === 'qr' ? this.qr : null, account: this.account, error: this.error };
  }

  set(state, extra = {}) {
    Object.assign(this, extra);
    this.state = state;
    this.emit('state', this.snapshot());
  }

  async hasSession() {
    return hasSession(this.dir);
  }

  // One connection at a time: two with the same session make WhatsApp end
  // one of them ("opened somewhere else") and can damage its keys.
  async connect() {
    this.wanted = true;
    clearTimeout(this.timer);
    if (this.opening) return this.opening;
    if (this.sock) return;
    const p = this.open(this.gen).finally(() => {
      if (this.opening === p) this.opening = null;
    });
    this.opening = p;
    return p;
  }

  async open(gen) {
    this.set(this.attempt ? 'reconnecting' : 'connecting', { error: null });
    let baileys;
    try {
      baileys = await this.loadBaileys();
      this.baileys = baileys;
    } catch (err) {
      this.set('error', { error: `WhatsApp library could not be loaded (${err.message}).` });
      return;
    }
    const { default: makeWASocket, makeCacheableSignalKeyStore, fetchLatestWaWebVersion, fetchLatestBaileysVersion, DisconnectReason, Browsers } = baileys;
    let auth;
    try {
      auth = await useEncryptedAuthState(this.dir, this.cipher, baileys);
    } catch (err) {
      if (gen !== this.gen) return;
      this.wanted = false;
      this.set('error', { qr: null, error: err.code === 'session_unreadable' ? 'The saved WhatsApp login could not be read (is the system keychain locked?). The account is still linked: unlock it or restart Lead Finder, then connect again.' : `The WhatsApp session could not be opened (${err.message}).` });
      return;
    }
    // WhatsApp refuses clients that report an old version (405 "Connection
    // Failure", no QR). The version WhatsApp Web itself serves now comes
    // first; then Baileys' published one; else Baileys' built-in default
    // (the key is left out: an explicit `version: undefined` would override
    // that default and break the connection).
    const versionOpt = {};
    for (const fetchVersion of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
      if (typeof fetchVersion !== 'function') continue;
      try {
        const { version } = await withTimeout(fetchVersion({}), 15_000, 'version lookup timed out');
        if (Array.isArray(version) && version.length === 3 && version.every(Number.isInteger)) {
          versionOpt.version = version;
          break;
        }
      } catch {}
    }
    if (gen !== this.gen) return; // disconnected or unlinked meanwhile
    this.auth = auth;
    const sock = makeWASocket({
      ...versionOpt,
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, silentLogger) },
      logger: silentLogger,
      browser: Browsers.appropriate('Lead Finder'),
      markOnlineOnConnect: false,
      // Recent chats when a device is linked, and older messages of a chat
      // when asked for (fetchHistory); never the full archive.
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    });
    this.sock = sock;
    this.reasons = DisconnectReason;
    sock.ev.on('creds.update', () => auth.saveCreds().catch(() => {}));
    sock.ev.on('connection.update', (u) => this.onUpdate(sock, u, auth).catch(() => {}));
    // Chats: normalized, one-to-one only, LIDs resolved to phone numbers.
    const own = (fn) => (data) => sock === this.sock && fn(data).catch((err) => this.emit('sync-error', err));
    sock.ev.on('messages.upsert', own(async ({ messages, type }) => this.emitMessages(sock, messages, { live: type === 'notify' })));
    sock.ev.on('messaging-history.set', own(async ({ chats, contacts, messages }) => {
      await this.emitMeta(sock, [...(contacts || []).map(contactMeta), ...(chats || []).map(chatMeta)]);
      await this.emitMessages(sock, messages || [], { live: false });
    }));
    sock.ev.on('chats.upsert', own(async (chats) => this.emitMeta(sock, chats.map(chatMeta))));
    sock.ev.on('chats.update', own(async (chats) => this.emitMeta(sock, chats.map(chatMeta))));
    sock.ev.on('contacts.upsert', own(async (contacts) => this.emitMeta(sock, contacts.map(contactMeta))));
    sock.ev.on('contacts.update', own(async (contacts) => this.emitMeta(sock, contacts.map(contactMeta))));
    sock.ev.on('messages.update', own(async (updates) => {
      const list = [];
      for (const u of updates) {
        const st = normalizeStatus(u);
        if (st) list.push({ ...st, jid: await this.canonical(sock, st.jid) });
      }
      if (list.length) this.emit('chat-status', list);
    }));
  }

  // A phone-number JID when the phone is known, so a contact who writes
  // from a privacy ID (LID) stays in the same chat.
  async canonical(sock, jid, alt = null) {
    let phone = phoneOfJid(jid) || phoneOfJid(alt);
    if (!phone && String(jid).endsWith('@lid')) {
      try {
        phone = phoneOfJid(await sock.signalRepository?.lidMapping?.getPNForLID?.(jid));
      } catch {}
    }
    return phone ? jidOfPhone(phone) : jid;
  }

  async emitMessages(sock, raw, { live }) {
    const list = [];
    for (const m of raw) {
      const n = normalizeMessage(m);
      if (!n) continue;
      const jid = await this.canonical(sock, n.jid, m.key?.remoteJidAlt || m.key?.senderPn);
      const item = { ...n, jid, phone: n.phone || phoneOfJid(jid) };
      // A file someone sent now: downloadable on request (kept in memory only, never stored).
      const media = live && !n.fromMe ? mediaOf(m.message) : null;
      if (media) Object.defineProperty(item, 'media', { enumerable: false, value: { ...media, download: () => this.downloadMedia(m) } });
      list.push(item);
    }
    if (list.length) this.emit('chat-messages', list, { live });
  }

  async emitMeta(sock, items) {
    const list = [];
    for (const it of items) {
      if (!it || !isPersonJid(it.jid)) continue;
      const jid = await this.canonical(sock, it.jid, it.alt);
      list.push({ ...it, jid, phone: phoneOfJid(jid) });
    }
    if (list.length) this.emit('chat-meta', list);
  }

  async onUpdate(sock, u, auth) {
    if (sock !== this.sock) return; // an old socket
    if (u.qr) {
      this.qrCount = (this.qrCount || 0) + 1;
      const qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 264, errorCorrectionLevel: 'M' });
      this.set('qr', { qr });
    }
    if (u.connection === 'open') {
      this.attempt = 0;
      this.qrCount = 0;
      const me = sock.user || {};
      this.set('open', { qr: null, account: { id: String(me.id || '').split(':')[0].split('@')[0], name: me.name || me.verifiedName || '' } });
      return;
    }
    if (u.connection !== 'close') return;
    const code = u.lastDisconnect?.error?.output?.statusCode;
    const R = this.reasons;
    this.sock = null;
    this.lastCode = code;
    if (unlinkedBy(u.lastDisconnect.error, R)) {
      // Unlinked from the phone: the session is of no more use.
      this.wanted = false;
      this.attempt = 0;
      this.gen++;
      await this.wipe();
      this.set('logged_out', { account: null, qr: null, error: code === R.loggedOut ? null : 'WhatsApp ended this session. Link the device again.' });
      return;
    }
    if (code === R.connectionReplaced) {
      this.wanted = false;
      this.set('error', { qr: null, error: 'This WhatsApp session was opened somewhere else. Reconnect to use it here.' });
      return;
    }
    if (!auth.isRegistered() && this.state === 'qr') {
      // The QR codes ran out without being scanned.
      this.wanted = false;
      this.set('qr_expired', { qr: null });
      return;
    }
    if (code === R.restartRequired) {
      // Normal right after pairing: reconnect at once.
      this.connect().catch(() => {});
      return;
    }
    if (!this.wanted) {
      this.set('disconnected', { qr: null });
      return;
    }
    // A linked account keeps trying (the last wait again and again): after a
    // long outage or sleep it comes back by itself.
    if (this.attempt >= this.delays.length && !auth.isRegistered()) {
      this.attempt = 0;
      this.wanted = false;
      this.set('error', { qr: null, error: this.lastCode === 405 ? 'WhatsApp refused the connection (405: it asks for a newer WhatsApp Web version). Update Lead Finder, then connect again.' : 'Could not reconnect to WhatsApp. Check the internet connection and try again.' });
      return;
    }
    const wait = this.delays[Math.min(this.attempt++, this.delays.length - 1)];
    const why = code === 405 ? 'WhatsApp asks for a newer version (405): check for a Lead Finder update.' : 'Connection lost (the account is still linked).';
    this.set('reconnecting', { qr: null, error: `${why} Retrying in ${Math.round(wait / 1000)}s.` });
    this.timer = setTimeout(() => this.wanted && this.connect().catch(() => {}), wait);
  }

  // Deletes the session; nothing still being written can bring it back.
  async wipe() {
    const auth = this.auth;
    this.auth = null;
    await auth?.close();
    await wipeSession(this.dir).catch(() => {});
  }

  // Close the connection; the linked session is kept for next time.
  async disconnect() {
    this.wanted = false;
    this.gen++;
    this.opening = null;
    clearTimeout(this.timer);
    const s = this.sock;
    this.sock = null;
    if (s) await s.end(undefined).catch(() => {});
    this.set('disconnected', { qr: null });
  }

  // Unlink this device from the WhatsApp account and delete the session.
  // Not connected, WhatsApp cannot be told: the phone keeps listing the device.
  async logout() {
    const linked = this.state === 'open' || this.auth?.isRegistered() || (!this.auth && (await this.hasSession()));
    this.wanted = false;
    this.gen++;
    this.opening = null;
    clearTimeout(this.timer);
    const s = this.sock;
    const online = this.state === 'open';
    this.sock = null;
    let told = false;
    if (s) {
      try {
        await withTimeout(s.logout(), 10_000, 'WhatsApp did not answer in time');
        told = online;
      } catch {
        await Promise.resolve(s.end(undefined)).catch(() => {});
      }
    }
    await this.wipe();
    this.attempt = 0;
    this.set('logged_out', { account: null, qr: null, error: linked && !told ? 'Unlinked here, but WhatsApp could not be told. On the phone, open Linked devices and remove Lead Finder.' : null });
  }

  requireOpen() {
    if (this.state !== 'open' || !this.sock) {
      const e = new Error('WhatsApp is not connected.');
      e.code = 'not_connected';
      throw e;
    }
  }

  // One number per query: Baileys only returns numbers that are on
  // WhatsApp, so a missing entry is "unavailable" only when the query itself
  // succeeded. Returns 'available' | 'unavailable'; throws on failure.
  async check(e164) {
    this.requireOpen();
    const digits = String(e164).replace(/^\+/, '');
    const res = await withTimeout(this.sock.onWhatsApp(digits), 20_000, 'WhatsApp did not answer in time');
    if (!Array.isArray(res)) throw new Error('WhatsApp returned no answer');
    const hit = res.find((r) => String(r.jid || '').split('@')[0].split(':')[0] === digits);
    return hit && hit.exists ? 'available' : 'unavailable';
  }

  // Sends one text message; resolves with the WhatsApp message id once the
  // message has been handed to WhatsApp's servers.
  async send(e164, text) {
    this.requireOpen();
    const jid = `${String(e164).replace(/^\+/, '')}@s.whatsapp.net`;
    const msg = await withTimeout(this.sock.sendMessage(jid, { text }), 30_000, 'Sending timed out');
    const id = msg?.key?.id;
    if (!id) throw new Error('WhatsApp did not confirm the message');
    return id;
  }

  // An audio file in its original format (ptt: as a voice note). Resolves with the message id.
  async sendAudio(e164, { data, mime, ptt = false }) {
    this.requireOpen();
    const jid = `${String(e164).replace(/^\+/, '')}@s.whatsapp.net`;
    const msg = await withTimeout(this.sock.sendMessage(jid, { audio: data, mimetype: mime, ptt: Boolean(ptt) }), 120_000, 'Sending timed out');
    const id = msg?.key?.id;
    if (!id) throw new Error('WhatsApp did not confirm the voice message');
    return id;
  }

  // The bytes of a received image, audio or document (at most 16 MB).
  async downloadMedia(raw) {
    this.requireOpen();
    const fn = this.baileys?.downloadMediaMessage;
    if (typeof fn !== 'function') throw new Error('Files cannot be downloaded with this WhatsApp version.');
    const sock = this.sock;
    const data = await withTimeout(fn(raw, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage?.bind(sock), logger: undefined }), 90_000, 'Downloading the file timed out');
    if (!Buffer.isBuffer(data) || !data.length) throw new Error('The file was empty.');
    if (data.length > 16 * 1024 * 1024) throw new Error('The file is larger than 16 MB.');
    return data;
  }

  // An image or a document (kind: 'image' | 'document'). Resolves with the message id.
  async sendMedia(e164, { data, mime, name, kind, caption = '' }) {
    this.requireOpen();
    const jid = `${String(e164).replace(/^\+/, '')}@s.whatsapp.net`;
    const content = kind === 'image' ? { image: data, mimetype: mime, ...(caption ? { caption } : {}) } : { document: data, mimetype: mime, fileName: name || 'document', ...(caption ? { caption } : {}) };
    const msg = await withTimeout(this.sock.sendMessage(jid, content), 120_000, 'Sending timed out');
    const id = msg?.key?.id;
    if (!id) throw new Error('WhatsApp did not confirm the file');
    return id;
  }
}

// --- chat view -----------------------------------------------------------------

Object.assign(WhatsAppClient.prototype, {
  // Sends a text to a chat (phone or LID JID). Resolves with the message id.
  async sendToChat(jid, text) {
    this.requireOpen();
    if (!isPersonJid(jid)) throw new Error('Only one-to-one chats are supported.');
    const msg = await withTimeout(this.sock.sendMessage(jid, { text }), 30_000, 'Sending timed out');
    const id = msg?.key?.id;
    if (!id) throw new Error('WhatsApp did not confirm the message');
    return { id, ts: toMs(msg.messageTimestamp) || Date.now() };
  },

  // Read receipts for messages the user has now seen (as WhatsApp Web does).
  async markRead(jid, ids) {
    this.requireOpen();
    if (!ids.length) return;
    await withTimeout(this.sock.readMessages(ids.map((id) => ({ remoteJid: jid, id, fromMe: false }))), 15_000, 'WhatsApp did not answer in time');
  },

  // The contact's profile picture as a data: URL (the window only shows
  // local images), or null when they don't share one.
  async avatar(jid) {
    this.requireOpen();
    let url;
    try {
      url = await this.sock.profilePictureUrl(jid, 'preview', 15_000);
    } catch {
      return null; // not set, or hidden by the contact's privacy settings
    }
    if (!url || !/^https:\/\/[^/]*\.whatsapp\.net\//.test(url)) return null;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !/^image\/(jpeg|png|webp)/.test(type)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 200_000) return null;
    return `data:${type.split(';')[0]};base64,${buf.toString('base64')}`;
  },

  // Asks the phone for older messages of a chat; they arrive later as
  // 'chat-messages' (WhatsApp decides how many, if any).
  async fetchHistory(jid, oldest, count = 50) {
    this.requireOpen();
    await withTimeout(this.sock.fetchMessageHistory(count, { remoteJid: jid, id: oldest.id, fromMe: oldest.fromMe }, Math.floor(oldest.ts / 1000)), 20_000, 'WhatsApp did not answer in time');
  },
});

function chatMeta(c) {
  return { jid: c.id, alt: c.pnJid || c.phoneNumber || null, name: c.name || null, unread: Number.isInteger(c.unreadCount) ? Math.max(0, c.unreadCount) : null, lastTs: toMs(c.conversationTimestamp) };
}

function contactMeta(c) {
  // name: as saved in the phone's address book; notify: the contact's own WhatsApp name.
  return { jid: c.id, alt: c.phoneNumber || c.jid || null, name: c.name || c.notify || c.verifiedName || null, savedName: c.name || null, pushName: c.notify || null };
}

function withTimeout(p, ms, text) {
  let t;
  return Promise.race([p, new Promise((_, rej) => (t = setTimeout(() => rej(new Error(text)), ms)))]).finally(() => clearTimeout(t));
}

module.exports = { WhatsAppClient, silentLogger };
