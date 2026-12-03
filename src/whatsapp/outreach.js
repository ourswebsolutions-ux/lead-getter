'use strict';

// Outreach campaigns: an introduction of one or more messages (message 1 is
// required; the user adds the others) to verified WhatsApp leads, sent
// automatically by a persistent, rate-limited scheduler.
//
// Each message can have several variations, rotated between contacts (the
// least used one next, never the same one twice in a row when there are
// more). Links are added to one message, and voice files are sent right
// after it, each as its own WhatsApp audio message.
//
// Timing: a contact's messages go a random 30-60 seconds apart; the next
// contact starts the campaign's interval (default 30 minutes, editable)
// after the previous contact's last message.
//
// Each campaign sends from its own WhatsApp account. Campaigns on different
// accounts run in parallel and never wait for each other; an account is
// used by one active campaign at a time.
//
// Safety rules (all enforced here, whatever the UI sends):
//   - one contact at a time per WhatsApp account; each campaign has its own
//     daily limit (unique contacts, 15 by default) and interval;
//   - each stage, and each voice file of it, is reserved in the database
//     before it is sent, so nothing is sent twice (retries, restarts,
//     duplicate events, resets);
//   - someone messaged in any campaign is never messaged by another one
//     unless that campaign explicitly allows previously contacted people;
//     opt-outs are never messaged, whatever the settings;
//   - nothing is sent in the recipient's quiet hours or outside the
//     campaign's dates;
//   - a reply is recorded and the contact's remaining messages still go (the
//     user stops a campaign or a contact by hand); an opt-out ("stop", "not
//     interested"...) stops that contact for good; WhatsApp refusals pause
//     the campaign;
//   - live sending needs the user's explicit acknowledgement of WhatsApp's
//     rules on automated messages. Test runs send nothing.

const { isRetired, retiredKey, categoryOf, bornBefore } = require('../database/category-campaigns');
const { EventEmitter } = require('node:events');
const { DEFAULT_TEMPLATES, render, validateTemplates, normalizeTemplates, variationsOf, validateLinks, withLinks, isOptOut, cleanBusiness, extractName } = require('./templates');
const { eligibleContacts, isVerified } = require('./eligibility');

// The daily limit has no fixed maximum (15 is only the default).
const LIMITS = { interval: { min: 1, max: 1440 }, capMin: 1, capMax: null, voices: 10, links: 10 };
const CAP_SANITY = 100_000;
const DEFAULT_CAP = 15;
const DEFAULT_INTERVAL = 30; // minutes between contacts, for new campaigns (editable)
const DEFAULT_CONFIG = {
  templates: DEFAULT_TEMPLATES.slice(0, 1), // message 1 only; more are added by the user
  interval: DEFAULT_INTERVAL,
  accountId: 'primary', // the WhatsApp account it sends from
  dailyCap: DEFAULT_CAP,
  links: [], // [{ title, url }], added below the message of attachStep
  voices: [], // [{ id, name, mime, size, ptt }], sent right after that message
  media: [], // [{ id, name, mime, size, kind: 'image' | 'document' }], sent after the voice files
  aiWrite: false, // one message per contact, written by the AI from aiPrompt and the business's details
  aiExtra: [], // AI mode: the user's own messages ({name} / {business} allowed), sent right after the AI's message
  aiPrompt: '',
  // Who writes the AI messages: 'api' (the model chosen in Settings) or
  // 'claude' (Claude, from the lead's details and aiPrompt).
  writer: 'api',
  // AI follow-ups (AI writing only): days after the previous message, sent
  // only while the contact has not replied; written by the AI from the
  // earlier messages.
  followups: { on: false, days: [3, 7] },
  attachStep: null, // the message links and voice files go with (null: the last one)
  quietStart: 21,
  quietEnd: 9,
  test: true,
  startDate: null, // YYYY-MM-DD, this computer's calendar; null = no limit
  endDate: null,
  allowPrevious: false, // also people messaged before (never opt-outs)
  filters: { categories: [], from: null, to: null }, // last lead selection, for convenience
};
const MIN = 60_000;
// Between one contact's consecutive messages: a random 30-60 seconds (not
// between different contacts: that is the campaign's interval).
const STAGE_GAP = 30_000;
const STAGE_GAP_MAX = 60_000;
const SYNC_EVERY = 60_000; // category campaigns look for new eligible leads
// Definite failures are retried automatically: 3 attempts in all, the
// second after an hour, the third after six hours. Uncertain sends never.
const MAX_ATTEMPTS = 3;
const RETRY_AFTER = [60 * 60_000, 6 * 60 * 60_000];
const ACK_KEY = 'outreach.ack';
const DEFAULT_INTERVAL_KEY = 'outreach.defaultInterval';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Messages per contact: the campaign's messages, or one written by the AI.
const stagesOf = (cfg) => (cfg.aiWrite ? 1 : cfg.templates.length);
// AI follow-ups after the first message (days apart, each one written by the AI).
const followupDays = (cfg) => (cfg.aiWrite && cfg.followups?.on ? (cfg.followups.days || []).slice(0, 3) : []);
const DAY_MS = 24 * 60 * MIN;

// Recipient time zone from the country calling code (one-zone countries).
const ZONES = [
  ['92', 'Asia/Karachi'], ['971', 'Asia/Dubai'], ['966', 'Asia/Riyadh'], ['974', 'Asia/Qatar'], ['968', 'Asia/Muscat'], ['965', 'Asia/Kuwait'],
  ['973', 'Asia/Bahrain'], ['91', 'Asia/Kolkata'], ['880', 'Asia/Dhaka'], ['44', 'Europe/London'], ['353', 'Europe/Dublin'], ['49', 'Europe/Berlin'],
  ['33', 'Europe/Paris'], ['34', 'Europe/Madrid'], ['39', 'Europe/Rome'], ['31', 'Europe/Amsterdam'], ['90', 'Europe/Istanbul'], ['86', 'Asia/Shanghai'],
  ['60', 'Asia/Kuala_Lumpur'], ['65', 'Asia/Singapore'], ['27', 'Africa/Johannesburg'], ['20', 'Africa/Cairo'], ['94', 'Asia/Colombo'], ['977', 'Asia/Kathmandu'],
];
function timeZoneOf(phone) {
  const digits = String(phone || '').replace(/^\+/, '');
  const hit = ZONES.filter(([cc]) => digits.startsWith(cc)).sort((a, b) => b[0].length - a[0].length)[0];
  return hit ? hit[1] : null; // null: this computer's time zone
}

function hourIn(ms, zone) {
  const opts = { hour: 'numeric', hourCycle: 'h23', ...(zone ? { timeZone: zone } : {}) };
  return Number(new Intl.DateTimeFormat('en-GB', opts).format(new Date(ms)));
}

function inQuietHours(hour, start, end) {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

// The sender's local calendar day: the daily cap resets at local midnight.
function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The message links and voice files go with: the chosen one, or the last.
function attachOf(cfg) {
  const n = (cfg.templates || []).length || 1;
  return Number.isInteger(cfg.attachStep) && cfg.attachStep >= 1 ? Math.min(cfg.attachStep, n) : n;
}

function errorText(err) {
  return String(err?.message || err || 'unknown error').split('\n')[0].slice(0, 300);
}

// WhatsApp refusing messages (rate limits, restrictions, bans): automation
// stops instead of trying to get around it.
function isRestriction(err) {
  const code = err?.output?.statusCode ?? err?.data?.code ?? err?.code;
  return [401, 403, 405, 429, 463, 479].includes(Number(code)) || /rate.?over.?limit|not.?authori[sz]ed|forbidden|banned|restricted|spam|too many|blocked|logged.?out/i.test(errorText(err));
}

function isTimeout(err) {
  return /timed out|timeout/i.test(errorText(err));
}

// AI mode: up to 5 messages of the user's own, each up to 1000 characters.
const cleanExtra = (list) => (Array.isArray(list) ? list : []).map((t) => String(t ?? '').replace(/\r\n/g, '\n').slice(0, 1000)).slice(0, 5);

class Outreach extends EventEmitter {
  // store: OutreachStore; state: { get(key), set(key, value) } (app_state);
  // transport: { ready(accountId) -> bool, send(phone, text, accountId) -> Promise<{ id }>,
  //   sendAudio(phone, voice, accountId) -> Promise<{ id }>, hasAccount(accountId) -> bool };
  // audio: { info(id) -> { id, name, mime, size, ptt } | null } (the saved voice files);
  // details(contact) -> { business } (the lead's business name);
  // canSend() -> Promise<bool> (an active plan; test campaigns don't need one).
  // leads(filter) -> LeadStore.listLeads(filter) rows (for category campaigns);
  // nameFor(lead) -> the name to use for a lead added automatically.
  constructor({ store, state, transport, audio = { info: () => null }, files = { info: () => null }, facts = () => ({}), writer = null, details = () => ({}), canSend = async () => true, clock = () => Date.now(), random = Math.random, zoneOf = timeZoneOf, tickMs = 30_000, leads = () => [], nameFor = (lead) => extractName(lead.name) }) {
    super();
    Object.assign(this, { store, state, transport, audio, files, facts, writer, details, canSend, clock, random, zoneOf, tickMs, leads, nameFor });
    this.syncedAt = new Map(); // campaign id -> last queue sync
    this.busyKeys = new Set(); // WhatsApp accounts (lanes) sending right now
    this.ticking = false;
    this.timer = null;
    this.waiting = new Map(); // campaign id -> reason
    this.aiFailures = new Map();
    // The AI's message for each contact: written once, kept, reused on retries.
    this.store.db.exec('CREATE TABLE IF NOT EXISTS outreach_ai_texts (campaign_id INTEGER NOT NULL, phone TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (campaign_id, phone))');
    // AI follow-ups, written ahead or when due; stage 2, 3, 4 (message 1 is outreach_ai_texts).
    this.store.db.exec('CREATE TABLE IF NOT EXISTS outreach_ai_followups (campaign_id INTEGER NOT NULL, phone TEXT NOT NULL, stage INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (campaign_id, phone, stage))');
  }

  aiFollowupOf(id, phone, stage) {
    return this.store.db.prepare('SELECT text FROM outreach_ai_followups WHERE campaign_id = ? AND phone = ? AND stage = ?').get(id, phone, stage)?.text || null;
  }

  // The messages already sent to a contact by this campaign (their text).
  sentTexts(id, phone, beforeStage) {
    return this.store.db.prepare("SELECT body FROM outreach_sends WHERE campaign_id = ? AND phone = ? AND stage < ? AND part = 0 AND body IS NOT NULL AND status IN ('sent', 'delivered', 'read') ORDER BY stage").all(id, phone, beforeStage).map((r) => r.body);
  }

  // An AI follow-up (stage 2+): written from the earlier messages, kept for the send.
  async aiFollowup(st, contact, stage, { save = true } = {}) {
    const kept = this.aiFollowupOf(st.id, contact.phone, stage);
    if (kept) return kept;
    if (!this.writer || (st.config.writer !== 'claude' && this.writerReady && !this.writerReady())) throw Object.assign(new Error('no AI key is saved (Settings > AI)'), { code: 'no_key' });
    const earlier = this.sentTexts(st.id, contact.phone, stage);
    const text = String((await this.writer({ instructions: st.config.aiPrompt, claude: st.config.writer === 'claude', leadId: contact.leadId ?? null, business: this.facts(contact), sender: { name: this.senderName?.(st.config.accountId) || '' }, followup: { step: stage - 1, earlier } })) || '').trim().slice(0, 3000);
    if (text.length < 5) throw Object.assign(new Error('the AI did not write a usable follow-up'), { code: 'ai_empty' });
    if (save) this.store.db.prepare('INSERT INTO outreach_ai_followups (campaign_id, phone, stage, text, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (campaign_id, phone, stage) DO NOTHING').run(st.id, contact.phone, stage, text, this.clock());
    return save ? this.aiFollowupOf(st.id, contact.phone, stage) || text : text;
  }



  aiTextOf(id, phone) {
    return this.store.db.prepare('SELECT text FROM outreach_ai_texts WHERE campaign_id = ? AND phone = ?').get(id, phone)?.text || null;
  }

  // The AI's WhatsApp message for a contact (save: keep it for the send).
  async aiMessage(st, contact, { save = true } = {}) {
    const kept = save ? this.aiTextOf(st.id, contact.phone) : null;
    if (kept) return kept;
    const claude = st.config.writer === 'claude';
    if (!this.writer || (!claude && this.writerReady && !this.writerReady())) throw Object.assign(new Error('no AI key is saved (Settings > AI)'), { code: 'no_key' });
    const text = String((await this.writer({ instructions: st.config.aiPrompt, claude, leadId: contact.leadId ?? null, business: this.facts(contact), sender: { name: this.senderName?.(st.config.accountId) || '' } })) || '').trim().slice(0, 3000);
    if (text.length < 5) throw Object.assign(new Error('the AI did not write a usable message'), { code: 'ai_empty' });
    if (save) this.store.db.prepare('INSERT INTO outreach_ai_texts (campaign_id, phone, text, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (campaign_id, phone) DO NOTHING').run(st.id, contact.phone, text, this.clock());
    return save ? this.aiTextOf(st.id, contact.phone) || text : text;
  }

  // --- campaigns -----------------------------------------------------------------

  load(id) {
    const c = this.store.campaign(id);
    if (!c) return null;
    const config = { ...DEFAULT_CONFIG, ...c.config, filters: { ...DEFAULT_CONFIG.filters, ...(c.config.filters || {}) } };
    // Campaigns from earlier versions had a 45-60 minute range: they keep its start.
    if (c.config.interval == null) config.interval = Number.isInteger(c.config.intervalMin) ? c.config.intervalMin : DEFAULT_INTERVAL;
    delete config.intervalMin;
    delete config.intervalMax;
    config.templates = normalizeTemplates(config.templates);
    config.attachStep = attachOf(config);
    config.links = Array.isArray(config.links) ? config.links : [];
    config.voices = Array.isArray(config.voices) ? config.voices : [];
    config.media = Array.isArray(config.media) ? config.media : [];
    config.aiWrite = Boolean(config.aiWrite);
    config.aiPrompt = typeof config.aiPrompt === 'string' ? config.aiPrompt : '';
    config.aiExtra = cleanExtra(config.aiExtra);
    return { ...c, config };
  }

  // The interval new campaigns start with (saved; 30 minutes by default).
  defaultInterval() {
    const v = Number(this.state.get(DEFAULT_INTERVAL_KEY));
    return Number.isInteger(v) && v >= LIMITS.interval.min && v <= LIMITS.interval.max ? v : DEFAULT_INTERVAL;
  }

  setDefaultInterval(minutes) {
    const v = Number(minutes);
    if (!Number.isInteger(v) || v < LIMITS.interval.min || v > LIMITS.interval.max) return { ok: false, error: `The interval must be between ${LIMITS.interval.min} and ${LIMITS.interval.max} minutes.` };
    this.state.set(DEFAULT_INTERVAL_KEY, v);
    this.emit('change', {});
    return { ok: true, interval: v };
  }

  // The lane a campaign sends in: its WhatsApp account (a test run sends nothing: its own lane).
  laneOf(st) {
    return st.config.test ? `test:${st.id}` : `wa:${st.config.accountId || 'primary'}`;
  }

  laneIds(st) {
    if (st.config.test) return [st.id];
    const lane = this.laneOf(st);
    return this.store.campaigns().filter((c) => this.laneOf(this.load(c.id)) === lane).map((c) => c.id);
  }

  save(st) {
    this.store.saveCampaign(st, this.clock());
    this.emit('change', { id: st.id });
  }

  create(name) {
    const clean = String(name || '').trim().slice(0, 60) || `Campaign ${this.store.campaigns().length + 1}`;
    const id = this.store.createCampaign(clean, { ...DEFAULT_CONFIG, interval: this.defaultInterval() }, this.clock());
    this.emit('change', { id });
    return { ok: true, id };
  }

  remove(ids) {
    const list = this.idList(ids);
    if (!list.length) return { ok: false, error: 'Select a campaign first.' };
    for (const id of list) this.store.deleteCampaign(id);
    for (const id of list) this.waiting.delete(id);
    this.emit('change', {});
    return { ok: true, deleted: list.length };
  }

  reset(ids) {
    const list = this.idList(ids);
    if (!list.length) return { ok: false, error: 'Select a campaign first.' };
    for (const id of list) {
      this.store.resetCampaign(id, this.clock());
      this.waiting.delete(id);
    }
    this.emit('change', {});
    return { ok: true, reset: list.length };
  }

  idList(ids) {
    const known = new Set(this.store.campaigns().map((c) => c.id));
    return [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number))].filter((id) => known.has(id));
  }

  // A handle with the per-campaign operations.
  campaign(id) {
    const self = this;
    const has = () => Boolean(self.store.campaign(id));
    const call = (fn) => (...args) => (has() ? fn(...args) : { ok: false, error: 'That campaign no longer exists.' });
    return {
      id,
      load: () => self.load(id),
      configure: call((patch) => self.configure(id, patch)),
      start: call((opts) => self.start(id, opts)),
      pause: call((reason) => self.pause(id, reason)),
      resume: call(() => self.resume(id)),
      stop: call(() => self.stop(id)),
      addLeads: call((list) => self.addLeads(id, list)),
      setName: call((phone, name) => self.setName(id, phone, name)),
      exclude: call((phone) => self.exclude(id, phone)),
      include: call((phone) => self.include(id, phone)),
      removeContact: call((phone) => self.removeContact(id, phone)),
      optOut: (phone, reason) => self.optOut(phone, reason),
      contact: (phone) => self.store.contact(id, phone),
      contacts: () => self.store.contacts(id),
      setContact: (phone, fields) => self.store.setContact(id, phone, fields, self.clock()),
      sends: ({ test } = {}) => self.store.sends({ campaignId: id, test }),
      preview: (contact) => self.preview(contact),
      snapshot: () => self.snapshot(id),
    };
  }

  // --- category campaigns ------------------------------------------------------
  //
  // One campaign per lead category ('<category id>' or 'none'). Switched ON,
  // it fills its own queue with the category's eligible leads (confirmed on
  // WhatsApp, never messaged by any campaign, not opted out) and keeps
  // adding new ones as they are found and verified.

  categoryCampaign(category, name) {
    const key = String(category);
    const found = this.store.campaignForCategory(key);
    if (found) return found.id;
    const id = this.store.createCampaign(String(name || 'Category campaign').slice(0, 60), { ...DEFAULT_CONFIG, interval: this.defaultInterval() }, this.clock(), key);
    this.emit('change', { id });
    return id;
  }

  // names: Map(category key -> name, or { name, createdAt }), the
  // categories that exist now. A renamed category renames its campaign,
  // unless the user named the campaign (config.ownName). The campaign of a
  // category that is gone is retired; so is one made before its category
  // existed (it belonged to a deleted category whose id was given again).
  syncCategoryNames(names) {
    for (const c of this.store.campaigns()) {
      if (!c.category || isRetired(c.category)) continue;
      const cat = categoryOf(names, c.category);
      if (!cat || bornBefore(c.createdAt, cat.createdAt)) {
        this.retire(c);
        continue;
      }
      const name = cat.name.slice(0, 60);
      if (c.name === name || c.config.ownName) continue;
      this.store.renameCampaign(c.id, name);
      this.emit('change', { id: c.id });
    }
  }

  // Its category is gone: stopped and hidden (its sends stay in the history,
  // so nobody it messaged is messaged again as new).
  retire(c) {
    if (c.status !== 'stopped') this.stop(c.id);
    this.waiting.delete(c.id);
    this.store.setCampaignCategory(c.id, retiredKey(c.id));
    this.emit('change', { id: c.id });
  }

  // --- categories waiting in the search queue ----------------------------------
  //
  // A search added to the Leads tab's queue makes its category's campaign at
  // once, marked queued, so its messages and settings can be prepared before
  // any lead exists. Switched ON (armed: the WhatsApp account chosen), it
  // starts by itself when its search finds the first leads, and sends them
  // in real time. Queued campaigns share their WhatsApp account with the
  // account's other campaigns: they take turns, and the account never sends
  // faster than one campaign would (runLane, spaceOthers).

  // The live campaign already using this campaign's account (shared ones neither block nor are blocked).
  otherOnAccount(st) {
    if (st.config.shared) return null;
    const mine = st.config.accountId || 'primary';
    return (
      this.store.campaigns().find((c) => {
        if (c.id === st.id || !['running', 'paused'].includes(c.status)) return false;
        const o = this.load(c.id).config;
        return !o.test && !o.shared && (o.accountId || 'primary') === mine;
      }) || null
    );
  }

  queueCategory(category, name) {
    const id = this.categoryCampaign(category, name);
    const st = this.load(id);
    // Already on (running or switched on): it picks up the new leads by itself.
    if (st.status !== 'stopped' || st.config.queued) return { ok: true, id };
    st.config.queued = true;
    st.config.shared = true;
    this.save(st);
    return { ok: true, id };
  }

  // Taken out of the search queue before it ran: back to an ordinary campaign, OFF.
  unqueueCategory(category) {
    const found = this.store.campaignForCategory(String(category));
    if (!found) return { ok: true };
    const st = this.load(found.id);
    if (!st.config.queued) return { ok: true };
    st.config.queued = false;
    st.config.shared = false;
    if (st.status === 'paused' && st.pauseReason === 'queued') {
      st.status = 'stopped';
      st.pauseReason = null;
    }
    this.save(st);
    return { ok: true };
  }

  arm(st, { acknowledge = false } = {}) {
    const errors = Outreach.checkConfig(st.config);
    if (errors.length) return { ok: false, id: st.id, error: `Set up the campaign first: ${errors.join(' ')}` };
    if (!st.config.test && !this.acknowledged() && !acknowledge) return { ok: false, id: st.id, error: 'Confirm that you accept WhatsApp’s rules on automated messages before sending for real.', needsAcknowledgement: true };
    if (!st.config.test && !this.acknowledged()) this.state.set(ACK_KEY, this.clock());
    st.status = 'paused';
    st.pauseReason = 'queued';
    this.save(st);
    this.syncQueue(st.id, this.clock(), true);
    return { ok: true, id: st.id, armed: true, snapshot: this.snapshot(st.id) };
  }

  // Its search found leads: an armed queued campaign starts sending.
  startQueued(category) {
    const found = this.store.campaignForCategory(String(category));
    if (!found) return { ok: false };
    const st = this.load(found.id);
    if (!st.config.queued || st.status !== 'paused' || st.pauseReason !== 'queued') return { ok: false };
    st.config.queued = false;
    this.save(st);
    const r = this.start(st.id);
    if (!r.ok) {
      const back = this.load(st.id);
      back.status = 'paused';
      back.pauseReason = 'not_started';
      this.save(back);
      this.emit('event', { type: 'queued_failed', id: st.id, name: st.name, error: r.error });
    } else this.emit('event', { type: 'queued_started', id: st.id, name: st.name });
    return r;
  }

  setCategoryEnabled(category, name, on, opts = {}) {
    const id = this.categoryCampaign(category, name);
    if (!on) {
      // Stops scheduling; a message already being sent finishes and is recorded.
      const r = this.stop(id);
      this.waiting.delete(id);
      return { ...r, id };
    }
    // ON switches the category on: its queue fills, but nothing is sent until Start.
    const st = this.load(id);
    if (opts.accountId) {
      if (this.transport.hasAccount && !this.transport.hasAccount(opts.accountId)) return { ok: false, error: 'That WhatsApp account is no longer connected to Lead Finder.' };
      st.config.accountId = String(opts.accountId).slice(0, 40);
    }
    // A category waiting in the search queue: ON gets it ready; it starts
    // by itself when its search finds leads (startQueued).
    if (st.config.queued && st.status === 'stopped') return this.arm(st, opts);
    // One active campaign per WhatsApp account (as when starting).
    if (!st.config.test) {
      const other = this.otherOnAccount(st);
      if (other) return { ok: false, error: `This WhatsApp account is already used by the campaign “${other.name}”. Choose another account, or stop that campaign first.`, accountInUse: true };
    }
    if (st.status !== 'running' && st.status !== 'paused') {
      st.status = 'paused';
      st.pauseReason = 'not_started';
    }
    this.save(st);
    this.syncQueue(id, this.clock(), true);
    this.emit('change', { id });
    return { ok: true, id, snapshot: this.snapshot(id) };
  }

  // Adds the category's new eligible leads to the campaign's queue.
  syncQueue(id, now = this.clock(), force = false) {
    const st = this.load(id);
    if (!st?.category) return 0;
    if (!force && now - (this.syncedAt.get(id) || 0) < SYNC_EVERY) return 0;
    this.syncedAt.set(id, now);
    const leads = this.leads({ category: st.category });
    const { eligible } = eligibleContacts({ leads, store: this.store, campaign: st, filters: { categories: [st.category] } });
    // Oldest leads first (the order they were collected in).
    const when = new Map(leads.map((l) => [l.id, l.discoveredAt || '']));
    const list = eligible
      .filter((l) => !l.inCampaign)
      .sort((a, b) => String(when.get(a.id)).localeCompare(String(when.get(b.id))) || a.id - b.id)
      .map((l) => ({ phone: l.phone, leadId: l.id, name: this.nameFor(l) }));
    if (!list.length) return 0;
    const r = this.store.addContacts(id, list, { allowPrevious: st.config.allowPrevious }, now);
    if (r.added) this.emit('change', { id });
    return r.added;
  }

  // Leads of each category: Seen (a campaign message was sent), Unseen and
  // confirmed on WhatsApp (can be messaged), Unseen and not (yet) confirmed.
  categoryStats() {
    const out = {};
    for (const l of this.leads()) {
      const key = l.categoryId == null ? 'none' : String(l.categoryId);
      const s = (out[key] ||= { leads: 0, seen: 0, unseenVerified: 0, unseenNotVerified: 0, optedOut: 0 });
      s.leads++;
      if (l.campaign === 'seen') s.seen++;
      else if (l.phone && this.store.isOptedOut(l.phone)) s.optedOut++;
      else if (isVerified(l)) s.unseenVerified++;
      else s.unseenNotVerified++;
    }
    return out;
  }

  // --- configuration ---------------------------------------------------------

  static checkConfig(c) {
    const errors = validateTemplates(c.templates);
    if (c.aiWrite && !String(c.aiPrompt || '').trim()) errors.push('Write the prompt for the AI (what you offer, the tone, the language).');
    if (c.followups?.on && (!Array.isArray(c.followups.days) || !c.followups.days.length || c.followups.days.some((d) => !Number.isInteger(d) || d < 1 || d > 60))) errors.push('Follow-ups: each one between 1 and 60 days after the previous message.');
    const int = (v) => Number.isInteger(v);
    if (!int(c.interval) || c.interval < LIMITS.interval.min || c.interval > LIMITS.interval.max) errors.push(`The interval must be between ${LIMITS.interval.min} and ${LIMITS.interval.max} minutes.`);
    if (!int(c.dailyCap) || c.dailyCap < LIMITS.capMin || c.dailyCap > CAP_SANITY) errors.push('The daily limit must be a whole number of contacts, at least 1.');
    if (!Number.isInteger(c.attachStep) || c.attachStep < 1 || c.attachStep > (c.templates || []).length) errors.push('Choose the message the links and voice files go with.');
    if (!Array.isArray(c.links) || c.links.length > LIMITS.links) errors.push(`Up to ${LIMITS.links} links.`);
    else errors.push(...validateLinks(c.links).errors);
    if (!Array.isArray(c.voices) || c.voices.length > LIMITS.voices) errors.push(`Up to ${LIMITS.voices} voice files.`);
    if (!int(c.quietStart) || !int(c.quietEnd) || c.quietStart < 0 || c.quietStart > 23 || c.quietEnd < 0 || c.quietEnd > 23) errors.push('Sending hours must be whole hours (0-23).');
    else {
      const open = Array.from({ length: 24 }, (_, h) => h).filter((h) => !inQuietHours(h, c.quietStart, c.quietEnd)).length;
      if (open < 4) errors.push('Allow at least 4 sending hours a day.');
    }
    if ((c.startDate && !DATE.test(c.startDate)) || (c.endDate && !DATE.test(c.endDate))) errors.push('Dates must be YYYY-MM-DD.');
    else if (c.startDate && c.endDate && c.startDate > c.endDate) errors.push('The end date is before the start date.');
    return errors;
  }

  configure(id, patch) {
    const st = this.load(id);
    if (st.status === 'running') return { ok: false, error: 'Pause the campaign before changing its settings.' };
    const config = { ...st.config, ...patch };
    // Set by the search queue only.
    config.queued = Boolean(st.config.queued);
    config.shared = Boolean(st.config.shared);
    config.templates = normalizeTemplates(config.templates);
    for (const k of ['interval', 'dailyCap', 'quietStart', 'quietEnd']) config[k] = Number(config[k]);
    // Messages removed: the links and voice files move to the last one left.
    config.attachStep = config.attachStep == null ? null : Number(config.attachStep);
    if (Number.isInteger(config.attachStep) && config.attachStep > config.templates.length && patch.attachStep === undefined) config.attachStep = null;
    config.attachStep = config.attachStep === null ? config.templates.length : config.attachStep;
    // Links as entered (checked below); voice files only those saved in the app, with their saved details.
    if (Array.isArray(config.links)) config.links = config.links.map((l) => ({ title: String(l?.title ?? ''), url: String(l?.url ?? '') }));
    const linkCheck = validateLinks(config.links);
    if (!linkCheck.errors.length) config.links = linkCheck.links;
    if (!Array.isArray(config.voices)) config.voices = [];
    const voices = [];
    for (const v of config.voices) {
      const info = this.audio.info(typeof v === 'string' ? v : v?.id);
      if (!info) return { ok: false, error: `The voice file “${v?.name || v}” is no longer available. Remove it and attach it again.` };
      if (!voices.some((x) => x.id === info.id)) voices.push({ id: info.id, name: info.name, mime: info.mime, size: info.size, ptt: Boolean(info.ptt) });
    }
    config.voices = voices;
    // Images and documents: only files saved in the app (FileLibrary).
    const media = [];
    for (const m of Array.isArray(config.media) ? config.media : []) {
      const info = this.files.info(typeof m === 'string' ? m : m?.id);
      if (!info || !['image', 'document'].includes(info.kind)) return { ok: false, error: `The file “${m?.name || m}” is no longer available. Remove it and attach it again.` };
      if (!media.some((x) => x.id === info.id)) media.push({ id: info.id, name: info.name, mime: info.mime, size: info.size, kind: info.kind });
    }
    if (media.length > LIMITS.voices) return { ok: false, error: `Up to ${LIMITS.voices} images and documents.` };
    config.media = media;
    delete config.intervalMin;
    delete config.intervalMax;
    config.accountId = typeof config.accountId === 'string' && config.accountId ? config.accountId.slice(0, 40) : 'primary';
    config.test = Boolean(config.test);
    config.allowPrevious = Boolean(config.allowPrevious);
    config.aiWrite = Boolean(config.aiWrite);
    config.aiPrompt = String(config.aiPrompt || '').slice(0, 4000);
    config.aiExtra = cleanExtra(config.aiExtra).filter((t) => t.trim()); // empty boxes are dropped
    config.writer = config.writer === 'claude' ? 'claude' : 'api';
    const fu = config.followups || {};
    config.followups = { on: fu.on === true, days: (Array.isArray(fu.days) ? fu.days : [3, 7]).map(Number).slice(0, 3) };
    config.startDate = config.startDate || null;
    config.endDate = config.endDate || null;
    const f = config.filters || {};
    config.filters = {
      categories: Array.isArray(f.categories) ? f.categories.map(String).slice(0, 100) : [],
      from: f.from && DATE.test(f.from) ? f.from : null,
      to: f.to && DATE.test(f.to) ? f.to : null,
    };
    const errors = Outreach.checkConfig(config);
    if (errors.length) return { ok: false, error: errors.join(' ') };
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 60) : st.name;
    if (!name) return { ok: false, error: 'Give the campaign a name.' };
    delete config.name;
    // A name the user typed stays when the category is renamed.
    config.ownName = name !== st.name ? true : Boolean(st.config.ownName);
    if (st.config.test && !config.test) this.store.clearTest(id, stagesOf(config)); // switching to live: forget simulated progress
    // Fewer messages than a contact already got: their sequence is complete.
    for (const c of this.store.contacts(id)) if (c.state === 'active' && c.stage >= stagesOf(config)) this.store.setContact(id, c.phone, { state: 'done' }, this.clock());
    this.save({ ...st, name, config });
    return { ok: true, snapshot: this.snapshot(id) };
  }

  // --- controls ---------------------------------------------------------------

  acknowledged() {
    return Boolean(this.state.get(ACK_KEY));
  }

  // accountId: the WhatsApp account to send from (asked when the campaign starts).
  start(id, { acknowledge = false, accountId } = {}) {
    const st = this.load(id);
    if (accountId) {
      if (this.transport.hasAccount && !this.transport.hasAccount(accountId)) return { ok: false, error: 'That WhatsApp account is no longer connected to Lead Finder.' };
      st.config.accountId = String(accountId).slice(0, 40);
    }
    const errors = Outreach.checkConfig(st.config);
    if (errors.length) return { ok: false, error: errors.join(' ') };
    if (!st.category && !this.store.contacts(id).some((c) => ['queued', 'active'].includes(c.state))) return { ok: false, error: 'Add verified leads to the campaign first.' };
    // One active campaign per WhatsApp account (campaigns on different accounts run in parallel).
    if (!st.config.test) {
      const other = this.otherOnAccount(st);
      if (other) return { ok: false, error: `This WhatsApp account is already used by the campaign “${other.name}”. Choose another account, or stop that campaign first.`, accountInUse: true };
    }
    if (!st.config.test && !this.acknowledged() && !acknowledge) return { ok: false, error: 'Confirm that you accept WhatsApp’s rules on automated messages before sending for real.', needsAcknowledgement: true };
    if (!st.config.test && !this.acknowledged()) this.state.set(ACK_KEY, this.clock());
    st.status = 'running';
    st.pauseReason = null;
    st.failures = 0;
    // A contact whose sequence was interrupted (pause, stop, restart) is
    // finished first, a minute after their last message; otherwise the next
    // contact waits the full gap after the last campaign message (any
    // campaign).
    const now = this.clock();
    const current = this.current(st);
    if (current) st.nextDueAt = Math.max(now, (current.lastSentAt || 0) + STAGE_GAP);
    else {
      st.current = null;
      const last = this.store.lastSendAt(st.config.test, this.laneIds(st));
      st.nextDueAt = Math.max(now, last ? last + this.contactGap(st.config) : 0);
    }
    this.save(st);
    this.kick();
    return { ok: true, snapshot: this.snapshot(id) };
  }

  pause(id, reason = 'user') {
    const st = this.load(id);
    if (st.status !== 'running') return { ok: true, snapshot: this.snapshot(id) };
    st.status = 'paused';
    st.pauseReason = reason;
    this.save(st);
    return { ok: true, snapshot: this.snapshot(id) };
  }

  resume(id) {
    const st = this.load(id);
    if (st.status !== 'paused') return { ok: false, error: 'The campaign is not paused.' };
    return this.start(id);
  }

  stop(id) {
    const st = this.load(id);
    st.status = 'stopped';
    st.pauseReason = null;
    this.save(st);
    return { ok: true, snapshot: this.snapshot(id) };
  }

  addLeads(id, list) {
    const st = this.load(id);
    const r = this.store.addContacts(id, list, { allowPrevious: st.config.allowPrevious }, this.clock());
    this.emit('change', { id });
    return { ok: true, ...r };
  }

  setName(id, phone, name) {
    const clean = name == null ? null : String(name).trim().slice(0, 40) || null;
    this.store.setContact(id, phone, { name: clean }, this.clock());
    this.emit('change', { id });
    return { ok: true };
  }

  exclude(id, phone) {
    if (!this.store.contact(id, phone)) return { ok: false, error: 'Not in the campaign.' };
    this.store.setContact(id, phone, { state: 'excluded', note: 'Excluded by you' }, this.clock());
    this.emit('change', { id });
    return { ok: true };
  }

  // Back into the queue: an excluded contact, or one whose last attempt
  // failed for certain. Uncertain sends are never retried automatically.
  include(id, phone) {
    const c = this.store.contact(id, phone);
    if (!c || !['excluded', 'failed', 'uncertain', 'replied', 'skipped'].includes(c.state)) return { ok: false, error: 'This contact can’t be resumed.' };
    if (this.store.isOptedOut(phone)) return { ok: false, error: 'This contact asked not to be messaged.' };
    if (c.stage === 0 && !this.load(id).config.allowPrevious && this.store.wasContacted(phone, id)) return { ok: false, error: 'Already contacted in another campaign. Allow previously contacted contacts in this campaign’s settings to message them again.' };
    this.store.setContact(id, phone, { state: c.stage === 0 ? 'queued' : c.stage >= stagesOf(this.load(id).config) ? 'done' : 'active', note: null, attempts: 0, retryAt: null }, this.clock());
    this.emit('change', { id });
    return { ok: true };
  }

  optOut(phone, reason = 'Marked by you') {
    this.store.optOut(phone, reason, this.clock());
    this.emit('change', {});
    return { ok: true };
  }

  removeContact(id, phone) {
    this.store.removeContact(id, phone);
    this.emit('change', { id });
    return { ok: true };
  }

  // --- WhatsApp events ----------------------------------------------------------

  // An incoming message. A reply is recorded in every campaign the contact
  // is in, and their remaining messages still go (the user can exclude the
  // contact or stop the campaign). An opt-out stops it for good.
  onIncoming({ phone, text }) {
    if (!phone) return;
    const entries = this.store.contactsByPhone(phone);
    if (isOptOut(text)) {
      this.store.optOut(phone, 'Asked not to be contacted', this.clock());
      if (entries.length) this.emit('replied', { phone, optOut: true, text, ...this.replyContext(entries) });
    } else {
      if (!entries.length) return;
      const now = this.clock();
      for (const c of entries) this.store.setContact(c.campaignId, phone, { repliedAt: now }, now);
      this.emit('replied', { phone, optOut: false, text, ...this.replyContext(entries) });
    }
    this.emit('change', {});
  }

  // The campaign a reply belongs to (the latest one that messaged the number).
  replyContext(entries) {
    const e = [...entries].sort((a, b) => (b.lastSentAt || 0) - (a.lastSentAt || 0))[0];
    const st = e && this.load(e.campaignId);
    const sent = e ? this.store.sends({ campaignId: e.campaignId, test: false, limit: 50 }).filter((x) => x.phone === e.phone && x.kind === 'text' && x.body).map((x) => x.body) : [];
    return { campaignId: e?.campaignId ?? null, campaignName: st?.name || null, accountId: st?.config.accountId || null, leadId: e?.leadId ?? null, name: e?.name || null, sent: sent.slice(-1)[0] || null };
  }

  // The user messaged a contact themselves (from the chat view).
  onManualMessage(phone) {
    let changed = false;
    for (const c of this.store.contactsByPhone(phone)) {
      if (!['queued', 'active'].includes(c.state)) continue;
      this.store.setContact(c.campaignId, phone, { state: 'replied', note: 'You are handling this conversation' }, this.clock());
      changed = true;
    }
    if (changed) this.emit('change', {});
  }

  onStatus(waId, status) {
    if (this.store.updateStatus(waId, status)) this.emit('change', {});
  }

  // --- scheduler -------------------------------------------------------------------

  init() {
    // A crash or forced quit during a send leaves a reservation: never resend it.
    this.store.settleInterrupted(this.clock() - 2 * MIN);
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    this.kick();
  }

  dispose() {
    clearInterval(this.timer);
    this.timer = null;
  }

  kick() {
    setTimeout(() => this.tick(), 0).unref?.();
  }

  setWaiting(id, reason) {
    if (this.waiting.get(id) === reason) return;
    this.waiting.set(id, reason);
    this.emit('change', { id });
  }

  // A random 30-60 seconds between one contact's messages; the campaign's interval between contacts.
  stageGap() {
    return STAGE_GAP + Math.round(this.random() * (STAGE_GAP_MAX - STAGE_GAP));
  }

  contactGap(cfg) {
    return Math.round(cfg.interval * MIN);
  }

  // The contact whose sequence is in progress, if it still is.
  current(st) {
    if (!st.current) return null;
    const c = this.store.contact(st.id, st.current);
    return c && c.state === 'active' && c.stage >= 1 && c.stage < stagesOf(st.config) ? c : null;
  }

  // Picks the next message. The contact in progress comes first (their next
  // message); otherwise a contact whose sequence was resumed, then new
  // contacts, within the daily cap and outside quiet hours.
  next(now, st) {
    const cfg = st.config;
    const day = dayOf(now);
    // Each campaign's own daily limit (unique contacts; a contact already
    // messaged today by this campaign doesn't count again).
    const used = this.store.recipientsOn(day, cfg.test, [st.id]);
    const allowed = (c) => this.store.messagedOn(c.phone, day, cfg.test, [st.id]) || used < cfg.dailyCap;
    const quiet = (c) => inQuietHours(hourIn(now, this.zoneOf(c.phone)), cfg.quietStart, cfg.quietEnd);
    const cur = this.current(st);
    if (cur) {
      // Finish this contact before anyone else (waiting if needed).
      if (quiet(cur)) return { reason: 'quiet_hours' };
      if (!allowed(cur)) return { reason: 'daily_cap' };
      return { contact: cur, stage: cur.stage + 1, day };
    }
    const contacts = this.store.contacts(st.id);
    const n = stagesOf(cfg);
    const resumed = contacts.filter((c) => c.state === 'active' && c.stage >= 1 && c.stage < n).sort((a, b) => a.lastSentAt - b.lastSentAt);
    const fresh = contacts.filter((c) => c.state === 'queued' && c.stage === 0);
    const retries = contacts.filter((c) => c.state === 'failed' && c.attempts < MAX_ATTEMPTS && c.retryAt && c.retryAt <= now && c.stage < n);
    // AI follow-ups due (days after the previous message), never after a reply.
    const days = followupDays(cfg);
    const follow = days.length ? contacts.filter((c) => c.state === 'done' && !c.repliedAt && c.stage >= 1 && c.stage <= days.length && (c.lastSentAt || 0) + days[c.stage - 1] * DAY_MS <= now).sort((a, b) => a.lastSentAt - b.lastSentAt) : [];
    let quietSeen = false;
    let capped = false;
    for (const c of [...resumed, ...retries, ...follow, ...fresh]) {
      if (this.store.isOptedOut(c.phone)) continue;
      if (quiet(c)) {
        quietSeen = true;
        continue;
      }
      if (!allowed(c)) {
        capped = true;
        continue;
      }
      return { contact: c, stage: c.stage + 1, day };
    }
    const waitingRetry = contacts.some((c) => c.state === 'failed' && c.attempts < MAX_ATTEMPTS && c.retryAt && c.stage < n);
    const followLater = days.length && contacts.some((c) => c.state === 'done' && !c.repliedAt && c.stage >= 1 && c.stage <= days.length);
    if (!resumed.length && !fresh.length && !retries.length && !follow.length) return { reason: waitingRetry ? 'retry_later' : followLater ? 'followups' : 'done' };
    return { reason: capped ? 'daily_cap' : quietSeen ? 'quiet_hours' : 'nothing_due' };
  }

  // Each WhatsApp account (lane) is served on its own: a slow send on one
  // never delays the others. Returns when this round's sends are done.
  tick() {
    if (this.ticking) return Promise.resolve();
    this.ticking = true;
    const launched = [];
    try {
      const running = this.store.campaigns().filter((c) => c.status === 'running');
      const now = this.clock();
      const today = dayOf(now);
      for (const c of running) if (c.category) this.syncQueue(c.id, now);
      // Switched on but paused (not started): the queue still fills; nothing is sent.
      for (const c of this.store.campaigns()) if (c.category && c.status === 'paused') this.syncQueue(c.id, now);
      const lanes = new Map();
      for (const r of running) {
        const st = this.load(r.id);
        if (st.config.endDate && today > st.config.endDate) {
          st.status = 'stopped';
          st.pauseReason = 'ended';
          this.save(st);
          this.setWaiting(st.id, null);
          continue;
        }
        if (st.config.startDate && today < st.config.startDate) {
          this.setWaiting(st.id, 'not_started');
          continue;
        }
        if (st.current && !this.current(st)) {
          // The contact in progress left the sequence early (reply, opt-out,
          // exclusion): the next contact waits the full interval after their
          // last message.
          const ended = this.store.contact(st.id, st.current);
          st.current = null;
          st.nextDueAt = Math.max(st.nextDueAt || 0, (ended?.lastSentAt || now) + this.contactGap(st.config));
          this.save(st);
          this.spaceOthers(st);
        }
        const lane = this.laneOf(st);
        if (!lanes.has(lane)) lanes.set(lane, []);
        lanes.get(lane).push(st);
      }
      for (const [lane, list] of lanes) {
        if (this.busyKeys.has(lane)) continue; // still sending there
        this.busyKeys.add(lane);
        launched.push(
          this.runLane(list, now)
            .catch((err) => this.emit('error', err))
            .finally(() => this.busyKeys.delete(lane)),
        );
      }
    } catch (err) {
      this.emit('error', err);
    } finally {
      this.ticking = false;
    }
    return Promise.all(launched).then(() => {});
  }

  // One account's campaigns: one contact at a time; a contact in progress
  // is finished first; otherwise the campaign that has waited longest.
  async runLane(active, now) {
    const inProgress = active.filter((st) => this.current(st));
    const order = inProgress.length ? inProgress.slice(0, 1) : active.sort((x, y) => (x.nextDueAt || 0) - (y.nextDueAt || 0) || x.id - y.id);
    if (inProgress.length) for (const st of active) if (st.id !== inProgress[0].id) this.setWaiting(st.id, 'other_campaign');
    for (const st of order) {
      const id = st.id;
      const test = st.config.test;
      if (st.nextDueAt && now < st.nextDueAt) {
        this.setWaiting(id, st.current ? 'next_message' : 'interval');
        continue;
      }
      if (!test && !this.transport.ready(st.config.accountId)) {
        this.setWaiting(id, 'whatsapp');
        continue;
      }
      if (!test && !(await this.canSend())) {
        this.setWaiting(id, 'subscription');
        continue;
      }
      const pick = this.next(now, st);
      if (!pick.contact) {
        if (pick.reason === 'done' && !st.category) {
          st.status = 'stopped';
          st.pauseReason = 'finished';
          this.save(st);
        }
        // A category campaign stays on and waits for new leads.
        this.setWaiting(id, pick.reason === 'done' ? (this.store.contacts(id).length ? 'completed' : 'no_leads') : pick.reason);
        continue;
      }
      await this.sendOne(pick, st);
      break; // one message per account per round
    }
  }

  // The interval before the next contact applies to every campaign of the
  // same account, so several campaigns on one account never send faster
  // than one. Other accounts are not affected.
  spaceOthers(st) {
    if (!st.nextDueAt) return;
    const lane = this.laneOf(st);
    for (const c of this.store.campaigns()) {
      if (c.id === st.id || c.status !== 'running' || c.current) continue;
      const o = this.load(c.id);
      if (this.laneOf(o) !== lane || (o.nextDueAt || 0) >= st.nextDueAt) continue;
      o.nextDueAt = st.nextDueAt;
      this.store.saveCampaign(o, this.clock());
    }
  }

  // After a contact's message: their next one in 30-60 seconds, or (after
  // the third) the next contact in campaign’s interval.
  scheduleAfter(st, phone, stage, at) {
    const last = stage >= stagesOf(st.config);
    if (!last) {
      st.current = phone;
      st.nextDueAt = at + this.stageGap();
    } else {
      st.current = null;
      st.nextDueAt = at + this.contactGap(st.config);
      this.spaceOthers(st);
    }
    this.waiting.set(st.id, !last ? 'next_message' : 'interval'); // shown at once, not at the next tick
  }

  // A send takes time; the user may have switched the campaign off (or
  // deleted it) meanwhile. Its status from the database wins.
  keepLatestStatus(st) {
    const latest = this.load(st.id);
    if (!latest) return false;
    st.name = latest.name; // its category may have been renamed meanwhile
    if (latest.status !== 'running') {
      st.status = latest.status;
      st.pauseReason = latest.pauseReason;
    }
    return true;
  }

  async sendOne({ contact, stage, day }, st) {
    const cfg = st.config;
    const now = this.clock();
    const id = st.id;
    // Contacted by another campaign since being added: skipped, unless
    // this campaign allows previously contacted people.
    if (stage === 1 && !cfg.test && !cfg.allowPrevious && this.store.wasContacted(contact.phone, id)) {
      this.store.setContact(id, contact.phone, { state: 'skipped', note: 'Already contacted in another campaign' }, now);
      this.emit('change', { id });
      return;
    }
    // Written by the AI first (nothing is reserved if that fails).
    let aiText = null;
    if (cfg.aiWrite) {
      try {
        aiText = stage > 1 ? await this.aiFollowup(st, contact, stage) : await this.aiMessage(st, contact);
        this.aiFailures.delete(id);
      } catch (err) {
        const n = (this.aiFailures.get(id) || 0) + 1;
        this.aiFailures.set(id, n);
        if (!this.keepLatestStatus(st)) return;
        st.nextDueAt = now + 5 * MIN;
        if (['no_key', 'invalid_key', 'credits'].includes(err.code) || n >= 3) {
          this.aiFailures.delete(id);
          st.status = 'paused';
          st.pauseReason = 'ai';
        }
        this.save(st);
        this.emit('failed', { campaignId: id, phone: contact.phone, stage, error: `AI: ${err.message}`, paused: st.status === 'paused' ? 'ai' : null });
        return;
      }
    }
    // Paused, stopped or deleted while the AI wrote: nothing is sent.
    if (aiText != null && (!this.keepLatestStatus(st) || st.status !== 'running')) return;
    const { variant, text } = aiText != null ? { variant: null, text: withLinks(aiText, cfg.links) } : this.compose(st, contact, stage);
    const sendId = this.store.reserve({ campaignId: id, campaignName: st.name, phone: contact.phone, stage, variant, body: text, test: cfg.test, day, now });
    if (sendId === null) {
      // Already sent (or possibly sent) in an earlier run: bring the contact
      // up to date, never send it again.
      this.store.setContact(id, contact.phone, { stage, state: stage >= stagesOf(cfg) ? 'done' : 'active', lastSentAt: contact.lastSentAt ?? now }, now);
      this.scheduleAfter(st, contact.phone, stage, contact.lastSentAt ?? now);
      this.save(st);
      return;
    }
    // Until this send succeeds, assume the worst: a full gap before anyone
    // else (this is what a crash during the send leaves behind).
    st.current = null;
    st.nextDueAt = now + this.contactGap(cfg);
    this.save(st);
    this.spaceOthers(st);
    try {
      const res = cfg.test ? { id: `TEST-${sendId}` } : await this.transport.send(contact.phone, text, cfg.accountId || 'primary');
      const at = this.clock();
      this.store.markSent(sendId, res.id, at);
      this.store.setContact(id, contact.phone, { stage, state: stage >= stagesOf(cfg) ? 'done' : 'active', lastSentAt: at, note: null, attempts: 0, retryAt: null }, at);
      st.failures = 0;
      const exists = this.keepLatestStatus(st);
      this.scheduleAfter(st, contact.phone, stage, at);
      if (exists) this.save(st);
      this.emit('sent', { campaignId: id, phone: contact.phone, stage, text, waId: res.id, test: cfg.test, at });
      if (stage === (cfg.aiWrite ? 1 : cfg.attachStep) && (cfg.voices.length || cfg.media?.length || (cfg.aiWrite && cfg.aiExtra.length))) await this.sendVoices(st, contact, stage, day);
    } catch (err) {
      const msg = errorText(err);
      if (err?.code === 'not_connected') {
        // Checked before anything was handed to WhatsApp: nothing was sent.
        this.store.release(sendId);
        st.nextDueAt = now;
        if (stage > 1) st.current = contact.phone; // still this contact's turn
        if (this.keepLatestStatus(st)) this.save(st);
        return this.setWaiting(id, 'whatsapp');
      }
      if (isTimeout(err)) {
        this.store.markFailed(sendId, `${msg} (it may still have been delivered)`, 'unknown');
        this.store.setContact(id, contact.phone, { state: 'uncertain', note: 'Sending timed out; check the chat before continuing.' }, now);
      } else {
        // A definite failure: nothing was delivered. The lead stays Unseen
        // and is retried later (same reservation, so never twice).
        this.store.markFailed(sendId, msg);
        const attempts = (contact.attempts || 0) + 1;
        const retryAt = attempts < MAX_ATTEMPTS ? now + RETRY_AFTER[attempts - 1] : null;
        this.store.setContact(id, contact.phone, { state: 'failed', note: retryAt ? `${msg} (attempt ${attempts} of ${MAX_ATTEMPTS}; retried automatically)` : `${msg} (${MAX_ATTEMPTS} attempts; use Retry)`, attempts, retryAt }, now);
      }
      st.failures = (st.failures || 0) + 1;
      if (!this.keepLatestStatus(st)) return;
      if (isRestriction(err)) {
        st.status = 'paused';
        st.pauseReason = 'restricted';
      } else if (st.failures >= 3) {
        st.status = 'paused';
        st.pauseReason = 'errors';
      }
      this.save(st);
      this.emit('failed', { campaignId: id, phone: contact.phone, stage, error: msg, paused: st.status === 'paused' ? st.pauseReason : null });
    }
  }

  // The variation for this contact (the campaign's least used one, not the
  // one used last when there is a choice) and the text to send, with the
  // links when this is the message they go with.
  compose(st, contact, stage) {
    const cfg = st.config;
    const vars = variationsOf(cfg.templates[stage - 1]);
    const values = this.values(contact);
    let variant = 0;
    if (vars.length > 1) {
      const { counts, last } = this.store.variantUse(st.id, stage, cfg.test);
      const order = vars.map((_, i) => i).sort((a, b) => (counts.get(a) || 0) - (counts.get(b) || 0) || (a === last) - (b === last) || a - b);
      variant = order.find((i) => i !== last) ?? order[0];
    }
    const text = render(vars[variant], values);
    return { variant, text: stage === cfg.attachStep ? withLinks(text, cfg.links) : text };
  }

  // The voice files, right after their message: each reserved on its own
  // and never sent twice. A failed one is recorded and the next goes on.
  // AI mode: the user's own messages come first, then the voice files.
  async sendVoices(st, contact, stage, day) {
    const cfg = st.config;
    let stopReason = null;
    const extra = cfg.aiWrite && stage === 1 ? cfg.aiExtra : [];
    for (const [i, own] of extra.entries()) {
      const text = render({ text: own, fallback: '' }, this.values(contact));
      if (!text) continue;
      const partId = this.store.reserve({ campaignId: st.id, campaignName: st.name, phone: contact.phone, stage, part: i + 1, kind: 'text', body: text, test: cfg.test, day, now: this.clock() });
      if (partId === null) continue; // already sent (or possibly sent) before
      if (stopReason) {
        this.store.markFailed(partId, stopReason);
        continue;
      }
      try {
        const res = cfg.test ? { id: `TEST-${partId}` } : await this.transport.send(contact.phone, text, cfg.accountId || 'primary');
        this.store.markSent(partId, res.id, this.clock());
      } catch (err) {
        const msg = errorText(err);
        this.store.markFailed(partId, isTimeout(err) ? `${msg} (it may still have been delivered)` : msg, isTimeout(err) ? 'unknown' : 'failed');
        if (err?.code === 'not_connected' || isRestriction(err)) stopReason = `Not sent: ${msg}`;
        this.emit('failed', { campaignId: st.id, phone: contact.phone, stage, error: `Your message ${i + 1}: ${msg}`, paused: null });
      }
    }
    const base = extra.length;
    for (const [i, voice] of cfg.voices.entries()) {
      const partId = this.store.reserve({ campaignId: st.id, campaignName: st.name, phone: contact.phone, stage, part: base + i + 1, kind: 'audio', body: voice.name, test: cfg.test, day, now: this.clock() });
      if (partId === null) continue; // already sent (or possibly sent) before
      if (stopReason) {
        this.store.markFailed(partId, stopReason);
        continue;
      }
      try {
        const res = cfg.test ? { id: `TEST-${partId}` } : await this.transport.sendAudio(contact.phone, voice, cfg.accountId || 'primary');
        this.store.markSent(partId, res.id, this.clock());
      } catch (err) {
        const msg = errorText(err);
        this.store.markFailed(partId, isTimeout(err) ? `${msg} (it may still have been delivered)` : msg, isTimeout(err) ? 'unknown' : 'failed');
        if (err?.code === 'not_connected' || isRestriction(err)) stopReason = `Not sent: ${msg}`;
        this.emit('failed', { campaignId: st.id, phone: contact.phone, stage, error: `Voice file “${voice.name}”: ${msg}`, paused: null });
      }
    }
    // Then the images and documents, each reserved on its own the same way.
    for (const [i, file] of (cfg.media || []).entries()) {
      const partId = this.store.reserve({ campaignId: st.id, campaignName: st.name, phone: contact.phone, stage, part: base + cfg.voices.length + i + 1, kind: file.kind === 'image' ? 'image' : 'document', body: file.name, test: cfg.test, day, now: this.clock() });
      if (partId === null) continue;
      if (stopReason) {
        this.store.markFailed(partId, stopReason);
        continue;
      }
      try {
        const res = cfg.test ? { id: `TEST-${partId}` } : await this.transport.sendMedia(contact.phone, file, cfg.accountId || 'primary');
        this.store.markSent(partId, res.id, this.clock());
      } catch (err) {
        const msg = errorText(err);
        this.store.markFailed(partId, isTimeout(err) ? `${msg} (it may still have been delivered)` : msg, isTimeout(err) ? 'unknown' : 'failed');
        if (err?.code === 'not_connected' || isRestriction(err)) stopReason = `Not sent: ${msg}`;
        this.emit('failed', { campaignId: st.id, phone: contact.phone, stage, error: `File “${file.name}”: ${msg}`, paused: null });
      }
    }
    this.emit('change', { id: st.id });
  }

  // Who is messaged next, in order: contacts whose sequence is under way,
  // retries that are due, then the queue.
  upcoming(st) {
    const now = this.clock();
    const contacts = this.store.contacts(st.id).filter((c) => !this.store.isOptedOut(c.phone));
    const n = stagesOf(st.config);
    const resumed = contacts.filter((c) => c.state === 'active' && c.stage >= 1 && c.stage < n && c.phone !== st.current).sort((a, b) => a.lastSentAt - b.lastSentAt);
    const retries = contacts.filter((c) => c.state === 'failed' && c.attempts < MAX_ATTEMPTS && c.retryAt && c.stage < n).sort((a, b) => a.retryAt - b.retryAt);
    const fresh = contacts.filter((c) => c.state === 'queued' && c.stage === 0);
    return [...resumed, ...retries.filter((c) => c.retryAt <= now), ...fresh, ...retries.filter((c) => c.retryAt > now)].map((c) => c.phone);
  }

  // --- for the UI -------------------------------------------------------------------

  // Template values: the name chosen when the lead was added (and editable
  // by the user; null = use the version without a name), and the business
  // name from Google Maps (cleaned; null = use the version without it).
  values(contact) {
    return { name: contact.name ?? null, business: cleanBusiness(this.details(contact).business) };
  }

  // Every variation of every message as this contact would get it (links
  // included in the message they go with).
  preview(contact, templates = null, { links = null, attachStep = null } = {}) {
    const cfg = contact.campaignId ? this.load(contact.campaignId)?.config : null;
    const list = normalizeTemplates(templates || cfg?.templates || DEFAULT_TEMPLATES);
    const att = attachOf({ templates: list, attachStep: attachStep ?? cfg?.attachStep ?? null });
    const ls = validateLinks(links ?? cfg?.links ?? []).links;
    return list.map((t, i) => t.variations.map((v) => (i + 1 === att ? withLinks(render(v, this.values(contact)), ls) : render(v, this.values(contact)))));
  }

  summary(c) {
    const contacts = this.store.contacts(c.id);
    const counts = contacts.reduce((m, x) => ((m[x.state] = (m[x.state] || 0) + 1), m), {});
    const now = this.clock();
    const n = stagesOf(this.load(c.id).config);
    const work = contacts.some((x) => x.state === 'queued' || (x.state === 'active' && x.stage < n) || (x.state === 'failed' && x.attempts < MAX_ATTEMPTS && x.retryAt && x.stage < n));
    const waiting = c.status === 'running' ? this.waiting.get(c.id) || null : null;
    // OFF / Paused / Running / Completed (on, everything sent; new leads
    // are still picked up).
    const cfg = this.load(c.id).config;
    const armed = c.status === 'paused' && c.pauseReason === 'queued';
    // Running with no contacts yet (its search is still finding leads): Running, not Completed.
    const display = cfg.queued && (c.status === 'stopped' || armed) ? 'queued' : c.status === 'stopped' ? 'off' : c.status === 'paused' ? 'paused' : !work && c.category && contacts.length ? 'completed' : 'running';
    return { id: c.id, name: c.name, ownName: Boolean(cfg.ownName), queued: Boolean(cfg.queued), armed, shared: Boolean(cfg.shared), category: c.category, status: c.status, display, pauseReason: c.pauseReason, test: Boolean(cfg.test), accountId: cfg.accountId, interval: cfg.interval, nextDueAt: c.nextDueAt || null, contacts: contacts.length, counts, waiting, retriesDue: contacts.filter((x) => x.state === 'failed' && x.retryAt && x.retryAt <= now).length };
  }

  overview() {
    const now = this.clock();
    const day = dayOf(now);
    return {
      campaigns: this.store.campaigns().filter((c) => !isRetired(c.category)).map((c) => this.summary(c)),
      categories: this.categoryStats(),
      acknowledged: this.acknowledged(),
      limits: LIMITS,
      defaultInterval: this.defaultInterval(),
      today: { day, recipients: this.store.recipientsOn(day, false), testRecipients: this.store.recipientsOn(day, true) },
    };
  }

  snapshot(id) {
    const st = this.load(id);
    if (!st) return null;
    const now = this.clock();
    const test = st.config.test;
    return {
      id: st.id,
      name: st.name,
      category: st.category,
      display: this.summary(st).display,
      status: st.status,
      pauseReason: st.pauseReason,
      waiting: st.status === 'running' ? this.waiting.get(id) || null : null,
      nextDueAt: st.nextDueAt,
      current: st.current || null,
      acknowledged: this.acknowledged(),
      config: st.config,
      limits: LIMITS,
      today: { day: dayOf(now), recipients: this.store.recipientsOn(dayOf(now), test, [st.id]), cap: st.config.dailyCap },
      upcoming: this.upcoming(st),
      contacts: this.store.contacts(id).map((c) => ({ ...c, optedOut: this.store.isOptedOut(c.phone), zone: this.zoneOf(c.phone) })),
      sends: this.store.sends({ campaignId: id, test, limit: 100 }),
    };
  }
}

module.exports = { Outreach, DEFAULT_CONFIG, DEFAULT_INTERVAL, DEFAULT_CAP, LIMITS, STAGE_GAP, STAGE_GAP_MAX, MAX_ATTEMPTS, RETRY_AFTER, timeZoneOf, inQuietHours, hourIn, dayOf, isRestriction };
