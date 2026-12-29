/*
 * Small IndexedDB wrapper: keeps the reading log and captured backgrounds on
 * this device, so a page reload or a phone that sleeps does not lose data.
 * Every call fails soft (resolves to null / does nothing) where storage is
 * unavailable.
 */
(function (root) {
  'use strict';

  const DB_NAME = 'seaweed-density-tracker';
  const VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          if (!db.objectStoreNames.contains('log')) db.createObjectStore('log', { autoIncrement: true });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
    return dbPromise;
  }

  function run(storeName, mode, fn) {
    return open().then((db) => new Promise((resolve) => {
      if (!db) return resolve(null);
      try {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = fn(store);
        tx.oncomplete = () => resolve(req && 'result' in req ? req.result : true);
        tx.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    }));
  }

  const SDTStore = {
    get: (key) => run('kv', 'readonly', (s) => s.get(key)),
    put: (key, value) => run('kv', 'readwrite', (s) => s.put(value, key)),
    del: (key) => run('kv', 'readwrite', (s) => s.delete(key)),
    appendLog: (rows) => run('log', 'readwrite', (s) => { rows.forEach((r) => s.add(r)); return null; }),
    readLog: () => run('log', 'readonly', (s) => s.getAll()),
    clearLog: () => run('log', 'readwrite', (s) => s.clear()),
    /** Drop log rows older than maxAgeSeconds. */
    trimLog: (maxAgeSeconds) => open().then((db) => new Promise((resolve) => {
      if (!db) return resolve(null);
      const cutoff = Date.now() / 1000 - maxAgeSeconds;
      const tx = db.transaction('log', 'readwrite');
      const req = tx.objectStore('log').openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (c && c.value.wall < cutoff) { c.delete(); c.continue(); }
      };
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(null);
    })),
  };

  root.SDTStore = SDTStore;
})(this);
