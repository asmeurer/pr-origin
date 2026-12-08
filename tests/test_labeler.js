/*
 * Tests for extension/labeler.js. Run them with
 *
 *     node --test tests/test_labeler.js
 *
 * chrome.storage and fetch are replaced with fakes, so the tests do not
 * contact GitHub.
 */
"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");

let storage;
let requests;
// What the fake GitHub API says about the pull request.
let github;

globalThis.chrome = {
  runtime: { id: "extension-id" },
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
};

function respond(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

globalThis.fetch = async (url, options) => {
  const path = url.replace("https://api.github.com", "");
  requests.push({ method: options.method, path, options });
  if (options.method === "GET" && path === "/repos/sympy/sympy/issues/7") {
    return github.issue === null ? respond(404, {}) : respond(200, github.issue);
  }
  if (options.method === "GET" && path.startsWith("/repos/sympy/sympy/issues/7/events?")) {
    const page = Number(new URL(url).searchParams.get("page"));
    return respond(200, github.eventPages[page - 1] ?? []);
  }
  if (options.method === "GET" && path === "/repos/sympy/sympy/labels/opened-by-agent") {
    return github.labelExists ? respond(200, {}) : respond(404, {});
  }
  if (options.method === "POST" && path === "/repos/sympy/sympy/issues/7/labels") {
    return respond(github.postStatus, []);
  }
  throw new Error(`Unexpected request ${options.method} ${path}`);
};

const labeler = require("../extension/labeler.js");

const CANDIDATE = { repo: "sympy/sympy", number: 7, agent: "claude-code" };

function configure(settings, token = "secret-token") {
  storage[labeler.SETTINGS_KEY] = {
    mode: "on", label: "opened-by-agent", repos: ["sympy/sympy"], since: "2026-12-01",
    ...settings,
  };
  if (token !== null) {
    storage[labeler.TOKEN_KEY] = token;
  }
}

function posts() {
  return requests.filter(request => request.method === "POST");
}

function logged() {
  return (storage[labeler.LOG_KEY] ?? []).map(entry => entry.outcome);
}

beforeEach(() => {
  storage = {};
  requests = [];
  github = {
    issue: {
      pull_request: {}, state: "open", created_at: "2026-12-05T10:00:00Z", labels: [],
    },
    eventPages: [[]],
    labelExists: true,
    postStatus: 200,
  };
});

test("does nothing with the default settings", async () => {
  storage[labeler.TOKEN_KEY] = "secret-token";
  assert.equal(await labeler.consider(CANDIDATE), "ignored");
  assert.deepEqual(requests, []);
  assert.deepEqual(Object.keys(storage), [labeler.TOKEN_KEY]);
});

test("does nothing when the mode is off", async () => {
  configure({ mode: "off" });
  assert.equal(await labeler.consider(CANDIDATE), "ignored");
  assert.deepEqual(requests, []);
});

test("ignores repositories that are not listed", async () => {
  configure({ repos: ["sympy/live"] });
  assert.equal(await labeler.consider(CANDIDATE), "ignored");
  assert.deepEqual(requests, []);
});

test("adds the label when the mode is on", async () => {
  configure({});
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].path, "/repos/sympy/sympy/issues/7/labels");
  assert.deepEqual(JSON.parse(posts()[0].options.body), { labels: ["opened-by-agent"] });
  assert.equal(posts()[0].options.headers.Authorization, "Bearer secret-token");
  assert.deepEqual(logged(), ["labeled"]);
});

test("never sends cookies to the API", async () => {
  configure({});
  await labeler.consider(CANDIDATE);
  assert.ok(requests.every(request => request.options.credentials === "omit"));
});

test("adds the label only once", async () => {
  configure({});
  await labeler.consider(CANDIDATE);
  requests = [];
  // Even after the settings change, and a maintainer removes the label.
  configure({ since: "2026-11-01" });
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.deepEqual(requests, []);
});

test("dry run makes the checks but changes nothing", async () => {
  configure({ mode: "dry-run" });
  assert.equal(await labeler.consider(CANDIDATE), "would-label");
  assert.equal(posts().length, 0);
  assert.ok(requests.length > 0);
  assert.deepEqual(logged(), ["would-label"]);
});

test("dry run works without a token", async () => {
  configure({ mode: "dry-run" }, null);
  assert.equal(await labeler.consider(CANDIDATE), "would-label");
  assert.ok(requests.every(request => !("Authorization" in request.options.headers)));
});

test("a dry run decision does not stop the label from being added later", async () => {
  configure({ mode: "dry-run" });
  await labeler.consider(CANDIDATE);
  configure({ mode: "on" });
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.equal(posts().length, 1);
});

test("a decision is reused until the settings change", async () => {
  configure({ mode: "dry-run" });
  await labeler.consider(CANDIDATE);
  requests = [];
  assert.equal(await labeler.consider(CANDIDATE), "would-label");
  assert.deepEqual(requests, []);
  assert.deepEqual(logged(), ["would-label"]);
});

test("refuses to turn on without a token", async () => {
  configure({}, null);
  await assert.rejects(labeler.consider(CANDIDATE), /no token is stored/);
  assert.deepEqual(requests, []);
  assert.deepEqual(logged(), ["error"]);
});

test("skips closed pull requests", async () => {
  configure({});
  github.issue.state = "closed";
  assert.equal(await labeler.consider(CANDIDATE), "closed");
  assert.equal(posts().length, 0);
});

test("skips issues", async () => {
  configure({});
  delete github.issue.pull_request;
  assert.equal(await labeler.consider(CANDIDATE), "not-a-pull-request");
  assert.equal(posts().length, 0);
});

test("skips pull requests opened before the start date", async () => {
  configure({});
  github.issue.created_at = "2026-11-30T23:59:59Z";
  assert.equal(await labeler.consider(CANDIDATE), "before-start-date");
  assert.equal(posts().length, 0);
});

test("skips pull requests that already have the label", async () => {
  configure({});
  github.issue.labels = [{ name: "Opened-By-Agent" }];
  assert.equal(await labeler.consider(CANDIDATE), "already-labeled");
  assert.equal(posts().length, 0);
});

test("does not add back a label that was removed", async () => {
  configure({});
  const filler = Array.from({ length: 100 }, () => ({ event: "commented" }));
  github.eventPages = [
    filler,
    [{ event: "labeled", label: { name: "bug" } },
     { event: "unlabeled", label: { name: "opened-by-agent" } }],
  ];
  assert.equal(await labeler.consider(CANDIDATE), "label-history");
  assert.equal(posts().length, 0);
});

test("ignores the history of other labels", async () => {
  configure({});
  github.eventPages = [[{ event: "unlabeled", label: { name: "bug" } }]];
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
});

test("requires the label to exist in the repository", async () => {
  configure({});
  github.labelExists = false;
  await assert.rejects(labeler.consider(CANDIDATE), /has no label named/);
  assert.equal(posts().length, 0);
  assert.deepEqual(logged(), ["error"]);
});

test("stops at the daily cap, and tries again later", async () => {
  configure({});
  const now = Date.now();
  storage[labeler.LOG_KEY] = Array.from({ length: labeler.MAX_LABELS_PER_DAY },
    () => ({ time: now - 60 * 1000, outcome: "labeled" }));
  assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  assert.equal(posts().length, 0);
  // Once the earlier labels are more than a day old, the label is added.
  for (const entry of storage[labeler.LOG_KEY]) {
    entry.time = now - 25 * 60 * 60 * 1000;
  }
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
});

test("reports API failures", async () => {
  configure({});
  github.postStatus = 403;
  await assert.rejects(labeler.consider(CANDIDATE), /HTTP 403 for POST/);
  assert.deepEqual(logged(), ["error"]);
  // A failure is not a decision, so the next report tries again.
  github.postStatus = 200;
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
});

test("rejects malformed pull requests", async () => {
  configure({});
  for (const candidate of [
    { repo: "sympy/sympy/../x", number: 7 },
    { repo: "sympy/sympy", number: "7" },
    { repo: "sympy/sympy", number: -1 },
    { repo: "sympy/sympy?x=1", number: 7 },
  ]) {
    await assert.rejects(labeler.consider(candidate), /Invalid pull request/);
  }
  assert.deepEqual(requests, []);
});

test("rejects settings that are on without a start date", async () => {
  configure({ since: "" });
  await assert.rejects(labeler.consider(CANDIDATE), /start date is required/);
  assert.deepEqual(requests, []);
});

test("the queue continues after a failure", async () => {
  configure({});
  github.labelExists = false;
  const first = labeler.enqueue(CANDIDATE);
  const second = labeler.enqueue({ ...CANDIDATE, repo: "sympy/live" });
  await assert.rejects(first, /has no label named/);
  assert.equal(await second, "ignored");
});

test("the message listener ignores other messages and other senders", () => {
  const sender = { id: "extension-id" };
  assert.equal(labeler.handleMessage({ type: "other" }, sender, () => {}), false);
  assert.equal(labeler.handleMessage(
    { type: "pr-origin-label", ...CANDIDATE }, { id: "someone-else" }, () => {}), false);
});

test("the message listener answers with the outcome", async () => {
  configure({ mode: "dry-run" });
  const response = await new Promise(resolve => {
    const kept = labeler.handleMessage(
      { type: "pr-origin-label", ...CANDIDATE }, { id: "extension-id" }, resolve);
    assert.equal(kept, true);
  });
  assert.deepEqual(response, { outcome: "would-label" });
});
