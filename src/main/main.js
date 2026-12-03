'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, shell, Tray } = require('electron');
const { LeadStore, DATE_RE, formatCategory } = require('../database/db');
const { E164, resolvePhoneCountry, phoneCountries } = require('../database/phone');
const { leadsToCsv } = require('../export/csv');
const { ChromeConnection, ChromeError, ConnectCancelled, defaultUserDataDir, listProfiles, describeProfile, openPlain } = require('../browser/chrome');
const { SearchSession, WEBSITE_FILTERS } = require('../browser/search-session');
const { FacebookSession } = require('../browser/facebook-session');
const { LinkedInSession } = require('../browser/linkedin-session');
const { cleanPageLink } = require('../browser/linkedin');
const { runSources } = require('../browser/search-sources');
const podcastLib = require('../browser/podcasts');
const { PodcastSearch } = require('../browser/podcast-search');
const { readResults, readSpotifyPage } = require('../browser/podcast-read');
const { PLATFORMS, ADAPTERS, browserFindOf } = require('../browser/podcast-platforms');
const { robotsChecker } = require('../browser/robots');
const { Vault } = require('./vault');
const { FileLibrary } = require('./file-library');
const { createEmail, registerEmailIpc } = require('../email/service');
const { createAI } = require('../ai/service');
const { EmailVerifier } = require('../browser/email-verify');
const { contactRowsFromCsv } = require('../export/csv-import');
const { PROVIDERS: CONTACT_PROVIDERS, extensionState, installedIn } = require('../browser/extension-contacts');

// Requests from here (Apple Podcasts, feeds, websites) try IPv6 and IPv4
// side by side; Node gives each address only 250ms to connect, so a slow
// connection (or no IPv6 at all) fails at random. Each gets 2.5 seconds.
require('node:net').setDefaultAutoSelectFamilyAttemptTimeout(2500);
const { AppLock } = require('./applock');
const { Activation } = require('./activation');
const { Updater, fileLog } = require('./updater');
const { Autopilot } = require('./autopilot');
const { SearchQueue } = require('./search-queue');
const automation = require('./automation');
const autologon = require('./windows-autologon');
const { Assistant } = require('./wa-assistant');

const DEV_URL = process.env.VITE_DEV_SERVER_URL || '';
const RENDERER_FILE = path.join(__dirname, '..', '..', 'dist', 'renderer', 'index.html');

// Test runs point the app at throwaway data directories.
if (process.env.LEAD_FINDER_USER_DATA) app.setPath('userData', process.env.LEAD_FINDER_USER_DATA);

// One running copy per data folder: two copies would also mean two outreach
// schedulers. A second launch just brings the existing window forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => showWindow());

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

let win = null;
let updater = null;
let chats = null; // ChatService
let outreach = null; // Outreach scheduler
let audioLibrary = null; // voice files for outreach (whatsapp/audio-library.js)
let fileLibrary = null; // images, documents and audio attached to campaigns and the assistant (file-library.js)
let secrets = null; // SMTP passwords and the Groq key, encrypted with the OS keychain (vault.js)
let email = null; // email accounts and campaigns (email/)
let ai = null; // the Groq assistant (ai/)
let store = null;
let search = null; // { controller, promise }
const chrome = new ChromeConnection({
  onStatus: (message) => sendStatus({ state: 'connecting', phase: 'connection', step: 'connecting', message }),
  // Chrome refuses chrome:// addresses from other programs, so the setup
  // address is put on the clipboard for the user to paste.
  onNeedsToggle: ({ url }) => {
    clipboard.writeText(url);
    notice('needs_user', 'Chrome needs you', 'Chrome asks for permission to connect. Open Chrome and allow it, or choose the Lead Finder automation profile in Settings for unattended use.');
  },
  // Settings > Chrome Automation: which Chrome folder and profile, and
  // whether Chrome may be started.
  options: () => chromeOptions(),
  confirmRestart: async ({ profileName, reason }) => {
    // Allowed in Settings: no question (nobody may be at the computer).
    if (store && automationSettings().chrome.autoRestart) {
      notice('chrome_restart', 'Chrome restarted', `Chrome is restarting with the profile "${profileName}"${reason ? ` ${reason}` : ''}.`);
      return true;
    }
    // Nobody to answer: not restarted.
    if (!win || win.isDestroyed() || !win.isVisible()) return false;
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Restart Chrome', 'Not now'],
      defaultId: 0,
      cancelId: 1,
      title: 'Restart Chrome?',
      message: `Lead Finder needs to restart Chrome${reason ? ` ${reason}` : ''}.`,
      detail:
        `Chrome closes normally and reopens with the same profile ("${profileName}"), and your tabs are restored. ` +
        'Your login, cookies, bookmarks and extensions are not changed. Unsaved text in open pages may be lost.',
    });
    return response === 0;
  },
});
const tabs = { main: null, check: null, detail: null, facebook: null, linkedin: null, spotify: null, amazon: null, deezer: null, playerfm: null, pandora: null };
let lastStatus = { state: 'idle', message: 'Ready' };
let interrupted = null; // last search, if the app ended while it was running

// --- automation (Settings > Automation; see automation.js) ----------------------

let autopilot = null; // continuous searches (autopilot.js)
let searchQueue = null; // Leads tab searches waiting their turn (search-queue.js)
let tray = null;
let notifier = null;
const AUTOMATION_PROFILE_DIR = () => path.join(app.getPath('userData'), 'chrome-automation');

function automationSettings() {
  return automation.readSettings(store);
}

function chromeOptions() {
  if (!store) return {};
  const s = automationSettings().chrome;
  return s.profile === 'automation' ? { userDataDir: AUTOMATION_PROFILE_DIR(), autoLaunch: s.autoLaunch } : { profileDir: s.profileDir || '', autoLaunch: s.autoLaunch };
}

const autoLog = (line) => {
  try {
    autoLogFile ||= fileLog(path.join(app.getPath('userData'), 'automation.log'));
    autoLogFile({ msg: String(line) });
  } catch {}
};
let autoLogFile = null;

// A desktop notification (Settings: Notifications), never more than one of a
// kind every few minutes.
function notice(kind, title, body) {
  if (!notifier) {
    notifier = new automation.Notifier({
      show: (t, b) => Notification.isSupported() && new Notification({ title: `Lead Finder: ${t}`, body: b, silent: false }).show(),
      enabled: () => !store || automationSettings().notifications,
      log: autoLog,
    });
  }
  return notifier.notify(kind, title, body);
}

// Search status worth a notification (the search itself already waits).
function noticeFromStatus(st) {
  const m = String(st.message || '');
  if (st.state === 'paused' && /CAPTCHA|unusual traffic/i.test(m)) notice('captcha', 'CAPTCHA detected', `${search?.auto ? `"${search.auto}": ` : ''}Google asks for verification. Complete it in Chrome; the search continues by itself.`);
  else if (st.state === 'paused' && /consent page/i.test(m)) notice('captcha', 'Manual verification required', 'Google shows a consent page in Chrome. Make your choice there; the search continues by itself.');
  else if (/Chrome closed unexpectedly/i.test(m)) notice('chrome', 'Chrome disconnected', 'Lead Finder is reopening Chrome and continues the search.');
  else if (/Network problem/i.test(m)) notice('offline', 'Internet disconnected', 'Lead Finder retries by itself when the connection is back.');
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function sendStatus(status) {
  if (status.state || status.message) noticeFromStatus(status);
  sendLiveCounts();
  lastStatus = { ...lastStatus, ...status };
  if (status.state && !('errorCode' in status)) lastStatus.errorCode = null;
  send('search:status', lastStatus);
}

let hiddenOnce = false;
function createWindow({ show = true } = {}) {
  win = new BrowserWindow({
    show,
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 480,
    title: 'Lead Finder',
    autoHideMenuBar: true,
    backgroundColor: '#f7f7f5',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  win.setMenu(null);
  // Background mode: closing hides the window; the work goes on (tray: Open, Quit).
  win.on('close', (e) => {
    if (quitting || !store || !automationSettings().background) return;
    e.preventDefault();
    win.hide();
    if (!hiddenOnce) {
      hiddenOnce = true;
      notice('background', 'Still running', 'Lead Finder keeps working in the background. Open it again from its icon in the tray; Quit there stops it.');
    }
  });
  // The window only ever shows the bundled UI.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(RENDERER_FILE);
}

// IPC is only accepted from our own renderer document.
function trustedSender(event) {
  const url = event.senderFrame?.url || '';
  if (DEV_URL) return url.startsWith(DEV_URL);
  return url.startsWith('file://') && decodeURIComponent(new URL(url).pathname).endsWith('/dist/renderer/index.html');
}

// Until the PIN is entered, only the lock screen's own calls are answered;
// everything else is refused here in the main process, so reloading or
// manipulating the window cannot reach leads or features.
const LOCK_FREE = new Set(['lock:state', 'lock:setup', 'lock:unlock', 'lock:reset', 'update:status', 'update:openDownload']);

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trustedSender(event)) throw new Error('Untrusted sender');
    if (!LOCK_FREE.has(channel) && !appLock?.unlocked) throw new Error('Locked');
    return fn(...args);
  });
}

// The 4-digit app lock.
let appLock = null;

// --- subscription (activation) ----------------------------------------------------
// Codes are made, emailed to the administrator and checked here in the main
// process (never in the window): see activation.js.

let activation = null;

// activation-config.json (contact numbers) is in the repository;
// activation-secret.json (secret, administrator email, SMTP) is not: it is
// made from tools/activation/.env when the app is built. Running from source
// (npm run dev) reads tools/activation/.env itself, so changes there apply
// on the next start without a build step.
function activationConfig() {
  const read = (f) => {
    try {
      return require(f);
    } catch {
      return {};
    }
  };
  let config = { ...read('./activation-config.json'), ...read('./activation-secret.json') };
  if (!app.isPackaged) {
    const { loadEnv, appSettings } = require('../../tools/activation/lib');
    const env = loadEnv();
    const { settings } = appSettings(env);
    if (settings.secret) config.secret = settings.secret;
    if (settings.adminEmail) config.adminEmail = settings.adminEmail;
    if (settings.smtp.host) config.smtp = settings.smtp;
    if (settings.fallbackPattern) config.fallbackPattern = settings.fallbackPattern;
    if (env.CONTACT_WHATSAPP || env.CONTACT_PHONE) config.contact = { whatsapp: (env.CONTACT_WHATSAPP || '').replace(/\D/g, ''), phone: (env.CONTACT_PHONE || '').replace(/[^\d+]/g, '') };
  }
  // Tests use their own settings (and a local mail server); never honoured
  // in a packaged app.
  if (process.env.LEAD_FINDER_ACTIVATION_CONFIG && !app.isPackaged) config = { ...config, ...JSON.parse(process.env.LEAD_FINDER_ACTIVATION_CONFIG) };
  return config;
}

function createActivation() {
  const config = activationConfig();
  const { createMailer, mailError } = require('./mailer');
  const mailer = config.smtp?.host ? createMailer(config.smtp, { allowInsecure: !app.isPackaged }) : null;
  // End-to-end tests only (never packaged): their own record of the trial.
  const trialFile = !app.isPackaged && process.env.LEAD_FINDER_TEST_TRIAL_FILE;
  return new Activation({ store, config, mailer, mailError, ...(trialFile ? { trialFile } : {}) });
}

// --- the daily lead allowance (main/lead-quota.js) ---------------------------------

let leadQuota = null;
let limitNotified = null; // the day the user was told the allowance is used up

function initLeadQuota() {
  const { LeadQuota } = require('./lead-quota');
  const testLimits = !app.isPackaged && process.env.LEAD_FINDER_TEST_DAILY_LEADS ? JSON.parse(process.env.LEAD_FINDER_TEST_DAILY_LEADS) : null;
  leadQuota = new LeadQuota({
    store,
    plan: () => {
      const st = activation.status();
      if (st.state === 'active') return st.plan;
      if (st.state === 'cancelled') return 'cancelled';
      return st.state === 'expired' && st.plan === 'free_trial' ? 'free_trial_ended' : null;
    },
    now: () => activation.now(),
    config: { ...(activationConfig().limits || {}), ...(testLimits || {}), trialLeads: activation.trialConfig?.leads },
  });
  // The trial's leads are also remembered outside the app's data.
  store.setLeadGate(() => leadQuota.gate(), onLeadLimit, (g) => g.day === 'free_trial' && activation.noteTrialUse(store.creditsOn('free_trial')));
  // End-to-end tests only (never packaged): a lead saved as a search saves it.
  if (testLimits) {
    globalThis.__leadFinderTest = {
      saveLead(data) {
        const res = store.save(data);
        if (res.lead) send('leads:added', res.lead);
        send('quota:state', leadQuota.status());
        return { isNewLead: res.isNewLead, limitReached: Boolean(res.limitReached) };
      },
      quota: () => leadQuota.status(),
    };
  }
}

// A lead was refused: the allowance is used up. Every search stops (the
// lead finding ones; nothing else) and the window offers the plans.
function onLeadLimit() {
  const st = leadQuota.status();
  if (search && !search.controller.signal.aborted) {
    sendStatus({ state: 'stopping', message: leadQuota.message(st.limit) });
    search.controller.abort();
  }
  podcastRun?.controller.abort();
  if (limitNotified !== st.day) {
    limitNotified = st.day;
    send('quota:reached', { ...st, error: leadQuota.message(st.limit) });
  }
  send('quota:state', st);
}

// Before a lead search starts.
function requireLeadAllowance() {
  return leadQuota ? leadQuota.check() : { ok: true };
}

function requirePlan() {
  const st = activation.status();
  if (st.state === 'active') return { ok: true };
  const error = st.state === 'cancelled' ? `Your ${st.planName} subscription has been cancelled. Contact us under Activate to reactivate it.` : st.state === 'expired' ? `Your ${st.planName} plan has ended. Renew it under Activate to continue.` : 'This needs an active plan. Click Activate at the top to choose a plan.';
  return { ok: false, subscription: st.state, error };
}

// Subscriptions the administrator cancelled by email (main/cancellations.js).
let cancellationPoller = null;
function startCancellationChecks() {
  const { CancellationPoller } = require('./cancellations');
  cancellationPoller = new CancellationPoller({
    config: activationConfig().cancellations,
    activation,
    state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    onCancelled: () => sendActivation(),
  });
  cancellationPoller.start();
}

let lastActivationState = null;
function sendActivation() {
  const st = activation.status();
  // A plan that ended stops WhatsApp checks (the linked session is kept).
  if (lastActivationState === 'active' && st.state !== 'active') {
    wa?.disconnect().catch(() => {});
    waAccounts?.disconnectAll().catch(() => {});
  }
  // The plan is active again: every linked account comes back by itself.
  if (lastActivationState && lastActivationState !== 'active' && st.state === 'active') {
    wa?.hasSession().then((has) => has && wa.connect()).catch(() => {});
    waAccounts?.reconnectSaved().catch(() => {});
  }
  lastActivationState = st.state;
  if (leadQuota) send('quota:state', leadQuota.status());
  send('activation:status', st);
  return st;
}

// The time from an HTTPS answer's Date header, so a computer clock set
// wrong doesn't change when a plan ends. Best effort; offline is fine.
async function syncNetworkTime() {
  if (process.env.LEAD_FINDER_NO_NETWORK_TIME === '1') return;
  try {
    const res = await fetch('https://www.google.com/generate_204', { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    const date = Date.parse(res.headers.get('date') || '');
    if (Number.isFinite(date)) activation.setNetworkTime(date);
  } catch {}
}

// A plan that ends while the app is open is noticed within a minute.
function watchActivation() {
  syncNetworkTime().finally(() => sendActivation());
  setInterval(() => {
    if (activation.status().state !== lastActivationState) sendActivation();
  }, 60_000).unref();
  setInterval(syncNetworkTime, 6 * 60 * 60 * 1000).unref();
}

async function requestActivation(plan) {
  if (typeof plan !== 'string') return { ok: false, error: 'Choose a plan first.' };
  const r = await activation.request(plan);
  return { ...r, status: sendActivation() };
}

async function verifyActivation(code, plan) {
  if (typeof code !== 'string' || code.length > 20 || typeof plan !== 'string') return { ok: false, error: 'Enter the 6-digit code.' };
  const r = await activation.verify(code, plan);
  const status = sendActivation();
  if (r.ok) {
    wa?.hasSession().then((has) => has && wa.connect()).catch(() => {});
    waAccounts?.reconnectSaved().catch(() => {});
  }
  return { ...r, status };
}

// The administrator's WhatsApp or phone, from activation-config.json only.
function openContact(kind, text) {
  const c = activation.config.contact || {};
  if (kind === 'whatsapp' && /^\d{8,15}$/.test(c.whatsapp || '')) {
    shell.openExternal(`https://wa.me/${c.whatsapp}?text=${encodeURIComponent(String(text || '').slice(0, 500))}`);
    return { ok: true };
  }
  if (kind === 'call' && /^\+?\d{8,15}$/.test(c.phone || '')) {
    shell.openExternal(`tel:${c.phone}`);
    return { ok: true };
  }
  return { ok: false };
}

function validateKeyword(value) {
  if (typeof value !== 'string') return { error: 'Enter a search keyword.' };
  const keyword = value.replace(/\s+/g, ' ').trim();
  if (keyword.length < 2) return { error: 'Enter a search keyword (at least 2 characters).' };
  if (keyword.length > 120) return { error: 'The keyword is too long (120 characters maximum).' };
  if (/[\u0000-\u001f\u007f]/.test(keyword)) return { error: 'The keyword contains invalid characters.' };
  return { keyword };
}

function validateCategory(value) {
  if (typeof value !== 'string') return { error: 'Enter a category.' };
  const category = formatCategory(value);
  if (category.length < 2) return { error: 'Enter a category (at least 2 characters), e.g. Software House.' };
  if (category.length > 60) return { error: 'The category is too long (60 characters maximum).' };
  if (/[\u0000-\u001f\u007f]/.test(category)) return { error: 'The category contains invalid characters.' };
  return { category };
}

// Lead filters arrive from the renderer; only known, well-formed fields pass.
// Each lead with its email's verification ({ status, reason, state, fresh }, or null).
function withVerification(leads) {
  if (!email?.verification) return leads;
  const key = (l) => String(l.email || '').trim().toLowerCase();
  const seen = email.verification.lookup(leads.map(key).filter(Boolean));
  return leads.map((l) => {
    const v = seen.get(key(l));
    return { ...l, emailVerify: v ? { status: v.status, reason: v.reason, state: v.state, fresh: v.fresh, role: v.role } : null };
  });
}

function validateFilter(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  if (f.category === 'none' || f.category === 'all') out.category = f.category;
  else if (Number.isInteger(f.category) && f.category > 0) out.category = f.category;
  else out.category = 'all';
  if (f.website === 'with' || f.website === 'without') out.website = f.website;
  if (f.whatsapp === 'available' || f.whatsapp === 'unavailable') out.whatsapp = f.whatsapp;
  for (const k of ['date', 'from', 'to', 'before']) {
    if (typeof f[k] === 'string' && DATE_RE.test(f[k])) out[k] = f[k];
  }
  if (f.campaign === 'seen' || f.campaign === 'unseen') out.campaign = f.campaign;
  if (['seen', 'unseen', 'dnc'].includes(f.call)) out.call = f.call;
  if (['valid', 'invalid', 'risky', 'unknown', 'catch_all', 'checking', 'none'].includes(f.verify)) out.verify = f.verify;
  if (['maps', 'facebook', 'linkedin', 'podcast', 'import'].includes(f.source)) out.source = f.source;
  if (typeof f.search === 'string' && f.search.trim()) out.search = f.search.trim().slice(0, 100);
  return out;
}

// --- Chrome tabs -----------------------------------------------------------

// Google Maps works in the tabs of one window (main, check, detail);
// Facebook and LinkedIn each have a window of their own, and so does each
// podcast platform read in Chrome. Each search worker
// only ever uses its own pages, so none navigates, hides or slows down
// another's page.
const MAPS_TABS = ['main', 'check', 'detail'];
const FACEBOOK_TABS = ['facebook'];
const LINKEDIN_TABS = ['linkedin'];
const OWN_WINDOWS = ['facebook', 'linkedin', 'spotify', 'amazon', 'deezer', 'playerfm', 'pandora'];

async function tab(name) {
  const t = tabs[name];
  if (t && !t.isClosed()) return t;
  if (!chrome.connected) throw new Error('Target page, context or browser has been closed');
  tabs[name] = OWN_WINDOWS.includes(name) ? await chrome.newWindowPage() : await newMapsTab();
  return tabs[name];
}

// A new tab in the Google Maps window, next to an open Maps tab. With none
// left, a plain tab, or a window of its own while Facebook's window is open
// (a plain tab could land there).
async function newMapsTab() {
  const beside = MAPS_TABS.map((k) => tabs[k]).find((p) => p && !p.isClosed());
  if (beside) return chrome.newTabBeside(beside);
  if (OWN_WINDOWS.some((k) => tabs[k] && !tabs[k].isClosed())) return chrome.newWindowPage();
  return chrome.context.newPage();
}

// A tab opened during block recovery replaces the role's old tab.
async function adoptTab(name, page) {
  const old = tabs[name];
  tabs[name] = page;
  if (old && old !== page && !old.isClosed()) await old.close().catch(() => {});
}

function resetTabs(profile) {
  for (const k of Object.keys(tabs)) tabs[k] = null;
  // The tab that showed chrome://version becomes the visible Maps tab.
  tabs.main = profile.page;
}

async function connectChrome(signal) {
  const wasConnected = chrome.connected;
  sendStatus({ state: 'connecting', phase: 'connection', step: 'connecting', message: 'Connecting to Chrome' });
  const profile = await chrome.connect({ signal });
  if (!wasConnected) resetTabs(profile);
  // Only reported after a real, verified CDP connection.
  sendStatus({ state: 'connecting', phase: 'connection', step: 'connected', profile: profileLabel(profile), message: `Connected to Chrome profile "${profile.name}"` });
  return profile;
}

function profileLabel(profile) {
  return `${profile.name}${profile.account ? ` (${profile.account})` : ''}`;
}

// --- search ----------------------------------------------------------------

// What a search would run with, checked against the sources switched on now
// (nothing is saved or started): { ok, keyword, cat, linkedinKeyword,
// linkedinLocation, linkedinLink, withMaps, withFacebook, withLinkedIn } or
// { ok: false, error }. Also checks a search added to the queue.
function checkSearch(rawKeyword, rawCategory, rawLinkedIn, rawLocation = '') {
  // The source switches above the Leads table, as they are now.
  const withMaps = mapsSearchOn();
  const withFacebook = facebookSearchOn();
  const withLinkedIn = linkedinSearchOn();
  if (!withMaps && !withFacebook && !withLinkedIn) return { ok: false, error: 'Turn on at least one source: Google Maps, Facebook or LinkedIn.' };
  let keyword = '';
  let cat = { category: '' };
  if (withMaps || withFacebook) {
    const k = validateKeyword(rawKeyword);
    if (k.error) return { ok: false, error: k.error };
    keyword = k.keyword;
    cat = validateCategory(rawCategory);
    if (cat.error) return { ok: false, error: cat.error };
  }
  let linkedinKeyword = '';
  let linkedinLocation = '';
  // My connections alone needs no LinkedIn search words.
  const lim = linkedinModes();
  const connectionsOnly = lim.connections && !lim.people && !lim.jobs && !lim.posts && !lim.companies;
  let linkedinLink = '';
  if (withLinkedIn && lim.link) {
    linkedinLink = cleanPageLink(rawLinkedIn) || '';
    if (!linkedinLink) return { ok: false, error: 'LinkedIn link: paste the address of a LinkedIn page (https://www.linkedin.com/...).' };
  }
  if (withLinkedIn) {
    const k = lim.link ? { keyword: 'LinkedIn link' } : connectionsOnly && !String(rawLinkedIn || '').trim() ? { keyword: 'LinkedIn connections' } : validateKeyword(rawLinkedIn);
    if (k.error) return { ok: false, error: `LinkedIn search: ${k.error.replace(/^Enter a search keyword/, 'enter what to search for')}` };
    linkedinKeyword = k.keyword;
    linkedinLocation = String(rawLocation || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    // LinkedIn alone: its leads go to the category given, else one named after its search.
    if (!keyword) {
      keyword = linkedinKeyword;
      const given = validateCategory(rawCategory);
      cat = given.error ? validateCategory(lim.link ? 'LinkedIn Link' : connectionsOnly ? 'LinkedIn Connections' : linkedinKeyword) : given;
      if (cat.error) return { ok: false, error: cat.error };
    }
  }
  return { ok: true, keyword, cat, linkedinKeyword, linkedinLocation, linkedinLink, withMaps, withFacebook, withLinkedIn };
}

// A search is running (from the Leads tab, the assistant or a continuous search).
function searchBusy() {
  return Boolean(search || autopilot?.active());
}

// rawKeyword/rawCategory: the Google Maps and Facebook search; rawLinkedIn:
// LinkedIn's own search (its search bar). Only the sources switched on run.
// A refusal says why, for the search queue: invalid (the search itself),
// busy, or hold (the plan or today's lead limit).
async function startSearch(rawKeyword, rawCategory, rawWebsite, rawLinkedIn, rawLocation = '', rawFindEmails = false) {
  const checked = checkSearch(rawKeyword, rawCategory, rawLinkedIn, rawLocation);
  if (!checked.ok) return { ...checked, invalid: true };
  const { keyword, linkedinKeyword, linkedinLocation, linkedinLink, withMaps, withFacebook, withLinkedIn } = checked;
  const cat = checked.cat;
  const websiteFilter = WEBSITE_FILTERS.has(rawWebsite) ? rawWebsite : 'without';
  const findEmails = rawFindEmails === true;
  if (searchBusy()) return { ok: false, busy: true, error: `A search is already running${autopilot?.active() ? ` ("${autopilot.active().keyword}")` : ''}. Click Stop Search first.` };
  const plan = requirePlan();
  if (!plan.ok) return { ...plan, hold: true };
  const allowance = requireLeadAllowance();
  if (!allowance.ok) return { ...allowance, hold: true };
  const sources = [...(withMaps ? ['maps'] : []), ...(withFacebook ? ['facebook'] : []), ...(withLinkedIn ? ['linkedin'] : [])];
  // Saved (or matched to an existing spelling) before the search starts.
  let category;
  try {
    category = store.ensureCategory(cat.category);
  } catch (err) {
    return { ok: false, invalid: true, error: `Could not save the category: ${err.message}` };
  }

  // Settings > Continuous search on: the same search, country after country
  // (Settings' countries), round after round, until Stop.
  const cont = automationSettings().search;
  if (cont.continuous && cont.countries.length && (withMaps || withFacebook)) {
    const r = autopilot.add({ keyword, category: category.name, countries: cont.countries, websiteFilter, findEmails, origin: 'leads', search: { withMaps, withFacebook, withLinkedIn, linkedinKeyword } });
    if (!r.ok) return { ok: false, error: r.error };
    store.setState('lastSearch', { keyword, category: category.name, linkedinKeyword, linkedinLocation, sources, state: 'running', continuous: true, startedAt: new Date().toISOString() });
    autopilot.start();
    sendStatus({ state: 'connecting', phase: 'connection', step: 'connecting', keyword: `${keyword} in ${cont.countries[0]}`, category: category.name, sources, message: `Continuous search: ${cont.countries.join(' → ')}, then again` });
    return { ok: true, keyword, category, continuous: true };
  }
  const r = launchSearch({ keyword, category, websiteFilter, findEmails, withMaps, withFacebook, withLinkedIn, linkedinKeyword, linkedinLocation, linkedinLink, limit: AUTO_LIMIT });
  return { ok: r.ok, keyword: r.keyword, category: r.category };
}

// Runs one search with the existing engine: from the Search button, or one
// country of a continuous search (auto: its query). search.promise resolves
// to how it ended: { state: 'done' | 'stopped' | 'error', code, message,
// newLeads, url }. limit: listings processed (end-to-end tests only).
// liModes / liPages: LinkedIn modes and Page-link pages for this search only
// (the assistant's); otherwise those saved for the Leads tab.
function launchSearch({ keyword, category, websiteFilter, findEmails, withMaps, withFacebook = false, withLinkedIn = false, linkedinKeyword = '', linkedinLocation = '', linkedinLink = '', liModes = null, liPages = null, auto = null, signal = null, limit = 0 }) {
  const sources = [...(withMaps ? ['maps'] : []), ...(withFacebook ? ['facebook'] : []), ...(withLinkedIn ? ['linkedin'] : [])];
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  search = { controller, auto };
  let outcome = { state: 'error', code: 'unknown', message: '' };
  let mapsSession = null; // its listed results and whether it reached their end
  // Remembered so a search cut short by a crash can be resumed.
  store.setState('lastSearch', { keyword, category: category.name, linkedinKeyword, linkedinLocation, sources, state: 'running', startedAt: new Date().toISOString() });
  interrupted = null;
  let expectedProfilePath = null;
  const startedAt = new Date().toISOString();
  let stats = null;
  sendStatus({ state: 'connecting', phase: 'connection', step: 'connecting', keyword, category: category.name, linkedinKeyword, sources, source: sources[0], facebook: null, linkedin: null, workers: null, processed: 0, leads: 0, newLeads: 0, skipped: 0, message: 'Connecting to Chrome' });

  search.promise = (async () => {
    try {
      expectedProfilePath = (await connectChrome(controller.signal)).path;
      if (controller.signal.aborted) {
        sendStatus({ state: 'stopped', message: 'Search stopped' });
        outcome = { state: 'stopped' };
        return outcome;
      }
      const pages = {
        main: () => tab('main'),
        check: () => tab('check'),
        detail: () => tab('detail'),
        facebook: () => tab('facebook'),
        linkedin: () => tab('linkedin'),
        open: () => newMapsTab(),
        adopt: (name, page) => adoptTab(name, page),
      };
      // Both workers may lose Chrome at the same moment: one reconnect or
      // restart runs at a time, and the other worker waits for it.
      let chromeTask = null;
      const once = (fn) => (chromeTask ||= fn().finally(() => (chromeTask = null)));
      const recoveryFor = (own) => ({
        // Chrome or the tab closed during the search: reopen/reconnect the
        // same profile (Chrome may ask the user to Allow), never another one.
        reconnect: async () => {
          if (!automationSettings().chrome.autoReconnect) throw Object.assign(new Error('automatic reconnection is turned off in Settings'), { code: 'restart_declined' });
          if (chromeTask) await chromeTask.catch(() => {});
          if (chrome.connected) {
            for (const k of own) tabs[k] = null; // only this worker's tab was closed
            return;
          }
          await once(async () => {
            const profile = await chrome.connect({ signal: controller.signal });
            if (expectedProfilePath && profile.path !== expectedProfilePath) {
              await chrome.disconnect();
              throw Object.assign(new Error(`Chrome reopened with a different profile ("${profile.name}"); Lead Finder will not switch accounts`), {
                code: 'wrong_profile',
              });
            }
            resetTabs(profile);
            sendStatus({ profile: profileLabel(profile) });
          });
        },
        canRestart: () => !chromeTask && automationSettings().captcha.restartChrome && chrome.canRestart(),
        restart: () =>
          once(async () => {
            const profile = await chrome.restartAndAttach(controller.signal);
            resetTabs(profile);
            sendStatus({ profile: profileLabel(profile) });
            return true;
          }),
      });
      // How local numbers are read (Facebook posts, LinkedIn pages, websites).
      const country = phoneCountry();
      const diagnose = searchDiagnostics(keyword);
      stats = await runSources({
        withMaps,
        withFacebook,
        withLinkedIn,
        signal: controller.signal,
        send: (event, payload) => {
          if (event === 'status') return sendStatus(payload);
          send('leads:added', payload);
          startQueuedCampaign(category.id);
          if (leadQuota) send('quota:state', leadQuota.status());
          verifier?.poke(); // check the new number on WhatsApp in the background
        },
        createMaps: (emit) => (mapsSession = search.maps = new SearchSession({ keyword, categoryId: category.id, websiteFilter, findEmails, allow: findEmails ? robotsChecker({ signal: controller.signal }) : null, store, signal: controller.signal, pages, recovery: recoveryFor(MAPS_TABS), emit, limit })),
        createFacebook: (emit) =>
          new FacebookSession({
            keyword,
            categoryId: category.id,
            categoryName: category.name,
            country,
            store,
            signal: controller.signal,
            pages,
            recovery: recoveryFor(FACEBOOK_TABS),
            diagnose,
            emit,
          }),
        createLinkedIn: (emit) =>
          new LinkedInSession({
            keyword: linkedinKeyword,
            location: linkedinLocation,
            modes: liModes || linkedinModes(),
            link: linkedinLink ? { url: linkedinLink, ...(liPages || linkPages()) } : null,
            // People: contact discovery checks emails with mail servers (or
            // the user's self-hosted verifier) and reads company websites
            // only where their robots.txt allows.
            verifier: contactSettings().verify ? new EmailVerifier({ reacherUrl: contactSettings().verifierUrl || null }) : null,
            // ContactOut: read in the connected Chrome profile, which must have it enabled.
            extension: contactExtension(expectedProfilePath),
            allow: robotsChecker({ signal: controller.signal }),
            categoryId: category.id,
            country,
            store,
            signal: controller.signal,
            pages,
            pacing: { liProfileGap: [profileGap().min * 1000, profileGap().max * 1000] },
            recovery: recoveryFor(LINKEDIN_TABS),
            diagnose,
            emit,
          }),
      });
      outcome = { ...searchOutcome(stats), processed: stats?.processed || 0, listed: mapsSession?.listed || 0, exhausted: Boolean(mapsSession?.exhausted || mapsSession?.noResults) };
    } catch (err) {
      if (err instanceof ConnectCancelled) {
        sendStatus({ state: 'stopped', message: 'Search stopped' });
        outcome = { state: 'stopped' };
      } else {
        const code = err instanceof ChromeError ? err.code : 'unknown';
        sendStatus({ state: 'error', phase: 'connection', errorCode: code, message: err.message || String(err) });
        outcome = { state: 'error', code: chromeErrorKind(code), message: err.message || String(err) };
      }
    } finally {
      search = null;
      updater?.idle(); // an update waiting for the search can install now
      sendSummary({ keyword, category: category.name, startedAt, stats });
      try {
        if (!auto) store.setState('lastSearch', { keyword, category: category.name, linkedinKeyword, linkedinLocation, sources, state: lastStatus.state, endedAt: new Date().toISOString() });
      } catch {}
    }
    return outcome;
  })();
  // The next search in the queue starts when this one ends.
  search.promise
    .then((o) => {
      searchEndedFor(category.id);
      searchQueue?.ended(o);
    })
    .catch(() => {});
  return { ok: true, keyword, category, promise: search.promise };
}

// How a finished search ended, for the continuous search.
function searchOutcome(stats) {
  const st = lastStatus;
  const newLeads = stats?.newLeads || 0;
  if (leadQuota && !leadQuota.check().ok) return { state: 'error', code: 'quota', message: leadQuota.check().error || "Today's lead limit is reached", newLeads };
  if (st.state === 'done') return { state: 'done', newLeads };
  if (st.state === 'stopped') return { state: 'stopped', newLeads };
  const message = String(st.message || 'The search failed').replace(/^Google Maps: /, '');
  if (/still blocking automated access|CAPTCHA|unusual traffic/i.test(message)) return { state: 'error', code: 'captcha', message, newLeads };
  if (/net::ERR_|Network problem|internet|offline/i.test(message)) return { state: 'error', code: 'offline', message, newLeads };
  if (st.phase === 'connection' || /Chrome/i.test(message)) return { state: 'error', code: chromeErrorKind(st.errorCode), message, newLeads };
  return { state: 'error', code: 'unknown', message, newLeads };
}

// Chrome problems: retried, except those only the user can solve.
function chromeErrorKind(code) {
  if (code === 'allow_needed' || code === 'debugging_blocked') return 'needs_allow';
  return ['not_installed', 'chrome_too_old', 'wrong_profile', 'restart_declined'].includes(code) ? 'needs_user' : 'chrome';
}

// End-of-search summary, from the database: leads that first became leads
// during this search. Sent only for finished or stopped searches; a failed
// search shows its error instead.
function sendSummary({ keyword, category, startedAt, stats }) {
  const outcome = lastStatus.state;
  if (outcome !== 'done' && outcome !== 'stopped') return;
  let newLeads = 0;
  try {
    newLeads = store.countNewLeadsSince(startedAt);
  } catch {
    return; // no summary rather than a wrong one
  }
  const qualifiedSeen = stats?.leads ?? 0;
  send('search:summary', {
    outcome,
    keyword,
    category,
    newLeads,
    processed: stats?.processed ?? 0,
    alreadySaved: Math.max(0, qualifiedSeen - newLeads),
    started: Boolean(stats),
  });
}

// Google Maps is on unless switched off (it was the only source before).
function mapsSearchOn() {
  return store.getState('mapsSearch') !== false;
}

function setMapsSearch(on) {
  if (typeof on !== 'boolean') return { ok: false, error: 'Invalid value' };
  store.setState('mapsSearch', on);
  return { ok: true, on };
}

function facebookSearchOn() {
  return store.getState('facebookSearch') === true;
}

function setFacebookSearch(on) {
  if (typeof on !== 'boolean') return { ok: false, error: 'Invalid value' };
  store.setState('facebookSearch', on);
  return { ok: true, on };
}

function linkedinSearchOn() {
  return store.getState('linkedinSearch') === true;
}

function setLinkedInSearch(on) {
  if (typeof on !== 'boolean') return { ok: false, error: 'Invalid value' };
  store.setState('linkedinSearch', on);
  return { ok: true, on };
}

// LinkedIn discovery modes (People, Jobs, Posts, Companies). People search
// is the default; settings saved before it existed start with People only.
function linkedinModes() {
  const m = store.getState('linkedinModes');
  if (!m || typeof m.people !== 'boolean') return { link: false, connections: false, people: true, jobs: false, posts: false, companies: false };
  return { link: m.link === true, connections: m.connections === true, people: m.people, jobs: m.jobs === true, posts: m.posts === true, companies: m.companies === true };
}

// Link mode: which pages of the link are read (1 to 1 unless chosen).
function linkPages() {
  const p = store.getState('linkedinLinkPages') || {};
  const from = Math.min(100, Math.max(1, p.from | 0 || 1));
  return { from, to: Math.min(100, Math.max(from, p.to | 0 || from)) };
}

// Contact discovery for People: verify emails with mail servers (default
// on), optionally through a self-hosted verifier (Reacher) address.
// provider: where people's contacts come from: 'contactout' (the ContactOut
// extension in the user's Chrome), 'builtin' (contact discovery) or 'both'.
// Default: ContactOut when it is installed in this computer's Chrome.
// reveal: also click ContactOut's "View email" / "View phone" (uses the
// user's credits, as clicking them by hand does; ContactOut 5.18 shows
// values masked until then). On unless switched off.
function contactSettings() {
  const c = store.getState('contactDiscovery') || {};
  const provider = ['contactout', 'builtin', 'both'].includes(c.provider) ? c.provider : contactOutInstalled().length ? 'contactout' : 'builtin';
  return { verify: c.verify !== false, verifierUrl: typeof c.verifierUrl === 'string' ? c.verifierUrl : '', provider, reveal: c.reveal !== false, installedIn: contactOutInstalled().map((p) => p.name) };
}

// Chrome profiles of this computer with ContactOut enabled (names only).
let contactOutCache = null;
function contactOutInstalled() {
  if (!contactOutCache || Date.now() - contactOutCache.at > 30_000) {
    let list = [];
    try {
      list = installedIn(process.env.LEAD_FINDER_CHROME_USER_DATA || defaultUserDataDir(), CONTACT_PROVIDERS.contactout).filter((p) => p.enabled);
    } catch {}
    contactOutCache = { at: Date.now(), list };
  }
  return contactOutCache.list;
}

// My connections and Page link: the break before the next profile is
// opened, in seconds, a random value from min to max (equal: always that).
// Default 30-50 s.
const GAP_LIMITS = { min: 5, max: 3600 };
function cleanGap(min, max) {
  const lo = Math.min(GAP_LIMITS.max, Math.max(GAP_LIMITS.min, parseInt(min, 10) || 30));
  return { min: lo, max: Math.min(GAP_LIMITS.max, Math.max(lo, parseInt(max, 10) || lo)) };
}
function profileGap() {
  const g = store.getState('linkedinProfileGap');
  return g && typeof g === 'object' ? cleanGap(g.min, g.max) : { min: 30, max: 50 };
}

function linkedinSettings() {
  return { modes: linkedinModes(), linkPages: linkPages(), profileGap: profileGap(), contact: contactSettings(), datasets: store.contactDatasets() };
}

function setLinkedInSettings(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid value' };
  if (raw.modes) {
    const m = { link: raw.modes.link === true, connections: raw.modes.connections === true, people: raw.modes.people === true, jobs: raw.modes.jobs === true, posts: raw.modes.posts === true, companies: raw.modes.companies === true };
    // Link (a LinkedIn page the user gives) runs on its own.
    if (m.link) Object.assign(m, { connections: false, people: false, jobs: false, posts: false, companies: false });
    if (!m.link && !m.connections && !m.people && !m.jobs && !m.posts && !m.companies) return { ok: false, error: 'Keep at least one LinkedIn mode on.' };
    store.setState('linkedinModes', m);
  }
  if (raw.linkPages && typeof raw.linkPages === 'object') {
    const from = Math.min(100, Math.max(1, parseInt(raw.linkPages.from, 10) || 1));
    const to = Math.min(100, Math.max(from, parseInt(raw.linkPages.to, 10) || from));
    store.setState('linkedinLinkPages', { from, to });
  }
  if (raw.profileGap && typeof raw.profileGap === 'object') {
    const lo = parseInt(raw.profileGap.min, 10);
    const hi = parseInt(raw.profileGap.max, 10);
    if (!Number.isFinite(lo) || lo < GAP_LIMITS.min || lo > GAP_LIMITS.max || (Number.isFinite(hi) && (hi < GAP_LIMITS.min || hi > GAP_LIMITS.max))) return { ok: false, error: `Gap between profiles: ${GAP_LIMITS.min} to ${GAP_LIMITS.max} seconds.` };
    store.setState('linkedinProfileGap', cleanGap(lo, hi));
  }
  if (raw.contact && typeof raw.contact === 'object') {
    const url = String(raw.contact.verifierUrl ?? contactSettings().verifierUrl).trim();
    if (url) {
      let u;
      try {
        u = new URL(url);
      } catch {}
      if (!u || !/^https?:$/.test(u.protocol)) return { ok: false, error: 'The verifier address must start with http:// or https://' };
    }
    const prev = contactSettings();
    const provider = ['contactout', 'builtin', 'both'].includes(raw.contact.provider) ? raw.contact.provider : prev.provider;
    store.setState('contactDiscovery', { verify: raw.contact.verify !== false, verifierUrl: url, provider, reveal: typeof raw.contact.reveal === 'boolean' ? raw.contact.reveal : prev.reveal });
  }
  return { ok: true, ...linkedinSettings() };
}

// The ContactOut provider for People search, as set, for the Chrome profile
// Lead Finder is connected to (profilePath), or null.
function contactExtension(profilePath) {
  const c = contactSettings();
  if (!linkedinModes().people || c.provider === 'builtin') return null;
  let st = { installed: false, enabled: false };
  try {
    st = extensionState(profilePath, CONTACT_PROVIDERS.contactout);
  } catch {}
  return { provider: CONTACT_PROVIDERS.contactout, only: c.provider === 'contactout', reveal: c.reveal, preflight: { ...st, where: profilePath ? installedIn(path.dirname(profilePath), CONTACT_PROVIDERS.contactout).filter((p) => p.enabled).map((p) => p.name) : [] } };
}

// Imports a CSV of contacts as a local dataset for contact discovery.
async function importContactDataset() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Import a contacts CSV',
    filters: [{ name: 'CSV files', extensions: ['csv', 'txt'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths?.[0]) return { ok: false, canceled: true };
  let text;
  try {
    const stat = await fs.stat(filePaths[0]);
    if (stat.size > 50 * 1024 * 1024) return { ok: false, error: 'The file is larger than 50 MB.' };
    text = await fs.readFile(filePaths[0], 'utf8');
  } catch (err) {
    return { ok: false, error: `Could not read the file (${err.message}).` };
  }
  const { rows, columns } = contactRowsFromCsv(text);
  if (!columns.includes('email') && !columns.includes('phone')) return { ok: false, error: 'No email or phone column was found. Name the columns, for example: Name, Email, Phone, Company, Website, Title, LinkedIn.' };
  if (!columns.includes('name') && !(columns.includes('first') && columns.includes('last')) && !columns.includes('linkedin')) return { ok: false, error: 'No name (or first and last name) column was found.' };
  const dataset = path.basename(filePaths[0]).replace(/\.[^.]+$/, '');
  const res = store.importContactRecords(dataset, rows);
  return { ok: true, dataset, ...res, columns, ...linkedinSettings() };
}

function deleteContactDataset(name) {
  if (typeof name !== 'string' || !name) return { ok: false, error: 'Invalid value' };
  store.deleteContactDataset(name);
  return { ok: true, ...linkedinSettings() };
}

// The country local numbers are read with: the user's choice, else the
// country of most leads, else this computer's time zone, else its region.
function phoneCountry() {
  return resolvePhoneCountry({
    setting: store.getState('phoneCountry'),
    common: store.commonPhoneCountry(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    locale: app.getLocaleCountryCode(),
  });
}

function phoneCountrySettings() {
  return { setting: store.getState('phoneCountry') || null, effective: phoneCountry(), countries: phoneCountries() };
}

function setPhoneCountry(code) {
  if (code !== null && !phoneCountries().some((c) => c.code === code)) return { ok: false, error: 'Unknown country' };
  store.setState('phoneCountry', code);
  return { ok: true, ...phoneCountrySettings() };
}

// Search diagnostics (userData/search-diagnostics.log): counts and reasons
// per Facebook query and LinkedIn company, to find out why posts or pages
// gave no numbers. No cookies, account details, post text or numbers.
let diagLog = null;
function searchDiagnostics(keyword) {
  diagLog ||= fileLog(path.join(app.getPath('userData'), 'search-diagnostics.log'));
  return (record) => diagLog({ keyword, ...record });
}

// Stop, from the Leads tab or WhatsApp: the running search is cancelled now,
// and no other search starts after it (searches waiting their turn are
// stopped too; the pool keeps its searches until they are chosen).
function stopSearch() {
  const r = autopilot ? autopilot.stopAll() : { count: 0 };
  lastContinuous = '';
  if (!search) {
    if (!r.count) return { ok: false };
    sendStatus({ state: 'stopped', message: 'Search stopped' });
    return { ok: true };
  }
  sendStatus({ state: 'stopping', message: 'Stopping now' });
  search.controller.abort();
  return { ok: true };
}

// Human-readable description of a filter, for dialogs and file names.
function describeFilter(f) {
  const parts = [];
  if (f.category === 'none') parts.push('Uncategorized');
  else if (f.category !== 'all') {
    const c = store.listCategories().categories.find((x) => x.id === f.category);
    parts.push(c ? c.name : 'selected category');
  }
  if (f.date) parts.push(f.date);
  else if (f.from || f.to) parts.push(`${f.from || 'start'} to ${f.to || 'today'}`);
  else if (f.before) parts.push(`before ${f.before}`);
  return parts.join(', ');
}

function safeFilePart(text) {
  return text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60);
}

// scope 'all' exports every lead; otherwise only leads matching the filter.
async function exportCsv(scope, rawFilter) {
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const filter = scope === 'all' ? {} : validateFilter(rawFilter);
  const leads = store.listLeads(filter);
  if (!leads.length) return { ok: false, error: 'There are no leads matching this selection to export.' };
  const label = scope === 'all' ? 'all' : describeFilter(filter) || 'all';
  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: `Export leads (${label})`,
    defaultPath: path.join(app.getPath('documents'), `lead-finder-${safeFilePart(label) || 'leads'}-${stamp}.csv`),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  await fs.writeFile(filePath, leadsToCsv(leads), 'utf8');
  return { ok: true, count: leads.length, filePath };
}

// --- WhatsApp (Baileys, linked by QR) -------------------------------------------
// The user links their own WhatsApp account by scanning a QR code. The
// session is stored encrypted with the OS keychain and never reaches the
// renderer. Numbers are checked automatically in the background (green only
// on a positive answer from WhatsApp); messages are sent one at a time, only
// when the user clicks Send in the composer.

const SEND_MIN_INTERVAL = 8000; // ms between sends: no rapid-fire messaging
let wa = null;
let waAccounts = null; // WhatsAppAccounts: the first account (wa) and the ones added for Outreach
let verifier = null;
let waInitError = null; // why WhatsApp support could not start, if it failed
let lastSendAt = 0;

// safeStorage uses the OS keychain (Keychain, DPAPI, libsecret/kwallet).
// Without a real keychain the session would be stored with a fixed key, so
// linking is refused instead.
function sessionCipher() {
  if (!safeStorage.isEncryptionAvailable()) return null;
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') return null;
  return { encrypt: (text) => safeStorage.encryptString(text), decrypt: (buf) => safeStorage.decryptString(buf) };
}

// OS-keychain encryption for the PIN record and the device key. Falls back to
// none (the PIN is still scrypt-hashed) when no keychain exists.
function keychainCipher() {
  return sessionCipher();
}

// --- WhatsApp chats and outreach ------------------------------------------------

function initChatsAndOutreach(cipher) {
  const { ChatStore, OutreachStore } = require('../database/wa-store');
  const { ChatService } = require('../whatsapp/chats');
  const { Outreach } = require('../whatsapp/outreach');
  const { jidOfPhone } = require('../whatsapp/messages');
  const { AudioLibrary } = require('../whatsapp/audio-library');
  const chatStore = new ChatStore(store.db, cipher);
  chats = new ChatService({ client: wa, store: chatStore });
  audioLibrary = new AudioLibrary({ dir: path.join(app.getPath('userData'), 'outreach-audio'), state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) } });
  outreach = new Outreach({
    store: new OutreachStore(store.db),
    state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    // Each campaign sends from its own WhatsApp account.
    transport: {
      ready: (accountId) => waAccounts.ready(accountId),
      send: async (phone, text, accountId) => ({ id: await waAccounts.send(accountId, phone, text) }),
      // A voice file in its original format, read from the app's copy.
      sendAudio: async (phone, voice, accountId) => ({ id: await waAccounts.sendAudio(accountId, phone, audioLibrary.read(voice.id)) }),
      // Images and documents, read from the app's copy.
      sendMedia: async (phone, file, accountId) => ({ id: await waAccounts.sendMedia(accountId, phone, fileLibrary.read(file.id)) }),
      hasAccount: (accountId) => waAccounts.has(accountId),
    },
    audio: { info: (id) => audioLibrary.info(id) },
    files: { info: (id) => fileLibrary.info(id) },
    details: (c) => ({ business: c.leadId ? store.leadById(c.leadId)?.name || null : null }),
    // Category campaigns fill their queues from the saved leads.
    leads: (filter = {}) => store.listLeads(filter),
    canSend: async () => activation.active,
    nameFor: (lead) => require('../whatsapp/templates').pickName({ contactName: chatStore.chat(jidOfPhone(lead.phone))?.name, businessName: lead.name }).name,
  });
  // The admin's messages are commands for the assistant, not campaign replies.
  chats.on('incoming', (m) => assistant.onMessage({ accountId: 'primary', phone: m.phone, text: m.text, media: m.media || null }) || outreach.onIncoming({ phone: m.phone, text: m.text }));
  chats.on('manual', ({ phone }) => phone && outreach.onManualMessage(phone));
  chats.on('status', (st) => outreach.onStatus(st.id, st.status));
  // Replies and receipts on the added accounts (the first account's come through Chats).
  waAccounts.on('incoming', (m) => m.accountId !== 'primary' && !assistant.onMessage({ accountId: m.accountId, phone: m.phone, text: m.text, media: m.media || null }) && outreach.onIncoming({ phone: m.phone, text: m.text }));
  waAccounts.on('status', (st) => st.accountId !== 'primary' && outreach.onStatus(st.id, st.status));
  // "Write with AI": the business's details and the AI that writes each message.
  outreach.facts = (c) => require('../ai/lead-facts').leadFacts(c.leadId ? store.leadById(c.leadId) : null, { name: c.name });
  outreach.writer = (x) => ai.writeWhatsApp(x);
  outreach.writerReady = () => Boolean(ai?.available());
  outreach.senderName = (accountId) => waAccounts?.list().find((a) => a.id === accountId)?.label || '';
  outreach.on('change', (e) => send('outreach:state', { id: e?.id ?? null }));
  // A queued category's campaign started by itself (or could not).
  outreach.on('event', (e) => {
    send('outreach:event', e);
    if (e.type === 'queued_started') notice(`queued-started-${e.id}`, 'Campaign started', `"${e.name}" found leads and started sending.`);
    else if (e.type === 'queued_failed') notice(`queued-failed-${e.id}`, 'Campaign could not start', `"${e.name}": ${e.error}`);
  });
  outreach.on('replied', (e) => send('outreach:event', { type: e.optOut ? 'opted_out' : 'replied', phone: e.phone }));
  // Replies (not opt-outs) go to the Inbox; the admin is told by email.
  outreach.on('replied', (e) => {
    if (e.optOut || !inbox || !e.text) return;
    const lead = e.leadId ? store.leadById(e.leadId) : null;
    inbox.incoming({ channel: 'whatsapp', address: e.phone, name: lead?.name || e.name, leadId: e.leadId, campaignId: e.campaignId, campaignName: e.campaignName, account: e.accountId, text: e.text, sent: e.sent });
  });
  outreach.on('sent', (e) => send('outreach:event', { type: 'sent', campaignId: e.campaignId, phone: e.phone, stage: e.stage, test: e.test }));
  outreach.on('failed', (e) => send('outreach:event', { type: 'failed', campaignId: e.campaignId, phone: e.phone, stage: e.stage, error: e.error, paused: e.paused }));
  outreach.init();
  resumeAfterShutdown();
  initAssistant();
  // Voice files that no campaign uses any more.
  try {
    audioLibrary.prune(outreach.store.campaigns().flatMap((c) => (outreach.load(c.id).config.voices || []).map((v) => v.id)));
  } catch {}
}

// Adds chosen voice files: the ones accepted, and why the others weren't.
function audioAdd(paths) {
  const voices = [];
  const errors = [];
  for (const p of paths.slice(0, 10)) {
    const r = audioLibrary.add(p);
    if (r.ok) voices.push(r.voice);
    else errors.push(r.error);
  }
  if (paths.length > 10) errors.push('Up to 10 files at a time.');
  return { ok: voices.length > 0, voices, errors, error: errors.join(' ') };
}

const isPhone = (v) => typeof v === 'string' && /^\+\d{6,15}$/.test(v);
const unavailable = () => ({ ok: false, error: waInitError || 'WhatsApp is not available on this computer.' });

const campaignId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

// Leads a campaign may message (verified on WhatsApp, after the user's
// category/date/search filters; previously contacted and opted-out numbers
// are listed separately). See whatsapp/eligibility.js.
function eligibleFor(id, rawFilters) {
  const { eligibleContacts } = require('../whatsapp/eligibility');
  const f = rawFilters && typeof rawFilters === 'object' ? rawFilters : {};
  const filters = {
    categories: Array.isArray(f.categories) ? f.categories.map(String).slice(0, 200) : [],
    from: typeof f.from === 'string' ? f.from : null,
    to: typeof f.to === 'string' ? f.to : null,
    search: typeof f.search === 'string' ? f.search.slice(0, 100) : '',
  };
  return eligibleContacts({ leads: store.listLeads({}), store: outreach.store, campaign: outreach.load(id), filters });
}

// Adds leads by id. The same rules are checked here again, whatever the
// window sent: verified only, no opt-outs, no previously contacted numbers
// unless the campaign allows them.
async function outreachAddLeads(id, ids) {
  if (!outreach) return unavailable();
  if (!outreach.load(id)) return { ok: false, error: 'That campaign no longer exists.' };
  const { pickName } = require('../whatsapp/templates');
  const { jidOfPhone } = require('../whatsapp/messages');
  const { eligible } = eligibleFor(id, {});
  const allowed = new Map(eligible.map((l) => [l.id, l]));
  const list = [];
  for (const leadId of Array.isArray(ids) ? ids.slice(0, 2000) : []) {
    const lead = allowed.get(Number(leadId));
    if (!lead) continue;
    const chat = chats.store.chat(jidOfPhone(lead.phone));
    list.push({ phone: lead.phone, leadId: lead.id, name: pickName({ contactName: chat?.name, businessName: lead.name }).name });
  }
  if (!list.length) return { ok: false, error: 'None of these leads can be added: only numbers confirmed on WhatsApp that weren’t contacted before (or opted out) can be added.' };
  return outreach.addLeads(id, list);
}

// A lead category as a campaign key: '<id>' or 'none' (uncategorized).
function categoryKey(raw) {
  if (raw === 'none') return { key: 'none', name: 'Uncategorized' };
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) return null;
  const cat = store.listCategories().categories.find((c) => c.id === id);
  return cat ? { key: String(id), name: cat.name } : null;
}

// The ON/OFF switch of a category campaign. ON in live mode needs the
// user's acknowledgement once, like Start.
async function outreachSetCategory(raw, on, opts) {
  if (!outreach) return unavailable();
  const cat = categoryKey(raw);
  if (!cat) return { ok: false, error: 'That category no longer exists.' };
  if (on) {
    const existing = outreach.store.campaignForCategory(cat.key);
    const test = existing ? outreach.load(existing.id).config.test : true;
    if (!test) {
      const plan = requirePlan();
      if (!plan.ok) return plan;
    }
  }
  return outreach.setCategoryEnabled(cat.key, cat.name, Boolean(on), { acknowledge: Boolean(opts && opts.acknowledge === true), accountId: accountOf(opts) });
}

async function outreachStart(id, opts) {
  if (!outreach) return unavailable();
  const c = outreach.load(id);
  if (!c) return { ok: false, error: 'That campaign no longer exists.' };
  if (!c.config.test) {
    const plan = requirePlan();
    if (!plan.ok) return plan;
  }
  return outreach.start(id, { acknowledge: Boolean(opts && opts.acknowledge === true), accountId: accountOf(opts) });
}

// The WhatsApp account chosen when starting (a known account id, or none: keep the campaign's).
function accountOf(opts) {
  const id = opts && typeof opts.accountId === 'string' ? opts.accountId : null;
  return id && waAccounts?.has(id) ? id : undefined;
}

async function outreachResume(id) {
  if (!outreach) return unavailable();
  const c = outreach.load(id);
  if (!c) return { ok: false, error: 'That campaign no longer exists.' };
  if (!c.config.test) {
    const plan = requirePlan();
    if (!plan.ok) return plan;
  }
  return outreach.resume(id);
}

function waSnapshot() {
  const snap = wa ? wa.snapshot() : { state: 'unavailable', qr: null, account: null, error: waInitError };
  let progress = null;
  try {
    progress = store.whatsappProgress();
  } catch {}
  return { ...snap, progress, secure: Boolean(sessionCipher()) };
}

function sendWaState() {
  send('whatsapp:state', waSnapshot());
}

// End-to-end tests only (never in a packaged app): a scripted stand-in for
// Baileys from test/, with a throwaway cipher, as Playwright's launch has no
// system keychain.
function testBaileys() {
  const file = process.env.LEAD_FINDER_TEST_BAILEYS;
  if (!file || app.isPackaged) return null;
  return { load: async () => require(file), cipher: { encrypt: (t) => Buffer.from(String(t), 'utf8').reverse(), decrypt: (b) => Buffer.from(b).reverse().toString('utf8') } };
}

function initWhatsApp() {
  const fake = testBaileys();
  const cipher = fake ? fake.cipher : sessionCipher();
  if (!cipher) {
    waInitError = 'No secure system keychain is available to protect the WhatsApp session, so linking is disabled on this computer.';
    return;
  }
  let WhatsAppClient;
  let WhatsAppVerifier;
  try {
    ({ WhatsAppClient } = require('../whatsapp/client'));
    ({ WhatsAppVerifier } = require('../whatsapp/verifier'));
  } catch (err) {
    waInitError = `WhatsApp support could not be loaded (${err.message.split('\n')[0]}).`;
    return;
  }
  wa = new WhatsAppClient({ dir: path.join(app.getPath('userData'), 'whatsapp-session'), cipher, ...(fake ? { loadBaileys: fake.load } : {}) });
  const { WhatsAppAccounts } = require('../whatsapp/accounts');
  waAccounts = new WhatsAppAccounts({
    primary: wa,
    makeClient: (dir) => new WhatsAppClient({ dir, cipher, ...(fake ? { loadBaileys: fake.load } : {}) }),
    state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    baseDir: path.join(app.getPath('userData'), 'whatsapp-accounts'),
  });
  waAccounts.on('change', (list) => send('whatsapp:accounts', list));
  initChatsAndOutreach(cipher);
  syncCampaignNames(); // WhatsApp campaigns exist only from here
  queueCampaigns();
  if (activation.active) waAccounts.reconnectSaved().catch(() => {});
  verifier = new WhatsAppVerifier({
    client: wa,
    store,
    onResult: (phone) => {
      send('leads:whatsapp', { phone, leads: store.listLeads({}).filter((l) => l.phone === phone) });
      sendWaState();
    },
  });
  wa.on('state', (snap) => {
    if (snap.state === 'open') verifier.start();
    else verifier.stop();
    sendWaState();
  });
  // A device linked earlier reconnects automatically.
  if (fake) return wa.connect();
  wa.hasSession()
    .then((has) => has && activation.active && wa.connect())
    .catch(() => {});
}

async function waConnect() {
  if (!wa) return { ok: false, error: waInitError || 'WhatsApp is not available.' };
  const plan = requirePlan();
  if (!plan.ok) return plan;
  await wa.connect();
  return { ok: true };
}

async function waLogout() {
  if (!wa) return { ok: false };
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Unlink WhatsApp', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Unlink WhatsApp',
    message: 'Unlink Lead Finder from your WhatsApp account?',
    detail: 'The session is deleted from this computer. Saved leads and check results are kept. You can link again by scanning a new QR code.',
  });
  if (response !== 0) return { ok: false, canceled: true };
  await wa.logout();
  return { ok: true };
}

async function waRecheck(phone) {
  if (!wa || typeof phone !== 'string' || !E164.test(phone)) return { ok: false, error: 'Invalid number.' };
  const plan = requirePlan();
  if (!plan.ok) return plan;
  try {
    const status = await wa.check(phone);
    store.setWhatsAppResult(phone, status, 'baileys');
  } catch (err) {
    if (err.code === 'not_connected') return { ok: false, error: err.message };
    store.setWhatsAppResult(phone, 'failed', 'baileys', String(err.message).slice(0, 200));
  }
  sendWaState();
  return { ok: true, leads: store.listLeads({}).filter((l) => l.phone === phone) };
}

// One message to one lead, only after the user pressed Send.
async function waSend(leadId, rawText) {
  if (!Number.isInteger(leadId) || leadId <= 0) return { ok: false, error: 'Invalid lead.' };
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return { ok: false, error: 'Write a message first.' };
  if (text.length > 4000) return { ok: false, error: 'The message is too long (4000 characters maximum).' };
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const lead = store.leadById(leadId);
  if (!lead) return { ok: false, error: 'That lead no longer exists.' };
  if (lead.phoneStatus !== 'valid' || lead.whatsapp !== 'available' || lead.whatsappMethod === 'manual') {
    return { ok: false, error: 'This number has not been confirmed on WhatsApp.' };
  }
  if (!wa || wa.state !== 'open') return { ok: false, error: 'WhatsApp is not connected. Link it first.' };
  const wait = SEND_MIN_INTERVAL - (Date.now() - lastSendAt);
  if (wait > 0) return { ok: false, error: `Please wait ${Math.ceil(wait / 1000)}s before sending another message.` };
  lastSendAt = Date.now();
  try {
    const waId = await wa.send(lead.phone, text);
    store.recordMessage({ businessId: lead.id, phone: lead.phone, body: text, waId, status: 'sent' });
    return { ok: true, waId, sentAt: new Date().toISOString() };
  } catch (err) {
    const error = String(err?.message || err).slice(0, 200);
    store.recordMessage({ businessId: lead.id, phone: lead.phone, body: text, status: 'failed', error });
    return { ok: false, error: `WhatsApp did not accept the message: ${error}` };
  }
}

function waLastMessage(leadId) {
  const lead = Number.isInteger(leadId) ? store.leadById(leadId) : null;
  return lead?.phone ? store.lastMessageTo(lead.phone) : null;
}

// --- categories ------------------------------------------------------------------

// Category campaigns carry their category's current name (unless the user
// gave them a name of their own). Those whose category is gone (deleted or
// merged) are released: a new category may get its id, and would get its
// old campaign with it.
function syncCampaignNames() {
  // Ids that campaigns name were given to categories: never given again.
  try {
    const keys = [...(outreach ? outreach.store.campaigns() : []), ...(email ? email.campaigns.ids().map((id) => email.campaigns.row(id)) : [])].map((c) => c?.category);
    store.noteCategoryIds(keys.filter((k) => /^\d+$/.test(k || '')));
  } catch (err) {
    autoLog(`category ids not noted: ${err.message}`);
  }
  const { categories } = store.listCategories();
  const names = new Map([...categories.map((c) => [String(c.id), { name: c.name, createdAt: c.createdAt }]), ['none', { name: 'Uncategorized', createdAt: null }]]);
  for (const [what, fn] of [['WhatsApp', () => outreach?.syncCategoryNames(names)], ['email', () => email?.campaigns.syncCategoryNames(names)]]) {
    try {
      fn();
    } catch (err) {
      autoLog(`${what} category campaigns not updated: ${err.message}`);
    }
  }
}

async function renameCategory(id, name) {
  if (!Number.isInteger(id) || id <= 0 || typeof name !== 'string') return { ok: false, error: 'Invalid category.' };
  let res = store.renameCategory(id, name);
  if (res.conflict) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Merge categories', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Merge categories',
      message: `"${res.conflict.name}" already exists. Merge into it?`,
      detail: 'All leads in this category move to the existing one, and this category is removed. No leads are deleted.',
    });
    if (response !== 0) return { ok: false, canceled: true };
    res = store.renameCategory(id, name, { merge: true });
  }
  syncCampaignNames();
  return { ok: true, ...res };
}

async function deleteCategory(id) {
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'Invalid category.' };
  const cat = store.listCategories().categories.find((c) => c.id === id);
  if (!cat) return { ok: false, error: 'That category no longer exists.' };
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Delete category', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Delete category',
    message: `Delete the category "${cat.name}"?`,
    detail: cat.leadCount
      ? `Its ${cat.leadCount} lead${cat.leadCount === 1 ? '' : 's'} are kept and become Uncategorized.`
      : 'It has no leads.',
  });
  if (response !== 0) return { ok: false, canceled: true };
  const res = store.deleteCategory(id);
  syncCampaignNames();
  return { ok: true, ...res };
}

async function confirmDelete(message, detail) {
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Delete leads',
    message,
    detail: `${detail}\n\nThis cannot be undone. Saved categories are kept, and deleted businesses are not added again by later searches.`,
  });
  return response === 0;
}

async function deleteLeads(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100_000) return { ok: false, error: 'Nothing selected.' };
  const clean = ids.filter((x) => Number.isInteger(x) && x > 0);
  if (!clean.length) return { ok: false, error: 'Nothing selected.' };
  const msg = clean.length === 1 ? 'Delete this lead?' : `Delete ${clean.length} selected leads?`;
  if (!(await confirmDelete(msg, clean.length === 1 ? 'The selected lead will be removed.' : 'The selected leads will be removed.'))) {
    return { ok: false, canceled: true };
  }
  return { ok: true, deleted: store.deleteLeads(clean) };
}

// Podcast leads: the selected ids, or all of them ({ all: true }). Only
// podcast leads are ever touched. Asks first (a dialog the window cannot
// answer for the user).
function podcastScope(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  if (r.all === true) return { all: true };
  const ids = Array.isArray(r.ids) ? r.ids.filter((x) => Number.isInteger(x) && x > 0).slice(0, 100_000) : [];
  return ids.length ? { ids } : null;
}

async function deletePodcasts(raw) {
  const scope = podcastScope(raw);
  if (!scope) return { ok: false, error: 'No podcast leads are selected.' };
  const count = scope.all ? store.podcastLeads({ pageSize: 1 }).counts.all : store.podcastLeadsForExport(scope).length;
  if (!count) return { ok: false, error: scope.all ? 'There are no podcast leads to delete.' : 'The selected podcast leads no longer exist.' };
  const msg = scope.all ? `Delete all ${count} podcast lead${count === 1 ? '' : 's'}?` : count === 1 ? 'Delete this podcast lead?' : `Delete ${count} selected podcast leads?`;
  const detail = scope.all ? 'Every podcast lead will be removed. Leads from Google Maps, Facebook and LinkedIn are not affected.' : `Only the ${count === 1 ? 'selected podcast lead' : `${count} selected podcast leads`} will be removed.`;
  if (!(await confirmDelete(msg, detail))) return { ok: false, canceled: true };
  return { ok: true, deleted: store.deletePodcastLeads(scope) };
}

async function exportPodcasts(raw) {
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const scope = podcastScope(raw);
  if (!scope) return { ok: false, error: 'No podcast leads are selected.' };
  const leads = store.podcastLeadsForExport(scope);
  if (!leads.length) return { ok: false, error: scope.all ? 'There are no podcast leads to export.' : 'The selected podcast leads no longer exist.' };
  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: scope.all ? 'Export all podcast leads' : `Export ${leads.length} selected podcast leads`,
    defaultPath: path.join(app.getPath('documents'), `lead-finder-podcasts-${scope.all ? 'all' : 'selected'}-${stamp}.csv`),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  await fs.writeFile(filePath, leadsToCsv(leads), 'utf8');
  return { ok: true, count: leads.length, filePath };
}

async function deleteFiltered(rawFilter) {
  const filter = validateFilter(rawFilter);
  const count = store.countLeads(filter);
  if (!count) return { ok: false, error: 'No leads match the current filters.' };
  const label = describeFilter(filter) || 'all dates and categories';
  if (!(await confirmDelete(`Delete all ${count} leads shown?`, `Every lead matching: ${label}.`))) {
    return { ok: false, canceled: true };
  }
  return { ok: true, deleted: store.deleteFiltered(filter) };
}

// --- podcasts ------------------------------------------------------------------
// Podcast Lead Finder: the selected platforms are searched (or a pasted link
// looked up), and every podcast found is checked for public contact emails
// at once and saved to the leads (podcast-search.js). Plain requests only
// (no Chrome); it runs on its own, beside a lead search.

const PODCAST_PLATFORMS = Object.keys(PLATFORMS).filter((k) => !PLATFORMS[k].hidden);
const KEYED_PLATFORMS = Object.keys(PLATFORMS).filter((k) => PLATFORMS[k].keys.length);
const PODCAST_LIMITS = [25, 50, 100, 200];
const podcastFeeds = podcastLib.feedCacheOf();
const podcastLinks = new Set(); // addresses shown for podcasts (the only ones podcast:open opens)
let podcastRun = null; // { controller, promise }
let sessionKeys = null; // platform keys when there is no OS keychain (this session only)

function rememberLinks(...urls) {
  for (const u of urls.flat()) if (typeof u === 'string' && /^https?:\/\//i.test(u)) podcastLinks.add(u);
  if (podcastLinks.size > 20_000) podcastLinks.clear();
}

function podcastPlatformsOn() {
  const saved = store.getState('podcastPlatforms') || {};
  const on = Object.fromEntries(PODCAST_PLATFORMS.map((k) => [k, typeof saved[k] === 'boolean' ? saved[k] : k === 'apple']));
  // Only a removed platform was on (Podcast Index): Apple Podcasts again.
  if (!Object.values(on).some(Boolean)) on.apple = true;
  return on;
}

// Platform keys (Spotify, YouTube, Podcast Index): encrypted with the OS
// keychain; never sent to the window.
function podcastKeys() {
  if (sessionKeys) return sessionKeys;
  const saved = store.getState('podcastKeys');
  const cipher = keychainCipher();
  if (!saved?.enc || !cipher) return {};
  try {
    const all = JSON.parse(cipher.decrypt(Buffer.from(saved.enc, 'base64')));
    return Object.fromEntries(Object.entries(all).filter(([k]) => KEYED_PLATFORMS.includes(k)));
  } catch {
    return {};
  }
}
function savePodcastKeys(keys) {
  const cipher = keychainCipher();
  if (!cipher) {
    sessionKeys = keys;
    return false;
  }
  store.setState('podcastKeys', { enc: cipher.encrypt(JSON.stringify(keys)).toString('base64') });
  return true;
}

// Keys of platforms that no longer use them (Spotify, Podcast Index, from
// earlier versions) are deleted from this computer.
function dropUnusedPodcastKeys() {
  const saved = store.getState('podcastKeys');
  const cipher = keychainCipher();
  if (!saved?.enc || !cipher) return;
  try {
    const all = JSON.parse(cipher.decrypt(Buffer.from(saved.enc, 'base64')));
    if (Object.keys(all).some((k) => !KEYED_PLATFORMS.includes(k))) savePodcastKeys(podcastKeys());
  } catch {}
  const notes = store.getState('podcastKeyNotes');
  if (notes && Object.keys(notes).some((k) => !KEYED_PLATFORMS.includes(k))) store.setState('podcastKeyNotes', Object.fromEntries(Object.entries(notes).filter(([k]) => KEYED_PLATFORMS.includes(k))));
}

function podcastSettings() {
  const keys = podcastKeys();
  const limit = store.getState('podcastLimit');
  return {
    platforms: podcastPlatformsOn(),
    keys: Object.fromEntries(KEYED_PLATFORMS.map((k) => [k, Boolean(keys[k])])),
    // Keys saved but limited by the platform (what it said).
    keyNotes: Object.fromEntries(Object.entries(store.getState('podcastKeyNotes') || {}).filter(([k]) => keys[k])),
    limit: PODCAST_LIMITS.includes(limit) ? limit : 50,
    keychain: Boolean(keychainCipher()),
    running: Boolean(podcastRun),
  };
}

function setPodcastSettings(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid value' };
  if (raw.platforms && typeof raw.platforms === 'object') {
    const next = Object.fromEntries(PODCAST_PLATFORMS.map((k) => [k, raw.platforms[k] === true]));
    if (!Object.values(next).some(Boolean)) return { ok: false, error: 'Keep at least one platform on.' };
    store.setState('podcastPlatforms', next);
  }
  if (raw.limit !== undefined) {
    if (!PODCAST_LIMITS.includes(raw.limit)) return { ok: false, error: 'Invalid number of results.' };
    store.setState('podcastLimit', raw.limit);
  }
  return { ok: true, ...podcastSettings() };
}

// A pasted key without what copying adds by accident: spaces, line breaks,
// invisible characters and quotes.
function cleanKey(v) {
  return typeof v === 'string' ? v.replace(/[\s​-‍⁠﻿]+/g, '').replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').slice(0, 300) : '';
}

// Checks the keys with the platform itself before saving them; empty values
// remove them. Keys the platform accepts but whose account it limits (e.g.
// Spotify without Premium) are saved with that note, so searches work as
// soon as the account allows them. Errors never include the keys.
async function setPodcastKeys(platform, raw) {
  const def = PLATFORMS[platform];
  if (!def || !def.keys.length) return { ok: false, error: 'This platform has no keys.' };
  const values = Object.fromEntries(def.keys.map((k) => [k, cleanKey(raw?.[k])]));
  const keys = { ...podcastKeys() };
  const notes = { ...(store.getState('podcastKeyNotes') || {}) };
  let warning = null;
  if (def.keys.every((k) => !values[k])) {
    delete keys[platform];
    delete notes[platform];
  } else {
    if (def.keys.some((k) => !values[k])) return { ok: false, error: 'Fill in every field.' };
    try {
      await ADAPTERS[platform].check(values, { signal: AbortSignal.timeout(30_000) });
      delete notes[platform];
    } catch (err) {
      if (err.code !== 'account') return { ok: false, error: err.message, code: err.code || 'failed' };
      warning = err.message;
      notes[platform] = err.message;
    }
    keys[platform] = values;
  }
  const stored = savePodcastKeys(keys);
  store.setState('podcastKeyNotes', notes);
  return { ok: true, stored, warning, ...podcastSettings() };
}

function startPodcastSearch(rawQuery, rawCategory) {
  if (podcastRun) return { ok: false, error: 'A podcast search is already running.' };
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const allowance = requireLeadAllowance();
  if (!allowance.ok) return allowance;
  const query = typeof rawQuery === 'string' ? rawQuery.replace(/\s+/g, ' ').trim() : '';
  if (query.length < 2) return { ok: false, error: 'Enter a podcast name, a topic or a podcast link.' };
  if (query.length > 300 || /[\u0000-\u001f\u007f]/.test(query)) return { ok: false, error: 'The search is too long or contains invalid characters.' };
  const cat = validateCategory(rawCategory);
  if (cat.error) return { ok: false, error: cat.error };
  let category;
  try {
    category = store.ensureCategory(cat.category);
  } catch (err) {
    return { ok: false, error: `Could not save the category: ${err.message}` };
  }
  const settings = podcastSettings();
  const platforms = PODCAST_PLATFORMS.filter((k) => settings.platforms[k]);
  // Podcasts opened later from this search's Spotify / Amazon Music window
  // are saved under its keyword and category.
  if (platforms.some((k) => PLATFORMS[k].browser)) browserSearch = { keyword: query, categoryId: category.id };
  return { ok: true, category: category.name, platforms, runId: runPodcasts({ query, platforms, categoryId: category.id }) };
}

// Checks saved podcast leads again (Retry): ids of podcast leads.
function retryPodcasts(rawIds) {
  if (podcastRun) return { ok: false, error: 'A podcast search is running. Try again when it has finished.' };
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const ids = (Array.isArray(rawIds) ? rawIds : []).map(Number).filter(Number.isInteger).slice(0, 500);
  const leads = ids.length ? store.podcastLeads({ ids, pageSize: 500 }).rows : [];
  if (!leads.length) return { ok: false, error: 'Choose podcasts to check again.' };
  const seed = leads.map((l) => ({
    leadId: l.id,
    title: l.name,
    host: l.podcastHost,
    description: '',
    appleId: /\/id(\d+)/.exec(l.podcastUrl || '')?.[1] || '',
    appleUrl: l.podcastUrl,
    feedUrl: l.rssUrl,
    feedFrom: l.rssUrl ? 'saved feed' : '',
    website: l.websiteUrl,
    links: l.podcastLinks,
    platforms: Object.keys(l.podcastLinks),
    platform: Object.keys(l.podcastLinks)[0] || 'website',
    url: Object.values(l.podcastLinks)[0] || l.websiteUrl,
    artwork: l.artworkUrl,
  }));
  return { ok: true, runId: runPodcasts({ query: 'retry', seed, categoryId: leads[0].categoryId }) };
}

function runPodcasts({ query, platforms = [], categoryId, seed = null, extraLinks = null, keyword }) {
  const controller = new AbortController();
  const settings = podcastSettings();
  const run = new PodcastSearch({
    openInBrowser: openPodcastPage,
    readInBrowser: readPodcastPage,
    readPage: readSpotifyShowPage,
    log: (line) => console.log(`[podcasts] ${line}`),
    allow: robotsChecker({ signal: controller.signal }),
    query,
    keyword: keyword ?? query,
    platforms,
    seed,
    extraLinks,
    creds: podcastKeys(),
    store,
    categoryId,
    country: phoneCountry(),
    signal: controller.signal,
    feedCache: podcastFeeds,
    limit: settings.limit,
    emit: (event, payload) => {
      if (event === 'lead') {
        if (leadQuota) send('quota:state', leadQuota.status());
        return send('leads:added', payload);
      }
      if (event === 'item') {
        rememberLinks(Object.values(payload.links || {}), payload.website);
        const r = payload.result;
        if (r) rememberLinks(r.rssUrl, r.website, r.socials || [], r.profiles || [], (r.emails || []).map((e) => e.url));
      }
      send(`podcast:${event}`, { ...payload, retry: Boolean(seed) });
    },
  });
  podcastRun = { controller, runId: run.runId };
  podcastRun.promise = run
    .run()
    .catch((err) => send('podcast:status', { runId: run.runId, state: 'failed', ...run.stats, message: `The podcast search failed: ${err.message}` }))
    .finally(() => {
      podcastRun = null;
      setImmediate(drainBrowserFinds);
    });
  return run.runId;
}

// --- podcasts opened in the browser (Spotify, Amazon Music) ------------------------
// When the user opens a podcast from a platform's window, only that page's
// address is used: an Amazon Music podcast page (its address names the
// podcast), or a podcast website opened from the window (read like a pasted
// website, where its robots.txt permits).

let browserSearch = { keyword: '', categoryId: null };
const browserSeen = new Set();
const browserQueue = [];

function watchBrowserWindow(page, platform) {
  if (page.__leadFinderWatched) return;
  page.__leadFinderWatched = true;
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const found = browserFindOf(frame.url(), platform);
    if (found?.platform === 'amazon') browserFind(found.url, 'amazon', null);
  });
  const onNewTab = async (tabPage) => {
    if (tabPage.__leadFinderSeen) return;
    tabPage.__leadFinderSeen = true;
    const openerUrl = page.url();
    // The new tab's address once it has one (it starts blank).
    for (let i = 0; i < 40 && !/^https?:/.test(tabPage.url()); i++) await new Promise((r) => setTimeout(r, 250));
    const found = browserFindOf(tabPage.url(), platform, openerUrl);
    if (found) browserFind(found.url, found.platform, found.extraLinks || null);
  };
  page.on('popup', onNewTab);
  // Tabs opened from this window that the popup event misses (links a page
  // opens itself): any new tab whose opener is this window.
  page.context().on('page', async (tabPage) => {
    const opener = await tabPage.opener().catch(() => null);
    if (opener === page) onNewTab(tabPage);
  });
}

function browserFind(url, platform, extraLinks) {
  const key = url.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  if (browserSeen.has(key)) return;
  browserSeen.add(key);
  if (browserSeen.size > 2000) browserSeen.clear();
  browserQueue.push({ url, platform, extraLinks });
  send('podcast:browser', { url, platform, state: 'queued', from: extraLinks ? Object.keys(extraLinks)[0] : platform });
  drainBrowserFinds();
}

function drainBrowserFinds() {
  if (podcastRun || !browserQueue.length || !requirePlan().ok) return;
  const next = browserQueue.shift();
  send('podcast:browser', { url: next.url, platform: next.platform, state: 'checking' });
  runPodcasts({ query: next.url, extraLinks: next.extraLinks, keyword: browserSearch.keyword || next.url, categoryId: browserSearch.categoryId });
}

// A browser platform's window in the user's Chrome. Chrome is connected the
// same way as for a lead search (it may ask the user to Allow).
async function podcastWindow(platform, signal) {
  if (!chrome.connected) {
    const profile = await chrome.connect({ signal });
    if (!search) resetTabs(profile);
    sendStatus({ profile: profileLabel(profile) });
  }
  const page = await tab(platform);
  watchBrowserWindow(page, platform);
  return page;
}

// The shows a platform's search lists, read from its window.
async function readPodcastPage(platform, term, options) {
  return readResults(await podcastWindow(platform, options.signal), platform, term, options);
}

// A Spotify show or episode page, read from its window.
async function readSpotifyShowPage(url, options) {
  return readSpotifyPage(await podcastWindow('spotify', options.signal), url, options);
}

// A platform's page, opened for the user to look through.
async function openPodcastPage(url, signal, platform = 'spotify') {
  const page = await podcastWindow(platform, signal);
  const res = await page.goto(url, { waitUntil: 'commit', timeout: 30_000 });
  await page.bringToFront().catch(() => {});
  // Where Chrome actually is (only the address; nothing on the page is read).
  return { url: page.url(), status: res?.status() ?? null };
}

function stopPodcastSearch() {
  podcastRun?.controller.abort();
  return { ok: true };
}

// A podcast's platform page, feed, website, profile or the page an email
// was found on: only addresses Podcast Lead Finder showed.
function openPodcastLink(url) {
  // An email address: the user's mail app.
  const mail = /^mailto:([^@\s?&/]+@[^@\s?&/]+\.[a-z]{2,24})$/i.exec(String(url));
  if (mail) {
    shell.openExternal(`mailto:${mail[1]}`);
    return { ok: true };
  }
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return { ok: false };
  }
  const apple = u.protocol === 'https:' && u.hostname === 'podcasts.apple.com';
  if (!apple && !(/^https?:$/.test(u.protocol) && podcastLinks.has(String(url)))) return { ok: false };
  shell.openExternal(u.toString());
  return { ok: true };
}

function openListing(url) {
  // Only Google Maps listings, Facebook posts or pages and LinkedIn company,
  // job or post pages are opened, in the user's default browser.
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return { ok: false };
  }
  const maps = /^(www\.)?google\.[a-z.]+$/.test(u.hostname) && u.pathname.startsWith('/maps/');
  const facebook = /^(www|m|web)\.facebook\.com$/.test(u.hostname);
  const linkedin = /^([a-z]{2,3}\.|www\.)?linkedin\.com$/.test(u.hostname) && /^\/(company|jobs\/view|feed\/update|posts|in)\//.test(u.pathname);
  // A podcast's page on a platform Lead Finder searches.
  const podcast =
    (u.hostname === 'podcasts.apple.com' && /\/id\d+/.test(u.pathname)) ||
    (u.hostname === 'open.spotify.com' && /^\/show\//.test(u.pathname)) ||
    (/^(www\.)?youtube\.com$/.test(u.hostname) && /^\/(playlist|channel\/|@)/.test(u.pathname)) ||
    (/^music\.amazon\.[a-z.]+$/.test(u.hostname) && /^\/podcasts\//.test(u.pathname)) ||
    (/^(www\.)?listennotes\.com$/.test(u.hostname) && /^\/(podcasts|c)\//.test(u.pathname)) ||
    (/^(www\.)?deezer\.com$/.test(u.hostname) && /^\/([a-z]{2}\/)?show\/\d+/.test(u.pathname)) ||
    (u.hostname === 'player.fm' && /^\/series\//.test(u.pathname)) ||
    (/^(www\.)?pandora\.com$/.test(u.hostname) && /^\/podcast\//.test(u.pathname));
  if (u.protocol !== 'https:' || !(maps || facebook || linkedin || podcast)) {
    return { ok: false };
  }
  shell.openExternal(u.toString());
  return { ok: true };
}

// --- lifecycle ---------------------------------------------------------------

app.whenReady().then(() => {
  try {
    store = new LeadStore(path.join(app.getPath('userData'), 'leads.db'));
    appLock = new AppLock({ store, cipher: keychainCipher() });
    dropUnusedPodcastKeys();
    activation = createActivation();
    initLeadQuota();
    activation.startTrial();
    startCancellationChecks();
    // The subscription system's request log, from earlier versions.
    require('node:fs').rmSync(path.join(app.getPath('userData'), 'licence.log'), { force: true });
    const last = store.getState('lastSearch');
    if (last && ['running', 'connecting', 'paused', 'stopping'].includes(last.state)) interrupted = last;
  } catch (err) {
    dialog.showErrorBox('Lead Finder', `The local lead database could not be opened:\n${err.message}`);
    app.quit();
    return;
  }

  handle('lock:state', () => appLock.state());
  handle('lock:setup', (pin, confirm) => {
    try {
      const st = appLock.setup(String(pin ?? ''), String(confirm ?? ''));
      afterUnlock();
      return { ok: true, ...st };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('lock:unlock', (pin) => {
    const r = appLock.unlock(String(pin ?? ''));
    if (r.ok) afterUnlock();
    return r;
  });
  // Forgotten PIN: a new one is emailed to the administrator only.
  handle('lock:reset', async () => {
    if (!activation?.configured || !activation.mailer) return { ok: false, error: 'PIN reset by email is not set up in this copy of Lead Finder. Please contact the administrator.' };
    try {
      return await appLock.requestReset((pin, expiresAt) =>
        activation.mailer.send({
          to: activation.config.adminEmail,
          subject: `Lead Finder PIN reset ${pin} for ${activation.activationId}`,
          text: [
            `New PIN: ${pin}`,
            '',
            `Activation ID: ${activation.activationId}`,
            `Requested: ${new Date().toUTCString()}`,
            `Valid until: ${new Date(expiresAt).toUTCString()} (24 hours, this computer only)`,
            '',
            'The customer asked for a PIN reset on the lock screen. Give this PIN only to them, after checking who they are.',
            'When they enter it, it becomes their PIN. Their old PIN keeps working until then.',
          ].join('\n'),
        }),
      );
    } catch (err) {
      return { ok: false, error: `The reset PIN could not be sent: ${activation.mailError(err)}. Please check the internet connection and try again.` };
    }
  });
  handle('lock:change', (current, next, confirm) => {
    try {
      return appLock.change(String(current ?? ''), String(next ?? ''), String(confirm ?? ''));
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('lock:lock', () => {
    appLock.lock();
    return { ok: true };
  });
  handle('leads:list', (filter) => withVerification(store.listLeads(validateFilter(filter))));
  // Which of these leads match the table's filter (same rules as leads:list).
  handle('leads:match', (filter, ids) => {
    const list = Array.isArray(ids) ? [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 1000) : [];
    return list.length ? withVerification(store.listLeads({ ...validateFilter(filter), ids: list })) : [];
  });
  handle('leads:dates', (filter) => store.listDates(validateFilter(filter)));
  handle('leads:delete', (ids) => deleteLeads(ids));
  handle('leads:deleteFiltered', (filter) => deleteFiltered(filter));
  handle('categories:list', () => store.listCategories());
  handle('categories:rename', (id, name) => renameCategory(id, name));
  handle('categories:delete', (id) => deleteCategory(id));
  handle('whatsapp:state', () => waSnapshot());
  handle('whatsapp:connect', () => waConnect());
  handle('whatsapp:disconnect', async () => (wa ? (await wa.disconnect(), { ok: true }) : { ok: false }));
  handle('whatsapp:logout', () => waLogout());
  handle('whatsapp:recheck', (phone) => waRecheck(phone));
  handle('whatsapp:send', (leadId, text) => waSend(leadId, text));
  handle('whatsapp:lastMessage', (leadId) => waLastMessage(leadId));
  // WhatsApp accounts for Outreach (the first one is the account above)
  handle('whatsapp:accounts', () => (waAccounts ? waAccounts.list() : []));
  handle('whatsapp:addAccount', async () => {
    if (!waAccounts) return unavailable();
    const plan = requirePlan();
    if (!plan.ok) return plan;
    return waAccounts.add();
  });
  handle('whatsapp:accountConnect', async (id) => {
    if (!waAccounts) return unavailable();
    const plan = requirePlan();
    if (!plan.ok) return plan;
    return waAccounts.connect(String(id || ''));
  });
  handle('whatsapp:accountDisconnect', async (id) => (waAccounts ? waAccounts.disconnect(String(id || '')) : unavailable()));
  handle('whatsapp:accountRename', (id, label) => (waAccounts ? waAccounts.rename(String(id || ''), String(label || '')) : unavailable()));
  handle('whatsapp:accountRemove', async (id) => {
    if (!waAccounts) return unavailable();
    const busy = outreach?.store.campaigns().find((c) => ['running', 'paused'].includes(c.status) && outreach.load(c.id).config.accountId === id && !outreach.load(c.id).config.test);
    if (busy) return { ok: false, error: `The campaign “${busy.name}” uses this account: stop it first.` };
    const { response } = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1, title: 'Remove WhatsApp account', message: 'Unlink this WhatsApp account from Lead Finder?', detail: 'Its session is deleted from this computer. Campaign history is kept.' });
    if (response !== 0) return { ok: false, canceled: true };
    return waAccounts.remove(String(id || ''));
  });
  handle('outreach:defaultInterval', (minutes) => (outreach ? (minutes == null ? { ok: true, interval: outreach.defaultInterval() } : outreach.setDefaultInterval(Number(minutes))) : unavailable()));
  // Chats (WhatsApp Web-style view)
  // Outreach campaign
  const withCampaign = (fn) => (id, ...args) => {
    if (!outreach) return unavailable();
    const cid = campaignId(id);
    if (!cid || !outreach.load(cid)) return { ok: false, error: 'That campaign no longer exists.' };
    return fn(cid, ...args);
  };
  handle('outreach:overview', () => (outreach ? { ok: true, ...outreach.overview() } : unavailable()));
  handle('outreach:categoryCampaign', (raw) => {
    if (!outreach) return unavailable();
    const cat = categoryKey(raw);
    return cat ? { ok: true, id: outreach.categoryCampaign(cat.key, cat.name) } : { ok: false, error: 'That category no longer exists.' };
  });
  handle('outreach:setCategory', (raw, on, opts) => outreachSetCategory(raw, on, opts));
  handle('outreach:create', (name) => (outreach ? outreach.create(typeof name === 'string' ? name : '') : unavailable()));
  handle('outreach:delete', (ids) => (outreach ? outreach.remove(Array.isArray(ids) ? ids : []) : unavailable()));
  handle('outreach:reset', (ids) => (outreach ? outreach.reset(Array.isArray(ids) ? ids : []) : unavailable()));
  handle('outreach:state', withCampaign((id) => ({ ok: true, ...outreach.snapshot(id) })));
  handle('outreach:eligible', withCampaign((id, filters) => ({ ok: true, ...eligibleFor(id, filters) })));
  handle('outreach:history', () => (outreach ? { ok: true, history: outreach.store.history() } : unavailable()));
  handle('outreach:configure', withCampaign((id, cfg) => (cfg && typeof cfg === 'object' ? outreach.configure(id, cfg) : { ok: false, error: 'Invalid settings.' })));
  handle('outreach:addLeads', withCampaign((id, ids) => outreachAddLeads(id, ids)));
  handle('outreach:start', withCampaign((id, opts) => outreachStart(id, opts)));
  handle('outreach:pause', withCampaign((id) => outreach.pause(id, 'user')));
  handle('outreach:resume', withCampaign((id) => outreachResume(id)));
  handle('outreach:stop', withCampaign((id) => outreach.stop(id)));
  for (const action of ['exclude', 'include', 'removeContact']) {
    handle(`outreach:${action}`, withCampaign((id, phone) => (isPhone(phone) ? outreach[action](id, phone) : { ok: false, error: 'Invalid number.' })));
  }
  handle('outreach:optOut', (phone) => (!outreach ? unavailable() : isPhone(phone) ? outreach.optOut(phone) : { ok: false, error: 'Invalid number.' }));
  handle('outreach:setName', withCampaign((id, phone, name) => (isPhone(phone) ? outreach.setName(id, phone, typeof name === 'string' ? name : null) : { ok: false, error: 'Invalid number.' })));
  // Preview of (possibly unsaved) templates, links included, for one contact of the campaign.
  handle('outreach:render', withCampaign((id, templates, phone, extra) => {
    if (!Array.isArray(templates) || !templates.length || templates.length > 10) return { ok: false };
    const { variationsOf } = require('../whatsapp/templates');
    let c = isPhone(phone) ? outreach.store.contact(id, phone) : null;
    // A category campaign before its queue fills: one of its leads as a sample.
    let sample = null;
    const cat = outreach.load(id).category;
    if (!c && cat) {
      const { isVerified } = require('../whatsapp/eligibility');
      // The one the queue would message first (oldest).
      const lead = store
        .listLeads({ category: cat })
        .filter((l) => l.phone && isVerified(l))
        .sort((a, b) => String(a.discoveredAt || '').localeCompare(String(b.discoveredAt || '')) || a.id - b.id)[0];
      if (lead) {
        c = { phone: lead.phone, leadId: lead.id, name: outreach.nameFor(lead) };
        sample = { name: lead.name, phone: lead.phone };
      }
    }
    const clean = templates.map((t) => ({ variations: variationsOf(t).slice(0, 20).map((v) => ({ text: v.text.slice(0, 1000), fallback: v.fallback.slice(0, 1000) })) }));
    const links = Array.isArray(extra?.links) ? extra.links.slice(0, 10).map((l) => ({ title: String(l?.title ?? ''), url: String(l?.url ?? '') })) : null;
    const attachStep = Number.isInteger(Number(extra?.attachStep)) && Number(extra.attachStep) >= 1 && Number(extra.attachStep) <= templates.length ? Number(extra.attachStep) : null;
    return { ok: true, sample, values: c ? outreach.values(c) : { name: null, business: null }, messages: outreach.preview(c || { name: null }, clean, { links, attachStep }) };
  }));
  // Voice files: chosen on this computer, checked and copied into the app.
  // The AI's message for the first contact (or a sample lead), not kept.
  handle('outreach:aiPreview', withCampaign(async (id, prompt, extra) => {
    const { validateLinks, withLinks, render } = require('../whatsapp/templates');
    const st = outreach.load(id);
    if (typeof prompt === 'string') st.config.aiPrompt = prompt.slice(0, 4000);
    // The links and own messages as they are in the editor (maybe unsaved).
    const links = Array.isArray(extra?.links) ? validateLinks(extra.links.filter((l) => l && (String(l.url || '').trim() || String(l.title || '').trim()))).links || [] : st.config.links;
    const own = Array.isArray(extra?.aiExtra) ? extra.aiExtra.map((t) => String(t ?? '').slice(0, 1000)).slice(0, 5) : st.config.aiExtra;
    if (!st.config.aiPrompt.trim()) return { ok: false, error: 'Write the prompt for the AI first.' };
    let contact = outreach.store.contacts(id).find((c) => c.state === 'queued') || outreach.store.contacts(id)[0];
    if (!contact && st.category) {
      const { isVerified } = require('../whatsapp/eligibility');
      const lead = store.listLeads({ category: st.category === 'none' ? 'none' : Number(st.category) }).find(isVerified);
      if (lead) contact = { phone: lead.phone, leadId: lead.id, name: null };
    }
    if (!contact) return { ok: false, error: 'Add leads first: the AI writes for a real business.' };
    try {
      const text = withLinks(await outreach.aiMessage(st, contact, { save: false }), links);
      const values = outreach.values(contact);
      return { ok: true, phone: contact.phone, text, own: own.map((t) => render({ text: t, fallback: '' }, values)).filter(Boolean) };
    } catch (err) {
      return { ok: false, error: `The AI could not write it: ${err.message}.` };
    }
  }));
  handle('outreach:audioPick', async () => {
    if (!outreach) return unavailable();
    const { EXTENSIONS } = require('../whatsapp/audio-library');
    // End-to-end tests only (never packaged): the files the dialog would return.
    const testPick = !app.isPackaged && process.env.LEAD_FINDER_TEST_AUDIO_PICK;
    if (testPick) return audioAdd(testPick.split(path.delimiter).filter(Boolean));
    const r = await dialog.showOpenDialog(win, { title: 'Attach voice files', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Audio (MP3, M4A, AAC, Ogg/Opus, AMR)', extensions: EXTENSIONS }, { name: 'All files', extensions: ['*'] }] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return audioAdd(r.filePaths);
  });
  handle('outreach:audioData', (id) => {
    if (!audioLibrary) return unavailable();
    try {
      return { ok: true, url: audioLibrary.dataUrl(String(id || '')) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  handle('search:interrupted', () => interrupted);
  handle('search:dismissInterrupted', () => {
    interrupted = null;
    store.setState('lastSearch', { state: 'dismissed' });
    return { ok: true };
  });
  handle('search:start', async (keyword, category, website, linkedin, location, findEmails) => {
    const r = await startSearch(keyword, category, website, linkedin, location, findEmails);
    if (r.ok) searchQueue?.release(); // the queue follows a search the user started
    return r;
  });
  handle('queue:state', () => searchQueue.state());
  handle('queue:add', (raw) => searchQueue.add(raw || {}));
  handle('queue:remove', (id) => searchQueue.remove(id));
  handle('queue:clear', () => searchQueue.clear());
  handle('queue:resume', () => searchQueue.resume());
  handle('search:stop', () => stopSearch());
  handle('maps:get', () => ({ on: mapsSearchOn() }));
  handle('maps:set', (on) => setMapsSearch(on));
  handle('facebook:get', () => ({ on: facebookSearchOn() }));
  handle('facebook:set', (on) => setFacebookSearch(on));
  handle('linkedin:get', () => ({ on: linkedinSearchOn() }));
  handle('linkedin:set', (on) => setLinkedInSearch(on));
  handle('linkedin:settings', () => linkedinSettings());
  handle('linkedin:setSettings', (raw) => setLinkedInSettings(raw));
  handle('contacts:import', () => importContactDataset());
  handle('dialer:state', () => dialer?.state() || null);
  handle('dialer:scan', (on) => dialerDo((d) => d.scan(Boolean(on))));
  handle('dialer:visible', (on) => dialerDo((d) => d.visible(Boolean(on))));
  handle('dialer:power', (on) => dialerDo((d) => d.power(Boolean(on))));
  handle('dialer:connect', (address) => dialerDo((d) => d.connect(String(address || ''))));
  handle('dialer:confirmPairing', (accept) => dialerDo((d) => d.confirmPairing(Boolean(accept))));
  handle('dialer:disconnect', () => dialerDo((d) => d.disconnect({ keep: true })));
  handle('dialer:reconnect', () => dialerDo((d) => d.reconnectNow()));
  handle('dialer:forget', (address) => dialerDo((d) => d.forget(String(address || ''))));
  handle('dialer:call', (number, opts) => dialerDo((d) => d.call(String(number || ''), { leadId: Number(opts?.leadId) || null, numberId: Number(opts?.numberId) || null })));
  handle('dialer:hangup', () => dialerDo((d) => d.hangup()));
  handle('dialer:answer', () => dialerDo((d) => d.answer()));
  handle('dialer:reject', () => dialerDo((d) => d.reject()));
  handle('dialer:mute', (on) => dialerDo((d) => d.mute(Boolean(on))));
  handle('dialer:takeHandsFree', () => dialerDo((d) => d.takeHandsFree()));
  // Bridges (another computer's Bluetooth, over the local network)
  handle('bridge:state', () => phoneLink?.state() || null);
  handle('bridge:discovery', (on) => phoneLink?.setDiscovery(Boolean(on)) || { ok: false });
  handle('bridge:pair', (fp) => (phoneLink ? phoneLink.connectBridge(String(fp || ''), { pair: true }) : { ok: false }));
  handle('bridge:confirm', (fp, ok) => phoneLink?.confirmPairing(String(fp || ''), Boolean(ok)) || { ok: false });
  handle('bridge:forget', (fp) => phoneLink?.forget(String(fp || '')) || { ok: false });
  handle('bridge:choose', (key) => phoneLink?.choose(String(key || '')) || { ok: false });
  // The call's microphone from the window, when a bridge carries the call (20 ms chunks).
  ipcMain.on('dialer:mic', (event, buf) => {
    if (!trustedSender(event) || !appLock?.unlocked || !phoneLink?.remote) return;
    if (buf instanceof Uint8Array && buf.length <= 4096) phoneLink.sendVoice(Buffer.from(buf));
  });
  handle('dialer:refreshSim', () => dialerDo((d) => d.refreshSim()));
  handle('autodial:state', () => autoDialer?.state() || null);
  handle('autodial:start', () => (autoDialer ? autoDialer.start() : { ok: false, error: 'The Dialer is not ready.' }));
  handle('autodial:pause', () => autoDialer?.pause() || { ok: false });
  handle('autodial:resume', () => (autoDialer ? autoDialer.resume() : { ok: false }));
  handle('autodial:stop', () => autoDialer?.stop() || { ok: false });
  handle('autodial:settings', (raw) => (autoDialer ? autoDialer.setSettings(raw && typeof raw === 'object' ? raw : {}) : { ok: false }));
  // SMS (Bluetooth MAP)
  handle('sms:state', () => sms?.state() || { state: 'off', templates: [] });
  handle('sms:threads', () => sms?.threads() || []);
  handle('sms:messages', (phone) => sms?.messages(String(phone || '').slice(0, 30)) || { messages: [] });
  handle('sms:send', (phone, text, opts) => (sms ? sms.send(String(phone || ''), String(text || ''), { leadId: Number(opts?.leadId) || null, numberId: Number(opts?.numberId) || null }) : { ok: false, error: 'Messages are not ready.' }));
  handle('sms:sync', async () => {
    try {
      return { ok: true, added: (await sms?.sync()) || 0 };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  // SMS campaigns
  const camp = (fn) => (smsCampaigns ? fn(smsCampaigns) : { ok: false, error: 'Messages are not ready.' });
  handle('smsc:list', () => smsCampaigns?.list() || []);
  handle('smsc:create', (d) => camp((c) => c.create(d && typeof d === 'object' ? d : {})));
  handle('smsc:update', (id, d) => camp((c) => c.update(Number(id), d && typeof d === 'object' ? d : {})));
  handle('smsc:addLeads', (id, leadIds) =>
    camp((c) => {
      const list = ids(leadIds).map((i) => store.leadById(i)).filter((l) => l?.phone);
      return c.addRecipients(Number(id), list.map(leadRecipient));
    }),
  );
  handle('smsc:addLeadFilter', (id, raw) =>
    camp((c) => {
      const f = validateFilter(raw);
      return c.addRecipients(Number(id), store.listLeads(f).filter((l) => l.phone).map(leadRecipient));
    }),
  );
  handle('smsc:addNumbers', (id, listId) =>
    camp((c) => {
      const rows = store.listNumbers({ listId: Number(listId), limit: 2000 }).rows.filter((n) => n.valid);
      return c.addRecipients(Number(id), rows.map((n) => ({ kind: 'number', refId: n.id, phone: n.phone, name: n.name, business: n.business, category: n.extra?.category || n.list, city: n.extra?.city || null })));
    }),
  );
  // An imported file checked before it is added: valid, invalid (with their rows), repeated.
  handle('smsc:checkImport', (token, mapping) => {
    const r = campaignImport(token, mapping);
    if (r.error) return { ok: false, error: r.error };
    const { built } = r;
    const table = pendingImports.get(String(token));
    const invalidRows = table.rows.filter((row) => !require('../numbers/import').normalize(row[r.mapping.phone], phoneCountry())?.valid).slice(0, 20);
    return { ok: true, total: built.total, valid: built.items.filter((i) => i.valid).length, notValid: built.items.filter((i) => !i.valid).length, noNumber: built.invalid, duplicates: built.duplicates, invalidRows, sample: built.items.filter((i) => i.valid).slice(0, 5) };
  });
  handle('smsc:addImport', (id, token, mapping) =>
    camp((c) => {
      const r = campaignImport(token, mapping);
      if (r.error) return { ok: false, error: r.error };
      const items = r.built.items.filter((i) => i.valid);
      const res = c.addRecipients(Number(id), items.map((i) => ({ kind: 'import', phone: i.phone, name: i.name, business: i.business, category: i.extra?.category || null, city: i.extra?.city || null })));
      if (res.ok) pendingImports.delete(String(token));
      return { ...res, skippedInvalid: r.built.items.length - items.length + r.built.invalid };
    }),
  );
  handle('smsc:recipients', (id, f) => store.smsRecipients(Number(id), { status: String(f?.status || ''), search: String(f?.search || '').slice(0, 100), limit: Number(f?.limit) || 300, offset: Number(f?.offset) || 0 }));
  handle('smsc:removeRecipients', (id, list) => camp((c) => c.removeRecipients(Number(id), ids(list))));
  handle('smsc:preview', (id) => smsCampaigns?.preview(Number(id)) || []);
  handle('smsc:start', (id) => camp((c) => c.start(Number(id))));
  handle('smsc:pause', (id) => camp((c) => c.pause(Number(id))));
  handle('smsc:stop', (id) => camp((c) => c.stop(Number(id))));
  handle('smsc:retry', (id) => camp((c) => c.retryFailures(Number(id))));
  handle('smsc:delete', (id) => camp((c) => c.remove(Number(id))));
  handle('sms:retry', () => (sms ? sms.retry() : { ok: false, error: 'Messages are not ready.' }));
  handle('sms:templates', (list) => (sms ? sms.saveTemplates(list) : { ok: false }));
  // Number categories and imported numbers
  handle('numbers:lists', () => store.numberLists());
  handle('numbers:createList', (name) => numbersDo(() => ({ id: store.createNumberList(String(name || '')) })));
  handle('numbers:renameList', (id, name) => numbersDo(() => store.renameNumberList(Number(id), String(name || ''))));
  handle('numbers:deleteList', (id) => {
    if (autoDialer?.settings.source.kind === 'list' && autoDialer.settings.source.listId === Number(id) && autoDialer.s.status !== 'off') return { ok: false, error: 'The Auto Dialer is calling this category: stop it first.' };
    return numbersDo(() => store.deleteNumberList(Number(id)));
  });
  handle('numbers:list', (f) => store.listNumbers({ listId: Number(f?.listId) || null, search: String(f?.search || '').slice(0, 100), status: String(f?.status || ''), limit: Number(f?.limit) || 200, offset: Number(f?.offset) || 0 }));
  handle('numbers:pickFile', () => pickNumbersFile());
  handle('numbers:parseText', (text) => {
    const { readTable } = require('../numbers/import');
    const table = readTable(String(text || '').slice(0, 5_000_000), 'txt');
    return table.rows.length ? importPreview(table, 'Pasted numbers') : { ok: false, error: 'No phone numbers were found in the text.' };
  });
  handle('numbers:import', (token, mapping, listId) => importNumbers(token, mapping, listId));
  handle('numbers:move', (list, to) => numbersDo(() => store.moveNumbers(ids(list), Number(to))));
  handle('numbers:delete', (list) => numbersDo(() => store.deleteNumbers(ids(list))));
  handle('numbers:doNotCall', (id, on) => numbersDo(() => store.setNumberDoNotCall(Number(id), Boolean(on))));
  handle('numbers:resetCalls', (id) => numbersDo(() => ({ reset: store.resetNumberListCalls(Number(id)) })));
  handle('leads:doNotCall', (id, on) => {
    const leadId = Number(id);
    if (!Number.isInteger(leadId) || leadId <= 0) return { ok: false, error: 'Unknown lead.' };
    store.setDoNotCall(leadId, Boolean(on));
    send('leads:call', { ids: [leadId] });
    return { ok: true };
  });
  handle('dialer:dtmf', (key) => dialerDo((d) => d.dtmf(String(key || ''))));
  handle('dialer:audioTo', (where) => dialerDo((d) => d.audioTo(where === 'phone' ? 'phone' : 'computer')));
  handle('dialer:setAudio', (prefs) => dialerDo((d) => d.setAudio({ output: typeof prefs?.output === 'string' ? prefs.output : undefined, input: typeof prefs?.input === 'string' ? prefs.input : undefined, echoCancel: typeof prefs?.echoCancel === 'boolean' ? prefs.echoCancel : undefined })));
  handle('dialer:history', (filter) => store.listCalls({ search: String(filter?.search || '').slice(0, 100), direction: String(filter?.direction || ''), status: String(filter?.status || ''), leadId: Number(filter?.leadId) || null, limit: Number(filter?.limit) || 300 }));
  handle('contacts:deleteDataset', (name) => deleteContactDataset(name));
  handle('phoneCountry:get', () => phoneCountrySettings());
  handle('phoneCountry:set', (code) => setPhoneCountry(code === null ? null : String(code || '').toUpperCase()));
  handle('search:status', () => lastStatus);
  handle('podcast:settings', () => podcastSettings());
  handle('podcast:setSettings', (raw) => setPodcastSettings(raw));
  handle('podcast:setKeys', (platform, values) => setPodcastKeys(String(platform), values));
  handle('podcast:search', (q, category) => startPodcastSearch(q, category));
  handle('podcast:stop', () => stopPodcastSearch());
  handle('quota:status', () => leadQuota?.status() || null);
  handle('podcast:retry', (ids) => retryPodcasts(ids));
  handle('podcast:leads', (raw) => {
    const f = raw && typeof raw === 'object' ? raw : {};
    const out = store.podcastLeads({
      status: ['all', 'found', 'none', 'pending'].includes(f.status) ? f.status : 'all',
      searchId: Number.isInteger(f.searchId) ? f.searchId : undefined,
      platform: typeof f.platform === 'string' ? f.platform : undefined,
      search: typeof f.search === 'string' ? f.search : '',
      sort: ['found', 'name', 'status', 'rank'].includes(f.sort) ? f.sort : 'found',
      dir: f.dir === 'asc' ? 'asc' : 'desc',
      page: Number.isInteger(f.page) ? f.page : 1,
      pageSize: [12, 24, 25, 48, 50, 100].includes(f.pageSize) ? f.pageSize : 24,
      ids: Array.isArray(f.ids) ? f.ids.filter(Number.isInteger) : undefined,
    });
    for (const l of out.rows) rememberLinks(Object.values(l.podcastLinks || {}), l.websiteUrl, l.rssUrl, (l.emails || []).map((e) => e.url), l.hits.map((h) => h.sourceUrl));
    return out;
  });
  handle('podcast:searches', () => store.podcastSearches(30));
  handle('podcast:ids', (raw) => {
    const f = raw && typeof raw === 'object' ? raw : {};
    return store.podcastLeadIds({
      status: ['all', 'found', 'none', 'pending'].includes(f.status) ? f.status : 'all',
      searchId: Number.isInteger(f.searchId) ? f.searchId : undefined,
      platform: typeof f.platform === 'string' ? f.platform : undefined,
      search: typeof f.search === 'string' ? f.search : '',
    });
  });
  handle('podcast:delete', (scope) => deletePodcasts(scope));
  handle('podcast:export', (scope) => exportPodcasts(scope));
  handle('podcast:open', (url) => openPodcastLink(url));
  handle('export:csv', (scope, filter) => exportCsv(scope === 'all' ? 'all' : 'filtered', filter));
  // Importing the user's own CSV / Excel file: read, then mapped and imported.
  const pendingImports = new Map(); // token -> { rows, columns }
  handle('leads:importPick', async () => {
    const { readTable, guessMapping, FIELDS } = require('../export/lead-import');
    const testPick = !app.isPackaged && process.env.LEAD_FINDER_TEST_IMPORT_PICK;
    let file = testPick;
    if (!file) {
      const r = await dialog.showOpenDialog(win, { title: 'Import leads', properties: ['openFile'], filters: [{ name: 'CSV or Excel', extensions: ['csv', 'xlsx', 'txt', 'tsv', 'xls'] }] });
      if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
      file = r.filePaths[0];
    }
    const t = readTable(file);
    if (!t.ok) return t;
    const token = require('node:crypto').randomBytes(8).toString('hex');
    pendingImports.clear();
    pendingImports.set(token, t);
    return { ok: true, token, file: path.basename(file), columns: t.columns, sample: t.rows.slice(0, 5), total: t.rows.length, truncated: t.truncated, mapping: guessMapping(t.columns), fields: FIELDS };
  });
  handle('leads:import', (token, mapping, category) => {
    const t = pendingImports.get(String(token));
    if (!t) return { ok: false, error: 'Choose the file again.' };
    const m = {};
    for (const [k, v] of Object.entries(mapping && typeof mapping === 'object' ? mapping : {})) if (Number.isInteger(v) && v >= 0 && v < t.columns.length) m[k] = v;
    if (m.name == null && m.email == null && m.phone == null) return { ok: false, error: 'Choose the column with the business name, email or phone.' };
    let categoryId = null;
    const c = category && typeof category === 'object' ? category : {};
    if (c.name) {
      const v = validateCategory(c.name);
      if (v.error) return { ok: false, error: v.error };
      categoryId = store.ensureCategory(v.category).id;
    } else if (Number.isInteger(Number(c.id)) && Number(c.id) > 0) categoryId = Number(c.id);
    const { importRows } = require('../export/lead-import');
    const r = importRows(store, t.rows, m, { categoryId });
    pendingImports.delete(String(token));
    autoLog(`leads imported: ${r.added} added, ${r.duplicates} already saved, ${r.skipped} skipped`);
    send('leads:imported', r);
    return { ok: true, ...r };
  });
  handle('lead:open', (url) => openListing(url));
  handle('activation:status', () => sendActivation());
  handle('activation:request', (plan) => requestActivation(plan));
  handle('activation:verify', (code, plan) => verifyActivation(code, plan));
  handle('activation:contact', (kind, text) => openContact(kind, text));

  // Settings > Automation.
  handle('automation:get', () => automationView());
  handle('automation:set', (raw) => setAutomation(raw));
  handle('autopilot:state', () => autopilotView());
  handle('autopilot:activate', (id) => {
    if (search && !autopilot.active()) return { ok: false, error: 'A search is running. Click Stop Search first.' };
    const plan = requirePlan();
    return plan.ok ? autopilot.activate(String(id)) : plan;
  });
  handle('autopilot:move', (id, to) => autopilot.move(String(id), Number(to) || 1));
  handle('autopilot:add', (raw) => autopilot.add(raw || {}));
  handle('autopilot:remove', (id) => autopilot.remove(String(id)));
  handle('autopilot:pause', (id) => autopilot.pause(String(id)));
  handle('autopilot:resume', (id) => autopilot.resume(String(id)));
  handle('autopilot:stop', (id) => autopilot.stop(String(id)));
  handle('autopilot:engine', (action) => (action === 'start' ? autopilot.start() : action === 'pause' ? autopilot.pauseEngine() : action === 'stop' ? autopilot.stopEngine() : { ok: false }));
  handle('automation:openSignIn', () => openAutomationSignIn());
  handle('automation:quit', () => {
    setImmediate(() => app.quit());
    return { ok: true };
  });
  handle('autologon:status', () => autologon.status());
  handle('autologon:enable', async (user, password) => {
    const r = await autologon.enable({ user: String(user || ''), password: typeof password === 'string' ? password : '' }, { base: app.getPath('userData') });
    if (r.ok) store.setState('autologon.passwordLessBefore', r.passwordLessBefore ?? null);
    autoLog(`automatic sign-in ${r.ok ? 'turned on' : `not turned on: ${r.error}`}`); // never the password
    return { ok: r.ok, error: r.error || null, status: await autologon.status() };
  });
  handle('autologon:disable', async () => {
    const r = await autologon.disable({ base: app.getPath('userData'), restorePasswordLess: store.getState('autologon.passwordLessBefore') ?? '' });
    autoLog(`automatic sign-in ${r.ok ? 'turned off' : `not turned off: ${r.error}`}`);
    return { ok: r.ok, error: r.error || null, status: await autologon.status() };
  });

  initAutopilot();
  initSearchQueue();
  initEmailAndAI();
  try {
    syncCampaignNames();
  } catch (err) {
    autoLog(`campaign names not updated: ${err.message}`);
  }
  // Started at sign-in: the window opens (the work is resumed in the
  // background either way), and comes to the front when the PC is unlocked.
  createWindow({ show: true });
  updateTray();
  if (automation.startedInBackground()) autoLog('started in the background');
  try {
    require('electron').powerMonitor.on('unlock-screen', () => {
      if (automationSettings().startWithOS) showWindow();
    });
  } catch {}
  // Resume before the PIN when allowed (unattended computer).
  if (automationSettings().autoResume) startBackgroundWork();
  if (process.env.LEAD_FINDER_SMOKE_TEST) return smokeTest(process.env.LEAD_FINDER_SMOKE_TEST);

  updater = new Updater({ app, shell, isBusy: () => Boolean(search) || Boolean(searchQueue?.pending()) || Boolean(outreach?.busy), send: (st) => send('update:status', st), log: fileLog(process.env.LEAD_FINDER_UPDATE_LOG || path.join(app.getPath('userData'), 'update.log')) });
  handle('update:status', () => updater.status);
  handle('update:openDownload', () => updater.openDownload());
  if (process.env.LEAD_FINDER_NO_UPDATES !== '1') updater.start();
});

// Release check (CI): the installed app must start on its own, show its UI
// and have its bundled modules. Writes a JSON report and quits.
function smokeTest(reportFile) {
  const report = { version: app.getVersion(), packaged: app.isPackaged };
  const finish = async (ok, error) => {
    await fs.writeFile(reportFile, JSON.stringify({ ok, error, ...report }, null, 2)).catch(() => {});
    app.exit(ok ? 0 : 1);
  };
  setTimeout(() => finish(false, 'timed out'), 90_000).unref();
  win.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 1500));
      report.lockScreen = await win.webContents.executeJavaScript("!!document.querySelector('#root')?.textContent.includes('Lead Finder')");
      report.modules = {
        playwright: typeof require('playwright-core').chromium.connectOverCDP === 'function',
        baileys: typeof (await import('baileys')).default === 'function',
        sqlite: store.db != null,
      };
      // The app must carry its activation settings (secret, email), or no plan could be activated.
      report.activation = activation.status().configured;
      // Claude Desktop's MCP server: run by the installed program (as Node), reaching this app.
      report.claude = await claude.smoke().catch((err) => ({ ok: false, error: err.message }));
      const ok = report.lockScreen && report.activation && Object.values(report.modules).every(Boolean) && report.claude.ok;
      finish(ok, ok ? undefined : 'checks failed');
    } catch (err) {
      finish(false, err.message);
    }
  });
}

// Work that should only happen once the user has unlocked the app.
let unlockedOnce = false;
function afterUnlock() {
  if (unlockedOnce) return;
  unlockedOnce = true;
  startBackgroundWork();
  initDialer();
}

// Searches and campaigns: after the PIN, or at start before it when "Auto
// resume after restart" is on (the window stays locked; nothing is shown).
let backgroundStarted = false;
function startBackgroundWork() {
  if (backgroundStarted) return;
  backgroundStarted = true;
  watchActivation();
  initWhatsApp();
  email?.campaigns.init(); // email campaigns running when the app ended carry on
  email?.replies.start(); // replies and unsubscribes, read from each account's inbox
  email?.tracker.start(); // link clicks, from the user's tracking address
  email?.verification.start(); // every lead email verified before outreach
  // Continuous searches running when the app ended carry on.
  if (autopilot.engine().state === 'running' && automationSettings().search.resumeInterrupted) {
    autopilot.start();
    notice('engine', 'Background engine started', 'Lead Finder resumed its continuous searches.');
  }
}

// The tray icon: reopen the window, pause or resume continuous searches, quit.
function updateTray() {
  const want = automationSettings().background;
  if (!want) {
    tray?.destroy();
    tray = null;
    return;
  }
  try {
    if (!tray) {
      const icon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'dist', 'renderer', 'icon.png'));
      tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 18, height: 18 }));
      tray.setToolTip('Lead Finder');
      tray.on('click', () => showWindow());
    }
    const engine = autopilot?.engine().state || 'stopped';
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Lead Finder', click: () => showWindow() },
        { type: 'separator' },
        engine === 'running' ? { label: 'Pause continuous searches', click: () => autopilot.pauseEngine() } : { label: 'Resume continuous searches', enabled: autopilot?.tasks().length > 0, click: () => autopilot.start() },
        { type: 'separator' },
        { label: 'Quit Lead Finder (stops background work)', click: () => app.quit() },
      ]),
    );
  } catch (err) {
    autoLog(`tray unavailable: ${err.message}`);
  }
}

// One country of a continuous search, with the existing search engine.
const AUTO_LIMIT = !app.isPackaged && Number(process.env.LEAD_FINDER_TEST_MAX_LISTINGS) > 0 ? Number(process.env.LEAD_FINDER_TEST_MAX_LISTINGS) : 0;
async function runAutoSearch({ task, country, query, signal }) {
  if (search) return { state: 'error', code: 'busy' };
  checkAutomationSignIn();
  const plan = requirePlan();
  if (!plan.ok) return { state: 'error', code: 'plan', message: plan.error };
  const allowance = requireLeadAllowance();
  if (!allowance.ok) return { state: 'error', code: 'quota', message: allowance.error };
  if (!(await online())) return { state: 'error', code: 'offline', message: 'No internet connection' };
  let category;
  try {
    category = store.ensureCategory(validateCategory(task.category).category || task.category);
  } catch (err) {
    return { state: 'error', code: 'needs_user', message: `The category could not be saved: ${err.message}` };
  }
  const src = task.search || { withMaps: true };
  const r = launchSearch({ keyword: query, category, websiteFilter: task.websiteFilter, findEmails: task.findEmails, withMaps: src.withMaps !== false, withFacebook: Boolean(src.withFacebook), withLinkedIn: Boolean(src.withLinkedIn && src.linkedinKeyword), linkedinKeyword: src.linkedinKeyword || '', linkedinLocation: country, auto: query, signal, limit: AUTO_LIMIT });
  return r.promise;
}

// Whether the internet answers (Google's address resolves).
function online() {
  return new Promise((resolve) => {
    require('node:dns').lookup('www.google.com', (err) => resolve(!err));
  });
}

// --- WhatsApp assistant (wa-assistant.js): no screen, everything by WhatsApp ---

let assistant = null;
const ASSISTANT_KEY = 'assistant.settings';
// "power off" shuts the computer down too, unless the admin sent "computer shutdown off".
// poolAuto: when a search completes, the pool's next one starts by itself (off: the admin is asked).
const assistantSettings = () => ({ admins: [], suggestions: true, shutdownComputer: true, poolAuto: false, ...(store.getState(ASSISTANT_KEY) || {}) });

// A search set up by WhatsApp: started now (when nothing else runs) or put in the pool.
function addAssistantSearch({ country, category, business, start }) {
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const cat = validateCategory(category);
  if (cat.error) return { ok: false, error: cat.error };
  const kw = validateKeyword(business);
  if (kw.error) return { ok: false, error: kw.error };
  const busy = autopilot.active() || (search ? { keyword: search.auto || lastStatus.keyword || 'a search', countries: [], category: '' } : null);
  if (start && busy) return { ok: false, busy };
  const c = store.ensureCategory(cat.category);
  const r = autopilot.add({ keyword: kw.keyword, category: c.name, countries: [country], origin: 'assistant', search: { withMaps: true }, queued: true });
  if (!r.ok) return r;
  if (start) {
    const a = autopilot.activate(r.task.id);
    if (!a.ok) return a;
    return { ok: true, started: true, task: a.task };
  }
  return { ok: true, started: false, position: autopilot.pool().length };
}

function liveCampaigns() {
  if (!outreach) return [];
  const day = new Date().toISOString().slice(0, 10);
  return outreach.store.campaigns().map((c) => {
    const st = outreach.load(c.id);
    const contacts = outreach.store.contacts(c.id);
    return { id: c.id, name: st.name, status: st.status, pauseReason: st.pauseReason, accountId: st.config.accountId || 'primary', live: !st.config.test, category: st.category, sentToday: outreach.store.recipientsOn(day, false, [c.id]), queued: contacts.filter((x) => x.state === 'queued').length };
  });
}

function assistantStatus() {
  const accs = waAccounts ? waAccounts.list() : [];
  const camps = liveCampaigns().filter((c) => c.live && ['running', 'paused'].includes(c.status));
  const busy = new Set(camps.map((c) => c.accountId));
  const ready = accs.filter((a) => a.state === 'open');
  const pilot = autopilot.tasks().filter((t) => !['completed', 'failed'].includes(t.status));
  return [
    'Lead Finder status',
    `• WhatsApp: ${ready.length} of ${accs.length} connected, ${ready.filter((a) => !busy.has(a.id)).length} idle`,
    `• Campaigns: ${camps.filter((c) => c.status === 'running').length} running, ${camps.filter((c) => c.status === 'paused').length} paused`,
    `• Searches: ${search ? `running "${search.auto || lastStatus.keyword || ''}"` : 'none running now'}${pilot.length ? `; ${pilot.length} continuous` : ''}`,
    `• Plan: ${activation.status().state === 'active' ? 'active' : activation.status().state}`,
  ].join('\n');
}

// Campaigns paused for a shutdown start again with the app.
function resumeAfterShutdown() {
  for (const c of liveCampaigns()) if (c.status === 'paused' && c.pauseReason === 'shutdown') outreach.resume(c.id);
}

function initAssistant() {
  assistant = new Assistant({
    store,
    log: autoLog,
    ai: { available: () => Boolean(ai?.available()), reply: (phone, text, media) => ai.whatsappReply(phone, text, media) },
    emailAccounts: (text) => (email ? email.addFromText(text) : Promise.resolve(null)),
    inboxReply: (id, text) => inboxReply(id, text, 'admin-whatsapp'),
    settings: assistantSettings,
    setSettings: (patch) => store.setState(ASSISTANT_KEY, { ...assistantSettings(), ...patch }),
    send: (accountId, phone, text) => waAccounts.send(accountId, phone, text),
    accounts: () => (waAccounts ? waAccounts.list().map((a) => ({ id: a.id, label: a.label, number: a.number, ready: a.state === 'open' })) : []),
    campaigns: liveCampaigns,
    // Categories with leads that can be messaged and no campaign ever started.
    unusedCategories: () => {
      if (!outreach) return [];
      const stats = outreach.categoryStats();
      return store
        .listCategories()
        .categories.map((c) => {
          const key = String(c.id);
          const camp = outreach.store.campaignForCategory(key);
          const st = camp && outreach.load(camp.id);
          const used = Boolean(camp && (outreach.store.sends({ campaignId: camp.id, test: false, limit: 1 }).length || (!st.config.test && ['running', 'paused'].includes(st.status))));
          return { key, name: c.name, ready: stats[key]?.unseenVerified || 0, used };
        })
        .filter((c) => !c.used)
        .sort((a, b) => b.ready - a.ready);
    },
    categoryMessage: (key) => {
      const camp = outreach?.store.campaignForCategory(key);
      const text = camp ? outreach.load(camp.id).config.templates?.[0]?.variations?.[0]?.text || '' : '';
      const { DEFAULT_TEMPLATES } = require('../whatsapp/templates');
      return text && text !== DEFAULT_TEMPLATES[0].text ? text : '';
    },
    startSearch: async ({ keyword, countries }) => {
      const plan = requirePlan();
      if (!plan.ok) return plan;
      const cat = validateCategory(formatCategory(keyword));
      if (cat.error) return { ok: false, error: cat.error };
      const category = store.ensureCategory(cat.category);
      const busy = Boolean(autopilot.active() || search);
      const r = autopilot.add({ keyword, category: category.name, countries, origin: 'assistant', search: { withMaps: true }, queued: true });
      if (!r.ok) return r;
      if (!busy) autopilot.activate(r.task.id);
      return { ok: true, queued: busy, category: { key: String(category.id), name: category.name } };
    },
    startCampaign: async ({ category, accountId, message }) => {
      const plan = requirePlan();
      if (!plan.ok) return plan;
      if (!waAccounts.ready(accountId)) return { ok: false, error: 'That WhatsApp account is not connected now.' };
      const fallback = message.replace(/\s*\{(name|business name)\}/gi, '').replace(/\s+([.,!?])/g, '$1').trim();
      const id = outreach.categoryCampaign(category.key, category.name);
      const cfg = outreach.configure(id, { templates: [{ text: message, fallback: /\{(name|business name)\}/i.test(message) ? fallback : '' }], test: false, accountId });
      if (!cfg.ok) return cfg;
      return outreach.setCategoryEnabled(category.key, category.name, true, { acknowledge: true, accountId });
    },
    pauseAll: async () => {
      let count = 0;
      for (const c of liveCampaigns()) if (c.live && c.status === 'running' && outreach.pause(c.id, 'user').ok) count++;
      return { count };
    },
    resumeAll: async () => {
      const plan = requirePlan();
      if (!plan.ok) return { count: 0, error: plan.error };
      let count = 0;
      for (const c of liveCampaigns()) if (c.live && c.status === 'paused' && outreach.resume(c.id).ok) count++;
      return { count };
    },
    status: assistantStatus,
    searches: () => autopilot.tasks(),
    categories: () => store.listCategories().categories.map((c) => c.name),
    // The running search's live counts (its own task's totals add to them).
    live: () => {
      const t = autopilot.tasks().find((x) => x.status === 'running');
      const m = search?.maps;
      return t && m ? { id: t.id, processed: m.stats.processed, listed: m.listed, newLeads: m.stats.newLeads } : null;
    },
    addSearch: async (x) => addAssistantSearch(x),
    startPooled: (id) => {
      if (search && !autopilot.active()) return { ok: false, error: 'A search from the Leads tab is running. Stop it first.' };
      const plan = requirePlan();
      return plan.ok ? autopilot.activate(id) : plan;
    },
    stopSearch: () => stopSearch(),
    pauseSearch: () => autopilot.pauseActive(),
    resumeSearch: () => autopilot.resumeActive(),
    poolRemove: (id) => autopilot.remove(id),
    poolMove: (id, to) => autopilot.move(id, to),
    poolHold: (id, held) => autopilot.update(id, { held: Boolean(held) }),
    powerOff: async () => {
      for (const c of liveCampaigns()) if (c.live && c.status === 'running') outreach.pause(c.id, 'shutdown');
      autoLog('power off by WhatsApp');
      const computer = assistantSettings().shutdownComputer;
      setTimeout(() => {
        if (computer) shutdownComputer();
        app.quit();
      }, 3000);
    },
  });
  // Offers for idle accounts: a few minutes after start, then every 5 minutes.
  const tick = () => assistant.suggest().catch((err) => autoLog(`assistant: ${err.message}`));
  setTimeout(tick, 3 * 60_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

// The computer itself, only when the admin turned it on ("computer shutdown on").
function shutdownComputer() {
  // Run from source (development, tests): logged, never done.
  if (!app.isPackaged) return autoLog('computer shutdown requested (not done: not the installed app)');
  const { spawn } = require('node:child_process');
  const cmd = process.platform === 'win32' ? ['shutdown', ['/s', '/t', '30', '/c', 'Lead Finder: shutdown requested by WhatsApp']] : process.platform === 'darwin' ? ['osascript', ['-e', 'tell app "System Events" to shut down']] : ['systemctl', ['poweroff']];
  try {
    spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref();
  } catch (err) {
    autoLog(`computer shutdown failed: ${err.message}`);
  }
}

// Once, after updating to 1.20: searches no longer repeat by themselves and
// only one runs at a time. Earlier versions could leave several searches
// waiting their turn; the first is kept, the others are stopped (kept in
// the list).
function migrateSearches() {
  if (store.getState('autopilot.oneAtATime')) return;
  const list = autopilot.tasks();
  let kept = false;
  for (const t of list) {
    if (!['running', 'pending', 'waiting', 'paused'].includes(t.status)) continue;
    if (!kept) {
      kept = true;
      continue;
    }
    autopilot.update(t.id, { status: 'completed', reason: 'Stopped: one search runs at a time' });
  }
  store.setState('autopilot.oneAtATime', 1);
}

// The searches with the running one's live counts (Settings' inventory).
function autopilotView() {
  const t = autopilot.tasks().find((x) => x.status === 'running');
  const m = search?.maps;
  return { ...autopilot.state(), live: t && m ? { id: t.id, processed: m.stats.processed, listed: m.listed, newLeads: m.stats.newLeads } : null };
}

// While a search runs, the inventory's counts follow it (every 3 seconds at most).
let liveSentAt = 0;
function sendLiveCounts() {
  if (!search?.auto || Date.now() - liveSentAt < 3000) return;
  liveSentAt = Date.now();
  send('autopilot:state', autopilotView());
}

// Searches added with the + next to Start Search: each starts when the one
// before it ends (search-queue.js).
function initSearchQueue() {
  searchQueue = new SearchQueue({
    store,
    check: (q) => checkSearch(q.keyword, q.category, q.linkedin, q.location),
    start: (q) => startSearch(q.keyword, q.category, q.website, q.linkedin, q.location, q.findEmails),
    busy: () => searchBusy(),
    onChange: (st) => send('queue:state', st),
    // Its category (and the category's campaign, marked queued) is made now,
    // so the campaign can be set up in Outreach before the search runs.
    prepare: (q) => {
      const c = checkSearch(q.keyword, q.category, q.linkedin, q.location);
      if (!c.ok) return c;
      let category;
      try {
        category = store.ensureCategory(c.cat.category);
      } catch (err) {
        return { ok: false, error: `Could not save the category: ${err.message}` };
      }
      try {
        outreach?.queueCategory(String(category.id), category.name);
      } catch (err) {
        autoLog(`queue campaign: ${err.message}`);
      }
      return { ok: true, category: category.name, categoryId: category.id };
    },
    dropped: (q) => {
      if (q.categoryId != null && !searchQueue?.hasCategory(q.categoryId)) outreach?.unqueueCategory(String(q.categoryId));
    },
    onStarted: (q, r) => send('queue:started', { ...q, category: r.category?.name || q.category }),
    log: autoLog,
  });
  queueCampaigns();
}

// Every category in the search queue has its campaign, marked queued
// (searches added while WhatsApp campaigns were not available yet).
function queueCampaigns() {
  if (!outreach || !searchQueue) return;
  for (const q of searchQueue.state().items) {
    if (q.categoryId == null) continue;
    try {
      if (store.listCategories().categories.some((c) => c.id === q.categoryId)) outreach.queueCategory(String(q.categoryId), q.category);
    } catch (err) {
      autoLog(`queue campaign: ${err.message}`);
    }
  }
}

// A lead was found in this category: its queued campaign (switched on) starts sending.
function startQueuedCampaign(categoryId) {
  if (!outreach || categoryId == null) return;
  try {
    outreach.startQueued(String(categoryId));
  } catch (err) {
    autoLog(`queue campaign: ${err.message}`);
  }
}

// Its search ended: a queued campaign that was never switched on becomes an
// ordinary (OFF) campaign, unless the category is in the queue again.
function searchEndedFor(categoryId) {
  if (!outreach || categoryId == null || searchQueue?.hasCategory(categoryId)) return;
  try {
    const found = outreach.store.campaignForCategory(String(categoryId));
    if (found && found.status === 'stopped') outreach.unqueueCategory(String(categoryId));
  } catch (err) {
    autoLog(`queue campaign: ${err.message}`);
  }
}

function initAutopilot() {
  autopilot = new Autopilot({
    store,
    runSearch: runAutoSearch,
    notify: notice,
    log: autoLog,
    onChange: () => {
      const st = autopilotView();
      send('autopilot:state', st);
      if (tray) updateTray();
      continuousStatus(st);
    },
    // A search used up its results: the admin is asked what is next (or the
    // pool's next search starts, if the admin turned that on).
    onDone: (task) => {
      sendStatus({ state: 'done', phase: 'search', message: `Search completed: ${task.keyword} in ${task.countries.join(', ')}. ${task.leads} new lead${task.leads === 1 ? '' : 's'}.` });
      setTimeout(() => assistant?.searchDone(task).catch((err) => autoLog(`assistant: ${err.message}`)), 500);
    },
    timings: !app.isPackaged && process.env.LEAD_FINDER_TEST_AUTOPILOT ? JSON.parse(process.env.LEAD_FINDER_TEST_AUTOPILOT) : {},
  });
  migrateSearches();
}

// The Leads tab's status line while its continuous search rests between
// countries (during a country the search itself reports).
let lastContinuous = '';
function continuousStatus(st) {
  const t = st.tasks.find((x) => ['pending', 'waiting'].includes(x.status)) || st.tasks.find((x) => x.status === 'failed' && Date.now() - x.updatedAt < 5000) || null;
  if (!t || search) return;
  let msg = '';
  let state = 'running';
  if (t.status === 'waiting' || t.status === 'pending') msg = `Continuous search: ${t.reason || 'next country'}${t.nextRunAt > Date.now() ? ` at ${new Date(t.nextRunAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}. ${t.leads} new lead${t.leads === 1 ? '' : 's'} so far`;
  else if (t.status === 'failed') {
    state = 'error';
    msg = `Continuous search stopped: ${t.reason}`;
  } else return;
  if (msg === lastContinuous) return;
  lastContinuous = msg;
  sendStatus({ state, phase: state === 'error' ? 'connection' : 'search', message: msg });
}

// The Google account signed in to the Lead Finder automation profile ('' if none).
function automationAccount() {
  try {
    return describeProfile(AUTOMATION_PROFILE_DIR(), 'Default').account || '';
  } catch {
    return '';
  }
}

// Sign-in lost in the automation profile (Google signed it out): said once.
function checkAutomationSignIn() {
  if (automationSettings().chrome.profile !== 'automation') return;
  const now = automationAccount();
  const was = store.getState('automation.account') || '';
  if (now !== was) store.setState('automation.account', now);
  if (was && !now) notice('needs_user', 'Sign in again', `The Lead Finder Chrome profile is no longer signed in to ${was}. Open Settings > Chrome and click "Open Chrome to sign in".`);
}

// Opens the automation profile as a plain Chrome (no debugging connection,
// so Google allows signing in) on Google's sign-in page. The user signs in
// and closes it; the next search reopens the same profile, signed in.
// Lead Finder never types or stores the password.
async function openAutomationSignIn() {
  if (automationSettings().chrome.profile !== 'automation') return { ok: false, error: 'Choose the Lead Finder automation profile first.' };
  if (search) return { ok: false, error: 'Stop the current search first.' };
  try {
    await chrome.disconnect();
    await openPlain(AUTOMATION_PROFILE_DIR(), 'https://accounts.google.com/ServiceLogin?continue=https://www.google.com/maps');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function setAutomation(raw) {
  // The admin's email: replies on WhatsApp are forwarded there.
  if (raw && typeof raw.adminEmail === 'string') {
    const e = raw.adminEmail.trim().toLowerCase();
    if (e && !require('../email/accounts').isEmail(e)) return { ok: false, error: 'Enter a valid email address.', settings: automationView() };
    store.setState(ASSISTANT_KEY, { ...assistantSettings(), adminEmail: e });
    autoLog(`inbox: admin email ${e ? 'set' : 'removed'}`);
    return { ok: true, settings: automationView() };
  }
  // The WhatsApp admin: the number the assistant talks to (digits with country code).
  if (raw && typeof raw.adminNumber === 'string') {
    const n = raw.adminNumber.replace(/\D/g, '');
    if (n && (n.length < 8 || n.length > 15)) return { ok: false, error: 'Enter the WhatsApp number with its country code, for example 923001234567.', settings: automationView() };
    store.setState(ASSISTANT_KEY, { ...assistantSettings(), admins: n ? [n] : [] });
    autoLog(`assistant: admin number ${n ? 'set' : 'removed'}`);
    if (n && assistant) setTimeout(() => assistant.suggest().catch(() => {}), 5000);
    return { ok: true, settings: automationView() };
  }
  const before = automationSettings();
  const next = automation.validateSettings(raw, before);
  if (next.startWithOS !== before.startWithOS || (next.startWithOS && !automation.startsWithOS(app))) {
    const r = automation.setStartWithOS(app, next.startWithOS);
    if (!r.ok) {
      next.startWithOS = before.startWithOS;
      store.setState(automation.KEY, next);
      updateTray();
      return { ok: false, error: r.error, settings: automationView() };
    }
  }
  store.setState(automation.KEY, next);
  updateTray();
  return { ok: true, settings: automationView() };
}

function automationView() {
  const s = automationSettings();
  return {
    ...s,
    platform: process.platform,
    osUser: require('node:os').userInfo().username,
    adminNumber: (assistantSettings().admins || [])[0] || '',
    adminEmail: assistantSettings().adminEmail || '',
    automationAccount: automationAccount(),
    startsWithOS: automation.startsWithOS(app),
    automationProfileDir: AUTOMATION_PROFILE_DIR(),
    profiles: (() => {
      try {
        return listProfiles();
      } catch {
        return [];
      }
    })(),
  };
}

// --- Dialer (calls through the user's Android phone; see src/dialer) ------------------

let dialer = null;
let phoneLink = null;
let autoDialer = null;
let sms = null;
let smsCampaigns = null;

// Campaign recipients from leads, imported numbers or a file (one shape for all).
function leadRecipient(l) {
  const { cityOf } = require('../messaging/sms-campaigns');
  const person = l.kind === 'person';
  return { kind: 'lead', refId: l.id, phone: l.phone, name: person ? l.name : l.contactName || null, business: person ? l.companyName : l.name, category: l.category || null, city: cityOf(l.address) };
}

function campaignImport(token, rawMapping) {
  const table = pendingImports.get(String(token || ''));
  if (!table) return { error: 'Choose the file again.' };
  const { buildItems, FIELDS } = require('../numbers/import');
  const mapping = {};
  for (const f of FIELDS) {
    const i = Number(rawMapping?.[f]);
    if (Number.isInteger(i) && i >= 0) mapping[f] = i;
  }
  if (mapping.phone == null) return { error: 'Choose the column with the phone numbers.' };
  const built = buildItems(table, mapping, { country: phoneCountry() });
  return { built, mapping };
}

// --- imported phone numbers (number categories) --------------------------------------

// Files read for import, waiting for the user's column mapping (by token).
const pendingImports = new Map();

function importPreview(table, file) {
  const { guessMapping } = require('../numbers/import');
  const token = require('node:crypto').randomBytes(8).toString('hex');
  pendingImports.clear();
  pendingImports.set(token, table);
  return { ok: true, token, file, headers: table.headers, preview: table.rows.slice(0, 8), rows: table.rows.length, mapping: guessMapping(table), country: phoneCountry() };
}

async function pickNumbersFile() {
  const r = await dialog.showOpenDialog(win, { title: 'Import phone numbers', properties: ['openFile'], filters: [{ name: 'Numbers (CSV, Excel, text)', extensions: ['csv', 'xlsx', 'txt'] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  const file = r.filePaths[0];
  const { readTable, kindOf } = require('../numbers/import');
  try {
    const st = await fs.stat(file);
    if (st.size > 30 * 1024 * 1024) return { ok: false, error: 'The file is larger than 30 MB.' };
    const table = readTable(await fs.readFile(file), kindOf(file));
    if (!table.rows.length) return { ok: false, error: 'No rows were found in that file.' };
    return importPreview(table, path.basename(file));
  } catch (err) {
    return { ok: false, error: `The file could not be read: ${err.message}` };
  }
}

function importNumbers(token, rawMapping, listId) {
  const table = pendingImports.get(String(token || ''));
  if (!table) return { ok: false, error: 'Choose the file again.' };
  const { buildItems, FIELDS } = require('../numbers/import');
  const mapping = {};
  for (const f of FIELDS) {
    const i = Number(rawMapping?.[f]);
    if (Number.isInteger(i) && i >= 0) mapping[f] = i;
  }
  if (mapping.phone == null) return { ok: false, error: 'Choose the column with the phone numbers.' };
  const built = buildItems(table, mapping, { country: phoneCountry() });
  try {
    const r = store.importNumbers(Number(listId), built.items);
    pendingImports.delete(token);
    send('numbers:changed', {});
    autoDialer?.changed();
    return { ok: true, ...r, invalid: built.invalid, duplicatesInFile: built.duplicates, total: built.total, notValid: built.items.filter((i) => !i.valid).length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function numbersDo(fn) {
  try {
    const r = fn();
    send('numbers:changed', {});
    autoDialer?.changed();
    return { ok: true, ...(r && typeof r === 'object' ? r : { result: r }) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

const ids = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50_000) : []);

function initDialer() {
  const { Dialer } = require('../dialer/dialer');
  const { Bluetooth, supported } = require('../dialer/bluetooth');
  const { CallAudio } = require('../dialer/audio');
  const handover = require('../dialer/pipewire-hfp');
  // Tests may run a stand-in for the Bluetooth helper; never in a packaged app.
  const script = !app.isPackaged && process.env.LEAD_FINDER_BT_HELPER ? process.env.LEAD_FINDER_BT_HELPER : undefined;
  // The phone link: this computer's Bluetooth (Linux) and/or bridges found on
  // the local network (any system). Tests may turn off the local one.
  const { PhoneLink } = require('../bridge/link');
  const { Listener } = require('../bridge/discovery');
  const { Identity } = require('../bridge/secure');
  const { SwitchAudio } = require('../bridge/remote-audio');
  const testing = !app.isPackaged;
  const local = (supported() || script) && !(testing && process.env.LEAD_FINDER_NO_LOCAL_BT) ? new Bluetooth(script ? { script } : {}) : null;
  const udpPort = testing && Number(process.env.LEAD_FINDER_DISCOVERY_PORT) ? Number(process.env.LEAD_FINDER_DISCOVERY_PORT) : undefined;
  phoneLink = new PhoneLink({
    local,
    identity: new Identity(path.join(app.getPath('userData'), 'bridge-identity'), require('node:os').hostname()),
    listener: new Listener(udpPort ? { udpPort } : {}),
    state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    callLive: () => Boolean(dialer?.s.call && dialer.s.call.state !== 'ended'),
  });
  const bluetooth = phoneLink;
  dialer = new Dialer({
    bluetooth,
    audio: new SwitchAudio({ local: process.platform === 'linux' ? new CallAudio() : null, isRemote: () => phoneLink.remote }),
    store,
    handover,
    supported: true,
  });
  phoneLink.on('link', (st) => send('bridge:state', st));
  phoneLink.on('voice', (buf) => send('dialer:voice', buf));
  dialer.on('state', (st) => send('dialer:state', st));
  dialer.on('incoming', (call) => {
    send('dialer:incoming', call);
    const who = [call.name, call.business].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' · ');
    if (Notification.isSupported()) {
      const n = new Notification({ title: 'Incoming call', body: `${who || call.number || 'Unknown number'}${who && call.number ? `\n${call.number}` : ''}`, urgency: 'critical' });
      n.on('click', () => {
        if (win && !win.isDestroyed()) {
          win.show();
          win.focus();
        }
      });
      n.show();
    }
  });
  dialer.on('ended', () => send('dialer:history', {}));
  dialer.on('seen', (id) => send('leads:call', { ids: [id] }));
  const { AutoDialer } = require('../dialer/auto-dialer');
  autoDialer = new AutoDialer({ dialer, store });
  autoDialer.on('state', (st) => send('autodial:state', st));
  dialer.on('numberSeen', (id) => send('numbers:changed', { ids: [id] }));
  // SMS over Bluetooth MAP, with the same phone.
  const { Sms } = require('../messaging/sms');
  sms = new Sms({ bluetooth, store, dialer });
  const { SmsCampaigns } = require('../messaging/sms-campaigns');
  smsCampaigns = new SmsCampaigns({ sms, store });
  smsCampaigns.on('changed', (e) => send('smsc:changed', e));
  smsCampaigns.init();
  sms.on('state', (st) => send('sms:state', st));
  sms.on('changed', (e) => {
    send('sms:changed', { phone: e.phone });
    if (e.leadId) send('leads:call', { ids: [e.leadId] });
    if (e.numberId) send('numbers:changed', { ids: [e.numberId] });
  });
  sms.on('incoming', ({ phone, body, contact }) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: contact?.name || contact?.business || phone, body: String(body || '').slice(0, 200) });
    n.on('click', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
        send('sms:open', { phone });
      }
    });
    n.show();
  });
  dialer.start().catch((err) => console.error('dialer:', err.message));
}

// Dialer calls answer { ok, error } instead of throwing.
async function dialerDo(fn) {
  if (!dialer) return { ok: false, error: 'The Dialer is not ready.' };
  try {
    return await fn(dialer);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Background mode keeps the engine running without a window.
app.on('window-all-closed', () => {
  if (!store || !automationSettings().background) app.quit();
});

let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  // Stop automation and detach from Chrome without closing it.
  tray?.destroy();
  // Continuous searches keep their place: the next start resumes them.
  searchQueue?.shutdown();
  const pilot = autopilot?.shutdown();
  search?.controller.abort();
  podcastRun?.controller.abort();
  Promise.all([search?.promise, podcastRun?.promise, pilot].map((p) => Promise.resolve(p).catch(() => {})))
    .then(() => outreach?.dispose())
    .then(() => email?.campaigns.dispose())
    .then(() => claude?.stop())
    .then(() => email?.replies.stop())
    .then(() => email?.tracker.stop())
    .then(() => email?.verification.stop())
    .then(() => email?.accounts.dispose())
    .then(() => autoDialer?.stop())
    .then(() => sms?.disconnect())
    .then(() => dialer?.stop())
    .then(() => phoneLink?.stop())
    .then(() => chrome.disconnect())
    .then(() => wa?.disconnect()) // closes the connection; the linked session is kept
    .then(() => waAccounts?.disconnectAll())
    .finally(() => {
      try {
        store?.close();
      } catch {}
      app.quit();
    });
});

// --- Email campaigns and the Groq assistant -----------------------------------------

// The OS keychain cipher for secrets; end-to-end tests (never packaged) may
// use a throwaway one, as there is no keychain on the test machine.
function secretsCipher() {
  if (!app.isPackaged && process.env.LEAD_FINDER_TEST_SECRETS === '1') return { encrypt: (t) => Buffer.from(String(t), 'utf8').reverse(), decrypt: (b) => Buffer.from(b).reverse().toString('utf8') };
  return keychainCipher();
}

// Files chosen in a dialog, copied into the app (FileLibrary).
async function pickFiles({ title }) {
  const { EXTENSIONS } = require('./file-library');
  const testPick = !app.isPackaged && process.env.LEAD_FINDER_TEST_FILE_PICK;
  let paths;
  if (testPick) paths = testPick.split(path.delimiter).filter(Boolean);
  else {
    const r = await dialog.showOpenDialog(win, { title, properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images, documents and audio', extensions: EXTENSIONS }, { name: 'All files', extensions: ['*'] }] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    paths = r.filePaths;
  }
  const files = [];
  const errors = [];
  for (const p of paths.slice(0, 10)) {
    const r = fileLibrary.add(p);
    if (r.ok) files.push(r.file);
    else errors.push(r.error);
  }
  return { ok: files.length > 0, files, errors, error: errors.join(' ') };
}

// A CSV or Excel file the user chooses, read as a table: { ok, file, columns, rows }.
async function pickTable({ title }) {
  const { readTable } = require('../export/lead-import');
  let file = !app.isPackaged && process.env.LEAD_FINDER_TEST_IMPORT_PICK;
  if (!file) {
    const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: [{ name: 'CSV or Excel', extensions: ['csv', 'xlsx', 'txt', 'tsv', 'xls'] }] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    file = r.filePaths[0];
  }
  const t = readTable(file);
  return t.ok ? { ...t, file: path.basename(file) } : t;
}

// A file the app gives the user (e.g. the click tracking file), saved where they choose.
async function saveFile({ title, defaultName, data }) {
  const testDir = !app.isPackaged && process.env.LEAD_FINDER_TEST_SAVE_DIR;
  let filePath;
  if (testDir) filePath = path.join(testDir, defaultName);
  else {
    const r = await dialog.showSaveDialog(win, { title, defaultPath: path.join(app.getPath('downloads'), defaultName) });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    filePath = r.filePath;
  }
  await fs.writeFile(filePath, data);
  return { ok: true, filePath };
}

function planInfo() {
  const st = activation.status();
  const q = leadQuota?.status();
  return { state: st.state, plan: st.planName || null, trial: Boolean(st.trial), expires_at: st.expiresAt || null, days_left: st.daysLeft ?? null, leads_today: q ? { used: q.used, limit: q.limit, remaining: q.remaining } : null };
}

function searchInfo() {
  const t = autopilot?.active();
  return {
    running: Boolean(search) || Boolean(t),
    state: lastStatus.state,
    message: lastStatus.message || '',
    keyword: search?.auto || lastStatus.keyword || (t ? t.keyword : null),
    continuous: t ? { keyword: t.keyword, countries: t.countries, status: t.status } : null,
  };
}

// A Google Maps search for the assistant: started now, or put in the pool when one runs.
function aiStartSearch({ business, category, countries }) {
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const kw = validateKeyword(business);
  if (kw.error) return { ok: false, error: kw.error };
  const cat = validateCategory(category || formatCategory(business));
  if (cat.error) return { ok: false, error: cat.error };
  const c = store.ensureCategory(cat.category);
  const busy = Boolean(autopilot.active() || search);
  const r = autopilot.add({ keyword: kw.keyword, category: c.name, countries, origin: 'assistant', search: { withMaps: true }, queued: true });
  if (!r.ok) return r;
  if (!busy) {
    const a = autopilot.activate(r.task.id);
    if (!a.ok) return a;
  }
  return { ok: true, started: !busy, queued: busy, keyword: kw.keyword, category: c.name, countries };
}

// Any lead search for the assistant, with the Leads tab's engine: Google
// Maps, Facebook, LinkedIn (My connections, Page link, People, Jobs, Posts,
// Companies), alone or together. Google Maps in several countries goes
// through the continuous search (one country after another).
function aiLeadSearch(a) {
  const plan = requirePlan();
  if (!plan.ok) return plan;
  const sources = new Set((a.sources || []).filter((x) => ['maps', 'facebook', 'linkedin'].includes(x)));
  if (!sources.size) return { ok: false, error: 'Say where to search: Google Maps, Facebook or LinkedIn.' };
  if (search || autopilot.active()) return { ok: false, error: `A search is already running${autopilot.active() ? ` ("${autopilot.active().keyword}")` : ''}. Stop it first, or wait for it to finish.` };
  const mode = sources.has('linkedin') ? a.linkedinMode || 'people' : null;
  if (mode && !['connections', 'link', 'people', 'jobs', 'posts', 'companies'].includes(mode)) return { ok: false, error: 'Unknown LinkedIn mode.' };
  // Google Maps alone in several countries: the continuous search.
  if (sources.size === 1 && sources.has('maps') && (a.countries || []).length > 1) return aiStartSearch({ business: a.business, category: a.category, countries: a.countries });
  let keyword = '';
  let linkedinKeyword = '';
  let linkedinLink = '';
  if (sources.has('maps') || sources.has('facebook')) {
    const k = validateKeyword(`${a.business || ''}${a.countries?.length === 1 ? ` in ${a.countries[0]}` : ''}`);
    if (k.error) return { ok: false, error: `Say what business to search for (${k.error}).` };
    keyword = k.keyword;
  }
  if (mode === 'link') {
    linkedinLink = cleanPageLink(a.link) || '';
    if (!linkedinLink) return { ok: false, error: 'Give the address of the LinkedIn page (https://www.linkedin.com/...).' };
    linkedinKeyword = 'LinkedIn link';
  } else if (mode === 'connections') linkedinKeyword = 'LinkedIn connections';
  else if (mode) {
    const k = validateKeyword(a.linkedinSearch || a.business);
    if (k.error) return { ok: false, error: 'Say what to search for on LinkedIn.' };
    linkedinKeyword = k.keyword;
  }
  const catName = a.category || (keyword ? formatCategory(a.business) : mode === 'connections' ? 'LinkedIn Connections' : mode === 'link' ? 'LinkedIn Link' : formatCategory(linkedinKeyword));
  const cat = validateCategory(catName);
  if (cat.error) return { ok: false, error: cat.error };
  let category;
  try {
    category = store.ensureCategory(cat.category);
  } catch (err) {
    return { ok: false, error: `Could not save the category: ${err.message}` };
  }
  const liModes = mode ? { link: mode === 'link', connections: mode === 'connections', people: mode === 'people', jobs: mode === 'jobs', posts: mode === 'posts', companies: mode === 'companies' } : null;
  const from = Math.min(100, Math.max(1, Number(a.fromPage) || 1));
  const liPages = { from, to: Math.min(100, Math.max(from, Number(a.toPage) || from)) };
  const r = launchSearch({
    keyword: keyword || linkedinKeyword,
    category,
    websiteFilter: WEBSITE_FILTERS.has(a.website) ? a.website : 'without',
    findEmails: Boolean(a.findEmails) && sources.has('maps'),
    withMaps: sources.has('maps'),
    withFacebook: sources.has('facebook'),
    withLinkedIn: Boolean(mode),
    linkedinKeyword,
    linkedinLocation: mode === 'people' ? String(a.location || '').slice(0, 80) : '',
    linkedinLink,
    liModes,
    liPages,
  });
  if (!r.ok) return r;
  showWindow();
  return { ok: true, started: true, sources: [...sources], linkedin_mode: mode, keyword: keyword || null, linkedin: linkedinKeyword || null, category: category.name, ...(mode === 'link' ? { pages: `${liPages.from}-${liPages.to}` } : {}) };
}

// --- Inbox: replies, alerts to the admin, answers relayed to the client ---------------

let inbox = null;
const RELAYED_KEY = 'inbox.relayed'; // admin emails already relayed (Message-IDs)

function initInbox() {
  const { Inbox } = require('./inbox');
  inbox = new Inbox({ db: store.db });
  inbox.on('change', (e) => send('inbox:state', e));
  inbox.on('incoming', ({ thread, message }) => alertAdmin(thread, message).catch((err) => autoLog(`inbox: admin not told: ${err.message}`)));
  // Email replies, from the sending accounts' inboxes.
  // The conversation is with the address that replied; the campaign (or
  // test) email it answers is shown first.
  email.replies.onReply = (m) => {
    const ctx = m.match?.test ? { campaignId: m.match.campaignId, campaignName: m.match.campaignName ? `${m.match.campaignName} (test email)` : 'Test email', subject: m.match.subject, text: String(m.match.text || '').split('\n--\n')[0] } : email.campaigns.lastSentTo(m.recipient || m.from);
    inbox.incoming({ channel: 'email', address: m.from, name: ctx?.name || null, leadId: ctx?.leadId ?? null, campaignId: ctx?.campaignId ?? null, campaignName: ctx?.campaignName || null, account: m.accountId, subject: m.subject, text: m.unsubscribe ? `${m.text}\n\n(Unsubscribed: no more campaign emails go to this address.)` : m.text, extId: m.messageId, sent: ctx ? `${ctx.subject}\n\n${ctx.text}` : null, at: m.date || Date.now() });
  };
  // The admin answering an alert by email ("[#12]" in the subject): relayed to the client.
  email.replies.onOther = async (m) => {
    const admin = assistantSettings().adminEmail;
    const ref = /\[#(\d{1,7})\]/.exec(m.subject || '');
    if (!admin || m.from !== admin || !ref || !m.text?.trim()) return;
    const done = store.getState(RELAYED_KEY) || [];
    if (done.includes(m.messageId)) return;
    store.setState(RELAYED_KEY, [...done, m.messageId].slice(-500));
    const r = await inboxReply(Number(ref[1]), m.text.trim(), 'admin-email');
    autoLog(`inbox: admin email answer ${r.ok ? 'sent' : `not sent: ${r.error}`}`);
  };
  handle('inbox:threads', () => ({ ok: true, threads: inbox.threads(), unread: inbox.unreadCount() }));
  handle('inbox:thread', (id) => {
    const t = inbox.thread(Number(id));
    if (!t) return { ok: false, error: 'That conversation no longer exists.' };
    inbox.markRead(t.id);
    return { ok: true, thread: inbox.thread(t.id), messages: inbox.messages(t.id) };
  });
  handle('inbox:reply', (id, text) => inboxReply(Number(id), typeof text === 'string' ? text : '', 'app'));
  handle('inbox:delete', (id) => inbox.remove(Number(id)));
}

// A reply came: email replies to the admin's WhatsApp, WhatsApp replies to the admin's email.
async function alertAdmin(thread, message) {
  const who = `${thread.name || thread.address}${thread.name ? ` (${thread.address})` : ''}`;
  const head = `${thread.channel === 'email' ? 'Email' : 'WhatsApp'} reply #${thread.id} from ${who}${thread.campaignName ? ` · campaign “${thread.campaignName}”` : ''}`;
  notice('reply', `New ${thread.channel === 'email' ? 'email' : 'WhatsApp'} reply`, `${thread.name || thread.address}: ${message.text.slice(0, 120)}`);
  const st = assistantSettings();
  if (thread.channel === 'email') {
    const admin = (st.admins || [])[0];
    if (!admin || !assistant) return;
    await assistant.say(admin, `📩 ${head}:\n\n${message.text.slice(0, 2500)}\n\nTo answer: #${thread.id} your message`);
  } else {
    if (!st.adminEmail || !email) return;
    const acc = email.accounts.list().find((a) => a.status === 'ok' && a.hasPassword) || email.accounts.list().find((a) => a.hasPassword);
    if (!acc) return;
    await email.accounts.send(acc.id, {
      to: st.adminEmail,
      subject: `[#${thread.id}] ${head}`.replace(/ · /g, ' - ').replace(/[“”]/g, '"'),
      text: `${message.text}\n\n--\nTo answer the client on WhatsApp: reply to this email (keep [#${thread.id}] in the subject), or send "#${thread.id} your message" from your admin WhatsApp, or use Outreach > Inbox.`,
    });
  }
}

// An answer to a lead, sent on the channel they used. via: app | admin-whatsapp | admin-email | assistant.
async function inboxReply(id, text, via = 'app') {
  const t = inbox?.thread(id);
  if (!t) return { ok: false, error: `There is no conversation #${id}.` };
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: 'Write the message first.' };
  if (body.length > 4000) return { ok: false, error: 'The message is too long.' };
  try {
    if (t.channel === 'whatsapp') {
      if (!waAccounts) return { ok: false, error: 'WhatsApp is not available right now.' };
      const acc = t.account && waAccounts.ready(t.account) ? t.account : waAccounts.list().find((a) => a.state === 'open')?.id;
      if (!acc) return { ok: false, error: 'No WhatsApp account is connected.' };
      await waAccounts.send(acc, t.address, body);
      outreach?.onManualMessage(t.address); // a person is talking to them now
    } else {
      const accounts = email.accounts.list().filter((a) => a.hasPassword);
      const acc = accounts.find((a) => a.id === t.account) || accounts.find((a) => a.status === 'ok') || accounts[0];
      if (!acc) return { ok: false, error: 'No email account can send.' };
      const subject = `Re: ${String(t.subject || 'Your reply').replace(/^\s*(re|aw)\s*:\s*/i, '')}`;
      await email.accounts.send(acc.id, { to: t.address, subject, text: body });
    }
  } catch (err) {
    return { ok: false, error: `Not sent: ${err.message}` };
  }
  inbox.outgoing(t.id, body, { via });
  autoLog(`inbox: answer sent to #${t.id} (${t.channel}, ${via})`);
  return { ok: true, sent: true, to: t.name || t.address, channel: t.channel };
}

function initEmailAndAI() {
  secrets = new Vault({ store, key: 'secrets.v1', cipher: secretsCipher() });
  fileLibrary = new FileLibrary({ dir: path.join(app.getPath('userData'), 'files'), state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) } });
  email = createEmail({
    store,
    vault: secrets,
    files: fileLibrary,
    canSend: async () => activation.active,
    allowInsecure: !app.isPackaged && process.env.LEAD_FINDER_TEST_SMTP_INSECURE === '1',
    log: autoLog,
    // Tests only: every domain's mail server is a local one (its port), so
    // the real verification runs against known mailboxes.
    ...(!app.isPackaged && process.env.LEAD_FINDER_TEST_MX_PORT
      ? {
          makeVerifyEngine: (o) =>
            new EmailVerifier({
              ...o,
              port: Number(process.env.LEAD_FINDER_TEST_MX_PORT),
              timeout: 3_000,
              hostFor: (h) => (/^mx\.unreachable\./.test(h) ? '127.0.0.2' : '127.0.0.1'),
              dns: { resolveMx: async (d) => (/\.invalid$/.test(d) ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : [{ exchange: `mx.${d}`, priority: 10 }]), resolve4: async () => Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) },
            }),
        }
      : {}),
  });
  registerEmailIpc({
    handle,
    email,
    requirePlan,
    pickFiles,
    saveFile,
    pickTable,
    send,
    listCategories: () => store.listCategories().categories,
    // A lead's email conversation in the Inbox (for its timeline).
    inboxMessages: (address) => {
      const t = inbox && store.db.prepare("SELECT id FROM inbox_threads WHERE channel = 'email' AND address = ?").get(address);
      return t ? inbox.messages(t.id).filter((m) => m.via !== 'campaign') : [];
    },
  });
  // Images and documents for WhatsApp campaigns (and any other attachment).
  handle('files:pick', () => pickFiles({ title: 'Attach images or documents' }));
  initInbox();
  email.campaigns.on('completed', (e) => notice('campaign', 'Email campaign completed', `“${e.name}”: ${e.counts.sent} sent, ${e.counts.failed} failed.`));
  email.campaigns.on('failed', (e) => e.paused && notice('failed', 'Email campaign paused', e.error));

  ai = createAI({
    store,
    vault: secrets,
    log: autoLog,
    send,
    // Tests only (never packaged): a local stand-in for Groq's API.
    base: !app.isPackaged ? process.env.LEAD_FINDER_TEST_GROQ_URL : undefined,
    bases: !app.isPackaged ? { openrouter: process.env.LEAD_FINDER_TEST_OPENROUTER_URL, claude: process.env.LEAD_FINDER_TEST_CLAUDE_URL } : {},
    toolDeps: {
      version: app.getVersion(),
      claudeMode: () => ai?.mode,
      store,
      outreach: () => outreach,
      waAccounts: () => (waAccounts ? waAccounts.list().map((a) => ({ id: a.id, label: a.label, number: a.number, state: a.state })) : []),
      waStart: (id, opts) => outreachStart(id, opts),
      waResume: (id) => outreachResume(id),
      waEligible: (id, filters) => eligibleFor(id, filters),
      waAddLeads: (id, ids) => outreachAddLeads(id, ids),
      audioAdd: (file, name) => {
        if (!audioLibrary) return { ok: false, error: 'WhatsApp is not available on this computer right now.' };
        // The library checks the name's extension: a copy keeps the original name.
        const tmp = path.join(app.getPath('temp'), `lf-${Date.now()}-${path.basename(name)}`);
        try {
          require('node:fs').copyFileSync(file, tmp);
          return audioLibrary.add(tmp);
        } finally {
          require('node:fs').rmSync(tmp, { force: true });
        }
      },
      files: fileLibrary,
      email,
      inbox,
      inboxReply: (id, text) => inboxReply(id, text, 'assistant'),
      requirePlan,
      plan: planInfo,
      search: { status: searchInfo, pool: () => (autopilot ? autopilot.pool().map((t) => ({ keyword: t.keyword, countries: t.countries, category: t.category })) : []), stop: () => ({ ok: true, ...stopSearch() }), start: aiStartSearch, run: aiLeadSearch },
      settings: {
        get: () => {
          const s = automationSettings();
          return { start_with_computer: s.startWithOS, background_engine: s.background, auto_resume: s.autoResume, notifications: s.notifications, continuous_search: s.search.continuous, countries: s.search.countries, chrome_profile: s.chrome.profile };
        },
        set: (patch) => {
          const r = setAutomation(patch);
          return r.ok ? { ok: true, settings: r.settings && { continuous_search: r.settings.search?.continuous, countries: r.settings.search?.countries, notifications: r.settings.notifications, background_engine: r.settings.background } } : { ok: false, error: r.error };
        },
      },
      showLeads: (filter) => {
        showWindow();
        send('ai:showLeads', filter);
      },
    },
  });
  ai.registerIpc(handle, pickFiles);
  // Emails written by the AI (the campaign's "Write with AI" switch).
  email.campaigns.writer = (x) => ai.writeEmail(x);
  email.campaigns.writerReady = () => ai.available();
  // Campaigns written by Claude need a way to reach it (OpenRouter or Anthropic key).
  email.campaigns.claudeReady = () => ai.mode.ready();
  initClaude();
}

// --- Claude (Settings > AI Integrations > Claude; src/claude) ---------------------
// Claude Desktop uses Lead Finder's tools with the user's own Claude account.

let claude = null;
function initClaude() {
  const { createClaude } = require('../claude/service');
  const { buildClaudeTools } = require('../claude/tools');
  const leadTools = buildClaudeTools({ store, email, checkEmail: (x) => ai.checkEmail(x), insight: (id) => ai.mode.insight(id) });
  claude = createClaude({
    app,
    state: { get: (k) => store.getState(k), set: (k, v) => store.setState(k, v) },
    tools: () => [...leadTools, ...ai.tools],
    isLocked: () => !appLock?.unlocked,
    onLocked: () => showWindow(),
    confirm: confirmForClaude,
    log: autoLog,
    send,
    // Tests only (never packaged): a stand-in home folder for Claude's settings.
    detectOpts: !app.isPackaged && process.env.LEAD_FINDER_TEST_CLAUDE_HOME ? { home: process.env.LEAD_FINDER_TEST_CLAUDE_HOME, env: {} } : {},
  });
  claude.init();
  handle('claude:status', () => claude.status());
  handle('claude:setup', () => claude.setup());
  handle('claude:test', () => claude.test());
  handle('claude:disconnect', () => claude.disconnect());
  handle('claude:restart', () => claude.restart());
  handle('claude:download', () => shell.openExternal(claude.downloadUrl));
}

// Sending, deleting, starting or changing settings asked by Claude: only
// when the user clicks Allow in this window (Claude cannot answer it).
async function confirmForClaude({ summary, client, signal }) {
  // Tests only (never packaged): the answer is read from a file.
  if (!app.isPackaged && process.env.LEAD_FINDER_TEST_CLAUDE_CONFIRM) {
    const answer = require('node:fs').readFileSync(process.env.LEAD_FINDER_TEST_CLAUDE_CONFIRM, 'utf8').trim();
    autoLog(`claude: test confirmation (${answer}): ${summary}`);
    return answer === 'allow';
  }
  if (!win || win.isDestroyed()) return false;
  showWindow();
  const { clientLabel } = require('../claude/host');
  const ac = new AbortController();
  const stop = () => ac.abort();
  const timer = setTimeout(stop, 3 * 60_000);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Allow', 'Don’t allow'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Allow Claude?',
      message: `${clientLabel(client)} asks Lead Finder to do this:`,
      detail: `${summary}\n\nNothing happens unless you click Allow.`,
      signal: ac.signal,
    });
    return response === 0 && !ac.signal.aborted;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

module.exports = { validateKeyword };
