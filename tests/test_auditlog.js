/*
 * Tests for the names of agents in extension/auditlog.js. Run them with
 *
 *     node --test tests/test_auditlog.js
 */
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const auditlog = require("../extension/auditlog.js");

function entry(userAgent, appId = null) {
  return {
    action: "pull_request.create",
    user_agent: userAgent,
    programmatic_access_type: "OAuth access token",
    oauth_application_id: appId,
    actor_is_bot: "false",
  };
}

// Every form of agent name that the audit log of sympy had up to December
// 2026, with one or two of the versions of each.
const SEEN = {
  "claude-code_2-1-341_agent": "claude-code",
  "claude-code_2-1-266_agent": "claude-code",
  antigravity: "antigravity",
  opencode: "opencode",
  codex: "codex",
  github_copilot_vscode_agent: "copilot",
  "copilot-cli": "copilot",
  "hermes-agent": "hermes-agent",
  "devin_3000-14-30821_agent": "devin",
  pi: "pi",
};

test("the agents that were seen have labels of their own", () => {
  for (const [agent, name] of Object.entries(SEEN)) {
    const summary = auditlog.summarize(entry(`GitHub CLI 2.103.3 Agent/${agent}`));
    assert.equal(summary.kind, "agent");
    assert.equal(summary.agent, agent);
    assert.equal(auditlog.agentLabelName(summary.agent), name, agent);
  }
});

test("an agent that is known by its OAuth app has a label of its own", () => {
  const summary = auditlog.summarize(entry("Go-http-client/2.0", "3472212"));
  assert.equal(summary.kind, "agent");
  assert.equal(auditlog.agentLabelName(summary.agent), "instinct");
});

test("every other name is an other agent", () => {
  for (const agent of [
    // Agents that the GitHub CLI knows, and that were not seen.
    "amp", "gemini-cli", "cursor", "cursor-cli", "kiro",
    // Names that only start like one that has a label.
    "pixel", "pi-agent", "claude-codex", "codex-cli", "Claude-Code", "devin2",
    // Names of properties of objects.
    "constructor", "__proto__", "toString",
    // Not names.
    "", null, undefined, 7, {}, ["pi"],
  ]) {
    assert.equal(auditlog.agentLabelName(agent), "other", String(agent));
  }
});

test("every name for a label is a short plain one", () => {
  for (const name of [...Object.keys(auditlog.AGENT_LABEL_NAMES), auditlog.OTHER_AGENT]) {
    assert.match(name, /^[a-z0-9-]{1,30}$/);
  }
});
