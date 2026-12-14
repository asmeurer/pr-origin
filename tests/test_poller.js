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
const DAY = 24 * 60 * 60 * 1000;

// The start date that many days before today, as it is in the settings.
function daysAgo(days) {
  return new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
}

// Yesterday, so that a check reads the audit log as a single range.
const SINCE = daysAgo(1);

let storage;
// The token that token.js would return, or null.
let storedToken;
// Called with the items of each chrome.storage.local.set(), if set.
let onStore;
// The audit log searches that were made, as {org, query, after}.
let searches;
// The pages of audit log results, newest first, or an {error} to fail with.
// If auditFor is set, it is called with the query and returns them instead.
let auditPages;
let auditFor;
let readerOpen;
let readersCreated;
let badge;
let alarms;
// The API requests that labeler.js made.
let requests;
// Called with the path of each API request, if set.
let onRequest;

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
      const pages = auditFor ? auditFor(message.query) : auditPages;
      if (pages.error) {
        return { error: pages.error };
      }
      const index = message.after === null ? 0 : Number(message.after);
      return {
        page: {
          entries: pages[index],
          older: index + 1 < pages.length ? String(index + 1) : null,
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
        onStore?.(items);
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

globalThis.loadToken = async () => storedToken;

// Every pull request is open, was just opened, and has no label.
globalThis.fetch = async (url, options) => {
  const path = url.replace("https://api.github.com", "");
  requests.push({ method: options.method, path });
  onRequest?.(path);
  let body = {};
  if (/\/pulls\/\d+$/.test(path)) {
    body = { state: "open", created_at: new Date().toISOString(), labels: [] };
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
    mode: "dry-run", prefix: "agent:", repos: ["sympy/sympy"], since: SINCE,
    ...settings,
  };
  storedToken = "secret-token";
}

function outcomes() {
  return (storage[labeler.LOG_KEY] ?? []).map(logged => `${logged.number} ${logged.outcome}`);
}

function status(repo = "sympy/sympy") {
  return storage[poller.POLL_KEY][repo];
}

beforeEach(() => {
  storage = {};
  storedToken = null;
  onStore = null;
  onRequest = null;
  poller.setPollMaxPages(200);
  searches = [];
  auditPages = [[]];
  auditFor = null;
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
  auditPages = [[entry(12, AGENT), entry(11, BROWSER), { ...entry(10, AGENT), actor_is_bot: "true" }]];
  const before = Date.now();
  await poller.poll();
  assert.deepEqual(searches, [{
    org: "sympy",
    query: `action:pull_request.create repo:sympy/sympy created:>=${SINCE}T00:00:00Z`,
    after: null,
  }]);
  assert.deepEqual(outcomes(), ["12 would-label"]);
  assert.equal(status().seen, 3);
  assert.equal(status().reported, 1);
  assert.equal(status().error, null);
  assert.ok(status().through >= before && status().through <= Date.now());
  assert.equal(badge, "");
});

test("reports an agent that is known by its OAuth app", async () => {
  configure({});
  const viaApp = id => ({
    ...entry(id === "3472212" ? 12 : 11, "Go-http-client/2.0"), oauth_application_id: id,
  });
  // The same user agent with a token for another app is not known to be
  // that agent.
  auditPages = [[viaApp("3472212"), viaApp("999")]];
  await poller.poll();
  assert.deepEqual(outcomes(), ["11 would-label", "12 would-label"]);
  const log = Object.fromEntries(storage[labeler.LOG_KEY].map(row => [row.number, row]));
  assert.equal(log[12].agent, "instinct");
  assert.equal(log[12].label, "agent:instinct");
  assert.equal(log[11].label, "agent:unknown-api");
});

test("reports the GitHub CLI and the API when they do not name an agent", async () => {
  configure({});
  auditPages = [[
    entry(13, "GitHub CLI 2.45.0"), entry(12, "curl/8.7.1"), entry(11, BROWSER),
    entry(10, "GitHub CLI 2.95.0 Agent/codex"),
  ]];
  await poller.poll();
  assert.deepEqual(outcomes(), ["10 would-label", "12 would-label", "13 would-label"]);
  const labels = Object.fromEntries(storage[labeler.LOG_KEY].map(row => [row.number, row.label]));
  assert.deepEqual(labels, {
    10: "agent:codex", 12: "agent:unknown-api", 13: "agent:unknown-cli",
  });
  assert.equal(status().reported, 3);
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

test("starts over from the start date when the classification changed", async () => {
  configure({});
  await poller.poll();
  // A place in the audit log that an earlier version of the classification
  // kept, with the same settings.
  const settings = storage[labeler.SETTINGS_KEY];
  storage[poller.POLL_KEY]["sympy/sympy"].fingerprint =
    JSON.stringify([settings.mode, settings.prefix, settings.since, 2]);
  storage[poller.POLL_KEY]["sympy/sympy"].through = Date.now();
  searches = [];
  await poller.poll();
  assert.ok(searches[0].query.endsWith(`created:>=${SINCE}T00:00:00Z`));
});

test("labels what an earlier version skipped as closed", async () => {
  configure({ mode: "on" });
  const settings = storage[labeler.SETTINGS_KEY];
  // What version 0.4.9 kept: its place in the audit log, and its decision
  // not to label a pull request that was closed.
  const before = JSON.stringify([settings.mode, settings.prefix, settings.since, 3]);
  storage[poller.POLL_KEY] = { "sympy/sympy": {
    checked: Date.now() - 60 * 1000, through: Date.now() - 60 * 1000, fingerprint: before,
    seen: 1, reported: 1, stopped: null, error: null,
  } };
  storage[labeler.decisionKey("sympy/sympy", 12)] = {
    outcome: "closed", time: Date.now() - 60 * 1000, label: "agent:claude-code",
    fingerprint: before,
  };
  auditPages = [[entry(12, AGENT)]];
  await poller.poll();
  assert.ok(searches[0].query.endsWith(`created:>=${SINCE}T00:00:00Z`));
  assert.deepEqual(outcomes(), ["12 labeled"]);
});

test("starts over from the start date when the settings change", async () => {
  configure({});
  auditPages = [[entry(12, AGENT)]];
  await poller.poll();
  configure({ mode: "on" });
  searches = [];
  await poller.poll();
  assert.ok(searches[0].query.endsWith(`created:>=${SINCE}T00:00:00Z`));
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
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP - 1 },
    () => Date.now() - 60 * 1000);
  auditPages = [[entry(14, AGENT), entry(13, AGENT), entry(12, AGENT)]];
  await poller.poll();
  // It stops at the first pull request that the cap held back.
  assert.deepEqual(outcomes(), ["12 labeled", "13 daily-cap"]);
  assert.equal(status().through, null);
  assert.equal(status().stopped, "daily-cap");
  assert.equal(status().error, null);
  // What it read is still stored for the content script.
  assert.equal(Object.keys(storage).filter(key => key.startsWith("pr:")).length, 3);
  // Once the cap allows it, the rest are labeled.
  storage[labeler.TIMES_KEY] = [];
  searches = [];
  await poller.poll();
  assert.ok(searches[0].query.endsWith(`created:>=${SINCE}T00:00:00Z`));
  assert.deepEqual(outcomes(),
    ["12 labeled", "13 daily-cap", "13 labeled", "14 labeled"]);
  assert.notEqual(status().through, null);
});

test("goes on after the daily cap is raised in the options", async () => {
  configure({ mode: "on", cap: 1 });
  auditPages = [[entry(14, AGENT), entry(13, AGENT), entry(12, AGENT)]];
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 labeled", "13 daily-cap"]);
  // While the cap is reached, the audit log is not read.
  searches = [];
  await poller.poll();
  assert.deepEqual(searches, []);
  configure({ mode: "on", cap: 100 });
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 labeled", "13 daily-cap", "13 labeled", "14 labeled"]);
  assert.equal(status().stopped, null);
});

test("does not read the audit log while the daily cap is reached", async () => {
  configure({ mode: "on" });
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP },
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
  storedToken = null;
  auditPages = [[entry(12, AGENT)]];
  await assert.rejects(poller.poll(), /no token is stored/);
  assert.equal(status().through, undefined);
  assert.equal(badge, "!");
  storedToken = "secret-token";
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 error", "12 labeled"]);
});

test("a failure in one repository does not stop the others", async () => {
  configure({ repos: ["sympy/sympy", "sympy/live"], mode: "on" });
  storedToken = null;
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
  assert.deepEqual(response, { outcome: "checked" });
  assert.equal(searches.length, 1);
});

test("the Check now message says when the daily cap kept it from checking", async () => {
  configure({ mode: "on" });
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP },
    () => Date.now() - 60 * 1000);
  const response = await new Promise(resolve => {
    poller.handlePollMessage({ type: "pr-origin-poll" }, { id: "extension-id" }, resolve);
  });
  assert.deepEqual(response, { outcome: "capped" });
});

test("reads a long time in ranges, and keeps its place after each one", async () => {
  configure({ since: daysAgo(20) });
  const start = Date.parse(daysAgo(20));
  const iso = time => new Date(time).toISOString().replace(/\.\d+Z$/, "Z");
  let saved = [];
  onStore = items => {
    if (poller.POLL_KEY in items) {
      saved.push(items[poller.POLL_KEY]["sympy/sympy"].through);
    }
  };
  await poller.poll();
  assert.deepEqual(searches.map(search => search.query.split("created:")[1]), [
    `${iso(start)}..${iso(start + poller.POLL_RANGE)}`,
    `${iso(start + poller.POLL_RANGE)}..${iso(start + 2 * poller.POLL_RANGE)}`,
    `>=${iso(start + 2 * poller.POLL_RANGE)}`,
  ]);
  assert.deepEqual(saved.slice(0, 2), [start + poller.POLL_RANGE, start + 2 * poller.POLL_RANGE]);
  assert.ok(status().through > start + 2 * poller.POLL_RANGE);
});

test("a failure in a later range keeps the ranges before it", async () => {
  // 18 days is two whole ranges and a last one that is short enough for
  // the next check to read what is left in one range.
  configure({ since: daysAgo(18) });
  const start = Date.parse(daysAgo(18));
  auditFor = query => query.includes("created:>=")
    ? { error: { kind: "http", message: "GitHub returned HTTP 500." } }
    : [[]];
  await assert.rejects(poller.poll(), /HTTP 500/);
  assert.equal(status().through, start + 2 * poller.POLL_RANGE);
  assert.equal(status().error.kind, "http");
  // The next check starts where the last one got to, not at the start date.
  auditFor = null;
  searches = [];
  await poller.poll();
  assert.equal(searches.length, 1);
  assert.equal(status().error, null);
});

// The start and end of the time that an audit log search is for.
function searchRange(query) {
  const [from, to] = query.split("created:")[1].replace(">=", "").split("..");
  return [Date.parse(from), to === undefined ? Date.now() : Date.parse(to)];
}

test("reads a range that has too many pages in smaller ranges", async () => {
  configure({ since: daysAgo(6) });
  const start = Date.parse(daysAgo(6));
  poller.setPollMaxPages(2);
  // Any search for more than two days has too many pages. The pull requests
  // are in the first and the fourth day.
  auditFor = query => {
    const [from, to] = searchRange(query);
    if (to - from > 2 * DAY) {
      return [[], [], []];
    }
    return [[
      ...(from <= start + 3.5 * DAY && start + 3.5 * DAY < to ? [entry(13, AGENT)] : []),
      ...(from <= start + 0.5 * DAY && start + 0.5 * DAY < to ? [entry(12, AGENT)] : []),
    ]];
  };
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 would-label", "13 would-label"]);
  assert.equal(status().error, null);
  assert.ok(status().through > start + 6 * DAY);
});

test("fails when even the smallest range has too many pages, and keeps its place", async () => {
  configure({ since: daysAgo(10) });
  const start = Date.parse(daysAgo(10));
  poller.setPollMaxPages(2);
  // Everything after the first week has too many pages.
  auditFor = query => searchRange(query)[1] > start + poller.POLL_RANGE ? [[], [], []] : [[]];
  await assert.rejects(poller.poll(), /more than 2 pages/);
  assert.equal(status().through, start + poller.POLL_RANGE);
});

test("does not move on when labeling is turned off during a check", async () => {
  configure({ mode: "on" });
  auditPages = [[entry(13, AGENT), entry(12, AGENT)]];
  onRequest = path => {
    if (path.includes("/labels/")) {
      configure({ mode: "off" });
    }
  };
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 settings-changed"]);
  assert.equal(status().through, null);
  assert.equal(status().stopped, "settings-changed");
  // When it is turned on again with the same settings, they are labeled.
  onRequest = null;
  configure({ mode: "on" });
  await poller.poll();
  assert.deepEqual(outcomes(), ["12 settings-changed", "12 labeled", "13 labeled"]);
  assert.notEqual(status().through, null);
});

for (const mode of ["off", "dry-run"]) {
  test(`does not move on when labeling is set to ${mode} while the audit log is read`, async () => {
    configure({ mode: "on" });
    // The settings change before the first pull request is handled.
    auditFor = () => {
      configure({ mode });
      return [[entry(13, AGENT), entry(12, AGENT)]];
    };
    await poller.poll();
    assert.deepEqual(outcomes(), []);
    assert.equal(status().through, null);
    assert.equal(status().stopped, "settings-changed");
    // When it is turned on again with the same settings, they are labeled.
    auditFor = null;
    auditPages = [[entry(13, AGENT), entry(12, AGENT)]];
    configure({ mode: "on" });
    await poller.poll();
    assert.deepEqual(outcomes(), ["12 labeled", "13 labeled"]);
  });
}

test("a repository that uses the last of the daily cap does not go first again", async () => {
  configure({ mode: "on", repos: ["sympy/sympy", "sympy/live"] });
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP - 1 },
    () => Date.now() - 60 * 1000);
  auditFor = query => query.includes("repo:sympy/sympy ")
    ? [[entry(12, AGENT)]]
    : [[entry(5, AGENT, "sympy/live")]];
  await poller.poll();
  // The first repository was not held back by the cap, but used it up.
  assert.equal(status("sympy/sympy").stopped, null);
  assert.deepEqual(searches.map(search => search.query.split(" ")[1]), ["repo:sympy/sympy"]);
  assert.equal(status("sympy/live"), undefined);
  storage[labeler.TIMES_KEY] = storage[labeler.TIMES_KEY].slice(1);
  searches = [];
  await poller.poll();
  assert.equal(searches[0].query.split(" ")[1], "repo:sympy/live");
  assert.deepEqual(outcomes(), ["12 labeled", "5 labeled"]);
});

test("labels before it stores what it read, which labeling does not depend on", async () => {
  configure({});
  auditPages = [[entry(12, AGENT)]];
  onStore = items => {
    if (Object.keys(items).some(key => key.startsWith("pr:"))) {
      throw new Error("The storage is full.");
    }
  };
  await assert.rejects(poller.poll(), /storage is full/);
  assert.deepEqual(outcomes(), ["12 would-label"]);
});

test("a repository that reaches the daily cap does not keep the others waiting", async () => {
  configure({ mode: "on", repos: ["sympy/sympy", "sympy/live"] });
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP - 1 },
    () => Date.now() - 60 * 1000);
  auditFor = query => query.includes("repo:sympy/sympy ")
    ? [[entry(13, AGENT), entry(12, AGENT)]]
    : [[entry(5, AGENT, "sympy/live")]];
  await poller.poll();
  // The first repository used up the cap, so the second was not read.
  assert.deepEqual(searches.map(search => search.query.split(" ")[1]), ["repo:sympy/sympy"]);
  assert.equal(status("sympy/sympy").stopped, "daily-cap");
  // When the cap allows a label again, the repository that waited is first.
  storage[labeler.TIMES_KEY] = storage[labeler.TIMES_KEY].slice(1);
  searches = [];
  await poller.poll();
  assert.equal(searches[0].query.split(" ")[1], "repo:sympy/live");
  // That used up the cap again, so the first repository was not read.
  assert.equal(searches.length, 1);
  assert.deepEqual(outcomes(), ["12 labeled", "13 daily-cap", "5 labeled"]);
});
