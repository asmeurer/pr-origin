/*
 * Reading and classifying the organization audit log. This is shared by the
 * content script, which looks up the items on the GitHub pages that are
 * open, and by the background polling, which looks for new pull requests on
 * its own. See content.js and poller.js.
 *
 * The audit log results page is fetched with the browser's own GitHub
 * session, so this only works in organizations that the logged in user is an
 * owner of. The endpoint is undocumented and may change.
 */
"use strict";

const GITHUB = "https://github.com";
const AGENT_RE = /\bAgent\/(\S+)/;
const GITHUB_CLI_OAUTH_APP_ID = "1157143";
// The GitHub Mobile apps use the API with tokens for their own OAuth apps.
const GITHUB_MOBILE_OAUTH_APPS = {
  1079828: "GitHub Mobile for iOS",
  1119845: "GitHub Mobile for Android",
};
// OAuth apps that AI agents use the API with, and the names of the agents.
// The app is known from the token, so unlike a user agent, a client cannot
// choose it. The audit log only has the ID of an app, not its name.
//
// 3472212 is taken to be the Instinct agent. Most of the pull requests that
// it opened in sympy/sympy in December 2026 had commits by "Instinct Agent"
// and descriptions that said so, and the logo of the app is a letter I. Its
// user agent is "Go-http-client/2.0".
//
// Increase CLASSIFICATION_VERSION in labeler.js when an app is added.
const AGENT_OAUTH_APPS = {
  3472212: "instinct",
};
const RESULTS_MARKER = "Filter audit logs";
const PR_URL_RE = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#]|$)/;

// The kinds of items that get labels, and the audit log events that they
// are looked up in.
const ITEM_TYPES = {
  pr: {
    action: "pull_request.create",
    id: entry => entry.pull_request_url,
    verb: "Opened",
  },
  review: {
    action: "pull_request_review.submit",
    id: entry => entry.review_id,
    verb: "Submitted",
  },
  comment: {
    action: "pull_request_review_comment.create",
    id: entry => entry.comment_id,
    verb: "Posted",
  },
};

// The fields of an audit log entry that classify() and describeAuth() use.
const ENTRY_FIELDS = [
  "actor_is_bot",
  "oauth_application_id",
  "programmatic_access_type",
  "user_agent",
];

class AuditLogError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "AuditLogError";
    this.kind = kind;
  }
}

function recordKey(type, id) {
  return `${type}:${id}`;
}

function entryKey(entry) {
  for (const [type, { action, id }] of Object.entries(ITEM_TYPES)) {
    if (entry.action === action && id(entry)) {
      return recordKey(type, id(entry));
    }
  }
  return null;
}

// What is stored about an audit log entry, under its entryKey().
function recordFor(entry) {
  return {
    entry: Object.fromEntries(ENTRY_FIELDS.map(field => [field, entry[field] ?? null])),
  };
}

function prNumber(url) {
  return Number(PR_URL_RE.exec(url ?? "")?.[2]);
}

function isoTime(milliseconds) {
  return new Date(milliseconds).toISOString().replace(/\.\d+Z$/, "Z");
}

// Return [kind, description] for an audit log entry. kind is one of
// "browser", "mobile", "gh-cli", "agent", "api", or "bot". Everything except
// "browser" and "mobile", which are a person using GitHub's website or
// mobile app, was created through the API.
function classify(entry) {
  const userAgent = entry.user_agent || "";
  const accessType = entry.programmatic_access_type;
  if (entry.actor_is_bot === "true") {
    return ["bot", "bot account"];
  }
  const agent = AGENT_RE.exec(userAgent);
  if (agent) {
    return ["agent", `AI agent "${agent[1]}" driving the GitHub CLI`];
  }
  const appId = entry.oauth_application_id;
  if (Object.hasOwn(AGENT_OAUTH_APPS, appId)) {
    return ["agent", `AI agent "${AGENT_OAUTH_APPS[appId]}" using its OAuth app`];
  }
  if (userAgent.startsWith("GitHub CLI")) {
    return ["gh-cli", "GitHub CLI"];
  }
  if (Object.hasOwn(GITHUB_MOBILE_OAUTH_APPS, appId)) {
    return ["mobile", GITHUB_MOBILE_OAUTH_APPS[appId]];
  }
  if (accessType) {
    return ["api", `API client, ${accessType}`];
  }
  if (!userAgent.startsWith("Mozilla/")) {
    return ["api", "API client"];
  }
  return ["browser", "browser"];
}

function describeAuth(entry) {
  const accessType = entry.programmatic_access_type;
  if (!accessType) {
    return "browser session";
  }
  const appId = entry.oauth_application_id;
  if (appId == null) {
    return accessType;
  }
  if (appId === GITHUB_CLI_OAUTH_APP_ID) {
    return `${accessType} (GitHub CLI OAuth app)`;
  }
  if (Object.hasOwn(GITHUB_MOBILE_OAUTH_APPS, appId)) {
    return `${accessType} (${GITHUB_MOBILE_OAUTH_APPS[appId]} OAuth app)`;
  }
  if (Object.hasOwn(AGENT_OAUTH_APPS, appId)) {
    return `${accessType} (OAuth app ${appId} of the agent ${AGENT_OAUTH_APPS[appId]})`;
  }
  return `${accessType} (OAuth app ${appId})`;
}

// The agents that have a label of their own, and for each one, the names
// that the audit log has for it. A name in the audit log can also have more
// after a "_", as in "claude-code_2-1-341_agent". The label of an agent is
// the label prefix from the options and its name here, such as
// "agent:claude-code". Every other agent gets the label for OTHER_AGENT.
// UNKNOWN_LABEL_NAMES, below, has the labels for when no agent is named.
//
// A label is only ever made from the names here. The name in the audit log
// is chosen by the client, and can be any text.
//
// A label has to exist in a repository before it is added. So when an agent
// is added here, create its label in the repositories that are labeled.
const AGENT_LABEL_NAMES = {
  antigravity: ["antigravity"],
  "claude-code": ["claude-code"],
  codex: ["codex"],
  copilot: ["copilot-cli", "github_copilot_vscode"],
  devin: ["devin"],
  "hermes-agent": ["hermes-agent"],
  instinct: ["instinct"],
  opencode: ["opencode"],
  pi: ["pi"],
};
const OTHER_AGENT = "other";

// The name in the label for an agent, from its name in the audit log, which
// is what agentName() returns.
function agentLabelName(agent) {
  if (typeof agent === "string") {
    for (const [name, aliases] of Object.entries(AGENT_LABEL_NAMES)) {
      if (aliases.some(alias => agent === alias || agent.startsWith(`${alias}_`))) {
        return name;
      }
    }
  }
  return OTHER_AGENT;
}

// The name of the agent that an audit log entry is from, or null.
function agentName(entry) {
  const agent = AGENT_RE.exec(entry.user_agent || "");
  if (agent) {
    return agent[1];
  }
  const appId = entry.oauth_application_id;
  return Object.hasOwn(AGENT_OAUTH_APPS, appId) ? AGENT_OAUTH_APPS[appId] : null;
}

function summarize(entry) {
  const [kind, description] = classify(entry);
  return {
    kind,
    description,
    agent: agentName(entry),
    auth: describeAuth(entry),
    userAgent: entry.user_agent,
  };
}

// The kinds of clients, other than agents, whose pull requests get a label,
// and the name in the label for each. The audit log does not say whether an
// agent or a person used these clients. They get a label because a pull
// request that was not opened in a browser or the mobile app was most often
// opened by an agent: one that drives a version of the GitHub CLI from
// before it said so, or one that uses the API itself.
const UNKNOWN_LABEL_NAMES = {
  "gh-cli": "unknown-cli",
  api: "unknown-api",
};

// Pull requests opened by these kinds of clients are reported to the
// background service worker. It adds a label to them on GitHub, if that is
// turned on in the extension's options. See labeler.js, and increase its
// CLASSIFICATION_VERSION when this or classify() changes what is reported.
const REPORTED_KINDS = new Set(["agent", ...Object.keys(UNKNOWN_LABEL_NAMES)]);

// The name in the label for a pull request, from the kind of client that
// opened it, which has to be one of the REPORTED_KINDS, and for an agent,
// its name in the audit log.
function labelName(kind, agent) {
  return Object.hasOwn(UNKNOWN_LABEL_NAMES, kind) ? UNKNOWN_LABEL_NAMES[kind] : agentLabelName(agent);
}

// Every name that a label can have.
function labelNames() {
  return [...Object.keys(AGENT_LABEL_NAMES), OTHER_AGENT, ...Object.values(UNKNOWN_LABEL_NAMES)];
}
const PR_KEY_RE = /^pr:https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/;

function parseEntries(doc) {
  const entries = [];
  for (const table of doc.querySelectorAll("table.entry-details-table")) {
    const entry = {};
    for (const row of table.querySelectorAll("tr")) {
      const header = row.querySelector("th");
      const cell = row.querySelector("td");
      if (!header || !cell) {
        continue;
      }
      let value = cell.textContent.trim();
      if (value === "nil" && cell.querySelector("em")) {
        value = null;
      }
      entry[header.textContent.trim()] = value;
    }
    entries.push(entry);
  }
  return entries;
}

async function fetchPage(org, query, after) {
  const params = new URLSearchParams({ q: query });
  if (after) {
    params.set("after", after);
  }
  const url = `${GITHUB}/organizations/${org}/settings/audit-log/results?${params}`;
  const response = await fetch(url, { credentials: "include", redirect: "manual" });
  if (response.status === 404) {
    throw new AuditLogError("no-access", `You are not an owner of ${org}.`);
  }
  if (response.type === "opaqueredirect") {
    throw new AuditLogError("reauth",
      `GitHub redirected the ${org} audit log request. Open the audit log ` +
      "and sign in or confirm access if asked.");
  }
  if (response.status !== 200) {
    throw new AuditLogError("http",
      `GitHub returned HTTP ${response.status} for the ${org} audit log.`);
  }
  const text = await response.text();
  const doc = new DOMParser().parseFromString(text, "text/html");
  const entries = parseEntries(doc);
  if (!entries.length && !text.includes(RESULTS_MARKER)) {
    throw new AuditLogError("reauth",
      `GitHub returned a page that does not look like ${org} audit log ` +
      "results. Open the audit log and confirm access if asked. The audit " +
      "log page layout may also have changed.");
  }
  let older = null;
  for (const link of doc.querySelectorAll(".pagination a[href]")) {
    if (link.textContent.trim() === "Older") {
      older = new URL(link.getAttribute("href"), GITHUB).searchParams.get("after");
    }
  }
  return { entries, older };
}

if (typeof module !== "undefined") {
  module.exports = {
    AGENT_LABEL_NAMES, AuditLogError, ENTRY_FIELDS, OTHER_AGENT, PR_URL_RE,
    REPORTED_KINDS, UNKNOWN_LABEL_NAMES, agentLabelName, classify, entryKey,
    isoTime, labelName, labelNames, prNumber, recordFor, recordKey, summarize,
  };
}
