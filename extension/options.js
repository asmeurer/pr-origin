/*
 * The options page. It edits the settings that labeler.js reads, and shows
 * the record of what labeler.js and poller.js did. Those files are loaded
 * before this one, so their constants and validateSettings() are available
 * here.
 */
"use strict";

const OUTCOME_TEXT = {
  labeled: "Added the label",
  "would-label": "Would add the label",
  // From versions before 0.5.0, which did not label these.
  closed: "Skipped: closed or merged",
  "not-found": "Skipped: not on GitHub anymore",
  "before-start-date": "Skipped: opened before the start date",
  "already-labeled": "Skipped: already has an agent label",
  "label-history": "Skipped: an agent label was added or removed before",
  "daily-cap": "Skipped: the most labels for 24 hours were already added",
  "settings-changed": "Skipped: the settings changed while it was being checked",
  error: "Failed",
};

// What to add about a check that stopped before it was done.
const STOPPED_NOTES = {
  "daily-cap": " Stopped at the daily cap; the rest are checked again later.",
  "settings-changed":
    " Stopped because the settings changed; the rest are checked again later.",
};

const form = document.getElementById("settings");
const fields = Object.fromEntries(
  ["mode", "repos", "prefix", "cap", "since", "token"].map(
    id => [id, document.getElementById(id)]));
// The outcomes that are shown with the label that they are about.
const LABEL_OUTCOMES = new Set(["labeled", "would-label"]);
const statusLine = document.getElementById("status");

function showStatus(message, isError = false) {
  statusLine.textContent = message;
  statusLine.className = isError ? "error" : "";
}

async function showTokenState() {
  document.getElementById("token-state").textContent =
    (await loadToken()) ? "a token is stored" : "no token is stored";
}

async function showSettings() {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  fields.mode.value = settings.mode;
  fields.repos.value = settings.repos.join("\n");
  fields.prefix.value = settings.prefix;
  fields.cap.value = settings.cap;
  fields.since.value = settings.since;
  showLabels();
  showTokenLink();
  await showTokenState();
}

async function showLog() {
  const entries = (await chrome.storage.local.get(LOG_KEY))[LOG_KEY] ?? [];
  const body = document.getElementById("log");
  body.replaceChildren();
  for (const entry of entries.toReversed()) {
    const row = document.createElement("tr");
    const link = document.createElement("a");
    link.href = `https://github.com/${entry.repo}/pull/${entry.number}`;
    link.textContent = `${entry.repo}#${entry.number}`;
    let outcome = OUTCOME_TEXT[entry.outcome] ?? entry.outcome;
    if (LABEL_OUTCOMES.has(entry.outcome) && entry.label) {
      outcome += ` ${entry.label}`;
    }
    const cells = [
      new Date(entry.time).toLocaleString(),
      link,
      entry.agent,
      entry.mode,
      entry.detail ? `${outcome}: ${entry.detail}` : outcome,
    ];
    for (const content of cells) {
      const cell = document.createElement("td");
      cell.append(content);
      row.append(cell);
    }
    body.append(row);
  }
}

async function showPolling() {
  const statuses = (await chrome.storage.local.get(POLL_KEY))[POLL_KEY] ?? {};
  const items = [];
  for (const [repo, status] of Object.entries(statuses)) {
    const item = document.createElement("li");
    const when = new Date(status.checked).toLocaleString();
    if (status.error) {
      item.className = "error";
      item.append(`${repo}: the check at ${when} failed. ${status.error.message} `);
      if (status.error.kind === "reauth") {
        const link = document.createElement("a");
        link.href = `https://github.com/organizations/${repo.split("/")[0]}/settings/audit-log`;
        link.target = "_blank";
        link.textContent = "Open the audit log";
        item.append(link);
      }
    } else {
      item.append(`${repo}: checked at ${when}. Read ${status.seen} audit log ` +
        `entries, ${status.reported} of them for pull requests that were considered for a label.` +
        (STOPPED_NOTES[status.stopped] ?? ""));
    }
    items.push(item);
  }
  if (!items.length) {
    const item = document.createElement("li");
    item.append("No checks have been made.");
    items.push(item);
  }
  document.getElementById("polling").replaceChildren(...items);
}

// Point the link for creating a token at GitHub's page for a new
// fine-grained token, with everything filled in that a link can fill in.
// The repositories cannot be, and a token is for the repositories of one
// owner, which is taken from the first repository that is entered.
function showTokenLink() {
  const params = new URLSearchParams({
    name: "pr-origin labeling",
    description: "For the pr-origin browser extension, which adds a label to " +
      "the pull requests that were opened by an AI agent.",
    pull_requests: "write",
  });
  const repo = fields.repos.value.split(/\s+/).find(name => REPO_RE.test(name));
  if (repo) {
    params.set("target_name", repo.split("/")[0]);
  }
  document.getElementById("token-link").href =
    `https://github.com/settings/personal-access-tokens/new?${params}`;
}

fields.repos.addEventListener("input", showTokenLink);

// The prefix as it is entered. A space at its end is part of it, as in
// "agent: ", so only the start is trimmed.
function enteredPrefix() {
  return fields.prefix.value.trimStart();
}

// List the labels that have to exist, for the prefix that is entered.
function showLabels() {
  document.getElementById("labels").textContent =
    agentLabels({ prefix: enteredPrefix() }).map(label => JSON.stringify(label)).join(", ");
}

fields.prefix.addEventListener("input", showLabels);

form.addEventListener("submit", async event => {
  event.preventDefault();
  const settings = {
    mode: fields.mode.value,
    repos: fields.repos.value.split(/\s+/).filter(Boolean),
    prefix: enteredPrefix(),
    // Anything that is not a whole number is refused by validateSettings().
    cap: fields.cap.value.trim() === "" ? NaN : Number(fields.cap.value),
    since: fields.since.value,
  };
  const token = fields.token.value.trim();
  try {
    validateSettings(settings);
    if (settings.mode !== "off" && !settings.repos.length) {
      throw new Error("List at least one repository, or set the mode to off.");
    }
    if (settings.mode === "on" && !token && !(await loadToken())) {
      throw new Error("A token is required to turn labeling on.");
    }
  } catch (error) {
    showStatus(error.message, true);
    return;
  }
  // The token is stored first, so that labeling is never on without one.
  if (token) {
    await saveToken(token);
  }
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  fields.token.value = "";
  await showTokenState();
  showStatus("Saved.");
});

document.getElementById("remove-token").addEventListener("click", async () => {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  if (stored?.mode === "on") {
    showStatus("Set the mode to off or dry run and save before removing the token.", true);
    return;
  }
  await removeToken();
  await showTokenState();
  showStatus("Removed the stored token.");
});

document.getElementById("clear-log").addEventListener("click", async () => {
  await chrome.storage.local.remove(LOG_KEY);
});

document.getElementById("poll-now").addEventListener("click", async () => {
  const pollStatus = document.getElementById("poll-status");
  pollStatus.className = "";
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  if ((stored?.mode ?? "off") === "off") {
    pollStatus.textContent = "Labeling is off, so there is nothing to check.";
    return;
  }
  if (!stored.repos?.length) {
    pollStatus.textContent = "No repositories are listed, so there is nothing to check.";
    return;
  }
  pollStatus.textContent = "Checking…";
  const response = await chrome.runtime.sendMessage({ type: "pr-origin-poll" });
  pollStatus.className = response.error ? "error" : "";
  if (response.error) {
    pollStatus.textContent = "The check failed.";
  } else if (response.outcome === "capped") {
    pollStatus.textContent = "Not checked: the most labels for 24 hours were " +
      "already added, so nothing can be labeled yet.";
  } else {
    pollStatus.textContent = "Checked.";
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && LOG_KEY in changes) {
    showLog();
  }
  if (area === "local" && POLL_KEY in changes) {
    showPolling();
  }
});

document.getElementById("poll-minutes").textContent = POLL_MINUTES;
showSettings();
showPolling();
showLog();
