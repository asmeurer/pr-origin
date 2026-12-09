/*
 * The background service worker. It adds labels on GitHub to the pull
 * requests that the content script reports, which is done in labeler.js,
 * and looks for new pull requests on a timer, which is done in poller.js.
 *
 * It also reloads the extension when its files change on disk, and then
 * reloads the GitHub tab that is showing in each window, so that it runs the
 * new content script. This only happens when the extension is loaded
 * unpacked, which is how it is installed.
 */
"use strict";

importScripts("auditlog.js", "token.js", "labeler.js", "poller.js");
chrome.runtime.onMessage.addListener(handleMessage);
chrome.runtime.onMessage.addListener(handlePollMessage);
chrome.alarms.onAlarm.addListener(handleAlarm);
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
schedulePolling();
// Version 0.3.0 kept the token where the content scripts can read it.
clearLegacyToken();

const POLL_INTERVAL = 1000;
// The files that the manifest does not name.
const OTHER_FILES = [
  "labeler.js", "poller.js", "token.js", "options.js", "offscreen.html", "offscreen.js",
];

// The files that the extension is made of.
function watchedFiles() {
  const manifest = chrome.runtime.getManifest();
  const files = new Set([
    "manifest.json", manifest.background.service_worker, ...OTHER_FILES,
  ]);
  if (manifest.options_ui) {
    files.add(manifest.options_ui.page);
  }
  for (const script of manifest.content_scripts) {
    for (const file of [...(script.js ?? []), ...(script.css ?? [])]) {
      files.add(file);
    }
  }
  return [...files];
}

async function readFile(file) {
  let response;
  try {
    response = await fetch(chrome.runtime.getURL(file), { cache: "no-store" });
  } catch (error) {
    // A file that was deleted or renamed is also a change.
    return `${file}: ${error}`;
  }
  return `${file}: ${await response.text()}`;
}

let previous = null;

// The files as they were when the extension was loaded are kept in session
// storage, which survives the service worker being stopped, but not the
// extension being reloaded. Reading it every second also keeps the service
// worker running.
async function check() {
  const current = (await Promise.all(watchedFiles().map(readFile))).join("\0");
  const { loaded } = await chrome.storage.session.get("loaded");
  if (loaded === undefined) {
    await chrome.storage.session.set({ loaded: current });
  } else if (current !== loaded && current === previous) {
    // Only reload once the files have stopped changing, so that an edit to
    // several files causes one reload.
    await chrome.storage.local.set({ reloadTabs: true });
    chrome.runtime.reload();
  }
  previous = current;
}

async function reloadTabs() {
  const { reloadTabs } = await chrome.storage.local.get("reloadTabs");
  if (!reloadTabs) {
    return;
  }
  await chrome.storage.local.remove("reloadTabs");
  // Only the tabs that are showing. Reloading every GitHub tab also loads
  // the ones that the browser has put to sleep, which can be hundreds.
  for (const tab of await chrome.tabs.query({ url: "https://github.com/*", active: true })) {
    await chrome.tabs.reload(tab.id);
  }
}

async function start() {
  // An extension installed from the Chrome Web Store has an update_url.
  if ("update_url" in chrome.runtime.getManifest()) {
    return;
  }
  await reloadTabs();
  setInterval(check, POLL_INTERVAL);
}

// These start the service worker when the browser starts and when the
// extension is loaded. start() runs every time the service worker starts.
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onInstalled.addListener(() => {});
start();
