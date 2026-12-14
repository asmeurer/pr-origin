/*
 * Add a label on GitHub to the pull requests that the content script and the
 * poller report as opened by an AI agent. This runs in the background
 * service worker.
 *
 * The label says which agent it was, such as "agent:claude-code". It is the
 * label prefix from the options and one of the names in AGENT_LABEL_NAMES in
 * auditlog.js, or "other". A pull request that was opened with the GitHub
 * CLI or through the API, with nothing to say by which agent or person,
 * gets "agent:unknown-cli" or "agent:unknown-api". A pull request gets one
 * such label, and none if it ever had one.
 *
 * It is off unless it is turned on in the extension's options. In "dry-run"
 * mode it makes every check and records what it would have done, but changes
 * nothing on GitHub. In "on" mode it adds the label through the GitHub REST
 * API, with a personal access token that is entered in the options.
 *
 * The audit log is read with the browser's GitHub session, by the content
 * script and by poller.js. The token is only used here. It is kept by
 * token.js, where the content scripts cannot read it, and only needs
 * permission to write to the pull requests of the repositories that are
 * labeled.
 */
"use strict";

if (typeof module !== "undefined") {
  // Under Node.js, for the tests. The service worker and the options page
  // load auditlog.js before this file, which makes its names global.
  Object.assign(globalThis, require("./auditlog.js"));
}

const API = "https://api.github.com";
const SETTINGS_KEY = "labeling";
const LOG_KEY = "labelingLog";
// The times at which labels were added in the last day, for the daily cap.
// This is kept apart from the activity log, which is trimmed and can be
// cleared in the options.
const TIMES_KEY = "labelingTimes";
const MODES = ["off", "dry-run", "on"];
// The most labels added in any 24 hours, unless the options say otherwise.
// The cap limits the damage if the classification or the audit log page
// ever goes wrong. It is meant to be raised for a while to label the pull
// requests of the past. It is counted in this browser profile only. Another
// owner who runs the extension has their own count.
const DEFAULT_CAP = 25;
const DEFAULT_SETTINGS = {
  mode: "off",
  // What the labels start with. The rest is the name of the agent.
  prefix: "agent:",
  // "OWNER/REPO" names. Pull requests in other repositories are ignored.
  repos: [],
  // "YYYY-MM-DD". Pull requests opened before this day (UTC) are ignored.
  since: "",
  // The most labels added in any 24 hours.
  cap: DEFAULT_CAP,
};
const LABEL_DAY = 24 * 60 * 60 * 1000;
// A decision other than adding the label is made again after this long, in
// case the pull request changed.
const RECHECK = LABEL_DAY;
const MAX_LOG_ENTRIES = 300;
const EVENTS_PER_PAGE = 100;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Decisions that are not kept, so that they are made again the next time the
// pull request is reported.
const RETRIED_OUTCOMES = new Set(["daily-cap", "settings-changed"]);

function decisionKey(repo, number) {
  return `labeling:${repo}#${number}`;
}

async function loadSettings() {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  return { ...DEFAULT_SETTINGS, ...stored };
}

function validateSettings(settings) {
  if (!MODES.includes(settings.mode)) {
    throw new Error(`Unknown labeling mode ${JSON.stringify(settings.mode)}.`);
  }
  if (typeof settings.prefix !== "string" || !settings.prefix.trim()) {
    throw new Error("The label prefix is empty.");
  }
  for (const repo of settings.repos) {
    if (!REPO_RE.test(repo)) {
      throw new Error(`${JSON.stringify(repo)} is not an OWNER/REPO name.`);
    }
  }
  if (!Number.isSafeInteger(settings.cap) || settings.cap < 1) {
    throw new Error("The most labels in 24 hours has to be a whole number, at least 1.");
  }
  if (settings.since && (!SINCE_RE.test(settings.since) || Number.isNaN(Date.parse(settings.since)))) {
    throw new Error(`${JSON.stringify(settings.since)} is not a YYYY-MM-DD date.`);
  }
  if (settings.mode !== "off" && !settings.since) {
    throw new Error("A start date is required when labeling is not off.");
  }
}

// The name of a repository as it is written in the settings, or undefined if
// it is not listed there. GitHub does not distinguish the case of names.
function configuredRepo(settings, repo) {
  return settings.repos.find(name => name.toLowerCase() === repo.toLowerCase());
}

// Increase this whenever classify() or REPORTED_KINDS in auditlog.js change
// which pull requests are reported, such as when an OAuth app is added to
// AGENT_OAUTH_APPS, and whenever decide() changes which of them are labeled.
// The audit log is then read from the start date again, so that pull
// requests that were passed over before are considered.
const CLASSIFICATION_VERSION = 5;

// Decisions are made again, and the audit log is read from the start date
// again, when any of these change. The cap is not one of them. It only
// changes when a pull request is labeled.
function fingerprint(settings) {
  return JSON.stringify(
    [settings.mode, settings.prefix, settings.since, CLASSIFICATION_VERSION]);
}

// Whether a label is one of the agent labels, whichever agent it is for.
// GitHub does not distinguish the case of label names.
function isAgentLabel(name, settings) {
  return typeof name === "string" &&
    name.toLowerCase().startsWith(settings.prefix.toLowerCase());
}

// Every label that can be added, which all have to exist in a repository.
function agentLabels(settings) {
  return labelNames().map(name => settings.prefix + name);
}

async function request(token, method, path, body) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const options = { method, headers, credentials: "omit" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  return fetch(`${API}${path}`, options);
}

async function requestJSON(token, method, path, body) {
  const response = await request(token, method, path, body);
  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status} for ${method} ${path}.`);
  }
  return response.json();
}

// Whether an agent label was ever added to or removed from the pull request.
// A label that someone removed is not added again, under any agent's name,
// and neither is one whose consequences have already played out.
async function hasLabelHistory(token, repo, number, settings) {
  for (let page = 1; ; page++) {
    const events = await requestJSON(token, "GET",
      `/repos/${repo}/issues/${number}/events?per_page=${EVENTS_PER_PAGE}&page=${page}`);
    for (const event of events) {
      if (["labeled", "unlabeled"].includes(event.event) &&
          isAgentLabel(event.label?.name, settings)) {
        return true;
      }
    }
    if (events.length < EVENTS_PER_PAGE) {
      return false;
    }
  }
}

// Adding a label that does not exist would create it, so require that it
// was created in the repository first.
async function requireLabel(token, repo, label) {
  const path = `/repos/${repo}/labels/${encodeURIComponent(label)}`;
  const response = await request(token, "GET", path);
  if (response.status === 404) {
    throw new Error(`${repo} has no label named ${JSON.stringify(label)}. Create it first.`);
  }
  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status} for GET ${path}.`);
  }
}

// The times at which labels were added in the last 24 hours.
async function recentLabelTimes() {
  const times = (await chrome.storage.local.get(TIMES_KEY))[TIMES_KEY] ?? [];
  return times.filter(time => Date.now() - time < LABEL_DAY);
}

// Return what is done with a pull request, and do it. label is the label
// for its agent. The outcomes are
//
//   labeled            the label was added
//   would-label        the label would have been added, in dry-run mode
//   not-found          it is not on GitHub anymore. GitHub deletes the pull
//                      requests of accounts that it removes
//   before-start-date  it was opened before the start date
//   already-labeled    it has an agent label, for this agent or another
//   label-history      an agent label was added to it or removed from it
//                      before
//   daily-cap          as many labels as the cap in the options allows were
//                      added in the last day
//   settings-changed   the settings were changed while it was being checked
//
// A pull request that is closed or merged is labeled like an open one, so
// that the labels say which agent opened every pull request.
//
// Every request is one that the "Pull requests" permission of a fine-grained
// token covers. The labels and events are requested as those of an issue,
// because that is the only form the API has them in.
async function decide(settings, token, repo, number, label) {
  const path = `/repos/${repo}/pulls/${number}`;
  const response = await request(token, "GET", path);
  if (response.status === 404) {
    // The audit log keeps the entry of a pull request that was deleted.
    // GitHub answers the same when the token cannot see the repository,
    // which must stay an error, so the repository is asked for as well.
    await requestJSON(token, "GET", `/repos/${repo}`);
    return "not-found";
  }
  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status} for GET ${path}.`);
  }
  const pull = await response.json();
  if (Date.parse(pull.created_at) < Date.parse(settings.since)) {
    return "before-start-date";
  }
  if (pull.labels.some(existing => isAgentLabel(existing.name, settings))) {
    return "already-labeled";
  }
  if (await hasLabelHistory(token, repo, number, settings)) {
    return "label-history";
  }
  if (settings.mode === "dry-run") {
    // A dry run does not need the label to exist yet, so that it can be
    // tried before anything is changed in the repository.
    return "would-label";
  }
  await requireLabel(token, repo, label);
  const times = await recentLabelTimes();
  if (times.length >= settings.cap) {
    return "daily-cap";
  }
  // The time is recorded first, so that a label can never be added without
  // counting toward the cap.
  await chrome.storage.local.set({ [TIMES_KEY]: [...times, Date.now()] });
  // Everything above takes a while. If labeling was turned off or changed
  // in the options in the meantime, the label must not be added anymore.
  // The settings are read last, and nothing waits between reading them and
  // sending the request, so that no change can come between the two.
  const current = await loadSettings();
  if (fingerprint(current) !== fingerprint(settings) || !configuredRepo(current, repo)) {
    await chrome.storage.local.set({ [TIMES_KEY]: times });
    return "settings-changed";
  }
  // The cap can have been lowered too. It is not part of the fingerprint.
  if (!(times.length < current.cap)) {
    await chrome.storage.local.set({ [TIMES_KEY]: times });
    return "daily-cap";
  }
  const labelsPath = `/repos/${repo}/issues/${number}/labels`;
  const added = await request(token, "POST", labelsPath, { labels: [label] });
  if (!added.ok) {
    if (added.status >= 400 && added.status < 500) {
      // GitHub refused the request, so the label was not added, and it does
      // not count. Otherwise a token that is not allowed to add labels
      // would use up the cap. After any other failure, the label may have
      // been added.
      await chrome.storage.local.set({ [TIMES_KEY]: times });
    }
    throw new Error(`GitHub returned HTTP ${added.status} for POST ${labelsPath}.`);
  }
  return "labeled";
}

async function log(entry) {
  const stored = (await chrome.storage.local.get(LOG_KEY))[LOG_KEY] ?? [];
  stored.push({ time: Date.now(), ...entry });
  await chrome.storage.local.set({ [LOG_KEY]: stored.slice(-MAX_LOG_ENTRIES) });
}

function isSettled(decision, settings) {
  if (decision === undefined) {
    return false;
  }
  // A label is never added twice, whatever else changes, such as the label
  // that its agent gets.
  if (decision.outcome === "labeled" && isAgentLabel(decision.label, settings)) {
    return true;
  }
  return decision.fingerprint === fingerprint(settings) &&
    Date.now() - decision.time < RECHECK;
}

// Decide what to do with one pull request that the content script or the
// poller reported. candidate is {repo, number, kind, agent}, where kind is
// one of the REPORTED_KINDS and agent is the name of the agent from the
// audit log, if it has one. They decide which of the agent labels is added,
// and are otherwise only shown in the activity log. The
// poller adds the fingerprint of the settings that it read the
// audit log for. If the settings are not those anymore, nothing is decided,
// and the outcome is "settings-changed", so that the poller does not take
// the pull request as handled.
async function consider(candidate) {
  const { number, kind } = candidate;
  if (typeof candidate.repo !== "string" || !REPO_RE.test(candidate.repo) ||
      !Number.isSafeInteger(number) || number <= 0 ||
      typeof kind !== "string" || !REPORTED_KINDS.has(kind)) {
    throw new Error(`Invalid pull request ${JSON.stringify(candidate)}.`);
  }
  const settings = await loadSettings();
  validateSettings(settings);
  const repo = configuredRepo(settings, candidate.repo);
  if (candidate.fingerprint !== undefined &&
      (candidate.fingerprint !== fingerprint(settings) || repo === undefined)) {
    return "settings-changed";
  }
  if (settings.mode === "off" || repo === undefined) {
    return "ignored";
  }
  const key = decisionKey(repo, number);
  const previous = (await chrome.storage.local.get(key))[key];
  if (isSettled(previous, settings)) {
    return previous.outcome;
  }
  const token = await loadToken();
  const label = settings.prefix + labelName(kind, candidate.agent);
  const entry = {
    repo, number, kind, agent: String(candidate.agent ?? ""), label, mode: settings.mode,
  };
  let outcome;
  try {
    if (settings.mode === "on" && !token) {
      throw new Error("Labeling is on, but no token is stored. Enter one in the options.");
    }
    outcome = await decide(settings, token, repo, number, label);
  } catch (error) {
    await log({ ...entry, outcome: "error", detail: String(error) });
    throw error;
  }
  await log({ ...entry, outcome });
  if (!RETRIED_OUTCOMES.has(outcome)) {
    await chrome.storage.local.set({
      [key]: {
        outcome,
        time: Date.now(),
        label,
        fingerprint: fingerprint(settings),
      },
    });
  }
  return outcome;
}

// Pull requests are handled one at a time, so that the daily cap and the
// stored decisions are never read while another one is being changed.
let queue = Promise.resolve();

function enqueue(candidate) {
  const result = queue.then(() => consider(candidate));
  // The queue continues after a failure. The failure itself is reported
  // through the returned promise.
  queue = result.catch(() => {});
  return result;
}

// The listener for chrome.runtime.onMessage. Only background.js registers
// it. The options page also loads this file, for its constants, and must not
// handle the messages a second time.
function handleMessage(message, sender, sendResponse) {
  if (message?.type !== "pr-origin-label" || sender.id !== chrome.runtime.id) {
    return false;
  }
  enqueue({
    repo: message.repo, number: message.number, kind: message.kind, agent: message.agent,
  }).then(
    outcome => sendResponse({ outcome }),
    error => {
      sendResponse({ error: String(error) });
      throw error;
    });
  // Keep the message channel, and with it the service worker, open until
  // the pull request has been handled.
  return true;
}

if (typeof module !== "undefined") {
  module.exports = {
    DEFAULT_CAP, DEFAULT_SETTINGS, LOG_KEY, SETTINGS_KEY, TIMES_KEY,
    agentLabels, consider, decisionKey, enqueue, fingerprint, handleMessage, loadSettings,
    recentLabelTimes, validateSettings,
  };
}
