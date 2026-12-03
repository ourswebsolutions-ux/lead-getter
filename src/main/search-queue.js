'use strict';

// Search queue (Leads tab): searches written down while another one runs.
// When a search ends, the first one in the queue starts on its own, then the
// next, and so on. Each runs exactly like the Search button with what was
// written for it (keyword, category, LinkedIn search and location, website
// filter) and the sources switched on at that moment.
//
// The queue waits (held) when the user stopped the search, or when the next
// search would fail the same way (the plan, today's lead limit, Chrome, no
// internet, Google's verification); "Start next" goes on. A search that can no longer run (for example its source was
// switched off) is taken out with the reason, and the next one starts.
//
// It is kept in the database, so it is still there after a restart; it then
// waits for "Start next" instead of opening Chrome by itself.
//
// check(item) -> { ok } | { ok: false, error }: whether it could run now.
// start(item) -> startSearch's result: { ok } or { ok: false, error,
// invalid | busy | hold }. busy() -> a search is running.
// prepare(item) -> { ok, ...fields } | { ok: false, error }: when a search is
// added (its category is saved, and its campaign made, so the campaign can be
// set up before the search runs). dropped(item): a search left the queue
// without running (removed, cleared, or no longer valid).

const crypto = require('node:crypto');

const KEY = 'searchQueue';
const MAX_ITEMS = 50;
const GAP = 5_000; // between one search's end and the next one's start
// Search endings after which the next search would fail the same way (no
// internet, Chrome, Google's verification, the plan, today's lead limit): the
// queue waits for the user. Other failures: the next search starts.
const HOLD_CODES = new Set(['quota', 'plan', 'needs_user', 'needs_allow', 'chrome', 'offline', 'captcha']);

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

class SearchQueue {
  constructor({ store, check, start, busy, prepare = () => ({ ok: true }), dropped = () => {}, onChange = () => {}, onStarted = () => {}, log = () => {}, gap = GAP, timers = { set: setTimeout, clear: clearTimeout } }) {
    Object.assign(this, { store, check, start, busy, prepare, dropped, onChange, onStarted, log, gap, timers });
    const saved = store.getState(KEY);
    this.items = Array.isArray(saved?.items) ? saved.items.filter((x) => x && typeof x.id === 'string').slice(0, MAX_ITEMS) : [];
    this.held = this.items.length > 0;
    this.reason = this.held ? 'Lead Finder was closed. Click Start next to go on.' : '';
    this.timer = null;
    this.starting = null;
  }

  state() {
    return { items: this.items.map((x) => ({ ...x })), held: this.held, reason: this.reason, next: Boolean(this.timer) };
  }

  // Searches waiting that will start by themselves (the updater waits for them).
  pending() {
    return this.items.length > 0 && !this.held;
  }

  save() {
    this.store.setState(KEY, { items: this.items });
    this.onChange(this.state());
  }

  add(raw = {}) {
    const item = {
      id: crypto.randomBytes(6).toString('hex'),
      keyword: clean(raw.keyword, 120),
      category: clean(raw.category, 60),
      linkedin: clean(raw.linkedin, 2000),
      location: clean(raw.location, 80),
      website: ['without', 'with', 'all'].includes(raw.website) ? raw.website : 'without',
      findEmails: raw.findEmails === true,
      addedAt: Date.now(),
    };
    if (this.items.length >= MAX_ITEMS) return { ok: false, error: `The queue holds up to ${MAX_ITEMS} searches.` };
    const v = this.check(item);
    if (!v.ok) return { ok: false, error: v.error };
    const p = this.prepare(item);
    if (!p?.ok) return { ok: false, error: p?.error || 'Could not add the search.' };
    const { ok: _ok, ...fields } = p;
    Object.assign(item, fields);
    this.items.push(item);
    // Adding goes on after a hold; nothing running: it starts now.
    this.held = false;
    this.reason = '';
    this.save();
    if (!this.busy() && !this.starting) this.schedule(0);
    return { ok: true, item: { ...item }, state: this.state() };
  }

  remove(id) {
    const item = this.items.find((x) => x.id === String(id));
    if (!item) return { ok: false, error: 'That search is not in the queue.' };
    this.items = this.items.filter((x) => x !== item);
    if (!this.items.length) this.unschedule();
    this.save();
    this.drop(item);
    return { ok: true, state: this.state() };
  }

  drop(item) {
    try {
      this.dropped(item);
    } catch (err) {
      this.log(`search queue: ${err.message}`);
    }
  }

  // Another search in the queue uses this category.
  hasCategory(categoryId) {
    return categoryId != null && this.items.some((x) => x.categoryId === categoryId);
  }

  clear() {
    const gone = this.items;
    for (const item of gone) this.drop(item);
    this.items = [];
    this.held = false;
    this.reason = '';
    this.unschedule();
    this.save();
    return { ok: true, state: this.state() };
  }

  // "Start next": goes on after a hold; nothing running: the first one starts now.
  resume() {
    if (!this.items.length) return { ok: false, error: 'The queue is empty.' };
    this.held = false;
    this.reason = '';
    this.save();
    if (!this.busy()) this.schedule(0);
    return { ok: true, state: this.state() };
  }

  // The user started a search themselves: the queue follows it.
  release() {
    if (!this.held) return;
    this.held = false;
    this.reason = '';
    this.save();
  }

  // A search ended (any search: the queue goes on when the app is free).
  // outcome: launchSearch's { state, code, message }.
  ended(outcome = {}) {
    if (!this.items.length || this.held) return;
    if (outcome.state === 'stopped') return this.hold('The search was stopped, so the queue is waiting. Click Start next to go on.');
    if (outcome.state === 'error' && HOLD_CODES.has(outcome.code)) return this.hold(`Waiting: ${outcome.message || 'the search needs you'}. Click Start next to go on.`);
    this.schedule(this.gap);
  }

  hold(reason) {
    this.held = true;
    this.reason = reason;
    this.unschedule();
    this.save();
  }

  schedule(ms) {
    this.unschedule();
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.next().catch((err) => this.log(`search queue: ${err.message}`));
    }, ms);
    this.onChange(this.state());
  }

  unschedule() {
    if (this.timer) this.timers.clear(this.timer);
    this.timer = null;
  }

  // Starts the first search in the queue (one at a time).
  async next() {
    if (this.starting) return this.starting;
    this.starting = (async () => {
      let skipped = '';
      while (this.items.length && !this.held) {
        // Another search is running: the queue goes on when it ends.
        if (this.busy()) return this.onChange(this.state());
        const item = this.items[0];
        const r = await this.start(item);
        if (r?.ok) {
          this.items = this.items.filter((x) => x.id !== item.id);
          this.reason = skipped;
          this.save();
          this.onStarted(item, r);
          return;
        }
        if (r?.busy) return this.onChange(this.state());
        if (!r?.invalid) return this.hold(`Waiting: ${r?.error || 'the search could not start'}. Click Start next to go on.`);
        // This one can no longer run: out, with the reason, and the next one.
        this.items = this.items.filter((x) => x.id !== item.id);
        this.drop(item);
        skipped = `"${item.keyword || item.linkedin || 'A search'}" was taken out of the queue: ${r.error}`;
        this.reason = skipped;
        this.save();
      }
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  shutdown() {
    this.unschedule();
  }
}

module.exports = { SearchQueue, MAX_ITEMS, HOLD_CODES };
