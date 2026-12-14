/*
 * Tests for extension/labeler.js. Run them with
 *
 *     node --test tests/test_labeler.js
 *
 * chrome.storage, the token store, and fetch are replaced with fakes, so the
 * tests do not contact GitHub.
 */
"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");

let storage;
// The token that token.js would return, or null.
let storedToken;
let requests;
// What the fake GitHub API says about the pull request. Its onRequest, if
// set, is called with the method and path of each request before it is
// answered, and its onStore with the items of each write to the storage.
let github;

globalThis.loadToken = async () => storedToken;

globalThis.chrome = {
  runtime: { id: "extension-id" },
  storage: {
    local: {
      async get(key) {
        return key in storage ? { [key]: structuredClone(storage[key]) } : {};
      },
      async set(items) {
        github.onStore?.(items);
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
  github.onRequest?.(options.method, path);
  if (options.method === "GET" && path === "/repos/sympy/sympy/pulls/7") {
    return github.pull === null ? respond(404, {}) : respond(200, github.pull);
  }
  if (options.method === "GET" && path === "/repos/sympy/sympy") {
    return github.repoExists ? respond(200, {}) : respond(404, {});
  }
  if (options.method === "GET" && path.startsWith("/repos/sympy/sympy/issues/7/events?")) {
    const page = Number(new URL(url).searchParams.get("page"));
    return respond(200, github.eventPages[page - 1] ?? []);
  }
  if (options.method === "GET" && path.startsWith("/repos/sympy/sympy/labels/")) {
    github.labelsAsked.push(decodeURIComponent(path.split("/").at(-1)));
    return github.labelExists ? respond(200, {}) : respond(404, {});
  }
  if (options.method === "POST" && path === "/repos/sympy/sympy/issues/7/labels") {
    return respond(github.postStatus, []);
  }
  throw new Error(`Unexpected request ${options.method} ${path}`);
};

const labeler = require("../extension/labeler.js");

const CANDIDATE = { repo: "sympy/sympy", number: 7, kind: "agent", agent: "claude-code" };

function configure(settings, token = "secret-token") {
  storage[labeler.SETTINGS_KEY] = {
    mode: "on", prefix: "agent:", repos: ["sympy/sympy"], since: "2026-12-01",
    ...settings,
  };
  storedToken = token;
}

function posts() {
  return requests.filter(request => request.method === "POST");
}

function logged() {
  return (storage[labeler.LOG_KEY] ?? []).map(entry => entry.outcome);
}

beforeEach(() => {
  storage = {};
  storedToken = null;
  requests = [];
  github = {
    pull: { state: "open", created_at: "2026-12-05T10:00:00Z", labels: [] },
    eventPages: [[]],
    labelExists: true,
    repoExists: true,
    labelsAsked: [],
    postStatus: 200,
  };
});

test("does nothing with the default settings", async () => {
  storedToken = "secret-token";
  assert.equal(await labeler.consider(CANDIDATE), "ignored");
  assert.deepEqual(requests, []);
  assert.deepEqual(storage, {});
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
  assert.deepEqual(JSON.parse(posts()[0].options.body), { labels: ["agent:claude-code"] });
  // It checked that this label exists, and not another one.
  assert.deepEqual(github.labelsAsked, ["agent:claude-code"]);
  assert.equal(storage[labeler.LOG_KEY][0].label, "agent:claude-code");
  assert.equal(posts()[0].options.headers.Authorization, "Bearer secret-token");
  assert.deepEqual(logged(), ["labeled"]);
});

test("never sends cookies to the API", async () => {
  configure({});
  await labeler.consider(CANDIDATE);
  assert.ok(requests.every(request => request.options.credentials === "omit"));
});

test("does not keep the token where content scripts can read it", async () => {
  configure({});
  await labeler.consider(CANDIDATE);
  assert.equal(JSON.stringify(storage).includes("secret-token"), false);
});

test("matches repository names without regard to case", async () => {
  configure({ repos: ["sympy/sympy"] });
  assert.equal(await labeler.consider({ ...CANDIDATE, repo: "SymPy/SymPy" }), "labeled");
  // The name in the settings is the one that is used.
  assert.equal(posts()[0].path, "/repos/sympy/sympy/issues/7/labels");
  // And the two spellings are the same pull request.
  requests = [];
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.deepEqual(requests, []);
});

test("does not add the label if labeling is turned off while it is checking", async () => {
  configure({});
  github.onRequest = (method, path) => {
    if (path.includes("/labels/")) {
      configure({ mode: "off" });
    }
  };
  assert.equal(await labeler.consider(CANDIDATE), "settings-changed");
  assert.equal(posts().length, 0);
  // And it does not count toward the daily cap.
  assert.deepEqual(await labeler.recentLabelTimes(), []);
  // It is not a decision, so the pull request is handled when labeling is
  // turned on again.
  github.onRequest = null;
  configure({});
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
});

test("does not add the label if labeling is turned off just before it is added", async () => {
  configure({});
  // The write that counts the label toward the daily cap is the last thing
  // that waits before the label is added.
  github.onStore = items => {
    if (items[labeler.TIMES_KEY]?.length) {
      configure({ mode: "off" });
    }
  };
  assert.equal(await labeler.consider(CANDIDATE), "settings-changed");
  assert.equal(posts().length, 0);
  assert.deepEqual(await labeler.recentLabelTimes(), []);
});

test("does not add the label if the repository is removed while it is checking", async () => {
  configure({});
  github.onRequest = (method, path) => {
    if (path.includes("/labels/")) {
      configure({ repos: ["sympy/live"] });
    }
  };
  assert.equal(await labeler.consider(CANDIDATE), "settings-changed");
  assert.equal(posts().length, 0);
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

for (const merged of [false, true]) {
  test(`labels a pull request that was ${merged ? "merged" : "closed"} too`, async () => {
    configure({});
    github.pull.state = "closed";
    github.pull.merged = merged;
    assert.equal(await labeler.consider(CANDIDATE), "labeled");
    assert.equal(posts().length, 1);
  });
}

test("skips pull requests opened before the start date", async () => {
  configure({});
  github.pull.created_at = "2026-11-30T23:59:59Z";
  assert.equal(await labeler.consider(CANDIDATE), "before-start-date");
  assert.equal(posts().length, 0);
});

// The label that was added to the pull request for a candidate.
async function labelAdded(candidate) {
  assert.equal(await labeler.consider(candidate), "labeled");
  return JSON.parse(posts().at(-1).options.body).labels;
}

test("the label is for the agent, whatever version it reports", async () => {
  configure({});
  assert.deepEqual(
    await labelAdded({ ...CANDIDATE, agent: "claude-code_2-1-341_agent" }), ["agent:claude-code"]);
});

test("the names that one agent goes by get the same label", async () => {
  for (const agent of ["copilot-cli", "github_copilot_vscode_agent"]) {
    storage = {};
    configure({});
    assert.deepEqual(await labelAdded({ ...CANDIDATE, agent }), ["agent:copilot"]);
  }
});

test("an agent that has no label of its own gets the one for other agents", async () => {
  for (const agent of ["gemini-cli", "claude-codex", "pixel", "", null, undefined,
                       "constructor", "x\"><img src=x>", "claude-code\nagent:codex"]) {
    storage = {};
    configure({});
    assert.deepEqual(await labelAdded({ ...CANDIDATE, agent }), ["agent:other"]);
  }
});

test("the label starts with the prefix from the options", async () => {
  configure({ prefix: "opened by: " });
  assert.deepEqual(await labelAdded(CANDIDATE), ["opened by: claude-code"]);
});

test("the activity log has the label that a dry run would add", async () => {
  configure({ mode: "dry-run" });
  await labeler.consider({ ...CANDIDATE, agent: "antigravity" });
  assert.equal(storage[labeler.LOG_KEY][0].label, "agent:antigravity");
});

test("skips a pull request that is not on GitHub anymore", async () => {
  configure({});
  github.pull = null;
  assert.equal(await labeler.consider(CANDIDATE), "not-found");
  assert.equal(posts().length, 0);
  assert.equal(storage[labeler.LOG_KEY][0].outcome, "not-found");
  // The decision is kept, so that it is not asked for again at every check.
  const asked = requests.length;
  assert.equal(await labeler.consider(CANDIDATE), "not-found");
  assert.equal(requests.length, asked);
});

test("fails when the repository cannot be seen either", async () => {
  configure({});
  github.pull = null;
  github.repoExists = false;
  await assert.rejects(labeler.consider(CANDIDATE), /HTTP 404 for GET \/repos\/sympy\/sympy\./);
  assert.equal(storage[labeler.LOG_KEY][0].outcome, "error");
});

test("lists the labels that have to exist", () => {
  assert.deepEqual(labeler.agentLabels({ prefix: "agent:" }), [
    "agent:antigravity", "agent:claude-code", "agent:codex", "agent:copilot", "agent:devin",
    "agent:hermes-agent", "agent:instinct", "agent:opencode", "agent:pi", "agent:other",
    "agent:unknown-cli", "agent:unknown-api",
  ]);
});

test("the GitHub CLI and the API without an agent's name get their own labels", async () => {
  for (const [kind, label] of [["gh-cli", "agent:unknown-cli"], ["api", "agent:unknown-api"]]) {
    storage = {};
    configure({});
    // The name of an agent is not used for these kinds.
    for (const agent of [null, undefined, "", "claude-code"]) {
      delete storage[labeler.decisionKey("sympy/sympy", 7)];
      assert.deepEqual(await labelAdded({ ...CANDIDATE, kind, agent }), [label]);
    }
    assert.equal(storage[labeler.LOG_KEY][0].kind, kind);
  }
});

test("only the kinds of clients that are reported are labeled", async () => {
  configure({});
  for (const kind of ["browser", "bot", "unknown", "constructor", "", null, undefined, 1]) {
    await assert.rejects(
      labeler.consider({ ...CANDIDATE, kind }), /Invalid pull request/, String(kind));
  }
  assert.deepEqual(requests, []);
});

test("skips pull requests that already have the label", async () => {
  configure({});
  github.pull.labels = [{ name: "Agent:Claude-Code" }];
  assert.equal(await labeler.consider(CANDIDATE), "already-labeled");
  assert.equal(posts().length, 0);
});

test("skips pull requests that have the label of another agent", async () => {
  configure({});
  github.pull.labels = [{ name: "agent:other" }];
  assert.equal(await labeler.consider(CANDIDATE), "already-labeled");
  assert.equal(posts().length, 0);
});

test("labels that only look like agent labels do not count", async () => {
  configure({});
  github.pull.labels = [{ name: "agentscan:mixed-signals" }, { name: "agent" }];
  github.eventPages = [[{ event: "labeled", label: { name: "agentscan:mixed-signals" } }]];
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
});

test("does not add a second label when the agent's label changes", async () => {
  configure({});
  // It was labeled before its agent had a label of its own.
  storage[labeler.decisionKey("sympy/sympy", 7)] = {
    outcome: "labeled", time: Date.now() - 30 * 24 * 60 * 60 * 1000,
    label: "agent:other", fingerprint: "an earlier one",
  };
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.deepEqual(requests, []);
});

test("does not add back a label that was removed", async () => {
  configure({});
  const filler = Array.from({ length: 100 }, () => ({ event: "commented" }));
  github.eventPages = [
    filler,
    [{ event: "labeled", label: { name: "bug" } },
     { event: "unlabeled", label: { name: "agent:codex" } }],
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
  await assert.rejects(labeler.consider(CANDIDATE), /has no label named "agent:claude-code"/);
  assert.equal(posts().length, 0);
  assert.deepEqual(logged(), ["error"]);
});

test("a dry run does not need the label to exist", async () => {
  configure({ mode: "dry-run" });
  github.labelExists = false;
  assert.equal(await labeler.consider(CANDIDATE), "would-label");
  assert.deepEqual(logged(), ["would-label"]);
});

test("stops at the daily cap, and tries again later", async () => {
  configure({});
  const now = Date.now();
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP },
    () => now - 60 * 1000);
  assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  assert.equal(posts().length, 0);
  // Once the earlier labels are more than a day old, the label is added.
  storage[labeler.TIMES_KEY] = storage[labeler.TIMES_KEY].map(() => now - 25 * 60 * 60 * 1000);
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.equal(storage[labeler.TIMES_KEY].length, 1);
});

test("the daily cap counts the labels that were added", async () => {
  configure({});
  for (let added = 0; added < labeler.DEFAULT_CAP; added++) {
    delete storage[labeler.decisionKey("sympy/sympy", 7)];
    assert.equal(await labeler.consider(CANDIDATE), "labeled");
  }
  delete storage[labeler.decisionKey("sympy/sympy", 7)];
  assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  assert.equal(posts().length, labeler.DEFAULT_CAP);
});

test("the daily cap is the one in the options", async () => {
  configure({ cap: 2 });
  for (let added = 0; added < 2; added++) {
    delete storage[labeler.decisionKey("sympy/sympy", 7)];
    assert.equal(await labeler.consider(CANDIDATE), "labeled");
  }
  delete storage[labeler.decisionKey("sympy/sympy", 7)];
  assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  // Raising it lets the next label through, without starting over.
  const print = labeler.fingerprint(storage[labeler.SETTINGS_KEY]);
  configure({ cap: 300 });
  assert.equal(labeler.fingerprint(storage[labeler.SETTINGS_KEY]), print);
  assert.equal(await labeler.consider(CANDIDATE), "labeled");
  assert.equal(posts().length, 3);
});

test("does not add the label if the cap is lowered while it is checking", async () => {
  configure({ cap: 100 });
  storage[labeler.TIMES_KEY] = Array.from({ length: 25 }, () => Date.now() - 60 * 1000);
  github.onRequest = (method, path) => {
    if (path.includes("/labels/")) {
      configure({ cap: 25 });
    }
  };
  assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  assert.equal(posts().length, 0);
  assert.equal((await labeler.recentLabelTimes()).length, 25);
});

test("settings from before the cap was one have the default cap", async () => {
  configure({});
  assert.equal("cap" in storage[labeler.SETTINGS_KEY], false);
  assert.equal((await labeler.loadSettings()).cap, 25);
});

test("the cap has to be a whole number, at least 1", async () => {
  for (const cap of [0, -1, 1.5, NaN, Infinity, "25", null]) {
    configure({ cap });
    await assert.rejects(labeler.consider(CANDIDATE), /whole number/, String(cap));
  }
  assert.deepEqual(requests, []);
});

test("the daily cap survives the activity log being trimmed or cleared", async () => {
  configure({});
  storage[labeler.TIMES_KEY] = Array.from({ length: labeler.DEFAULT_CAP },
    () => Date.now() - 60 * 1000);
  // Each report while the cap is reached adds an entry to the activity log.
  for (let report = 0; report < 310; report++) {
    assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  }
  assert.equal(storage[labeler.LOG_KEY].length, 300);
  delete storage[labeler.LOG_KEY];
  assert.equal(await labeler.consider(CANDIDATE), "daily-cap");
  assert.equal(posts().length, 0);
});

test("a failed request still counts toward the daily cap", async () => {
  configure({});
  github.postStatus = 500;
  await assert.rejects(labeler.consider(CANDIDATE), /HTTP 500 for POST/);
  assert.equal(storage[labeler.TIMES_KEY].length, 1);
});

test("a request that GitHub refuses does not count toward the daily cap", async () => {
  configure({});
  storage[labeler.TIMES_KEY] = [Date.now() - 60 * 1000];
  github.postStatus = 403;
  await assert.rejects(labeler.consider(CANDIDATE), /HTTP 403 for POST/);
  assert.equal(storage[labeler.TIMES_KEY].length, 1);
});

test("decides nothing when the settings are not the ones the poller read for", async () => {
  configure({});
  const print = labeler.fingerprint(storage[labeler.SETTINGS_KEY]);
  for (const settings of [{ mode: "off" }, { mode: "dry-run" }, { repos: ["sympy/live"] }]) {
    configure(settings);
    assert.equal(
      await labeler.consider({ ...CANDIDATE, fingerprint: print }), "settings-changed");
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(logged(), []);
  configure({});
  assert.equal(await labeler.consider({ ...CANDIDATE, fingerprint: print }), "labeled");
});

test("a page cannot say which settings its pull request is for", async () => {
  configure({ mode: "dry-run" });
  const response = await new Promise(resolve => {
    labeler.handleMessage(
      { type: "pr-origin-label", ...CANDIDATE, fingerprint: "other" },
      { id: "extension-id" }, resolve);
  });
  assert.deepEqual(response, { outcome: "would-label" });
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
