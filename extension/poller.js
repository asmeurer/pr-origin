/*
 * Look for new pull requests in the audit log on a timer, so that labeling
 * does not depend on which GitHub pages are opened. This runs in the
 * background service worker, and does nothing unless labeling is turned on
 * in the extension's options, in dry-run mode or for real.
 *
 * For each repository that is labeled, every pull_request.create event since
 * the last check is read from the audit log, however many there are, and the
 * pull requests of the REPORTED_KINDS are passed to labeler.js. The audit
 * log is read by time, so it does not matter whether a pull request is still
 * on the first page of the pull request list, or still open.
 *
 * The audit log pages are fetched and parsed in an offscreen document,
 * offscreen.js, because a service worker cannot parse HTML.
 */
"use strict";

if (typeof module !== "undefined") {
  // Under Node.js, for the tests. The service worker loads these files with
  // importScripts() instead, which makes their names global.
  Object.assign(globalThis, require("./auditlog.js"), require("./labeler.js"));
}

const POLL_ALARM = "pr-origin-poll";
const POLL_MINUTES = 10;
// {repo: status} for each repository, where status has
//
//   checked      when the last check started
//   through      the time up to which the audit log has been read and acted
//                on, or null
//   fingerprint  the labeling settings that through applies to
//   seen         the number of audit log entries that the last check read
//   reported     the number of them that were passed to labeler.js
//   capped       whether the last check stopped at the daily cap
//   error        null, or {kind, message} if the last check failed
const POLL_KEY = "labelingPoll";
// Events can appear in the audit log some time after they happen, and how
// long that can take is not known. So each check reads this much of the time
// before the previous one again. An event that appears later than this is
// missed. Reading a pull request again costs nothing, because labeler.js
// keeps its decision about it for a day.
const POLL_OVERLAP = 6 * 60 * 60 * 1000;
// The audit log is read in ranges of this much time, oldest first, and the
// place in it is kept after each range. So a long time since the start date
// or the last check is worked through in steps, and a failure or the daily
// cap only costs the range that it happened in.
const POLL_RANGE = 7 * 24 * 60 * 60 * 1000;
// The most pages of results (25 entries each) read for one range.
const POLL_MAX_PAGES = 200;
// The time between requests for pages of results, in milliseconds.
let pollPageDelay = 500;

async function readAuditPage(org, query, after) {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["DOM_PARSER"],
      justification: "Parse the HTML of the organization audit log page.",
    });
  }
  const response = await chrome.runtime.sendMessage(
    { type: "pr-origin-audit-page", org, query, after });
  if (response.error) {
    throw new AuditLogError(response.error.kind, response.error.message);
  }
  return response.page;
}

async function closeAuditReader() {
  if (await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.closeDocument();
  }
}

// Read every result of an audit log search, newest first.
async function readAuditEntries(org, query) {
  const entries = [];
  let after = null;
  for (let page = 0; page < POLL_MAX_PAGES; page++) {
    if (page > 0) {
      await new Promise(resolve => setTimeout(resolve, pollPageDelay));
    }
    const results = await readAuditPage(org, query, after);
    entries.push(...results.entries);
    if (!results.older) {
      return entries;
    }
    after = results.older;
  }
  throw new Error(
    `The audit log search ${JSON.stringify(query)} has more than ` +
    `${POLL_MAX_PAGES} pages of results.`);
}

async function loadStatuses() {
  return (await chrome.storage.local.get(POLL_KEY))[POLL_KEY] ?? {};
}

async function saveStatus(repo, status) {
  await chrome.storage.local.set({ [POLL_KEY]: { ...await loadStatuses(), [repo]: status } });
}

// Pass the pull requests of the REPORTED_KINDS among some audit log entries
// to labeler.js, and count them in status. Return false if the daily cap
// was reached before all of them were handled.
async function reportEntries(repo, entries, status) {
  // Oldest first, so that when the daily cap is reached, it is the pull
  // requests that have waited longest that were labeled.
  for (const entry of entries.toReversed()) {
    const match = PR_URL_RE.exec(entry.pull_request_url ?? "");
    if (entry.action !== "pull_request.create" || !match ||
        match[1].toLowerCase() !== repo.toLowerCase()) {
      continue;
    }
    const summary = summarize(entry);
    if (!REPORTED_KINDS.has(summary.kind)) {
      continue;
    }
    status.reported++;
    const outcome = await enqueue({ repo, number: Number(match[2]), agent: summary.agent });
    if (outcome === "daily-cap") {
      return false;
    }
  }
  return true;
}

// Keep what was read for the content script, which then has the labels for
// these pull requests without looking them up.
async function cacheEntries(entries) {
  const records = {};
  for (const entry of entries) {
    const key = entryKey(entry);
    if (key !== null) {
      records[key] = recordFor(entry);
    }
  }
  await chrome.storage.local.set(records);
}

// Check one repository, and return its new status. previous is its status
// from the last check, if there was one.
async function pollRepo(settings, repo, previous) {
  const started = Date.now();
  const print = fingerprint(settings);
  // A change of settings can change what is done with a pull request that
  // was already seen, so the audit log is then read from the start date
  // again. labeler.js remembers the pull requests that it labeled.
  const resumed = previous?.fingerprint === print && previous.through != null;
  const status = {
    checked: started, through: resumed ? previous.through : null, fingerprint: print,
    seen: 0, reported: 0, capped: false, error: null,
  };
  let from = Math.max(
    Date.parse(settings.since), resumed ? previous.through - POLL_OVERLAP : 0);
  for (;;) {
    const to = from + POLL_RANGE;
    const last = to >= started;
    const range = last ? `>=${isoTime(from)}` : `${isoTime(from)}..${isoTime(to)}`;
    const entries = await readAuditEntries(
      repo.split("/")[0], `action:pull_request.create repo:${repo} created:${range}`);
    status.seen += entries.length;
    if (!(await reportEntries(repo, entries, status))) {
      // The rest of this range is not handled yet, so the next check reads
      // it again.
      status.capped = true;
      return status;
    }
    // This comes after the labeling, which does not depend on it.
    await cacheEntries(entries);
    status.through = last ? started : to;
    if (last) {
      return status;
    }
    await saveStatus(repo, status);
    from = to;
  }
}

// Show whether the last check failed on the extension's toolbar button.
async function showProblem(error) {
  await chrome.action.setBadgeBackgroundColor({ color: "#d1242f" });
  await chrome.action.setBadgeText({ text: error ? "!" : "" });
  await chrome.action.setTitle({
    title: error ? `pr-origin: ${error.message}` : "pr-origin",
  });
}

// Check every repository. Return "off" if labeling is off, "capped" if
// nothing was read because the daily cap is reached, and "checked"
// otherwise.
async function pollAll() {
  const settings = await loadSettings();
  validateSettings(settings);
  if (settings.mode === "off" || !settings.repos.length) {
    await showProblem(null);
    return "off";
  }
  if (settings.mode === "on" && (await recentLabelTimes()).length >= MAX_LABELS_PER_DAY) {
    // Nothing can be labeled until the daily cap allows it, and a check
    // that is held back by the cap reads the same part of the audit log
    // again every time. So wait instead.
    return "capped";
  }
  const stored = await loadStatuses();
  const statuses = {};
  // The repository that was checked longest ago comes first, so that one
  // that uses up the daily cap does not keep the others from being labeled.
  const repos = settings.repos.toSorted(
    (a, b) => (stored[a]?.checked ?? 0) - (stored[b]?.checked ?? 0));
  let failure = null;
  let capped = false;
  try {
    for (const repo of repos) {
      if (capped) {
        // Nothing more can be labeled in this check. This repository keeps
        // its status, and with it its turn in the next check.
        if (stored[repo] !== undefined) {
          statuses[repo] = stored[repo];
        }
        continue;
      }
      try {
        statuses[repo] = await pollRepo(settings, repo, stored[repo]);
        capped = statuses[repo].capped;
      } catch (error) {
        // The other repositories are still checked. This one keeps the
        // place in the audit log that it reached, and is checked again next
        // time.
        failure ??= error;
        statuses[repo] = {
          ...(await loadStatuses())[repo],
          checked: Date.now(),
          error: { kind: error.kind ?? "other", message: error.message },
        };
      }
    }
  } finally {
    await closeAuditReader();
  }
  await chrome.storage.local.set({ [POLL_KEY]: statuses });
  await showProblem(failure);
  if (failure !== null) {
    throw failure;
  }
  return "checked";
}

let polling = null;

// Check every repository now. A check that is already running is not
// started again.
function poll() {
  polling ??= pollAll().finally(() => {
    polling = null;
  });
  return polling;
}

async function schedulePolling() {
  if (!(await chrome.alarms.get(POLL_ALARM))) {
    await chrome.alarms.create(POLL_ALARM, { delayInMinutes: 1, periodInMinutes: POLL_MINUTES });
  }
}

// The listener for chrome.alarms.onAlarm.
function handleAlarm(alarm) {
  if (alarm.name === POLL_ALARM) {
    poll();
  }
}

// The listener for chrome.runtime.onMessage, for the "Check now" button of
// the options page.
function handlePollMessage(message, sender, sendResponse) {
  if (message?.type !== "pr-origin-poll" || sender.id !== chrome.runtime.id) {
    return false;
  }
  poll().then(
    outcome => sendResponse({ outcome }),
    error => {
      sendResponse({ error: String(error) });
      throw error;
    });
  return true;
}

if (typeof module !== "undefined") {
  module.exports = {
    POLL_ALARM, POLL_KEY, POLL_OVERLAP, POLL_RANGE, handleAlarm,
    handlePollMessage, poll, schedulePolling,
    setPollPageDelay(delay) {
      pollPageDelay = delay;
    },
  };
}
