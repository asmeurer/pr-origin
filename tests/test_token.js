/*
 * Tests for extension/token.js, which keeps the token for the GitHub API.
 *
 * Run them with
 *
 *     node --test tests/test_token.js
 *
 * IndexedDB and chrome.storage are replaced with fakes.
 */
"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");

// The object stores of the fake database, by name, or null before it is
// created.
let database;
let storage;

// Just enough of IndexedDB for token.js.
globalThis.indexedDB = {
  open() {
    const opening = {};
    setImmediate(() => {
      opening.result = {
        createObjectStore(name) {
          database[name] = new Map();
        },
        close() {},
        transaction(name) {
          const store = database[name];
          const transaction = {
            objectStore: () => ({
              get: key => ({ result: store.get(key) }),
              put: (value, key) => ({ result: store.set(key, value) && key }),
              delete: key => ({ result: void store.delete(key) }),
            }),
          };
          setImmediate(() => transaction.oncomplete());
          return transaction;
        },
      };
      if (database === null) {
        database = {};
        opening.onupgradeneeded();
      }
      opening.onsuccess();
    });
    return opening;
  },
};

globalThis.chrome = {
  storage: {
    local: {
      async get(key) {
        return key in storage ? { [key]: storage[key] } : {};
      },
      async remove(key) {
        delete storage[key];
      },
    },
  },
};

const tokens = require("../extension/token.js");

beforeEach(() => {
  database = null;
  storage = {};
});

test("there is no token at first", async () => {
  assert.equal(await tokens.loadToken(), null);
});

test("saves, replaces, and removes the token", async () => {
  await tokens.saveToken("first");
  assert.equal(await tokens.loadToken(), "first");
  await tokens.saveToken("second");
  assert.equal(await tokens.loadToken(), "second");
  await tokens.removeToken();
  assert.equal(await tokens.loadToken(), null);
});

test("does not put the token where content scripts can read it", async () => {
  await tokens.saveToken("first");
  assert.deepEqual(storage, {});
});

test("moves a token that version 0.3.0 stored", async () => {
  storage[tokens.LEGACY_TOKEN_KEY] = "old";
  assert.equal(await tokens.loadToken(), "old");
  assert.deepEqual(storage, {});
  assert.equal(await tokens.loadToken(), "old");
});

test("a token that was saved later is kept over the one from version 0.3.0", async () => {
  await tokens.saveToken("new");
  storage[tokens.LEGACY_TOKEN_KEY] = "old";
  assert.equal(await tokens.loadToken(), "new");
  assert.deepEqual(storage, {});
});

test("saving a token removes the one from version 0.3.0", async () => {
  storage[tokens.LEGACY_TOKEN_KEY] = "old";
  await tokens.saveToken("new");
  assert.deepEqual(storage, {});
  assert.equal(await tokens.loadToken(), "new");
});

test("removing the token removes the one from version 0.3.0 too", async () => {
  storage[tokens.LEGACY_TOKEN_KEY] = "old";
  await tokens.removeToken();
  assert.deepEqual(storage, {});
  assert.equal(await tokens.loadToken(), null);
});
