# Plan: a SymPy policy against pull requests opened by AI agents

This document records the plan that the labeling and polling features of the
browser extension are part of: what the goal is, what was found out, what the
design is, what is built, and what is still to be done or decided. It was
written on 2026-12-09. The facts about GitHub are as of that date.

## Goal

SymPy would adopt a policy that pull requests may not be opened by AI agents.
A person has to open the pull request themselves. The policy is about the act
of opening the pull request. Code written with the help of AI stays covered
by SymPy's existing policy on AI-generated code.

Pull requests that break the policy should be blocked automatically if that
is possible, and otherwise closed automatically by
[sympy-bot](https://github.com/sympy/sympy-bot).

## What was found out

### GitHub cannot block these pull requests

GitHub has no setting, rule, or hook that rejects a pull request based on how
it was opened. As of the changelog entries through 2026-10-28, the controls
that it does have are:

- turning pull requests off, or limiting them to collaborators
  ([2026-02-13](https://github.blog/changelog/2026-02-13-new-repository-settings-for-configuring-pull-request-access/));
- a limit on how many open pull requests a user without write access can
  have, with a bypass list
  ([2026-06-17](https://github.blog/changelog/2026-06-17-limit-open-pull-requests-for-users-without-write-access/)),
  for a whole organization
  ([2026-08-06](https://github.blog/changelog/2026-08-06-set-pull-request-limits-at-the-organization-level/)),
  counting drafts
  ([2026-10-08](https://github.blog/changelog/2026-10-08-draft-pull-requests-count-toward-pull-request-limits/)),
  and with exemptions by account age or merged pull requests
  ([2026-10-28](https://github.blog/changelog/2026-10-28-pull-request-limits-exempt-contributors-by-age-or-history/)).

So enforcement has to close pull requests after they are opened.

### How a pull request was opened is only in the audit log

The pull request itself does not say which client opened it. The
`performed_via_github_app` field of the REST API was empty for every recent
SymPy pull request that was checked. Only the `pull_request.create` event in
the organization audit log has the user agent and the type of token.

For the sympy organization, which is on the Team plan, the audit log can only
be read on its web page, by an organization owner:

- the REST endpoint `GET /orgs/sympy/audit-log` returns 404, also with a token
  that has the `read:audit_log` scope;
- the GraphQL `auditLog` field returns `PLAN_NOT_SUPPORTED`;
- custom organization roles, which have a "View organization audit log"
  permission, are "not available for the sympy organization", and no
  predefined role includes it.

The audit log API is for organizations on GitHub Enterprise Cloud. There it
needs an organization owner and a token with the read-only `read:audit_log`
scope. Whether its results include the user agent and the token type was not
checked.

### There is no token that could be given to a bot

Because the API is not available, an automated system that reads the audit
log would have to hold the browser session of an organization owner. A
session cannot be limited to reading the audit log. Whoever has it can do
what the owner can do on the website, which includes merging and pushing to
`sympy/sympy`. Sessions also expire, and GitHub sometimes asks the owner to
confirm access to the audit log again, which an unattended service cannot
answer.

sympy-bot is a web service on Render that receives webhooks and deploys on
every push to its repository. It holds a token with only the `public_repo`
scope. An owner's session should not be put there, or on any other server.

### What the audit log shows

From an export of the `pull_request.create` events of `sympy/sympy`, 1,548
pull requests from 2025-09-23 to 2026-09-22. The few that are not shown were
opened by a bot account.

| Period                 | Pull requests | Browser or mobile app | GitHub CLI, tagged as an agent | GitHub CLI, not tagged | Other API clients |
|------------------------|---------------|-----------------------|--------------------------------|------------------------|-------------------|
| Sep 2025 to Jan 2026   | 456           | 449 (98.5%)           | 0                              | 1                      | 2                 |
| Aug to Sep 22, 2026    | 263           | 164 (62%)             | 39 (15%)                       | 51 (19%)               | 7 (3%)            |

- The GitHub CLI has added `Agent/NAME` to its user agent since version 2.89,
  released 2026-03-26, when it finds the environment variables of a known
  agent. Of the 131 pull requests from the GitHub CLI without the tag, 99
  came from older versions. So "not tagged" means unknown, not a person.
- A year earlier, almost no pull request was opened outside of a browser.
  The rise of the share that is not from a browser is therefore probably
  mostly agents. This is an inference.
- Some of the other API clients name themselves in their user agent, such as
  the GitHub MCP server and scripts with "agent" or "pipeline" in their
  names.
- The tag is not proof. The GitHub CLI's own source calls some of its signals
  low-confidence, and a person who runs the GitHub CLI by hand in a shell
  that an agent started is probably tagged as well.

### Agents follow AGENTS.md

Since 2026-10-31, the `AGENTS.md` file of `sympy/sympy` has told agents to
start the title of a pull request that they open with 🤖. From 2026-11-01 to
2026-12-08, 133 of the 608 pull requests opened had such a title, from 30
accounts. This is public data. It shows that agents read and follow the file,
but not how many of them do, which would need the audit log for the same
period.

## Design

No single measure is enough, so there are four.

1. **Prevent.** Change `AGENTS.md` in `sympy/sympy` to tell agents not to
   open pull requests there, and to push the branch and give the user the
   link to open it themselves instead. This is the only measure that stops a
   pull request from being opened. The pull requests of agents that follow it
   arrive opened in a browser and unmarked, so the AI disclosure section of
   the pull request template stays necessary.

2. **Close pull requests with a 🤖 title, while they still come.** Forks with
   the old `AGENTS.md` keep sending them. sympy-bot can act on the title
   alone, without any private data. This stops being useful as forks pick up
   the new file.

3. **Limit the number of open pull requests.** GitHub's own limit for users
   without write access deals with floods from single accounts, whoever
   opened the pull requests.

4. **Enforce from the audit log, in two separate halves.**

   - The **reader** is this extension, in the browser of an organization
     owner. It reads the audit log with the session that the browser already
     has, so no credential is copied anywhere. The only thing that it does on
     GitHub is add a label to the pull requests that the audit log shows were
     opened by an agent. The label says which agent, such as
     `agent:claude-code`, or `agent:other` for an agent that has no label of
     its own. Since 2026-12-14, a pull request that was opened with the
     GitHub CLI or by another client of the API, where the audit log names
     no agent, gets `agent:unknown-cli` or `agent:unknown-api`. It does that
     with a fine-grained token that can only write to the pull requests of
     that repository.
   - The **actor** is sympy-bot. When a label that starts with `agent:` is
     added, other than the two for an unknown agent, for which what it does
     is not decided, it posts a comment that explains the policy and closes the pull
     request. It needs no new secret, and never sees the audit log. The
     label is also how it knows which agent to name in the comment.

   A maintainer can add one of the labels by hand, which is how pull requests
   that the audit log does not catch can be handled.

   The labels were a single one, `opened-by-agent`, until 2026-12-14. One
   label for each agent was chosen so that the bot can say which agent it
   was without a second way to pass that from the extension. The names in
   the labels are a fixed list, the README has it, because the name in the
   audit log is chosen by the client. An agent that is not in the list has
   to be added to it, and its label created, before it gets a label of its
   own.

Enforcement from the audit log is eventual, not immediate. A pull request is
labeled when a browser with the extension is next running, which can be hours
later.

### Safeguards

In the extension, which are built:

- Labeling is off by default, and has a dry run mode that records what it
  would label and changes nothing.
- Only the listed repositories, and only pull requests opened on or after a
  start date.
- Closed and merged pull requests are labeled like open ones, since
  2026-12-14, so that the labels say which agent opened every pull request.
  sympy-bot has to leave a pull request alone that is already closed or
  merged when it is labeled.
- A label is never added twice. A pull request that any `agent:` label was
  ever added to or removed from is skipped, so the label stays off when a
  maintainer removes it or replaces it with another, even when several
  owners run the extension, and when the label for its agent changes.
- At most 25 labels in any 24 hours. The number is a setting, so that it
  can be raised for a while to label the pull requests of the past, and it
  should be back at a low number before sympy-bot acts on the labels. It is
  counted in each browser profile, so it does not limit several owners
  together. The limit in sympy-bot, below, is the one that covers everyone.
- A label is not added if labeling was turned off, or its settings were
  changed, while the pull request was being checked. The last check is
  right before the request that adds the label, so turning labeling off
  applies from the next pull request. A request that is being sent at that
  moment is not taken back.
- Adding a label requires that the label already exists in the repository.

In sympy-bot, which are not built:

- Act only once on a pull request, and never close one again after a
  maintainer has reopened it.
- Do not act on pull requests opened before the policy took effect.
- Limit the number of pull requests closed in a day.
- Do not put the user agent, or any other text from the audit log, in the
  comment.
- Write the comment for the agent as well as the person, since the agent
  usually reads it: do not open the pull request again, and tell the user to
  open it in a browser.

## Status

| Part                                                | State                                         |
|-----------------------------------------------------|-----------------------------------------------|
| Looking up and showing how a pull request was opened | Built: `pr_origin.py` and the extension       |
| Extension adds the label                            | Built; on for `sympy/sympy` since 2026-12-14  |
| Extension checks the audit log on a timer           | Built, runs when labeling is not off          |
| Dry run on `sympy/sympy`                            | Ran from 2026-12-08 to 2026-12-14             |
| Adding a label for real                             | Done: 286 pull requests on 2026-12-14         |
| The twelve `agent:` labels in `sympy/sympy`         | Created on 2026-12-14                         |
| sympy-bot closes labeled pull requests              | Not built                                     |
| sympy-bot closes pull requests with a 🤖 title      | Not built                                     |
| New `AGENTS.md` text                                | Not written                                   |
| Policy text, and its discussion in the project      | Not written                                   |
| Limit on open pull requests                         | Not set                                       |

What has been checked in a real browser:

- The audit log can be read from the extension's offscreen page, without a
  GitHub tab. Chrome sends the GitHub session with requests that the
  extension makes from its own pages.
- The timer works. The extension made 118 checks in the first 23 hours. None
  of the failures that were looked at were GitHub asking to confirm access
  to the audit log.
- The dry run finds agent-opened pull requests and records them as "Would
  add the label".
- Labeling for real works. On 2026-12-14, with the start date at the start
  of the audit log, which keeps 180 days, and the cap raised to 300, one
  check labeled all 286 pull requests since 2026-06-18 that the audit log
  shows an agent opened, open, closed, and merged, in 11 minutes and without
  an error:
  109 `agent:claude-code`, 98 `agent:antigravity`, 23 `agent:codex`, 21
  `agent:opencode`, 14 `agent:copilot`, 7 `agent:instinct`, 5
  `agent:hermes-agent`, 5 `agent:devin`, 3 `agent:pi`, and 1 `agent:other`.

## Next steps

1. The dry run is done. It ran from 2026-12-08 to 2026-12-14, and labeling
   is on since then. Still to do: compare the pull requests that were
   labeled with what a maintainer would have flagged.
2. Export the audit log again, and compare the pull requests that it shows
   were opened by agents since 2026-11-01 with the ones that have a 🤖
   title. This gives the share of agents that follow `AGENTS.md`, which is
   how much the new `AGENTS.md` text can be expected to prevent.
3. Make the decisions below.
4. Write the policy and the new `AGENTS.md` text, and discuss them in the
   project.
5. Add to sympy-bot: closing on a label that starts with `agent:`, except
   `agent:unknown-cli` and `agent:unknown-api` until it is decided what
   happens for those, and
   closing on a 🤖 title.
6. Extend the classification: count the API clients that name themselves as
   agents, and decide which `Agent/` names are reliable enough to act on.
   The first OAuth app of an agent, 3472212, which is taken to be Instinct,
   is classified as an agent since 2026-12-14. It opened 7 of the 145 pull
   requests of December 8 to 14.
7. Done on 2026-12-14: the labels are created, a token is entered, and
   labeling is on. The pull requests of the past are labeled too, so the
   day that the policy takes effect has to be a rule in sympy-bot, and not
   the start date of the labeling. Still to do: set the cap back to 25
   before sympy-bot acts on the labels.

## Decisions to make

- **What the rule covers.** Decided on 2026-12-14 for the labels: every
  pull request that was not opened in a browser or the GitHub mobile app, or
  by a bot account, gets a label. The ones where the audit log names no
  agent get `agent:unknown-cli` or `agent:unknown-api`. Of the 1,461 pull
  requests from 2026-06-18 to 2026-12-14, that is 203 and 92, next to 287
  that name an agent. These two labels are also on pull requests of people
  who ran `gh pr create` by hand, so what sympy-bot does for them is still
  to decide. It can treat them differently from the labels that name an
  agent, because they have their own names. The choice was between only
  pull requests that are tagged as
  opened by an agent, or every pull request that was not opened in a browser
  or the GitHub mobile app. The tag is reported by the client, and is absent
  from old versions of the GitHub CLI and from other clients. The type of
  token is recorded by GitHub and cannot be left out. Acting on the tag alone
  would have covered 39 of the 97 pull requests that were not opened in a
  browser in August and September 2026. A possible middle way is to write the
  rule as "opened by a person on github.com or in the mobile app", close the
  ones that identify themselves as agents from the first day, and only label
  the rest for a few weeks before closing them too.
- **Whether members are exempt.** Members of the organization opened 95 of
  the 608 pull requests from 2026-11-01 to 2026-12-08, and some of them use
  the GitHub CLI by hand.
- **Who can trigger a close.** Anyone with triage access can add a label.
  sympy-bot can act on the label from anyone, or only from a list of owners,
  which would keep "the audit log says so" to the people who can read it.
- **When the policy takes effect**, and that pull requests opened before
  then are left alone.
- **What the policy says about detection.** The audit log is private to the
  owners. The policy should say that maintainers can see which client opened
  a pull request and that this is used to enforce it, and that getting around
  it on purpose is a violation in itself.

## Known limits

- **It can be avoided.** The tag depends on the client reporting it. An agent
  that drives a real browser looks like a person. These cases are left to the
  policy text and to maintainers adding the label by hand.
- **It can be wrong.** See above about the tag. The comment that closes a
  pull request should say how to fix it, and not accuse.
- **It needs an owner's browser.** Chrome has to be running and signed in to
  GitHub as an owner of the organization. More than one owner can run the
  extension.
- **GitHub can ask to confirm access to the audit log.** Checks then fail
  until the owner does. The extension's toolbar button shows a "!".
- **The audit log page is undocumented.** It can change without notice, and
  the extension stops finding entries when it does.
- **A label that is added by hand at the same moment is not seen.** The
  extension reads the labels of a pull request and then adds its own, and
  GitHub has no way to add a label only if none is there. A maintainer who
  adds an `agent:` label in the seconds between the two leaves the pull
  request with both.
- **How late events can appear in the audit log is not known.** Each check
  reads the previous six hours again. An event that appears later than that
  is missed.
- **The token is stored unencrypted** in the browser profile, in a database
  of the extension that the scripts it runs in GitHub pages cannot read.
  This is why it is limited to the pull requests of the labeled
  repositories.
- **Without a token, a dry run is limited** to 60 requests to the GitHub API
  per hour.

## Alternatives that were rejected

- **A server that holds an owner's session**, on Render, in GitHub Actions,
  or anywhere else. See "There is no token that could be given to a bot".
- **A second owner account only for the bot.** It limits the damage to the
  sympy organization, but that account can still do everything an owner can.
- **GitHub Enterprise Cloud**, where the audit log API and a role that can
  only read the audit log exist. This is the clean way to run without a
  browser, but the organization would have to be on that plan. It is worth
  asking GitHub about, together with asking them to expose how a pull request
  was opened.
- **Limiting pull requests to collaborators.** It blocks the contributors
  that the project depends on.
