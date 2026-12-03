'use strict';
// Search queue: searches added while one runs start one after another, each
// when the one before it ends; it waits after Stop and after problems the
// next search would hit too, and survives a restart without starting Chrome.
const test = require('node:test');
const assert = require('node:assert/strict');
const { SearchQueue } = require('../src/main/search-queue');

function memoryStore() {
  const state = new Map();
  return { getState: (k) => (state.has(k) ? structuredClone(state.get(k)) : null), setState: (k, v) => state.set(k, structuredClone(v)) };
}

// A fake app: one search at a time; end() finishes the running one.
function world({ store = memoryStore(), refuse = () => null } = {}) {
  const app = { running: null, started: [], timers: [] };
  const timers = {
    set: (fn, ms) => {
      const t = { fn, ms };
      app.timers.push(t);
      return t;
    },
    clear: (t) => (app.timers = app.timers.filter((x) => x !== t)),
  };
  const q = new SearchQueue({
    store,
    check: (item) => (item.keyword.length >= 2 ? { ok: true } : { ok: false, error: 'Enter a search keyword' }),
    start: async (item) => {
      const no = refuse(item);
      if (no) return no;
      if (app.running) return { ok: false, busy: true, error: 'A search is already running' };
      app.running = item.keyword;
      app.started.push(item.keyword);
      return { ok: true, category: { name: item.category } };
    },
    busy: () => Boolean(app.running),
    timers,
  });
  // Fires every timer that is due (the gap between searches).
  app.tick = async () => {
    const due = app.timers;
    app.timers = [];
    for (const t of due) t.fn();
    await q.starting;
  };
  app.end = async (outcome = { state: 'done' }) => {
    app.running = null;
    q.ended(outcome);
    await app.tick();
  };
  return { q, app, store };
}

const search = (keyword, extra = {}) => ({ keyword, category: 'Shops', website: 'with', ...extra });

test('searches added while one runs start one after another', async () => {
  const { q, app } = world();
  app.running = 'Shoes'; // started with the Search button
  for (const k of ['Bags', 'Watches', 'Hats']) assert.equal(q.add(search(k)).ok, true);
  await app.tick();
  assert.deepEqual(app.started, [], 'nothing starts while a search runs');
  assert.deepEqual(q.state().items.map((x) => x.keyword), ['Bags', 'Watches', 'Hats']);

  await app.end();
  assert.deepEqual(app.started, ['Bags']);
  assert.deepEqual(q.state().items.map((x) => x.keyword), ['Watches', 'Hats']);
  await app.end();
  await app.end();
  assert.deepEqual(app.started, ['Bags', 'Watches', 'Hats']);
  assert.equal(q.state().items.length, 0);
  await app.end();
  assert.deepEqual(app.started, ['Bags', 'Watches', 'Hats'], 'an empty queue starts nothing');
});

test('each search runs with what was written for it', async () => {
  const seen = [];
  const { q, app } = world({ refuse: (item) => (seen.push(item), null) });
  app.running = 'x';
  q.add({ keyword: '  Dentist   in Lahore ', category: 'Dentists', linkedin: 'SEO', location: 'USA', website: 'all', findEmails: true });
  await app.end();
  assert.equal(seen[0].keyword, 'Dentist in Lahore');
  assert.equal(seen[0].category, 'Dentists');
  assert.equal(seen[0].linkedin, 'SEO');
  assert.equal(seen[0].location, 'USA');
  assert.equal(seen[0].website, 'all');
  assert.equal(seen[0].findEmails, true);
});

test('added when nothing runs: it starts right away', async () => {
  const { q, app } = world();
  q.add(search('Bags'));
  await app.tick();
  assert.deepEqual(app.started, ['Bags']);
  assert.equal(q.state().items.length, 0);
});

test('a search that is not complete is refused when added', () => {
  const { q } = world();
  const r = q.add(search('x'));
  assert.equal(r.ok, false);
  assert.match(r.error, /keyword/);
  assert.equal(q.state().items.length, 0);
});

test('Stop: the queue waits until Start next', async () => {
  const { q, app } = world();
  app.running = 'Shoes';
  q.add(search('Bags'));
  q.add(search('Hats'));
  await app.end({ state: 'stopped' });
  assert.deepEqual(app.started, []);
  assert.equal(q.state().held, true);
  assert.match(q.state().reason, /stopped/);
  assert.equal(q.pending(), false, 'an update may install while it waits');

  q.resume();
  await app.tick();
  assert.deepEqual(app.started, ['Bags']);
  await app.end();
  assert.deepEqual(app.started, ['Bags', 'Hats']);
});

test('the user starts a search after a Stop: the queue follows it', async () => {
  const { q, app } = world();
  app.running = 'Shoes';
  q.add(search('Bags'));
  await app.end({ state: 'stopped' });
  app.running = 'Socks'; // Search button
  q.release();
  await app.end();
  assert.deepEqual(app.started, ['Bags']);
});

test('problems the next search would hit too: the queue waits', async () => {
  for (const code of ['quota', 'plan', 'chrome', 'offline', 'captcha', 'needs_user', 'needs_allow']) {
    const { q, app } = world();
    app.running = 'Shoes';
    q.add(search('Bags'));
    await app.end({ state: 'error', code, message: 'Something' });
    assert.deepEqual(app.started, [], code);
    assert.equal(q.state().held, true, code);
  }
  // Anything else: the next search starts.
  const { q, app } = world();
  app.running = 'Shoes';
  q.add(search('Bags'));
  await app.end({ state: 'error', code: 'unknown', message: 'The page did not load' });
  assert.deepEqual(app.started, ['Bags']);
});

test('the plan or lead limit refuses the start: the search stays and the queue waits', async () => {
  let refuse = true;
  const { q, app } = world({ refuse: () => (refuse ? { ok: false, hold: true, error: "Today's lead limit is reached" } : null) });
  app.running = 'Shoes';
  q.add(search('Bags'));
  await app.end();
  assert.deepEqual(app.started, []);
  assert.equal(q.state().items.length, 1);
  assert.equal(q.state().held, true);
  assert.match(q.state().reason, /lead limit/);
  refuse = false;
  q.resume();
  await app.tick();
  assert.deepEqual(app.started, ['Bags']);
});

test('a search that can no longer run is taken out, and the next one starts', async () => {
  const { q, app } = world({ refuse: (item) => (item.keyword === 'Bags' ? { ok: false, invalid: true, error: 'Turn on at least one source' } : null) });
  app.running = 'Shoes';
  q.add(search('Bags'));
  q.add(search('Hats'));
  await app.end();
  assert.deepEqual(app.started, ['Hats']);
  assert.equal(q.state().items.length, 0);
  assert.match(q.state().reason, /"Bags" was taken out of the queue: Turn on at least one source/);
});

test('another search is running (assistant, continuous): the queue waits for its end', async () => {
  const { q, app } = world();
  app.running = 'Shoes';
  q.add(search('Bags'));
  q.ended({ state: 'done' }); // a country of a continuous search ended, but it goes on
  await app.tick();
  assert.deepEqual(app.started, []);
  assert.equal(q.state().items.length, 1);
  assert.equal(q.state().held, false);
  await app.end();
  assert.deepEqual(app.started, ['Bags']);
});

test('remove and clear', async () => {
  const { q, app } = world();
  app.running = 'Shoes';
  const a = q.add(search('Bags')).item;
  q.add(search('Hats'));
  q.add(search('Caps'));
  assert.equal(q.remove(a.id).ok, true);
  assert.equal(q.remove('nope').ok, false);
  assert.deepEqual(q.state().items.map((x) => x.keyword), ['Hats', 'Caps']);
  await app.end();
  assert.deepEqual(app.started, ['Hats']);
  q.clear();
  await app.end();
  assert.deepEqual(app.started, ['Hats']);
});

test('kept after a restart, which waits for Start next instead of opening Chrome', async () => {
  const store = memoryStore();
  const first = world({ store });
  first.app.running = 'Shoes';
  first.q.add(search('Bags'));
  first.q.add(search('Hats'));

  const { q, app } = world({ store });
  assert.deepEqual(q.state().items.map((x) => x.keyword), ['Bags', 'Hats']);
  assert.equal(q.state().held, true);
  await app.tick();
  assert.deepEqual(app.started, []);
  q.resume();
  await app.tick();
  assert.deepEqual(app.started, ['Bags']);
});

test('the queue holds at most 50 searches', () => {
  const { q, app } = world();
  app.running = 'Shoes';
  for (let i = 0; i < 50; i++) assert.equal(q.add(search(`Shop ${i}`)).ok, true);
  const r = q.add(search('One more'));
  assert.equal(r.ok, false);
  assert.match(r.error, /50/);
});
