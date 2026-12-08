/*
 * Tests for extension/poller.js. Run them with
 *
 *     node --test tests/test_poller.js
 *
 * The audit log reader, the GitHub API, and the chrome APIs are replaced
 * with fakes, so the tests do not contact GitHub.
 */
"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");

const AGENT = "GitHub CLI 2.95.0 Agent/claude-code";
const BROWSER = "Mozilla/5.0";

let storage;
// The audit log searches that were made, as {org, query, after}.
let searches;
// The pages of audit log results, newest first, or an {error} to fail with.
let auditPages;
let readerOpen;
let readersCreated;
let badge;
let alarms;
// The API requests that labeler.js made.
let requests;

function entry(number, userAgent, repo = "sympy/sympy") {
  return {
    action: "pull_request.create",
    pull_request_url: `https://github.com/${repo}/pull/${number}`,
    user_agent: userAgent,
    programmatic_access_type: userAgent === BROWSER ? null : "OAuth access token",
    oauth_application_id: null,
    actor_is_bot: "false",
  };
}

globalThis.chrome = {
  runtime: {
    id: "extension-id",
    async sendMessage(message) {
      assert.equal(message.type, "pr-origin-audit-page");
      assert.ok(readerOpen, "the audit log is read while the reader is closed");
      searches.push({ org: message.org, query: message.query, after: message.after });
      if (auditPages.error) {
        return { error: auditPages.error };
      }
      const index = message.after === null ? 0 : Number(message.after);
      return {
        page: {
          entries: auditPages[index],
          older: index + 1 < auditPages.length ? String(index + 1) : null,
        },
      };
    },
  },
  storage: {
    local: {
      async get(key) {
        return key in storage ? { [key]: structuredClone(storage[key]) } : {};
      },
      async set(items) {
        Object.assign(storage, structuredClone(items));
      },
    },
  },
  offscreen: {
    hasDocument: async () => readerOpen,
    async createDocument() {
      readerOpen = true;
      readersCreated++;
    },
    async closeDocument() {
      readerOpen = false;
    },
  },
  action: {
    async setBadgeBackgroundColor() {},
    async setBadgeText({ text }) {
      badge = text;
    },
    async setTitle() {},
  },
  alarms: {
    get: async name => alarms[name],
    async create(name, options) {
      alarms[name] = options;
    },
  },
};

// Every pull request is open, was opened on December 5, and has no label.
globalThis.fetch = async (url, options) => {
  const path = url.replace("https://api.github.com", "");
  requests.push({ method: options.method, path });
  let body = {};
  if (/\/pulls\/\d+$/.test(path)) {
    body = { state: "open", created_at: "2026-12-05T10:00:00Z", labels: [] };
  } else if (path.includes("/events?")) {
    body = [];
  }
  return { ok: true, status: 200, json: async () => body };
};

const labeler = require("../extension/labeler.js");
const poller = require("../extension/poller.js");
poller.setPollPageDelay(0);

function configure(settings) {
  storage[labeler.SETTINGS_KEY] = {
    mode: "dry-run", label: "opened-by-agent", repos: ["sympy/sympy"], since: "2026-12-01",
    ...settings,
  };
  storage[labeler.TOKEN_KEY] = "secret-token";
}

function outcomes() {
  return (storage[labeler.LOG_KEY] ?? []).map(logged => `${logged.number} ${logged.outcome}`);
}

function status(repo = "sympy/sympy") {
  return storage[poller.POLL_KEY][repo];
}

beforeEach(() => {
  storage = {};
  searches = [];
  auditPages = [[]];
  readerOpen = false;
  readersCreated = 0;
  badge = null;
  alarms = {};
  requests = [];
});

test("does nothing when labeling is off", async () => {
  configure({ mode: "off" });
  await poller.poll();
  assert.deepEqual(searches, []);
  assert.equal(readersCreated, 0);
  assert.equal(poller.POLL_KEY in storage, false);
  assert.equal(badge, "");
});

test("does nothing with the default settings", async () => {
  await poller.poll();
  assert.deepEqual(searches, []);
  assert.deepEqual(requests, []);
});

test("reads the audit log from the start date and reports the agents", async () => {
  configure({});
  auditPages = [[entry(12, AGENT), entry(11, BROWSER), entry(10, "GitHub CLI 2.95.0")]];
  const before = Date.now();
  await poller.poll();
  assert.deepEqual(searches, [{
    org: "sympy",
    query: "action:pull_request.create repo:sympy/sympy created:>=2026-12-01T00:00:00Z",
    after: null,
  }]);
  assert.deepEqual(outcomes(), ["12 would-label"]);
  assert.equal(status().seen, 3);
  assert.equal(status().reported, 1);
  assert.equal(status().error, null);
  assert.ok(status().through >= before && status().through <= Date.now());
  assert.equal(badge, "");
});

test("closes the audit log reader when it is done", async () => {
  configure({});
  await poller.poll();
  assert.equal(readersCreated, 1);
  assert.equal(readerOpen, false);
});

test("reads every page of results, however many pull requests there are", async () => {
  configure({});
  auditPages = [
    [entry(40, AGENT), entry(39, BROWSER)],
    [entry(38, AGENT), entry(37, BROWSER)],
    [entry(36, AGENT)],
  ];
  await poller.poll();
  assert.deepEqual(searches.map(search => search.after), [null, "1", "2"]);
  assert.equal(status().seen, 5);
  // The oldest pull request is handled first.
  assert.deepEqual(outcomes(), ["36 would-label", "38 would-label", "40 would-label"]);
});

test("the next check continues from the last one", async () => {
  configure({});
  await poller.poll();
  const through = status().through;
  searches = [];
  await poller.poll();
  const from = new Date(through - poller.POLL_OVERLAP).toISOString().replace(/\.\d+Z$/, "Z");
  assert.equal(searches[0].query, `action:pull_request.create repo:sympy/sympy created:>=${from}`);
});

test("a pull request that is read twice is handled once", async () => {
  configure({});
  auditPages = [[entry(12, AGENT)]];
  await poller.poll();
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 would-label"]);
});

test("starts over from the start date when the settings change", async () => {
  configure({});
  auditPages = [[entry(12, AGENT)]];
  await poller.poll();
  configure({ mode: "on" });
  searches = [];
  await poller.poll();
  assert.match(searches[0].query, /created:>=2026-12-01T00:00:00Z$/);
  assert.deepEqual(outcomes(), ["12 would-label", "12 labeled"]);
});

test("ignores entries for other repositories and other events", async () => {
  configure({});
  auditPages = [[
    entry(5, AGENT, "sympy/live"),
    { ...entry(6, AGENT), action: "pull_request.merge" },
    { ...entry(7, AGENT), pull_request_url: null },
  ]];
  await poller.poll();
  assert.deepEqual(outcomes(), []);
  assert.equal(status().reported, 0);
});

test("checks each repository in its own organization", async () => {
  configure({ repos: ["sympy/sympy", "other-org/project"] });
  await poller.poll();
  assert.deepEqual(searches.map(search => search.org), ["sympy", "other-org"]);
  assert.equal(readersCreated, 1);
  assert.equal(status("other-org/project").error, null);
});

test("stores what it read for the content script", async () => {
  configure({});
  auditPages = [[entry(11, BROWSER)]];
  await poller.poll();
  assert.deepEqual(storage["pr:https://github.com/sympy/sympy/pull/11"], {
    entry: {
      actor_is_bot: "false", oauth_application_id: null,
      programmatic_access_type: null, user_agent: BROWSER,
    },
  });
});

test("does not move on while the daily cap holds pull requests back", async () => {
  configure({ mode: "on" });
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.MAX_LABELS_PER_DAY - 1 },
    () => Date.now() - 60 * 1000);
  auditPages = [[entry(14, AGENT), entry(13, AGENT), entry(12, AGENT)]];
  await poller.poll();
  // It stops at the first pull request that the cap held back.
  assert.deepEqual(outcomes(), ["12 labeled", "13 daily-cap"]);
  assert.equal(status().through, null);
  assert.equal(status().error, null);
  // Once the cap allows it, the rest are labeled.
  storage[labeler.TIMES_KEY] = [];
  searches = [];
  await poller.poll();
  assert.match(searches[0].query, /created:>=2026-12-01T00:00:00Z$/);
  assert.deepEqual(outcomes(),
    ["12 labeled", "13 daily-cap", "13 labeled", "14 labeled"]);
  assert.notEqual(status().through, null);
});

test("does not read the audit log while the daily cap is reached", async () => {
  configure({ mode: "on" });
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.MAX_LABELS_PER_DAY },
    () => Date.now() - 60 * 1000);
  await poller.poll();
  assert.deepEqual(searches, []);
  // The cap does not apply to a dry run, which adds no labels.
  configure({ mode: "dry-run" });
  await poller.poll();
  assert.equal(searches.length, 1);
});

test("reports when GitHub asks to confirm access, and keeps its place", async () => {
  configure({});
  await poller.poll();
  const through = status().through;
  auditPages = { error: { kind: "reauth", message: "GitHub redirected the request." } };
  await assert.rejects(poller.poll(), /GitHub redirected the request/);
  assert.equal(badge, "!");
  assert.deepEqual(status().error, { kind: "reauth", message: "GitHub redirected the request." });
  assert.equal(status().through, through);
  assert.equal(readerOpen, false);
  // The next check that works clears the problem.
  auditPages = [[]];
  await poller.poll();
  assert.equal(badge, "");
  assert.equal(status().error, null);
});

test("a failure to label keeps the place in the audit log", async () => {
  configure({ mode: "on" });
  delete storage[labeler.TOKEN_KEY];
  auditPages = [[entry(12, AGENT)]];
  await assert.rejects(poller.poll(), /no token is stored/);
  assert.equal(status().through, undefined);
  assert.equal(badge, "!");
  storage[labeler.TOKEN_KEY] = "secret-token";
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 error", "12 labeled"]);
});

test("a failure in one repository does not stop the others", async () => {
  configure({ repos: ["sympy/sympy", "sympy/live"], mode: "on" });
  delete storage[labeler.TOKEN_KEY];
  auditPages = [[entry(12, AGENT)]];
  await assert.rejects(poller.poll(), /no token is stored/);
  assert.equal(status("sympy/sympy").error.kind, "other");
  assert.equal(status("sympy/live").error, null);
});

test("checks that are asked for at the same time are one check", async () => {
  configure({});
  await Promise.all([poller.poll(), poller.poll()]);
  assert.equal(searches.length, 1);
});

test("schedules the check once", async () => {
  await poller.schedulePolling();
  const scheduled = alarms[poller.POLL_ALARM];
  assert.ok(scheduled.periodInMinutes > 0);
  alarms[poller.POLL_ALARM] = "unchanged";
  await poller.schedulePolling();
  assert.equal(alarms[poller.POLL_ALARM], "unchanged");
});

test("only its own alarm starts a check", async () => {
  configure({});
  poller.handleAlarm({ name: "something-else" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(searches, []);
  poller.handleAlarm({ name: poller.POLL_ALARM });
  await poller.poll();
  assert.equal(searches.length, 1);
});

test("the Check now message answers when the check is done", async () => {
  configure({});
  const sender = { id: "extension-id" };
  assert.equal(poller.handlePollMessage({ type: "pr-origin-label" }, sender, () => {}), false);
  assert.equal(poller.handlePollMessage({ type: "pr-origin-poll" }, { id: "other" }, () => {}), false);
  const response = await new Promise(resolve => {
    assert.equal(poller.handlePollMessage({ type: "pr-origin-poll" }, sender, resolve), true);
  });
  assert.deepEqual(response, {});
  assert.equal(searches.length, 1);
});
