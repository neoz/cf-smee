# AGENTS.md

Instructions for coding agents working in this repository.

## Change workflow

Every bug and every feature goes through its own issue, its own branch and its own pull request. Never put two changes in one branch or one pull request, even small or related ones: each gets the full flow below. A second bug or feature found while working on the first gets its own issue and waits for its own branch. The steps are the same for both; where they differ, the step says so.

### 1. Analyse

- For a bug: reproduce it, or show from logs or code exactly how it happens. Find the root cause and name it with `file:line`. Fix causes, not symptoms.
- For a feature: say what is missing, seen from the user or the system, and show with `file:line` how the code behaves today and where the change goes. Settle the open design decisions with the person who asked before writing code; when there are several, write them up in `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md` and link it from the issue.
- Note the impact (who sees it, how often, what goes wrong or what it enables) and the change you propose.

### 2. Create the issue

Create one GitHub issue before writing any code, labelled `bug` for a bug and `enhancement` for a feature:

```sh
gh issue create --title "<what is wrong or missing, in one line>" --body "<body>" --label <bug|enhancement>
```

The body has these sections:

- **Problem**: what goes wrong or what is missing, seen from the user or the system.
- **Root cause** (bug) or **Current behaviour** (feature): the cause, or how the code works today, with `file:line`.
- **Impact**: who is affected and how badly, or who gains and how.
- **Proposed fix** (bug) or **Proposed change** (feature): the change you intend to make, and what it does not change.
- **How to verify**: the tests that will prove the change.

### 3. Create the branch

Branch from an up-to-date `master`, named after the issue: `fix/` for a bug, `feat/` for a feature.

```sh
git checkout master && git pull --ff-only
git checkout -b <fix|feat>/<issue-number>-<short-slug>
```

### 4. Test, then change

- Write the test first and run it to see it fail: for a bug, a test that reproduces the bug and fails for the reason in the issue; for a feature, tests for the new behaviour that fail because it does not exist yet.
- Make the smallest change that fixes the root cause or adds the feature; touch nothing the issue does not need.
- Update `README.md` only when the behaviour it describes changes; a feature documents what it adds.
- Before committing, both must pass:

```sh
npm test
npm run typecheck
```

  When the change touches `client/`, its tests must pass too: `cd client && npm test`.

### 5. Commit and open the pull request

- Commit messages are in English, in the imperative, and describe the change (for example `Keep the viewer reconnecting when the probe fetch fails`). End the message with `Refs #<issue-number>`.
- Push the branch and open a pull request into `master` that closes the issue:

```sh
git push -u origin <fix|feat>/<issue-number>-<short-slug>
gh pr create --head <fix|feat>/<issue-number>-<short-slug> --base master \
  --title "<same line as the commit>" --body "<summary, testing, Closes #<issue-number>>"
```

- The pull request description says what changed and how it was tested, and ends with `Closes #<issue-number>`.
- Do not merge the pull request yourself; a person reviews and merges it.

## Conventions

- Everything in the repository is in English: code, comments, names, commit messages, issues and pull requests.
- No emoji in code, strings or data.
- Never commit secrets: `.dev.vars` is ignored and stays that way.
- No attribution lines in commits, issues or pull requests.
