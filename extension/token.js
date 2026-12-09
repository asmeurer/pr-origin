/*
 * Where the token for the GitHub API is kept. It is in an IndexedDB database
 * of the extension's own origin, which the service worker and the options
 * page can read, and the content scripts that run in GitHub pages cannot.
 * chrome.storage.local, where everything else is kept, is readable by the
 * content scripts.
 *
 * The database is not encrypted, so the token should only be able to do
 * what labeling needs.
 *
 * Version 0.3.0 kept the token in chrome.storage.local. A token that is
 * still there is moved to the database the first time it is asked for.
 */
"use strict";

const TOKEN_DATABASE = "pr-origin";
const TOKEN_STORE = "secrets";
const TOKEN_NAME = "labelingToken";
// Where version 0.3.0 kept the token, in chrome.storage.local.
const LEGACY_TOKEN_KEY = "labelingToken";

// Run one request on the object store, and return its result once the
// transaction is complete.
function tokenRequest(mode, makeRequest) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(TOKEN_DATABASE, 1);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore(TOKEN_STORE);
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      const transaction = database.transaction(TOKEN_STORE, mode);
      const request = makeRequest(transaction.objectStore(TOKEN_STORE));
      transaction.oncomplete = () => {
        database.close();
        resolve(request.result);
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    };
  });
}

async function readToken() {
  return (await tokenRequest("readonly", store => store.get(TOKEN_NAME))) ?? null;
}

// Return the stored token, or null if there is none.
async function loadToken() {
  const legacy = (await chrome.storage.local.get(LEGACY_TOKEN_KEY))[LEGACY_TOKEN_KEY];
  if (legacy === undefined) {
    return readToken();
  }
  // A token that was saved since then is the newer one, and is kept.
  const token = (await readToken()) ?? legacy;
  await tokenRequest("readwrite", store => store.put(token, TOKEN_NAME));
  // Only once the database has it.
  await chrome.storage.local.remove(LEGACY_TOKEN_KEY);
  return token;
}

async function saveToken(token) {
  await tokenRequest("readwrite", store => store.put(token, TOKEN_NAME));
  await chrome.storage.local.remove(LEGACY_TOKEN_KEY);
}

async function removeToken() {
  await tokenRequest("readwrite", store => store.delete(TOKEN_NAME));
  await chrome.storage.local.remove(LEGACY_TOKEN_KEY);
}

if (typeof module !== "undefined") {
  module.exports = { LEGACY_TOKEN_KEY, loadToken, removeToken, saveToken };
}
