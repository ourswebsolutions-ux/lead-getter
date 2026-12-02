'use strict';

// Baileys authentication state stored on disk, every file encrypted.
// Modelled on Baileys' useMultiFileAuthState, with three changes: each file
// is encrypted with the injected cipher (Electron safeStorage, i.e. the OS
// keychain), writes are atomic (temp file + rename), and files are only
// readable by the current user.
//
// A saved login that cannot be read (the keychain is locked, a disk error)
// is never replaced by a new one: that would unlink an account the phone
// still shows as linked. A wiped session is closed first, so a late write
// cannot bring parts of it back.

const fs = require('node:fs/promises');
const path = require('node:path');

function makeLocks() {
  const chains = new Map();
  return (key, fn) => {
    const prev = chains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    chains.set(key, next.catch(() => {}));
    return next;
  };
}

// baileys: the imported module ({ initAuthCreds, BufferJSON, proto }).
// cipher: { encrypt(string) -> Buffer, decrypt(Buffer) -> string }.
// Antivirus and backup programs on Windows hold a file for a moment.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
async function retryBusy(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= 4 || !BUSY.has(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, 50 * 2 ** i));
    }
  }
}

let tmpSeq = 0;
async function useEncryptedAuthState(dir, cipher, baileys) {
  const { initAuthCreds, BufferJSON, proto } = baileys;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = makeLocks();
  const fileFor = (name) => path.join(dir, `${name.replace(/\//g, '__').replace(/:/g, '-')}.enc`);

  let closed = false; // the session was wiped: nothing more is written
  const pending = new Set();
  const track = (p) => {
    pending.add(p);
    const done = () => pending.delete(p);
    p.then(done, done);
    return p;
  };

  const write = (name, value) =>
    track(
      lock(name, async () => {
        if (closed) return;
        const file = fileFor(name);
        const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
        await fs.writeFile(tmp, cipher.encrypt(JSON.stringify(value, BufferJSON.replacer)), { mode: 0o600 });
        await retryBusy(() => fs.rename(tmp, file));
      }),
    );
  const read = (name) =>
    lock(name, async () => {
      try {
        return JSON.parse(cipher.decrypt(await fs.readFile(fileFor(name))), BufferJSON.reviver);
      } catch {
        return null; // missing or unreadable: treated as absent
      }
    });
  const remove = (name) => lock(name, () => fs.unlink(fileFor(name)).catch(() => {}));

  // The login itself: absent = a new one; there but unreadable = an error.
  let creds = null;
  try {
    const raw = await retryBusy(() => fs.readFile(fileFor('creds')));
    creds = JSON.parse(cipher.decrypt(raw), BufferJSON.reviver);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw Object.assign(new Error('The saved WhatsApp login could not be read.'), { code: 'session_unreadable' });
  }
  creds = creds || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
              out[id] = value;
            }),
          );
          return out;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              tasks.push(value ? write(`${category}-${id}`, value) : remove(`${category}-${id}`));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => write('creds', creds),
    isRegistered: () => Boolean(creds.registered || creds.me),
    // No more writes; resolves when those under way are done.
    close: async () => {
      closed = true;
      await Promise.allSettled([...pending]);
    },
  };
}

async function hasSession(dir) {
  try {
    await fs.access(path.join(dir, 'creds.enc'));
    return true;
  } catch {
    return false;
  }
}

async function wipeSession(dir) {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

module.exports = { useEncryptedAuthState, hasSession, wipeSession };
