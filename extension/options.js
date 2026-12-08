/*
 * The options page. It edits the settings that labeler.js reads, and shows
 * the record of what labeler.js did. labeler.js is loaded before this file,
 * so its constants and validateSettings() are available here.
 */
"use strict";

const OUTCOME_TEXT = {
  labeled: "Added the label",
  "would-label": "Would add the label",
  "not-a-pull-request": "Skipped: not a pull request",
  closed: "Skipped: closed or merged",
  "before-start-date": "Skipped: opened before the start date",
  "already-labeled": "Skipped: already has the label",
  "label-history": "Skipped: the label was added or removed before",
  "daily-cap": `Skipped: ${MAX_LABELS_PER_DAY} labels were added in the last day`,
  error: "Failed",
};

const form = document.getElementById("settings");
const fields = Object.fromEntries(
  ["mode", "repos", "label", "since", "token"].map(id => [id, document.getElementById(id)]));
const statusLine = document.getElementById("status");

function showStatus(message, isError = false) {
  statusLine.textContent = message;
  statusLine.className = isError ? "error" : "";
}

async function showTokenState() {
  const stored = await chrome.storage.local.get(TOKEN_KEY);
  document.getElementById("token-state").textContent =
    stored[TOKEN_KEY] ? "a token is stored" : "no token is stored";
}

async function showSettings() {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  fields.mode.value = settings.mode;
  fields.repos.value = settings.repos.join("\n");
  fields.label.value = settings.label;
  fields.since.value = settings.since;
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
    const outcome = OUTCOME_TEXT[entry.outcome] ?? entry.outcome;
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

form.addEventListener("submit", async event => {
  event.preventDefault();
  const settings = {
    mode: fields.mode.value,
    repos: fields.repos.value.split(/\s+/).filter(Boolean),
    label: fields.label.value.trim(),
    since: fields.since.value,
  };
  const token = fields.token.value.trim();
  try {
    validateSettings(settings);
    if (settings.mode === "on" && !token && !(await chrome.storage.local.get(TOKEN_KEY))[TOKEN_KEY]) {
      throw new Error("A token is required to turn labeling on.");
    }
  } catch (error) {
    showStatus(error.message, true);
    return;
  }
  const items = { [SETTINGS_KEY]: settings };
  if (token) {
    items[TOKEN_KEY] = token;
  }
  await chrome.storage.local.set(items);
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
  await chrome.storage.local.remove(TOKEN_KEY);
  await showTokenState();
  showStatus("Removed the stored token.");
});

document.getElementById("clear-log").addEventListener("click", async () => {
  await chrome.storage.local.remove(LOG_KEY);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && LOG_KEY in changes) {
    showLog();
  }
});

showSettings();
showLog();
