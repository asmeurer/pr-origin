# pr-origin

Report which client opened a GitHub pull request: a browser, the GitHub CLI,
an AI agent driving the GitHub CLI, or some other API client.

GitHub does not expose this on the pull request itself. It is only recorded
in the organization audit log, where every `pull_request.create` event carries
the `user_agent` and `programmatic_access_type` of the request. The audit log
REST and GraphQL APIs require GitHub Enterprise Cloud, so on other plans this
tool reads the HTML fragment that the audit log web page loads:

    https://github.com/organizations/ORG/settings/audit-log/results?q=...

That endpoint is undocumented and may change without notice. It only works
with the browser session cookie of an organization owner.

## Installation

The script is self-contained and runs under [uv](https://docs.astral.sh/uv/),
which installs its dependencies on first use. Symlink it onto your `PATH`:

    ln -s "$PWD/pr_origin.py" ~/.local/bin/pr-origin

The [GitHub CLI](https://cli.github.com/) must be installed and logged in. It
is used to look up the creation date of each pull request.

## Usage

Import your GitHub session cookie once, from a browser that is logged in to
github.com as an owner of the organization:

    pr-origin --from-browser

This reads Chrome by default. Name another browser to use it instead, for
example `pr-origin --from-browser firefox`. The supported names are listed in
`pr-origin --help`. The browser can stay open. The cookie is copied into the
system keychain and is never printed.

Chromium-based browsers encrypt their cookies with a key that is kept in the
macOS keychain, so macOS asks for your login password before the tool can read
it. Choosing "Allow" grants access for that one run. "Always Allow" lets the
Python interpreter read the browser's cookie key without asking again. Firefox
stores cookies unencrypted and does not prompt.

Run the same command again whenever the tool reports that the cookie has
expired.

Alternatively, `pr-origin --set-cookie` prompts for the value of the
`user_session` cookie for github.com, which you can copy from the browser
developer tools under Application > Cookies.

Then look up pull requests by number, `OWNER/REPO#NUMBER`, or URL:

    pr-origin 30548 30566
    pr-origin sympy/live#123
    pr-origin --json https://github.com/sympy/sympy/pull/30548

Bare numbers refer to `sympy/sympy` unless `--repo` is given. The exit status
is 1 if any pull request has no audit log entry.

`pr-origin --delete-cookie` removes the cookie from the keychain.

The session cookie grants full access to your GitHub account, including
without two-factor authentication. Treat it like a password.

### Offline mode

The audit log page has an Export button. With `--export`, the tool reads a
downloaded JSON export instead of querying github.com, and needs no cookie:

    pr-origin --export export-sympy-1790100396.json 30548

## Browser extension

The `extension/` directory is a Chrome extension that labels the pull
requests in GitHub's pull request lists, such as
https://github.com/sympy/sympy/pulls, with the client that opened them.
Pull requests opened via the API get a label such as `GitHub CLI` or
`agent: claude-code`. Hover over a label to see the user agent and the
authentication type. Pull requests opened in a browser or the GitHub mobile
app get no label, and ones with no audit log entry, usually because they are
older than the audit log retention period, are labeled `origin unknown`.

On a pull request page, the extension also labels the pull request
description, reviews, and review comments (the comments on lines of code, on
both the Conversation and Files changed tabs). Reviews and review comments are
only labeled when the audit log shows that they were created through the API.
An unlabeled review or review comment was usually posted in a browser or the
mobile app, but not always: GitHub logs no review submission for a review that is created
through the API together with its comments, and it can leave some of the
comments in a large API review out of the log. In one such review, only 24 of
the 49 comments were logged.

Issues and ordinary comments, on issues or on pull requests, are never
labeled. The audit log has no events for creating them.

To install it, open `chrome://extensions`, turn on Developer mode, click
"Load unpacked", and select the `extension` directory. When loaded unpacked,
the extension checks its files every second, and when they change it reloads
itself and the github.com tab that is showing in each window, so edits take
effect without another visit to `chrome://extensions`. Other github.com tabs
keep running the old version until they are loaded again. The extension needs no cookie setup. It reads
the same audit log page as the command line tool, using the GitHub session of
the browser, so it only labels pull requests in organizations that you are an
owner of. It skips other organizations, and checks them again a day later.

Each page of the list usually takes one or two audit log requests, and a pull
request page takes about one request per burst of review activity. Results
are cached in the extension's local storage, so anything that has already
been looked up is labeled immediately. If GitHub asks you to confirm access to
the audit log, the extension shows a notice with a link to the audit log page.
Confirm access there, then reload the page.

### Labeling pull requests opened by AI agents

The extension can also add a label on GitHub to the pull requests that the
audit log shows were opened by an AI agent, so that a bot without access to
the audit log can act on them. Those are the pull requests of the `agent`,
`gh-cli`, and `api` kinds [below](#classification): the ones opened by an
agent driving the GitHub CLI, the ones opened with a token for an OAuth app
that is known to be an agent's, and the ones opened with the GitHub CLI or
another client of the API where nothing names an agent. This is off by
default.

The label says which agent it was. It is a prefix, `agent:` unless it is
changed in the options, and the name of the agent:

| Label               | Names in the audit log                         |
|---------------------|------------------------------------------------|
| `agent:antigravity` | `antigravity`                                  |
| `agent:claude-code` | `claude-code`                                  |
| `agent:codex`       | `codex`                                        |
| `agent:copilot`     | `copilot-cli`, `github_copilot_vscode`         |
| `agent:devin`       | `devin`                                        |
| `agent:hermes-agent` | `hermes-agent`                                |
| `agent:instinct`    | none; known by its OAuth app                   |
| `agent:opencode`    | `opencode`                                     |
| `agent:pi`          | `pi`                                           |
| `agent:other`       | every other name                               |
| `agent:unknown-cli` | none; opened with the GitHub CLI               |
| `agent:unknown-api` | none; opened by another client of the API      |

The last two are for pull requests where the audit log names no agent. It
does not say whether an agent or a person used the client. Versions of the
GitHub CLI from before 2.89 never name the agent, and other clients of the
API rarely do, so most of these pull requests are opened by agents too, but
some are opened by a person who runs `gh pr create` by hand. Pull requests
opened in a browser or the mobile app, or by a bot account, get no label.

A name in the audit log can have more after a `_`, such as a version. The
names are in `AGENT_LABEL_NAMES` in `extension/auditlog.js`. A label is only
ever made from that list, because the name in the audit log is chosen by the
client and can be any text. A pull request gets one of these labels, and
none if it has one already. A label counts as one of these when it starts
with the prefix, in any case. So after the prefix is changed, the labels that
were added before only count if they start with the new prefix too.
[PLAN.md](PLAN.md) describes the policy that this is being built for, why it
is designed this way, and what is not built yet.
To set it up, open the extension's options: click "Details" for pr-origin on
`chrome://extensions`, then "Extension options".

| Mode    | What it does                                                       |
|---------|--------------------------------------------------------------------|
| Off     | Nothing. No requests are made.                                     |
| Dry run | Makes every check and records what it would label. Changes nothing. |
| On      | Adds the labels.                                                   |

Only the repositories listed in the options are labeled, and only pull
requests opened on or after the start date. Every label above must already
exist in the repository, except for a dry run; the options page lists them.
Closed and merged pull requests are labeled like open ones. A pull request
is skipped if any of these
labels was ever added to it or removed from it before, so a label that a
maintainer removes or replaces is not added back. At most 25 labels are
added in any 24 hours, unless that number is changed in the options. The
limit is there in case the classification or the audit log page ever goes
wrong, and can be raised for a while to label the pull requests of the past.
It is counted in each browser profile, so two owners who both run the
extension can each add that many. The options page lists everything that was
labeled, skipped, or failed.

While labeling is not off, the extension checks the audit log for new pull
requests every 10 minutes, whether or not a GitHub page is open. It reads
every pull request that was opened since its last check, so it does not
matter how many there were, whether they are still on the first page of the
pull request list, or how long Chrome was closed. A long time is read a week
at a time, and the extension keeps its place after each week. The pull
requests in the lists and pages that you open are also considered right
away.

For this, Chrome has to be running and signed in to GitHub as an owner of
the organization. When a check fails, the extension's toolbar button shows a
red "!", and the options page says why. The usual reason is that GitHub asks
you to confirm access to the audit log again. Clicking the toolbar button
opens the options page, which has a link to the audit log and a "Check now"
button.

Labels are added through the GitHub REST API with a token that you enter in
the options. Use a [fine-grained personal access
token](https://github.com/settings/personal-access-tokens) that can only
access the repositories to label, with the "Pull requests" repository
permission set to "Read and write" and no other permissions. The options
page has a link to GitHub's page for a new token that fills in the name, the
permission, and the owner of the first repository in the options as the
owner of the token. The repositories have to be chosen on that page. A
fine-grained token is for the repositories of one owner, and the extension
keeps one token, so the repositories to label all have to have the same
owner. Dry run mode
works without a token on public repositories, within GitHub's limit of 60
unauthenticated requests per hour, which is about 20 pull requests. The
token is kept in a database of the extension in the browser profile. The
database is not encrypted, but the scripts that the extension runs in GitHub
pages cannot read it. The token is only sent to api.github.com. The
browser's GitHub session is still only used to read the audit log.

## Classification

| Kind      | Meaning                                                                 |
|-----------|-------------------------------------------------------------------------|
| `browser` | Browser user agent with a normal web session                            |
| `mobile`  | GitHub mobile app for iOS or Android, using a token for its OAuth app   |
| `gh-cli`  | GitHub CLI                                                              |
| `agent`   | AI agent: the GitHub CLI run by one (the user agent has an `Agent/...` suffix), or a token for an OAuth app that is known to be an agent's |
| `api`     | Any other token-authenticated or non-browser client                     |
| `bot`     | Bot account such as Dependabot                                          |

Everything except `browser` and `mobile`, which are a person using GitHub's
website or mobile app, is reported as opened via the API. A request that uses
a token is classified as `api` even if it sends a browser user agent, or a
mobile app user agent with a token that is not for the mobile app.

The `Agent/...` suffix comes from the GitHub CLI itself, which detects agents
such as Claude Code, Codex, and OpenCode from their environment variables and
appends the agent name to its user agent.

Some agents use the API with a token for their own OAuth app instead of the
GitHub CLI. The audit log has the ID of the app, which comes from the token
and so cannot be chosen by the client, but not its name. The apps that are
known to belong to agents are listed in `AGENT_OAUTH_APPS`, in `pr_origin.py`
and in `extension/auditlog.js`.

## Tests

    uv run --with pytest --with requests --with beautifulsoup4 --with keyring --with rookiepy pytest

The tests use mocked audit log pages and a mocked browser and keychain. They
do not contact GitHub or read any real cookies.

The tests of the extension's labeling run under Node.js, with a mocked
GitHub API and audit log:

    node --test tests/test_auditlog.js tests/test_labeler.js tests/test_poller.js tests/test_token.js
