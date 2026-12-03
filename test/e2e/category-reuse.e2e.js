'use strict';
// The case from a user's screenshot, in the real app: a category deleted by
// an older version ("Marrige Bureau", with its WhatsApp and email campaigns)
// whose id was given to a new category ("Cosmatic"). Clicking Cosmatic must
// open Cosmatic's own campaign, and the old campaigns are shown nowhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { LeadStore } = require('../../src/database/db');
const { OutreachStore } = require('../../src/database/wa-store');
const { DEFAULT_CONFIG } = require('../../src/whatsapp/outreach');
const { unlock, activationEnv } = require('./helpers');

const root = path.join(__dirname, '..', '..');
const DAY = 24 * 3600_000;

function seed(file) {
  const s = new LeadStore(file);
  const bureau = s.ensureCategory('Marrige Bureau');
  const estate = s.ensureCategory('Real Estate');
  let i = 0;
  const add = (name, phoneRaw, cat) => s.save({ placeKey: `0x${++i}:0x9`, mapsUrl: `https://www.google.com/maps/place/R${i}`, name, phoneRaw, address: 'Lahore, Pakistan', websiteStatus: 'no_website', categoryId: cat.id });
  add('Rishta Center', '03001112223', bureau);
  add('Prime Estate', '03004445556', estate);
  // Its WhatsApp campaign, made 5 days ago, with its own prompt and queue.
  const wa = new OutreachStore(s.db);
  const old = wa.createCampaign('Marrige Bureau', { ...DEFAULT_CONFIG, test: false, aiWrite: true, aiPrompt: 'Old marriage bureau prompt' }, Date.now() - 5 * DAY, String(bureau.id));
  wa.addContacts(old, [{ phone: '+923001112223', leadId: 1, name: 'Rishta' }], {}, Date.now() - 5 * DAY);
  // An older version deleted the category; the next category got its id.
  s.db.prepare('UPDATE businesses SET category_id = NULL WHERE category_id = ?').run(bureau.id);
  s.db.prepare('DELETE FROM categories WHERE id = ?').run(bureau.id);
  s.db.prepare("DELETE FROM app_state WHERE key = 'categories.lastId'").run();
  const now = new Date().toISOString();
  s.db.prepare('INSERT INTO categories (id, name, name_key, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)').run(bureau.id, 'Cosmatic', 'cosmatic', now, now);
  add('Glow Cosmetics', '03007778889', { id: bureau.id });
  s.setWhatsAppResult('+923007778889', 'available', 'baileys');
  s.setWhatsAppResult('+923004445556', 'available', 'baileys');
  s.close();
  return { old, cosmatic: bureau.id };
}

test('a category id given again: the new category opens its own campaign; the deleted one is gone', { timeout: 300_000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-reuse-e2e-'));
  const userData = path.join(tmp, 'app');
  fs.mkdirSync(userData);
  const { old } = seed(path.join(userData, 'leads.db'));
  const env = { ...process.env, ...activationEnv, LEAD_FINDER_USER_DATA: userData, LEAD_FINDER_CHROME_EXE: path.join(tmp, 'no-chrome'), LEAD_FINDER_NO_UPDATES: '1', LEAD_FINDER_TEST_BAILEYS: path.join(__dirname, 'fake-baileys.js'), LEAD_FINDER_TEST_BAILEYS_LOG: path.join(tmp, 'wa.log'), LEAD_FINDER_TEST_BAILEYS_NUMBERS: '923007778889' };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: [root], cwd: root, env });
  t.after(async () => {
    await app.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  await unlock(win);
  await win.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Outreach' }).click();
  const out = win.locator('.outreach');
  const row = (name) => out.getByRole('list', { name: 'Category campaigns' }).getByRole('listitem').filter({ hasText: name });
  await row('Cosmatic').waitFor();

  const overview = await win.evaluate(() => window.leadFinder.outreachOverview());
  assert.ok(!overview.campaigns.some((c) => c.id === old), 'the old campaign is not listed');
  assert.equal(await out.getByText('Marrige Bureau').count(), 0, 'shown nowhere');
  const st = await win.evaluate((i) => window.leadFinder.outreachState(i), old);
  assert.equal(st.status, 'stopped');

  await row('Cosmatic').locator('.campaign-item').click();
  await out.getByRole('heading', { name: 'Cosmatic', exact: true }).waitFor();
  const opened = (await win.evaluate(() => window.leadFinder.outreachOverview())).campaigns.find((c) => c.name === 'Cosmatic');
  assert.ok(opened && opened.id !== old, 'Cosmatic has a campaign of its own');
  const snap = await win.evaluate((i) => window.leadFinder.outreachState(i), opened.id);
  assert.equal(snap.config.aiPrompt, '', 'not the old prompt');
  assert.ok(!snap.contacts.some((c) => c.phone === '+923001112223'), 'not the old contacts');

  // Another category, then back: each click shows that category's campaign.
  await row('Real Estate').locator('.campaign-item').click();
  await out.getByRole('heading', { name: 'Real Estate', exact: true }).waitFor();
  await row('Cosmatic').locator('.campaign-item').click();
  await out.getByRole('heading', { name: 'Cosmatic', exact: true }).waitFor();

  // AI mode keeps Add Message and Add Link: own messages after the AI's, links with it.
  await out.getByRole('tab', { name: /^Messages/ }).click();
  await out.getByRole('switch', { name: 'Write each message with AI' }).click();
  await out.locator('.or-ai-prompt textarea').fill('Offer a website.');
  await out.getByRole('group', { name: 'Add to the campaign' }).getByRole('button', { name: 'Add Message' }).click();
  await out.getByRole('textbox', { name: 'Your message 1' }).fill('Hamara portfolio dekhiye {name}.');
  await out.getByRole('group', { name: 'Add to the campaign' }).getByRole('button', { name: 'Add Link' }).click();
  await out.getByLabel('Link 1 address').fill('https://axora.example');
  await win.getByRole('region', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save settings' }).click();
  await win.locator('.toast').filter({ hasText: 'Campaign settings saved.' }).waitFor();
  const saved = (await win.evaluate((i) => window.leadFinder.outreachState(i), opened.id)).config;
  assert.equal(saved.aiWrite, true);
  assert.deepEqual(saved.aiExtra, ['Hamara portfolio dekhiye {name}.']);
  assert.deepEqual(saved.links, [{ title: '', url: 'https://axora.example/' }]);
  await out.getByRole('textbox', { name: 'Your message 1' }).waitFor();

  // A new category never gets an old id again.
  const cats = await win.evaluate(() => window.leadFinder.listCategories());
  assert.deepEqual(cats.categories.map((c) => c.name).sort(), ['Cosmatic', 'Real Estate']);
  assert.deepEqual(errors, []);
});
