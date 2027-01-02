# dsh-agent-notes

**English** | [中文](README.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Turn "why we changed it this way and what we gave up" into **mechanically checked** decision notes inside a repository, delivered as a DeepSeek Harness plugin.

> The method is distilled from [czm15053/write-notes-like-deepseek](https://github.com/czm15053/write-notes-like-deepseek), which in turn distills the `.agents/notes/` practice of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).
> This plugin packages that method as a native DSH plugin: a skill, on by default, real gates, and upstream merging.

## What it solves

Code can express *how the system currently runs*; it cannot express **why it must run that way, and what was given up**. So every new session will:
"optimize away" an awkward-looking block that was deliberately written that way to avoid a deadlock; punch through global structure to satisfy a local need; and re-propose a design already proven to run out of memory three months ago.

This plugin makes the rules **hard to walk around**: same repository as the code, same change, mechanically checked, old decisions sealed with a tamper-evident hash.

## Install

DSH may activate a new installation immediately. By default, the plugin checks online at load time
and can write changes to `skills/agent-notes/`. **A local `link:` points at your checkout, so the updater
can modify source files there.** To prevent even the first automatic check, set the override below before adding the plugin.

### Optional: turn off automatic skill updates

The plugin has no configuration form. Back up the current profile’s `cordis.patch.yml` (locate the profile
with `DSH_PROFILE_DIR` in a DSH-launched shell). Override the plugin row by `id`, without `insert`.
Do not edit the file in the plugin package. This is one list entry. If the list is empty, replace `[]`
with this example; otherwise keep the other entries:

```yaml
- id: agent-notes
  config:
    autoUpdate: false
```

If an override already exists, edit it and restate all keys you need: `config` is replaced as a whole,
not deep-merged. DSH may warn that the row is missing until the bundle is enabled. Verify afterwards;
overrides in `DSH_HOME` and command-line `--patch` overlays take precedence.

### Add and verify

**Local directory**: before adding it, run this with Node.js ≥ 22.19 and npm in the plugin checkout root,
not the target project or DSH profile:

```sh
npm ci --omit=dev
```

For development or tests, use `npm ci` instead. Both rebuild `node_modules`. DSH uses the linked directory’s
own dependencies. Select the directory in **Plugins → Add plugin**, or skip local setup and use the **GitHub source**:

```
github:iuuuuuuuu/dsh-agent-notes
```

1. Confirm that bundle `@iuuuuuuuu/agent-notes` and plugin row `agent-notes` are enabled. With hot reload, wait
   for the configuration to take effect. Restart the host if hot reload is unavailable or DSH requests it.
2. Start a new session in a local project with non-archived notes. Run `/agent-notes status` to check the notes root.
   If you opted out, look for `内置技能自动更新：关` or check for `autoUpdate: false` in `agent_notes_status`.
3. **Status alone does not exercise query dependencies.** In a session with notes enabled, ask the agent to
   call `agent_notes_search` for a known note. In this plugin’s source checkout, `{"query":"note-knowledge"}` should return
   `ok: true` with `2026-12-31-note-knowledge.md` in `items`. Pass that entry’s `id` and `section: "decision"`
   to `agent_notes_read` and check the decision text.

## Usage

```
/agent-notes                 Show switch and note-tree status
/agent-notes on              Enable for this session (persisted across reloads)
/agent-notes on --global     Change the global default (all sessions without an override)
/agent-notes reset           Clear this session's override, returning to the global default
/agent-notes init            Scaffold .agents/notes in the current repository
/agent-notes gate            Run the real gates (also: gate tree / gate format / gate archived)
/agent-notes check-update    Check the bundled skill online without installing changes
```

### Session controls

The default `mode: auto` adds a short policy for projects with a note or matching skill and one line
of guidance elsewhere. Use `always` or `off` to force or disable it. When mode is omitted, legacy
`enabled: true/false` maps to always/off. Session `on/off` overrides global settings, which override
plugin config. `reset` restores inheritance; `reset --global` restores config. Use `/agent-notes help`
for commands. There is no composer button.
A failed write does not change the session override. The global view shows the current saved value,
not each intermediate result of concurrent commands.

```
/agent-notes off --global
/agent-notes on --global
```

### The board follows the repository

The Notes tab appears for a matching project skill or notes in the repository’s worktrees.
An empty notes directory is not enough. This is independent of policy settings. The host checks
for a first note while visible, pauses in the background and retries timed-out requests.

### Notes board: sources and refresh

The conversation and sidebar tabs use the built-in board. Search, filter or follow a link to open a note.
Plain inline links support queries, percent encoding and one level of paired parentheses in filenames.
For spaces, use `%20` instead of enclosing the path in angle brackets.
Links to `.zh.md` translations open the main note; translations have no separate card.
Resetting the directory clears the global search but preserves the local pitfalls filter.
For identical paths, the current worktree wins. The drawer lists sources, distinguishing copies
from different contents. Code comments can be copied only for the default root of the current
worktree. An empty project never restores a browser directory or loads sample notes.

While visible, the board checks a content fingerprint about every four seconds. Only changes
require the full display data. Returning triggers an immediate check; failures preserve the view
and show retry feedback. The in-memory index is disposable; Markdown is authoritative. The host
accepts an absolute client directory only while the session is loading, never for a remote or invalid worktree.

### Search, related decisions and maintenance

The `agent-notes` skill loads on demand. `agent_notes_gate` runs real checks and `agent_notes_status`
reports state. Five read-only tools are scoped to active local projects in automatic or explicit on mode:

- `agent_notes_search` matches space-separated `query` terms and optional `lifecycle` and `cls` filters. Archives are opt-in.
- `agent_notes_read` takes an `id` from the results and an optional `section`, such as `decision`. Each page loads only that note. Section reads preserve first-line indentation.
- `agent_notes_related` ranks repository-relative `files` by full path before topic words.
- `agent_notes_assess` takes a `query` and `files`, suggests create, update, reference or skip, and lists up to three candidates. Workers send evidence to the lead for a single ownership decision.
- `agent_notes_health` flags potential duplicates, proposals at least 90 days old, missing sources, empty templates, supersession and conflict wording for human review only.

Use `offset` and `limit` to page by item or by character. Related and assess use staged, unstaged and
untracked Git paths when `files` is omitted. Outside Git or beyond 128 paths, supply explicit batches.
These tools never write, archive or change gate outcomes.

Prose can cite paths such as `src/入口.ts` and `lib/core.ts` side by side. Use inline code or a
Markdown link if a path contains spaces or its boundaries are ambiguous.

Successful source reads can trigger history hints for exact paths, prioritizing rejected options,
supersession and compatibility. At most three hints per live session go through the host inbox with
identifiers and titles, not source or note bodies. Set `reminders: false` to mute them, `injectPolicy: false`
to disable policy and hints, or `registerTools: false` to disable tools.

### Which repository the tools act on

Commands and tools use the session’s current directory and the nearest enclosing Git root.
Gates and counts cover the active checkout; the board can merge other worktrees. Same-directory
references use full note identities. `agent_notes_gate` accepts an explicit `cwd`. A missing directory
never selects the host process directory, and remote sessions do not run on the local host.

`notesRoot` takes precedence over `AGENT_NOTE_ROOT`. Relative paths use the project root, or the selected
directory outside Git. An override limits the board to that root. Existing notes are not moved automatically.
Use an absolute path to share a directory across projects.
For standalone projects, update `tools/verify-notes.mjs` too. The new entry point resolves relative
paths against the project even when `DSH_AGENT_NOTES_LIB` selects an older library.

### The target repository need not be a Node project

Notes are Markdown. Plugin gates run under the host runtime (`process.execPath`), without installing
dependencies in the target project or looking up Node on `PATH`. The local install steps above apply
only to the **linked plugin checkout**. A project running `scripts/*.ts` directly in its own CI still needs Node.

### Zero notes is not a pass

The gates can only return green after verifying **at least one note**:

| Situation | Result |
|---|---|
| `.agents/notes` does not exist | `passed: false`, `reason: NO_NOTES_TREE` |
| Directory exists but has no notes | `passed: false`, `reason: NO_NOTES_YET` |
| Notes exist and all comply | `passed: true`, `noteCount` is the real count |
| Notes exist but violate rules | `passed: false`, `exitCode: 1` plus diagnostics |

The three underlying verify scripts all `exit 0` on an empty directory and print
`ok: 0 note(s) verified`. That is true in the sense of "the script found no fault",
but empty in the sense of "are my notes compliant" — **nothing verified is not the
same as verified**. The plugin therefore checks before spawning the script, so an
empty set can never be reported as a pass. The return value always carries
`noteCount` so you can tell the two apart.

## What a note looks like

The path *is* the state; there is no index file:

```
.agents/notes/{lifecycle}/{class}/yyyy-mm-dd-topic.md
```

| lifecycle | meaning |
|---|---|
| `proposed/` | A proposal that has not shipped |
| `implemented/` | Shipped, kept current with the code |
| `rejected/` | Deliberately declined; kept only while it prevents a repeat mistake |
| `archived/` | Sealed with a SHA-256 digest, append-only |

The class set is closed (six): `feature`, `bug-fix`, `simplification`, `architecture`, `process`, `testing`.

## Gates: the exit code is the verdict

```sh
npm run notes:gate
npm run notes:coverage
npm run notes:supersession
```

The first checks for a nonempty tree, format, and archive seals. The others check coverage and new
note relations in the index. With `--range`, coverage checks the sources, configuration and `Note-Ref`
of each commit. A later note cannot cover an earlier omission. `noteDirs` can specify multiple roots;
an explicit `--config` takes precedence for coverage checks.
Under the default root, directory documentation, designated guides and `.zh.md` translations do not
count as decisions for either same-commit coverage or `Note-Ref`.
For links to translations, the relation check looks up the main note in the same snapshot. The tree
check requires the actual linked file, including a translation. It strips the query and fragment,
then decodes the path once.

Ordinary documents and self-links are not other decisions. Use `Independent: <reason>` only for an
independent decision. Wire CI in each project; upstream scripts that check existing notes do not require a nonempty tree.

## Upstream merging

Bundled content comes from a pinned upstream commit and can be checked and merged:

```sh
npm run sync:latest                     # per-file compare against the upstream default branch
node tools/sync-upstream.mjs --auto     # resolve upstream HEAD and update the local copy (implies --yes)
node tools/sync-upstream.mjs --check    # compare with the pinned commit only, zero writes
node tools/sync-upstream.mjs            # show differences; may update the manifest on a match
node tools/sync-upstream.mjs --yes      # actually overwrite the bundled copy and record the manifest
node tools/sync-upstream.mjs --ref <branch|commit>   # use another ref
```

### The two checks answer different questions

| Command | Question it answers | Can it go red? |
|---|---|---|
| `--check` | Do local files match the managed files at the pinned commit? | Missing or different files fail the check. It does not check later upstream commits. |
| `--latest` | Do known files on the upstream default branch match the local manifest digests? | Changes or missing files fail the check. It cannot discover new paths. |

Both checks use the network. `verify.yml` runs `sync:latest` on pushes to `main`, on PRs, daily and on
manual dispatch. It fetches each path in the manifest to avoid stale jsDelivr branch directory listings.
`--latest` exits `0` on a match, `1` on differences or `2` if comparison is unavailable. Both non-zero codes fail the job.

After merging, always re-run:

```sh
node --test tools/*.test.mjs && node tools/fault-injection.mjs
```

### The in-project copy: hint only, never modified behind your back (`/agent-notes sync-skill`)

Preview with `/agent-notes sync-skill`. Only use `--yes` after confirmation. Projects own their
copies; bundled updates do not change them. Both setup paths preserve execution fixes and skip
unknown local edits, extra files and the private plugin version marker. Review and merge conflicts
by hand: a different file is not necessarily outdated.
An exact copy of the previous patched format script can be upgraded from the same source. After a
sync command writes files, sessions using the full policy in that worktree refresh their copy status.

Project sync, setup and maintainer merges stage each batch before applying files individually.
A merge groups the content, checksum manifest and source record. New files require hard link support.
If a write fails, sync attempts to roll back. If recovery also fails, check the reported backups and
current files before retrying. This does not guarantee recovery after a power loss.

#### Check which scripts the project actually uses

```sh
node tools/configure-notes-gate.mjs --root <project-directory> --dry-run
```

Setup follows existing layouts, including legacy `.agents/notes-scripts/`. If you run project scripts
directly, sync them to get these fixes. Also update any standalone copy of the gate library, then
run the project’s own CI entry point.
Pass `--with-tools` to include both coverage and supersession checks. If the package is missing
either script, setup exits with code 2 without changing the target project.

### Background updates of the bundled skill

By default, checks run asynchronously when the plugin loads. See Install to opt out; `/agent-notes off`
does not control updates. `/agent-notes status` shows the switch and latest result since loading.
Even if automatic checks are off, `/agent-notes check-update` still checks online without writing either copy.

Only version discovery uses this repository’s `main`. The matching release tag supplies
the version, manifest and digests. Automatic updates and `check-update` also test the released
scripts for compatibility with the installed plugin’s patches. If a patch cannot be applied
(`补丁未命中`), the files and version marker stay unchanged. Upgrade the plugin and retry.
Missing tags, downgrades, incomplete downloads and
digest mismatches prevent installation. When local contents differ, the plugin downloads
and verifies the full set, replaces only changed files, writes the marker last and refreshes
the skill catalog. Write failures trigger rollback in reverse order. If recovery fails,
inspect `.an-skill-update-*` backups next to the skill directory. This is not an atomic
directory swap or a guarantee of recovery after power loss.

### Sidebar (dsh-better-sidebar)

When [dsh-better-sidebar](https://github.com/dhicoc/dsh-better-sidebar) is installed, the board
is also available in its right sidebar under the same rule.

Integration uses that plugin's public client service `ctx.betterSidebar.registerTab(...)`, not a
private API:

- **Optional dependency**: awaited via `ctx.inject(['betterSidebar'], …)` and never placed in the
  plugin-level `inject` array — doing so would make this plugin **fail to load entirely** when that
  plugin is absent;
- **Separate state per host**: the built-in slot and the sidebar each track their own registration.
  Sharing one record lets "one ready, the other not" overwrite each other, which shows up as the
  tab appearing and disappearing;
- **Both session-field shapes are read**: the built-in slot passes a top-level `sessionId`, while
  better-sidebar passes `scope.sessionId`. Reading only one leaves the other host building an
  empty session into the iframe URL, which the route answers with 409 — a blank panel.

### Version numbers

Package updates are identified by version. The bundled skill check compares file digests even at the
same version. `node tools/bump-version.mjs [patch|minor|major]` only updates the version in the package
manifest and lockfile. Review the date and changelog separately before release.
An optional `Unreleased` section must appear once at the top without a date. The first released version
must match the package and lockfile.

### Reviewing upstream updates

`.github/workflows/upstream-sync.yml` has read-only repository access and produces candidates only on `main` (daily or on demand).
It resolves the upstream commit with `git ls-remote` and checks the local copy against the manifest.
No change means no candidate. If changes pass the gates, maintainers can download the `upstream-sync-candidate` artifact:

1. Follow `REVIEW.md` to branch from the indicated `main` revision. Regenerate the candidate if `main` has moved.
2. Review and apply only `sync.patch`, including the `Unreleased` entry. Keep the `Note-Ref` from `COMMIT_EDITMSG`.
   Once authorized, push the branch and open a PR. Merge only after review and a passing `verify` check.
3. `release-preview.patch` is a preview of the version bump on top of the sync patch. **Keep it out of this PR.** A release requires separate authorization.

The workflow does not push, open or merge PRs, tag or publish. At startup the plugin checks the skill
from a release tag, not a candidate patch.
If the same pinned commit omits a previously recorded file, the check fails. For a confirmed deletion
or rename, review and resolve the old local path before syncing to the new commit.

### When does the model see updated rules

`get()` in `lib/skill.js` **reads the disk on every call** — there is no cache. So
after the self-update writes new content and calls `invalidate()`, the host drops its
cached catalog and the model gets the new content on its next skill load — **DSH does
not need a restart**.

Caveat: skill content is not injected every turn — it loads on demand
(`SkillDefinition` semantics), so a session that already loaded it may still hold the
old body. To be certain, re-trigger a skill load, or restart the host.

## Self-check and tests

```sh
npm test                       # behavior tests (real subprocesses, real files)
npm run gate:fault-injection   # prove the gates can go red rather than being always-green
npm run verify                 # manifest / patch / no @deepseek-ai dependencies / bilingual docs + badges / vendored digests
npm run sync:check             # check the pinned commit online, not later upstream commits
npm run evidence               # real DSH services with native and programmatic tool calls in an isolated session
npm run check                  # project gates without host evidence; does not require DSH (run after committing)
npm run check:full             # check + evidence (Node 24 and DSH host services)
npm run hooks:install          # install the commit-msg hook: once per clone, after which a commit that should carry a note is stopped right there
npm run archive:note -- <path> # archive and seal (the script computes the hashes — never hand-edit the manifest)
npm run doc:budget             # documentation size budget (going over goes red and asks you to condense rather than raise the ceiling)
```

`fault-injection` injects, for each gate, the exact defect it should catch (illegal class, bad filename, missing alternatives, a proposal title left in `implemented`, a tampered or deleted sealed archive, …), asserts a non-zero exit, then removes the defect and asserts a return to zero. **If any gate fails to react, the script itself exits non-zero** — and I verified that by injecting a deliberately failing assertion into the script.

`hooks:install` deserves its own note: it attaches the "this change should carry a decision note" check to your local `commit-msg`, so you get the feedback at commit time. But a hook can be bypassed with `git commit --no-verify`, so **the CI gate is the authoritative one** — you want both.

> Use Node 24 and the full set of DSH services for native and programmatic tool calls with `npm run evidence`.
> CI keeps the main checks on Node 22. On Node 24, it installs and tests the required host services
> separately for `latest` and `alpha` in isolated directories. If discovery fails, set `DSH_DIST` to a
> host dependency directory or DSH CLI entry point directly readable by Node, for example:
>
> ```sh
> DSH_DIST=/path/to/dsh/lib/bin.js npm run evidence
> ```
>
> If no DSH installation is found, `evidence` exits with `2`. A fallback integration harness does not count as host evidence.

## Design constraint (why zero `@deepseek-ai` dependencies)

The plugin imports no `@deepseek-ai/*` packages and does not assume a profile can resolve the host’s
internal packages. It uses the host APIs structurally, leaves unavailable optional services off and
registers tools as plain `ToolDefinition` objects.

The plugin still needs `mdast-util-from-markdown` at **runtime**. The checks and
on-demand note queries use it to parse Markdown.

## Components

| File | Responsibility |
|---|---|
| `lib/index.js` | Assembly; mount/unmount of the session-scoped policy |
| `lib/state.js` | Global default + per-session override, both persisted (atomic writes) |
| `lib/notes.js` | Note-tree discovery, real gate execution, scaffolding |
| `lib/skill.js` | The `agent-notes` skill provider (strips frontmatter) |
| `lib/policy.js` | The injected policy text |
| `lib/commands.js` | The `/agent-notes` command |
| `lib/tools.js` | The `agent_notes_gate` / `agent_notes_status` tools |
| `lib/sessions.js`, `lib/query-tools.js` | Auto mode, scoped tools and lifecycle |
| `lib/knowledge.js`, `lib/health.js`, `lib/reminders.js` | History search, read-only diagnostics and hints |
| `skills/agent-notes/` | Vendored upstream content (SKILL.md, references, templates, scripts, assets) |
| `tools/` | Upstream merge, self-check, fault injection, tests |

## Known limitations

- The **board template references external Google Fonts**, so offline use falls back to system fonts; functionality is unaffected.
- For pinned commits, an interrupted directory or file request can switch to another source for the same commit. Checks still require the network; the local manifest is not a substitute. Branches never switch sources.
- DSH is in developer preview. Host API changes may require follow-up.
- Overrides are pruned only on permanent deletion events. Archiving, closing or missing a notification leaves them intact.
- Host-repository CI wiring is left to you; the plugin does not modify repositories.

## License

MIT — see [LICENSE](LICENSE) for the full text.

The 21 files under `skills/agent-notes/` are a vendored copy of upstream
`czm15053/write-notes-like-deepseek` and remain under their authors'
copyright. Source, pinned commit, license, and file count are listed item by item in
the [third-party notices](THIRD_PARTY_NOTICES.md).

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
