'use strict';
// Search queue in the real app: while a search runs, more searches are
// written next to it with the + button (keyword, category, website) and wait
// in "Up next"; Stop makes the queue wait, Start next goes on and the form
// shows the search that started; remove, clear, and a restart keeps the queue
// without starting Chrome. Chrome here is a stand-in that never answers, so a
// search stays "connecting" (no real browser or Google involved).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { unlock, activationEnv } = require('./helpers');

const root = path.join(__dirname, '..', '..');
const shots = process.env.LEAD_FINDER_SCREENSHOTS;

test('search queue: add while a search runs, Stop waits, Start next, remove, restart', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-queue-'));
  const userData = path.join(tmp, 'app');
  fs.mkdirSync(userData);
  // A "Chrome" that starts and never opens a session: the search waits for it.
  const fakeChrome = path.join(tmp, 'chrome');
  fs.writeFileSync(fakeChrome, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Google Chrome 140.0.0.0"; exit 0; fi\nexec sleep 40\n', { mode: 0o755 });
  const env = { ...process.env, ...activationEnv, LEAD_FINDER_USER_DATA: userData, LEAD_FINDER_CHROME_EXE: fakeChrome, LEAD_FINDER_CHROME_USER_DATA: path.join(tmp, 'chrome-data'), LEAD_FINDER_NO_UPDATES: '1', LEAD_FINDER_TEST_BAILEYS: path.join(__dirname, 'fake-baileys.js'), LEAD_FINDER_TEST_BAILEYS_LOG: path.join(tmp, 'wa.log'), LEAD_FINDER_TEST_BAILEYS_NUMBERS: '923007778889' };
  delete env.ELECTRON_RUN_AS_NODE;

  const launch = async () => {
    const app = await _electron.launch({ args: [root], cwd: root, env });
    const win = await app.firstWindow();
    await unlock(win);
    await win.getByRole('button', { name: 'Start Search' }).waitFor();
    return { app, win };
  };
  let { app, win } = await launch();
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  t.after(async () => {
    await app.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const plus = () => win.getByRole('button', { name: 'Add a search to the queue' });
  const upNext = () => win.locator('.queue-item .queue-text strong').allTextContents();
  const status = () => win.evaluate(() => window.leadFinder.getStatus());
  // Polls the search status from the test (waitForFunction does not await promises).
  const statusIs = async (ok, ms = 30_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const s = await status();
      if (ok(s)) return s;
      if (Date.now() > end) throw new Error(`status stayed ${JSON.stringify({ state: s.state, keyword: s.keyword })}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const searching = (s) => ['connecting', 'running'].includes(s.state);

  // --- A search runs (Chrome never answers, so it stays connecting).
  await win.locator('#kw').fill('Shoe Shop in Lahore');
  await win.locator('#cat').fill('Shoe Shops');
  await win.getByRole('button', { name: 'Start Search' }).click();
  await statusIs((s) => searching(s) && s.keyword === 'Shoe Shop in Lahore');
  assert.equal(await win.locator('#kw').isDisabled(), true, 'the running search cannot be edited');

  // --- The + opens the queue's own fields, usable while the search runs.
  await plus().click();
  const qkw = win.locator('#q-kw');
  await qkw.waitFor();
  assert.equal(await qkw.isDisabled(), false);
  const add = win.getByRole('button', { name: 'Add to queue' });
  assert.equal(await add.isDisabled(), true, 'needs a keyword and a category');
  await qkw.fill('Bakery in Karachi');
  await win.locator('#q-cat').fill('bakeries');
  await win.locator('#q-site').selectOption('all');
  await add.click();
  await win.getByText(/Added to the queue \(number 1\)/).waitFor();
  assert.equal(await qkw.inputValue(), '', 'the fields are ready for the next one');
  assert.equal(await win.locator('#q-site').inputValue(), 'all', 'the website choice stays');
  await qkw.fill('Dentist in Islamabad');
  await win.locator('#q-cat').fill('Dentists');
  await win.locator('#q-cat').press('Enter');
  await win.getByText(/Added to the queue \(number 2\)/).waitFor();
  await qkw.fill('Gym in Multan');
  await win.locator('#q-cat').fill('Gyms');
  await win.locator('#q-site').selectOption('without');
  await add.click();
  await win.waitForFunction(() => document.querySelectorAll('.queue-item').length === 3);
  assert.deepEqual(await upNext(), ['Bakery in Karachi', 'Dentist in Islamabad', 'Gym in Multan']);
  assert.equal(await win.locator('.queue-count').textContent(), '3');
  // Saved as written, title-cased like the search's category.
  const saved = await win.evaluate(() => window.leadFinder.queueState());
  assert.deepEqual(saved.items.map((q) => [q.keyword, q.category, q.website]), [
    ['Bakery in Karachi', 'Bakeries', 'all'],
    ['Dentist in Islamabad', 'Dentists', 'all'],
    ['Gym in Multan', 'Gyms', 'without'],
  ]);
  assert.equal((await status()).keyword, 'Shoe Shop in Lahore', 'the running search is not touched');
  if (shots) await win.screenshot({ path: path.join(shots, 'search-queue.png') });

  // An incomplete search is refused, with the reason.
  const bad = await win.evaluate(() => window.leadFinder.queueAdd({ keyword: 'x', category: 'Y' }));
  assert.equal(bad.ok, false);

  // --- Outreach: each queued category is there at once, as its own campaign, Queued.
  const ws = win.getByRole('navigation', { name: 'Workspace' });
  await ws.getByRole('button', { name: 'Outreach' }).click();
  const out = win.locator('.outreach');
  const row = (name) => out.getByRole('list', { name: 'Category campaigns' }).getByRole('listitem').filter({ hasText: name });
  for (const name of ['Bakeries', 'Dentists', 'Gyms']) {
    await row(name).waitFor();
    assert.equal((await row(name).locator('.or-status').textContent()).trim(), 'Queued', name);
  }
  const ov = await win.evaluate(() => window.leadFinder.outreachOverview());
  assert.deepEqual(ov.campaigns.filter((c) => c.queued).map((c) => c.name).sort(), ['Bakeries', 'Dentists', 'Gyms']);
  assert.ok(ov.campaigns.filter((c) => c.queued).every((c) => c.status === 'stopped'), 'nothing is sent before it is switched on and its search finds leads');
  // Opened: the same editor as any campaign, set up before the search runs.
  await row('Bakeries').locator('.campaign-item').click();
  await out.getByRole('heading', { name: 'Bakeries', exact: true }).waitFor();
  await out.getByText(/Queued: set up the messages, then switch it on/).first().waitFor();
  await out.getByRole('tab', { name: /^Messages/ }).click();
  await out.getByRole('tab', { name: /^Settings/ }).click();
  if (shots) await win.screenshot({ path: path.join(shots, 'search-queue-outreach.png') });

  // Switched ON (live, the WhatsApp account chosen, WhatsApp's rules accepted):
  // ready, still Queued, nothing sent until its search finds leads.
  const gyms = ov.campaigns.find((c) => c.name === 'Gyms');
  assert.equal((await win.evaluate((id) => window.leadFinder.outreachConfigure(id, { test: false }), gyms.id)).ok, true);
  await row('Gyms').getByRole('switch', { name: 'Gyms campaign' }).click();
  const picker = win.getByRole('dialog', { name: 'Choose WhatsApp account' });
  await picker.getByText(/starts by itself when its search finds leads/).waitFor();
  await picker.getByRole('button', { name: 'Start with its search' }).click();
  const ackDialog = win.getByRole('dialog', { name: 'Start live outreach' });
  await ackDialog.getByRole('checkbox').check();
  await ackDialog.getByRole('button', { name: 'Start sending' }).click();
  await win.getByText('Ready: this campaign starts by itself when its search finds leads.').waitFor();
  const armed = (await win.evaluate(() => window.leadFinder.outreachOverview())).campaigns.find((c) => c.name === 'Gyms');
  assert.equal(armed.armed, true);
  assert.equal(armed.status, 'paused');
  assert.equal(armed.display, 'queued');
  assert.equal(await row('Gyms').getByRole('switch', { name: 'Gyms campaign' }).getAttribute('aria-checked'), 'true');
  assert.equal((await row('Gyms').locator('.or-status').textContent()).trim(), 'Queued');
  await ws.getByRole('button', { name: 'Leads' }).click();

  // --- Remove one: its campaign is no longer queued (OFF).
  await win.getByRole('button', { name: 'Remove Dentist in Islamabad from the queue' }).click();
  await win.waitForFunction(() => document.querySelectorAll('.queue-item').length === 2);
  assert.deepEqual(await upNext(), ['Bakery in Karachi', 'Gym in Multan']);
  const dent = (await win.evaluate(() => window.leadFinder.outreachOverview())).campaigns.find((c) => c.name === 'Dentists');
  assert.equal(dent.display, 'off');

  // --- Stop: the queue waits instead of starting the next search.
  await win.getByRole('button', { name: 'Stop Search' }).click();
  await statusIs((s) => s.state === 'stopped');
  await win.getByText(/The search was stopped, so the queue is waiting/).waitFor();
  await new Promise((r) => setTimeout(r, 6000)); // longer than the gap between searches
  assert.equal((await status()).state, 'stopped');
  assert.deepEqual(await upNext(), ['Bakery in Karachi', 'Gym in Multan']);

  // --- Start next: the first one starts, and the form shows it.
  await win.getByRole('button', { name: 'Start next' }).click();
  await statusIs((s) => searching(s) && s.keyword === 'Bakery in Karachi');
  await win.waitForFunction(() => document.querySelector('#kw').value === 'Bakery in Karachi' && document.querySelector('#cat').value === 'Bakeries' && document.querySelector('#site').value === 'all');
  assert.deepEqual(await upNext(), ['Gym in Multan']);
  const cats = await win.evaluate(() => window.leadFinder.listCategories?.() ?? null);
  if (cats?.categories) assert.ok(cats.categories.some((c) => c.name === 'Bakeries'), 'its category was saved');

  // --- Restart: the queue is kept and waits for Start next (Chrome is not opened by itself).
  await win.getByRole('button', { name: 'Stop Search' }).click();
  await statusIs((s) => s.state === 'stopped');
  await app.close();
  ({ app, win } = await launch());
  win.on('pageerror', (e) => errors.push(e.message));
  await win.locator('.queue-item').first().waitFor();
  assert.deepEqual(await upNext(), ['Gym in Multan']);
  await win.getByText(/Lead Finder was closed/).waitFor();
  await new Promise((r) => setTimeout(r, 6000));
  assert.notEqual((await status()).state, 'connecting');
  assert.equal(await win.getByRole('button', { name: 'Start next' }).isVisible(), true);

  // --- Clear.
  await win.getByRole('button', { name: 'Clear queue' }).click();
  await win.waitForFunction(() => document.querySelectorAll('.queue-item').length === 0);
  assert.equal((await win.evaluate(() => window.leadFinder.queueState())).items.length, 0);
  assert.equal(await win.locator('.queue-count').count(), 0);

  // --- Added while nothing runs: it starts right away.
  await plus().click();
  await win.locator('#q-kw').fill('Hotel in Murree');
  await win.locator('#q-cat').fill('Hotels');
  await win.getByRole('button', { name: 'Add to queue' }).click();
  await statusIs((s) => searching(s) && s.keyword === 'Hotel in Murree');
  assert.equal((await win.evaluate(() => window.leadFinder.queueState())).items.length, 0);
  await win.getByRole('button', { name: 'Stop Search' }).click();

  assert.deepEqual(errors, []);
});
