'use strict';
// Category campaigns: an ON/OFF switch per lead category that fills its own
// queue, sends the message sequence one lead at a time, marks leads Seen,
// keeps failed leads Unseen and retries them safely, and picks up new
// leads while on. Real (temporary) lead database, scripted WhatsApp.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LeadStore } = require('../src/database/db');
const { OutreachStore } = require('../src/database/wa-store');
const { Outreach, MAX_ATTEMPTS } = require('../src/whatsapp/outreach');

// New campaigns start with message 1 only; these tests use the classic
// three-message introduction.
function threeMessages(store) {
  const create = store.createCampaign.bind(store);
  store.createCampaign = (name, config, ...rest) => create(name, { ...config, templates: require('../src/whatsapp/templates').DEFAULT_TEMPLATES }, ...rest);
  return store;
}

const MIN = 60_000;
const START = Date.parse('2026-10-21T05:00:00Z'); // 10:00 in Pakistan

function world({ file } = {}) {
  const dir = file ? path.dirname(file) : fs.mkdtempSync(path.join(os.tmpdir(), 'lf-catcamp-'));
  const db = new LeadStore(file || path.join(dir, 'leads.db'));
  const clock = { t: START };
  const sent = [];
  const transport = {
    failNext: 0,
    hang: false,
    ready: () => true,
    send: async (phone, text, account) => {
      if (transport.hang) return new Promise((resolve) => (transport.release = () => resolve({ id: `WA${sent.push({ phone, text, at: clock.t, account })}` })));
      if (transport.failNext > 0) {
        transport.failNext--;
        throw new Error('bad request');
      }
      sent.push({ phone, text, at: clock.t, account });
      return { id: `WA${sent.length}` };
    },
  };
  const make = () =>
    new Outreach({
      store: threeMessages(new OutreachStore(db.db)),
      state: { get: (k) => db.getState(k), set: (k, v) => db.setState(k, v) },
      transport,
      details: (c) => ({ business: c.leadId ? db.leadById(c.leadId)?.name : null }),
      clock: () => clock.t,
      random: () => 0.5, // 60 s between a lead's messages, 52.5 min between leads
      tickMs: 1e9,
      leads: (filter = {}) => db.listLeads(filter),
    });
  const o = make();
  const cats = { garments: db.ensureCategory('Garments'), restaurants: db.ensureCategory('Restaurants') };
  let n = 0;
  const lead = (name, phoneRaw, cat, wa = 'available') => {
    n++;
    db.save({ placeKey: `0x${n}:0xd`, mapsUrl: `https://www.google.com/maps/place/D${n}`, name, phoneRaw, address: 'Lahore, Pakistan', websiteStatus: 'no_website', categoryId: cat?.id ?? null });
    const phone = db.listLeads({}).find((l) => l.name === name).phone;
    if (wa) db.setWhatsAppResult(phone, wa, 'baileys', wa === 'failed' ? 'timeout' : undefined);
    return phone;
  };
  const run = async (ms, inst = o) => {
    const end = clock.t + ms;
    while (clock.t < end) {
      await inst.tick();
      clock.t += 30_000;
    }
  };
  // A category is switched on (paused: nothing is sent), then started.
  const enable = (key, name, opts = {}, inst = o) => {
    const r = inst.setCategoryEnabled(key, name, true, opts);
    if (!r.ok) return r;
    return { ...inst.start(r.id, opts), id: r.id };
  };
  const on = (cat, name, inst = o) => enable(String(cat.id), name, { acknowledge: true }, inst);
  const live = (id, inst = o) => assert.equal(inst.campaign(id).configure({ test: false, quietStart: 23, quietEnd: 6 }).ok, true);
  const seenPhones = () => db.listLeads({ campaign: 'seen' }).map((l) => l.phone).sort();
  return { db, o, make, clock, sent, transport, cats, lead, run, on, enable, live, seenPhones, file: file || path.join(dir, 'leads.db') };
}

test('switch ON: the category’s verified, Unseen leads are queued automatically and messaged one by one', async () => {
  const w = world();
  const A = w.lead('Ali Garments', '03001110001', w.cats.garments);
  const B = w.lead('Bilal Garments', '03001110002', w.cats.garments);
  const U = w.lead('Unverified Garments', '03001110003', w.cats.garments, null);
  const X = w.lead('Xpress Garments', '03001110004', w.cats.garments, 'unavailable');
  const R = w.lead('Rehman Restaurant', '03001110005', w.cats.restaurants);
  // Switched on (still in test mode by default): set live first.
  const id = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(id);
  const r = w.on(w.cats.garments, 'Garments');
  assert.equal(r.ok, true);
  assert.deepEqual(w.o.campaign(id).contacts().map((c) => c.phone).sort(), [A, B].sort(), 'no manual selection; only verified Garments leads');
  await w.run(3 * MIN);
  assert.deepEqual(w.sent.map((s) => s.phone), [A, A, A]);
  assert.deepEqual(w.sent.map((s) => s.text), [
    'Assalam-o-Alaikum Ali bhai.',
    'Kaise hain aap? Umeed hai aap khairiyat se honge.',
    'Kya aap Ali Garments ke naam se real estate ka kaam karte hain, ya kisi aur business se related hain?',
  ]);
  // Seen / Unseen in the lead table.
  assert.deepEqual(w.seenPhones(), [A]);
  const unseen = w.db.listLeads({ campaign: 'unseen' }).map((l) => l.phone);
  assert.ok(unseen.includes(B) && unseen.includes(U) && unseen.includes(X) && unseen.includes(R) && !unseen.includes(A));
  assert.equal(w.db.listLeads({ campaign: 'seen', category: w.cats.garments.id }).length, 1);
  assert.equal(w.db.listLeads({ campaign: 'unseen', category: w.cats.restaurants.id }).length, 1);
  assert.equal(w.db.listLeads({ campaign: 'seen', search: 'ali gar' }).length, 1);
  assert.equal(w.db.listLeads({ search: '1110002' })[0].name, 'Bilal Garments');
  assert.equal(w.db.listLeads({}).find((l) => l.phone === A).campaignDelivery, 'sent');
  // Next lead after the gap; then Completed (still ON).
  await w.run(60 * MIN);
  assert.deepEqual(w.sent.slice(3).map((s) => s.phone), [B, B, B]);
  assert.ok(w.sent[3].at - w.sent[2].at >= 30 * MIN, 'the campaign’s interval (30 minutes by default)');
  await w.run(2 * 60 * MIN);
  const summary = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(summary.status, 'running');
  assert.equal(summary.display, 'completed');
  assert.equal(w.sent.length, 6, 'unverified, unavailable and other categories are never messaged');
  const stats = w.o.overview().categories[String(w.cats.garments.id)];
  assert.deepEqual(stats, { leads: 4, seen: 2, unseenVerified: 0, unseenNotVerified: 2, optedOut: 0 });
});

test('new leads in an enabled category join the queue automatically once WhatsApp confirms them', async () => {
  const w = world();
  w.lead('Ali Garments', '03001110001', w.cats.garments);
  const id = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(id);
  w.on(w.cats.garments, 'Garments');
  await w.run(5 * MIN);
  assert.equal(w.sent.length, 3);
  // A new Garments lead is found, not yet checked on WhatsApp: not queued.
  const N = w.lead('New Garments', '03001110009', w.cats.garments, null);
  await w.run(5 * MIN);
  assert.ok(!w.o.campaign(id).contact(N));
  // The background check confirms it: picked up without any selection.
  w.db.setWhatsAppResult(N, 'available', 'baileys');
  await w.run(60 * MIN);
  assert.equal(w.o.campaign(id).contact(N).state !== undefined, true);
  assert.deepEqual(w.sent.slice(3).map((s) => s.phone), [N, N, N]);
  assert.ok(w.seenPhones().includes(N));
});

test('leads already contacted (Seen) are skipped; switching OFF stops; OFF and ON again never duplicates', async () => {
  const w = world();
  const A = w.lead('Ali Garments', '03001110001', w.cats.garments);
  const B = w.lead('Bilal Garments', '03001110002', w.cats.garments);
  const C = w.lead('Chaudhry Garments', '03001110003', w.cats.garments);
  // A was messaged earlier by another campaign: Seen, never queued again.
  const other = w.o.create('Earlier').id;
  w.live(other);
  w.o.campaign(other).addLeads([{ phone: A, name: null }]);
  w.o.campaign(other).start({ acknowledge: true });
  await w.run(3 * MIN);
  w.o.campaign(other).stop();
  assert.deepEqual(w.seenPhones(), [A]);
  const id = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(id);
  w.on(w.cats.garments, 'Garments');
  assert.deepEqual(w.o.campaign(id).contacts().map((c) => c.phone).sort(), [B, C].sort(), 'A (Seen) is skipped');
  await w.run(60 * MIN); // B's three messages
  const before = w.sent.length;
  // OFF: nothing more is scheduled, however long it stays off.
  assert.equal(w.o.setCategoryEnabled(String(w.cats.garments.id), 'Garments', false).ok, true);
  assert.equal(w.o.overview().campaigns.find((c) => c.id === id).display, 'off');
  await w.run(5 * 60 * MIN);
  assert.equal(w.sent.length, before);
  // ON again: continues with C only; A and B never get a second message.
  w.on(w.cats.garments, 'Garments');
  await w.run(4 * 60 * MIN);
  const counts = w.sent.reduce((m, s) => ((m[s.phone] = (m[s.phone] || 0) + 1), m), {});
  assert.deepEqual(counts, { [A]: 3, [B]: 3, [C]: 3 });
  assert.equal(w.sent.length, new Set(w.sent.map((s) => `${s.phone}|${s.text}`)).size, 'no message twice');
});

test('switching OFF while a message is being sent: it finishes and is recorded, and the campaign stays OFF', async () => {
  const w = world();
  const A = w.lead('Ali Garments', '03001110001', w.cats.garments);
  const id = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(id);
  w.on(w.cats.garments, 'Garments');
  w.transport.hang = true;
  const pending = w.o.tick(); // message 1 in flight
  await new Promise((r) => setImmediate(r));
  w.o.setCategoryEnabled(String(w.cats.garments.id), 'Garments', false);
  w.transport.hang = false;
  w.transport.release();
  await pending;
  assert.equal(w.o.load(id).status, 'stopped', 'the finished send does not switch it back on');
  assert.deepEqual(w.seenPhones(), [A], 'the message that went out is recorded');
  await w.run(60 * MIN);
  assert.equal(w.sent.length, 1);
  // Back ON: the lead's sequence continues (message 2), message 1 is not repeated.
  w.on(w.cats.garments, 'Garments');
  await w.run(3 * MIN);
  assert.deepEqual(w.sent.map((s) => s.text.slice(0, 12)), ['Assalam-o-Al', 'Kaise hain a', 'Kya aap Ali ']);
});

test('restarts keep the campaign ON and its progress; nothing is sent twice', async () => {
  const w = world();
  const A = w.lead('Ali Garments', '03001110001', w.cats.garments);
  const B = w.lead('Bilal Garments', '03001110002', w.cats.garments);
  const id = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(id);
  w.on(w.cats.garments, 'Garments');
  await w.o.tick(); // A, message 1
  // The app restarts.
  const app = w.make();
  app.init();
  app.dispose();
  await w.run(90 * MIN, app);
  const counts = w.sent.reduce((m, s) => ((m[s.phone] = (m[s.phone] || 0) + 1), m), {});
  assert.deepEqual(counts, { [A]: 3, [B]: 3 });
  assert.equal(app.load(id).status, 'running');
});

test('failed sends keep the lead Unseen and are retried safely: after 1 h, then 6 h, at most 3 attempts', async () => {
  const w = world();
  const A = w.lead('Ali Garments', '03001110001', w.cats.garments);
  const id = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(id);
  w.on(w.cats.garments, 'Garments');
  w.transport.failNext = 1;
  await w.o.tick();
  let c = w.o.campaign(id).contact(A);
  assert.equal(c.state, 'failed');
  assert.equal(c.attempts, 1);
  assert.equal(c.retryAt - w.clock.t, 60 * MIN);
  assert.deepEqual(w.seenPhones(), [], 'a failed lead stays Unseen');
  assert.equal(w.o.store.wasContacted(A), false);
  await w.run(64 * MIN);
  assert.equal(w.sent.length, 3, 'retried after an hour, then the sequence went on');
  assert.ok(w.sent[0].at - c.retryAt >= 0, 'not before the retry time');
  assert.deepEqual(w.seenPhones(), [A]);
  assert.equal(w.o.campaign(id).sends({ test: false }).filter((s) => s.stage === 1).length, 1, 'the retry reused its record: one message 1');
  // Repeated failures stop after three attempts (no endless retries).
  const B = w.lead('Bilal Garments', '03001110002', w.cats.garments);
  w.o.syncQueue(id, w.clock.t, true);
  w.transport.failNext = 10;
  await w.run(10 * 60 * MIN);
  c = w.o.campaign(id).contact(B);
  assert.equal(c.attempts, MAX_ATTEMPTS);
  assert.equal(c.retryAt, null);
  assert.match(c.note, /use Retry/);
  assert.ok(!w.seenPhones().includes(B));
});

test('two categories on two WhatsApp accounts run in parallel, each with its own interval; one account cannot serve two', async () => {
  const w = world();
  const g = [w.lead('Ali Garments', '03001110001', w.cats.garments), w.lead('Bilal Garments', '03001110002', w.cats.garments)];
  const r = [w.lead('Rehman Restaurant', '03001110005', w.cats.restaurants), w.lead('Saad Restaurant', '03001110006', w.cats.restaurants)];
  const ids = {};
  for (const [cat, name, interval] of [[w.cats.garments, 'Garments', 30], [w.cats.restaurants, 'Restaurants', 45]]) {
    const id = w.o.categoryCampaign(String(cat.id), name);
    w.live(id);
    assert.equal(w.o.campaign(id).configure({ interval }).ok, true);
    ids[name] = id;
  }
  // Both on the same WhatsApp account: the second is refused.
  assert.equal(w.enable(String(w.cats.garments.id), 'Garments', { acknowledge: true, accountId: 'wa-1' }).ok, true);
  const clash = w.enable(String(w.cats.restaurants.id), 'Restaurants', { accountId: 'wa-1' });
  assert.equal(clash.ok, false);
  assert.match(clash.error, /already used by the campaign “Garments”/);
  // On another account: both run, in parallel.
  assert.equal(w.enable(String(w.cats.restaurants.id), 'Restaurants', { accountId: 'wa-2' }).ok, true);
  await w.run(3 * MIN);
  assert.deepEqual(new Set(w.sent.map((s) => s.account)), new Set(['wa-1', 'wa-2']), 'both accounts sent at the same time');
  assert.equal(w.sent.filter((s) => s.account === 'wa-1').length, 3);
  assert.equal(w.sent.filter((s) => s.account === 'wa-2').length, 3);
  await w.run(5 * 60 * MIN);
  for (const [account, phones, interval] of [['wa-1', g, 30], ['wa-2', r, 45]]) {
    const mine = w.sent.filter((s) => s.account === account);
    assert.deepEqual(new Set(mine.map((s) => s.phone)), new Set(phones));
    assert.equal(mine.length, 6);
    const gap = (mine[3].at - mine[2].at) / MIN;
    assert.ok(gap >= interval && gap < interval + 1, `${account}: ${gap} minutes between leads (interval ${interval})`);
  }
});

test('uncategorized leads have their own switch; statuses OFF / Running / Paused / Completed', async () => {
  const w = world();
  const N = w.lead('Nameless Shop', '03001110007', null);
  const r = w.enable('none', 'Uncategorized', { acknowledge: true }); // test mode by default
  assert.equal(r.ok, true);
  const view = () => w.o.overview().campaigns.find((c) => c.id === r.id);
  assert.deepEqual(w.o.campaign(r.id).contacts().map((c) => c.phone), [N]);
  assert.equal(view().display, 'running');
  assert.equal(view().test, true);
  await w.run(5 * MIN);
  assert.equal(w.sent.length, 0, 'test run: nothing reaches WhatsApp');
  assert.equal(view().display, 'completed');
  assert.deepEqual(w.seenPhones(), [], 'simulated sends do not make a lead Seen');
  w.o.campaign(r.id).pause('restricted');
  assert.equal(view().display, 'paused');
  w.o.setCategoryEnabled('none', 'Uncategorized', false);
  assert.equal(view().display, 'off');
  assert.equal(w.o.categoryCampaign('none', 'Uncategorized'), r.id, 'one campaign per category');
});

test('a renamed category renames its campaign (not one the user named); a deleted one retires (stops and hides) it', () => {
  const { o, db, cats } = world();
  const names = () => new Map([...db.listCategories().categories.map((c) => [String(c.id), c.name]), ['none', 'Uncategorized']]);
  const g = o.setCategoryEnabled(cats.garments.id, 'Garments', true).id;
  const r = o.categoryCampaign(cats.restaurants.id, 'Restaurants');
  assert.ok(o.configure(r, { name: 'My food list' }).ok);
  db.renameCategory(cats.garments.id, 'Clothing');
  db.renameCategory(cats.restaurants.id, 'Food');
  o.syncCategoryNames(names());
  assert.equal(o.snapshot(g).name, 'Clothing');
  assert.equal(o.snapshot(g).status, 'paused', 'only the name changes');
  assert.equal(o.snapshot(r).name, 'My food list');
  assert.equal(o.overview().campaigns.find((c) => c.id === r).ownName, true);

  db.deleteCategory(cats.restaurants.id);
  o.syncCategoryNames(names());
  const next = db.ensureCategory('Dentists');
  assert.notEqual(next.id, cats.restaurants.id, 'a deleted category\'s id is never given again');
  assert.notEqual(o.categoryCampaign(next.id, 'Dentists'), r, 'a new category never gets an old campaign');
  assert.match(o.snapshot(r).category, /^deleted:/);
  assert.ok(!o.overview().campaigns.some((c) => c.id === r), 'not listed anywhere');
  db.deleteCategory(cats.garments.id);
  o.syncCategoryNames(names());
  assert.equal(o.snapshot(g).status, 'stopped');
  assert.ok(!o.overview().campaigns.some((c) => c.id === g));
  o.syncCategoryNames(names());
  assert.equal(o.store.campaigns().filter((c) => /^deleted:/.test(c.category)).length, 2, 'retired once, stays retired');
});

test('the screenshot case: a category deleted by an older version, its id given to a new category: the new one gets its own campaign', async () => {
  const { o, db, cats, lead, clock } = world();
  lead('Bureau One', '0300 1112223', cats.garments);
  // "Marriage Bureau": switched on, running with its own messages.
  db.renameCategory(cats.garments.id, 'Marriage Bureau');
  const old = o.setCategoryEnabled(cats.garments.id, 'Marriage Bureau', true).id;
  assert.ok((await o.start(old, { acknowledge: true })).ok);
  assert.equal(o.snapshot(old).status, 'running');
  // An older version deleted the category and gave its id to "Cosmetics" days later.
  db.db.prepare('DELETE FROM categories WHERE id = ?').run(cats.garments.id);
  const later = new Date(clock.t + 3 * 24 * 3600_000).toISOString();
  db.db.prepare('INSERT INTO categories (id, name, name_key, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)').run(cats.garments.id, 'Cosmetics', 'cosmetics', later, later);
  assert.equal(o.categoryCampaign(cats.garments.id, 'Cosmetics'), old, 'before the fix: the old campaign');
  clock.t += 3 * 24 * 3600_000 + 3600_000; // the user opens Lead Finder after that

  const withDates = new Map([...db.listCategories().categories.map((c) => [String(c.id), { name: c.name, createdAt: c.createdAt }]), ['none', { name: 'Uncategorized', createdAt: null }]]);
  o.syncCategoryNames(withDates);
  assert.equal(o.snapshot(old).status, 'stopped', 'the old campaign sends nothing more');
  assert.equal(o.snapshot(old).name, 'Marriage Bureau');
  const fresh = o.categoryCampaign(cats.garments.id, 'Cosmetics');
  assert.notEqual(fresh, old);
  assert.equal(o.snapshot(fresh).name, 'Cosmetics');
  assert.equal(o.snapshot(fresh).status, 'stopped');
  assert.deepEqual(o.overview().campaigns.map((c) => c.id), [fresh], 'only the new campaign is listed (and selected by default)');
  // A campaign made after its category is never touched.
  o.syncCategoryNames(withDates);
  assert.equal(o.categoryCampaign(cats.garments.id, 'Cosmetics'), fresh);
  // Ids named by campaigns are noted, so they are not given again.
  db.noteCategoryIds([String(cats.garments.id + 5)]);
  assert.equal(db.ensureCategory('Shoes').id, cats.garments.id + 6);
});

test('paused while the AI writes: nothing is sent and the campaign stays paused; a rename during a send is kept', async () => {
  const { o, db, cats, lead, sent, transport } = world();
  lead('Alpha Garments', '0300 1112223', cats.garments);
  const id = o.categoryCampaign(cats.garments.id, 'Garments');
  assert.ok(o.configure(id, { test: false, aiWrite: true, aiPrompt: 'Offer a website.', quietStart: 0, quietEnd: 0 }).ok);
  o.setCategoryEnabled(cats.garments.id, 'Garments', true);
  let release;
  o.writer = () => new Promise((r) => (release = () => r('Hello from us.')));
  const r = await o.start(id, { acknowledge: true });
  assert.ok(r.ok, r.error);
  const t1 = o.tick();
  while (!release) await new Promise((res) => setTimeout(res, 2));
  o.pause(id);
  release();
  await t1;
  assert.equal(sent.length, 0);
  assert.equal(o.snapshot(id).status, 'paused');

  o.writer = async () => 'Hello from us.';
  transport.hang = true;
  o.resume(id);
  const t2 = o.tick();
  while (!transport.release) await new Promise((res) => setTimeout(res, 2));
  db.renameCategory(cats.garments.id, 'Clothing');
  o.syncCategoryNames(new Map([[String(cats.garments.id), 'Clothing']]));
  transport.release();
  await t2;
  assert.equal(sent.length, 1);
  assert.equal(o.snapshot(id).name, 'Clothing');
});

test('AI mode: links go with the AI message, then the user\'s own messages (with {name} / {business}), each once', async () => {
  const { o, cats, lead, sent, run } = world();
  lead('Alpha Garments', '0300 1112223', cats.garments);
  const id = o.categoryCampaign(cats.garments.id, 'Garments');
  const r = o.configure(id, { test: false, aiWrite: true, aiPrompt: 'Offer a website.', quietStart: 0, quietEnd: 0, links: [{ title: 'Our work', url: 'https://axora.example/work' }], aiExtra: ['Assalam o Alaikum {name}, hamara portfolio dekhiye.', '   ', 'Reply YES for a free design for {business}.'] });
  assert.ok(r.ok, r.error);
  assert.equal(o.snapshot(id).config.aiExtra.length, 2, 'the empty box is dropped');
  o.writer = async () => 'A personal message written by the AI.';
  o.setCategoryEnabled(cats.garments.id, 'Garments', true);
  assert.ok((await o.start(id, { acknowledge: true })).ok);
  await run(2 * 60_000);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].text, 'A personal message written by the AI.\n\n*Our work*\nhttps://axora.example/work');
  assert.equal(sent[2].text, 'Reply YES for a free design for Alpha Garments.');
  assert.match(sent[1].text, /^Assalam o Alaikum.*hamara portfolio dekhiye\.$/);
  assert.equal(new Set(sent.map((s) => s.phone)).size, 1);
  await run(10 * 60_000);
  assert.equal(sent.length, 3, 'nothing sent twice');
});

// --- categories waiting in the search queue -----------------------------------

test('search queue: the category’s campaign shows as Queued, is set up first, and starts by itself when its search finds leads', async () => {
  const w = world();
  // Garments is running on the main account already.
  w.lead('Ali Garments', '03001110001', w.cats.garments);
  const g = w.o.categoryCampaign(String(w.cats.garments.id), 'Garments');
  w.live(g);
  assert.equal(w.on(w.cats.garments, 'Garments').ok, true);
  await w.run(3 * MIN);
  assert.equal(w.sent.length, 3);

  // A search for a new category is added to the queue: its campaign appears at once, Queued.
  const dentists = w.db.ensureCategory('Dentists');
  const key = String(dentists.id);
  const { id } = w.o.queueCategory(key, 'Dentists');
  let row = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(row.display, 'queued');
  assert.equal(row.status, 'stopped');
  assert.equal(row.name, 'Dentists');
  // Set up before any lead exists (messages, live mode).
  const saved = w.o.campaign(id).configure({ test: false, quietStart: 23, quietEnd: 6, templates: [{ variations: [{ text: 'Salam {name}, dental clinic ke liye website?', fallback: 'Salam, dental clinic ke liye website?' }] }], attachStep: 1 });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(w.o.overview().campaigns.find((c) => c.id === id).display, 'queued', 'saving keeps it queued');
  // Switched ON with the same WhatsApp account: made ready, not started, and not refused for sharing it.
  const armed = w.o.setCategoryEnabled(key, 'Dentists', true, { accountId: 'primary' });
  assert.equal(armed.ok, true, armed.error);
  assert.equal(armed.armed, true);
  row = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(row.display, 'queued');
  assert.equal(row.armed, true);
  await w.run(60 * MIN);
  assert.equal(w.sent.length, 3, 'nothing is sent before its search finds leads');

  // Its search finds a lead (not yet confirmed on WhatsApp): the campaign starts and waits for it.
  const D = w.lead('Smile Dental', '03001110021', dentists, null);
  assert.equal(w.o.startQueued(key).ok, true);
  row = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(row.status, 'running');
  assert.equal(row.display, 'running', 'running (not Completed) while it waits for its first leads');
  assert.equal(row.queued, false);
  assert.equal(w.o.startQueued(key).ok, false, 'started once');
  await w.run(5 * MIN);
  assert.equal(w.o.snapshot(id).waiting, 'no_leads');
  // WhatsApp confirms it: messaged in real time, from the account chosen.
  w.db.setWhatsAppResult(D, 'available', 'baileys');
  await w.run(70 * MIN);
  const toD = w.sent.filter((s) => s.phone === D);
  assert.equal(toD.length, 1);
  assert.match(toD[0].text, /^Salam .*dental clinic ke liye website\?$/);
  assert.equal(toD[0].account, 'primary');
  // The two campaigns on one account take turns: never faster than one campaign.
  const times = w.sent.map((s) => s.at).sort((a, b) => a - b);
  assert.ok(toD[0].at - w.sent[2].at >= 30 * MIN, 'the account’s interval applies across its campaigns');
  assert.ok(times.length >= 4);
});

test('search queue: a queued campaign that is not switched on never sends, and goes back to OFF when taken out of the queue', async () => {
  const w = world();
  const key = String(w.cats.restaurants.id);
  const { id } = w.o.queueCategory(key, 'Restaurants');
  w.live(id);
  w.lead('Rehman Restaurant', '03001110005', w.cats.restaurants);
  assert.equal(w.o.startQueued(key).ok, false, 'not switched on: it does not start');
  await w.run(60 * MIN);
  assert.equal(w.sent.length, 0);
  assert.equal(w.o.overview().campaigns.find((c) => c.id === id).display, 'queued');
  w.o.unqueueCategory(key);
  assert.equal(w.o.overview().campaigns.find((c) => c.id === id).display, 'off');

  // Switched on, then taken out of the queue: OFF, and its search's leads do not start it.
  w.o.queueCategory(key, 'Restaurants');
  assert.equal(w.o.setCategoryEnabled(key, 'Restaurants', true, { acknowledge: true }).armed, true);
  w.o.unqueueCategory(key);
  const row = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(row.display, 'off');
  assert.equal(w.o.startQueued(key).ok, false);
  await w.run(60 * MIN);
  assert.equal(w.sent.length, 0);
});

test('search queue: a category that is already running just keeps picking up its new leads', () => {
  const w = world();
  const key = String(w.cats.garments.id);
  const id = w.o.categoryCampaign(key, 'Garments');
  w.live(id);
  assert.equal(w.on(w.cats.garments, 'Garments').ok, true);
  w.o.queueCategory(key, 'Garments');
  const row = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(row.status, 'running');
  assert.equal(row.queued, false);
});

test('search queue: switching on asks for WhatsApp’s rules first, and needs settings that can send', () => {
  const w = world();
  const key = String(w.cats.garments.id);
  const { id } = w.o.queueCategory(key, 'Garments');
  w.live(id);
  const r = w.o.setCategoryEnabled(key, 'Garments', true, {});
  assert.equal(r.ok, false);
  assert.equal(r.needsAcknowledgement, true);
  assert.equal(w.o.overview().campaigns.find((c) => c.id === id).armed, false);
  // Settings that cannot send (edited behind its back): refused, with what to fix.
  const st = w.o.load(id);
  st.config.dailyCap = 0;
  w.o.store.saveCampaign(st, w.clock.t);
  const bad = w.o.setCategoryEnabled(key, 'Garments', true, { acknowledge: true });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Set up the campaign first/);
});

test('search queue: an armed campaign that cannot start when its leads come is left ready to Start, with the reason', () => {
  const w = world();
  const key = String(w.cats.garments.id);
  const { id } = w.o.queueCategory(key, 'Garments');
  w.live(id);
  assert.equal(w.o.setCategoryEnabled(key, 'Garments', true, { acknowledge: true }).armed, true);
  // The settings stopped being valid (the store was edited behind its back).
  const st = w.o.load(id);
  st.config.dailyCap = 0;
  w.o.store.saveCampaign(st, w.clock.t);
  const events = [];
  w.o.on('event', (e) => events.push(e));
  assert.equal(w.o.startQueued(key).ok, false);
  const row = w.o.overview().campaigns.find((c) => c.id === id);
  assert.equal(row.status, 'paused');
  assert.equal(row.pauseReason, 'not_started');
  assert.equal(events[0].type, 'queued_failed');
});
