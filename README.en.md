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

In DSH plugin management, add this repository as a local directory or use the GitHub source:

```
github:iuuuuuuuu/dsh-agent-notes
```

Check that `@iuuuuuuuu/agent-notes` is enabled. After any restart requested by the host,
run `/agent-notes status` to verify registration and the target repository. No manual profile edit is needed.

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

```
/agent-notes off --global
/agent-notes on --global
```

### The board follows the repository

The Notes tab appears for a matching project skill or notes in the repository’s worktrees.
An empty notes directory is not enough. This is independent of policy settings. The host checks
for a first note while visible, pauses in the background and retries timed-out requests.

### Notes board: sources and refresh

Conversation and sidebar tabs use the bundled UI. Search, filters and in-text links open notes.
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
- `agent_notes_read` takes an `id` from the results and an optional `section`, such as `decision`.
- `agent_notes_related` ranks repository-relative `files` by full path before topic words.
- `agent_notes_assess` takes a `query` and `files`, suggests create, update, reference or skip, and lists up to three candidates. Workers send evidence to the lead for a single ownership decision.
- `agent_notes_health` flags potential duplicates, proposals at least 90 days old, missing sources, empty templates, supersession and conflict wording for human review only.

Use `offset` and `limit` to page by item or by character. Related and assess use staged, unstaged and
untracked Git paths when `files` is omitted. Outside Git or beyond 128 paths, supply explicit batches.
These tools never write, archive or change gate outcomes.

Successful source reads can trigger history hints for exact paths, prioritizing rejected options,
supersession and compatibility. At most three hints per live session go through the host inbox with
identifiers and titles, not source or note bodies. Set `reminders: false` to mute them, `injectPolicy: false`
to disable policy and hints, or `registerTools: false` to disable tools.

### Which repository the tools act on

Commands and tools use the session’s current directory and the nearest enclosing Git root.
Gates and counts cover the active checkout; the board can merge other worktrees. Same-directory
references use full note identities. `agent_notes_gate` accepts an explicit `cwd`. A missing directory
never selects the host process directory, and remote sessions do not run on the local host.

### The target repository need not be a Node project

The gates work on a repository of **any stack**: notes are Markdown, and the
checks look only at directories, filenames, required sections, and seals — never
at the language. Scripts run under the plugin's own `node` (`process.execPath`),
**never by looking up `node` / `npm` on PATH**, so a machine without Node can
still verify.

Boundary: the `.agents/skills/agent-notes/scripts/*.ts` copy inside your
repository is for that repository's own CI and still needs Node in that
environment; this plugin **installs nothing into your repository**.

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
note relations in the index. Ordinary documents and self-links are not other decisions. Use
`Independent: <reason>` only for an independent decision. Wire CI in each project; upstream scripts
that check existing notes do not require a nonempty tree.

## Upstream merging

Bundled content comes from a pinned upstream commit and can be checked and merged:

```sh
npm run sync:latest                     # per-file compare against the upstream default branch
node tools/sync-upstream.mjs --auto      # resolve upstream HEAD and merge to it (CI; implies --yes)
node tools/sync-upstream.mjs --check    # compare against the pinned ref only, zero writes
node tools/sync-upstream.mjs            # show a per-file diff summary; needs --yes to write
node tools/sync-upstream.mjs --yes      # actually overwrite the bundled copy and record the manifest
node tools/sync-upstream.mjs --ref <branch|commit>   # use another ref
```

### The two checks answer different questions

| Command | Question it answers | Can it go red? |
|---|---|---|
| `--check` | Is the bundled copy byte-identical to **the pinned commit**? | **Almost always green** — the ref *is* the last synced commit |
| `--latest` | Does the bundled copy match **the upstream default branch**? | Yes: exit 1 once it lags |

`--check` on its own is an **always-green gate**: it exists, passes every time, and
verifies nothing. The real question is "has upstream published new commits", and the
only way to answer it is to compare the local manifest against the upstream branch
file by file. That is what `--latest` does, and `.github/workflows/verify.yml` runs it
on every push, every PR, and daily on a schedule.

Exit codes: `0` in sync, `1` lagging (genuinely red), `2` unable to check
(network/rate limit). **`2` also fails the job** — otherwise "could not check" would
be read as "no problem".

**Why the default ref is a commit rather than `main`**: jsDelivr's **manifest cache**
for branch names lags in practice — anchoring at `@main` returned a pre-refactor
directory layout, so path enumeration failed. Its **file reads** are accurate, though
(verified: the same file under `@main` and under the pinned commit is byte-identical),
so `--latest` compares file contents against the local manifest and never relies on
remote enumeration.

**Why not ask the GitHub API for HEAD**: unauthenticated requests hit
403 (rate limit exceeded) after 60/hour — a CI job running daily would inevitably
trip it.

After merging, always re-run:

```sh
node --test tools/*.test.mjs && node tools/fault-injection.mjs
```

### The in-project copy: hint only, never modified behind your back (`/agent-notes sync-skill`)

Preview with `/agent-notes sync-skill`. Only use `--yes` after confirmation. Projects own their
copies; bundled updates do not change them. Both setup paths preserve execution fixes and skip
unknown local edits, extra files and the private plugin version marker. Review and merge conflicts
by hand: a different file is not necessarily outdated.

#### Check which scripts the project actually uses

```sh
node tools/configure-notes-gate.mjs --root <project-directory> --dry-run
```

The setup utility follows existing layouts including legacy `.agents/notes-scripts/`. After syncing,
run the project’s own CI entry point.

### Background updates of the bundled skill

Checks run asynchronously at startup unless the plugin config sets `autoUpdate: false`.
`/agent-notes status` shows the switch and most recent result since loading. An explicit
`check-update` still checks online without writing either copy.

Only version discovery uses this repository’s `main`. The matching release tag supplies
the version, manifest and digests. Missing tags, downgrades, incomplete downloads and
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

Marketplaces, official plugin indexes and third parties decide "is there an update"
by **version number** — content changing while the version stays put reads as no update.
Therefore:

- the auto-merge bumps `minor` (`0.2.0` → `0.3.0`) and pushes a `vX.Y.Z` tag;
- manual releases use `node tools/bump-version.mjs [patch|minor|major]`;
- checks compare file digests even at the same version instead of trusting a local marker.

### Upstream merges in automatically (no more manual runs)

`.github/workflows/upstream-sync.yml` runs daily (and on demand):

1. `git ls-remote` to resolve the upstream branch's real HEAD;
2. compare against the `ref` recorded in `tools/upstream-manifest.json` — **matching
   is not enough**; it also verifies each local file against its digest (the ref only
   records the last sync target, and local files may have been edited since). Any
   discrepancy still goes through the merge;
3. fetch and overwrite file by file, then update the manifest;
4. **run verify / notes:gate / test / fault-injection before committing**;
5. commit and push as `github-actions[bot]`.

So the full chain is:

```
original upstream --(GitHub Action, daily)--> this repo --(async on plugin startup)--> user machines
```

Neither hop needs anyone to remember. If either fails the job goes red — nothing is
skipped silently.

**Why `git ls-remote` instead of the GitHub API**: unauthenticated requests hit 403
after 60/hour, which a daily job would inevitably trip. The git protocol has no such
limit.

**Why resolve a commit instead of anchoring the branch name**: jsDelivr's manifest
cache for branch names lags; anchoring a commit yields that commit's real tree.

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
npm run verify                 # package self-check: manifest / patch / zero-dep / bilingual docs + badge / vendored-vs-upstream digests
npm run sync:check             # has upstream drifted? bundled copy vs the pinned ref, byte for byte (really goes red)
npm run evidence               # real DSH skills, commands, scopes, prompts and tool execution with an isolated session fixture
npm run check                  # every purely local gate in sequence (run this before pushing)
npm run check:full             # check + evidence (needs a local DSH)
npm run hooks:install          # install the commit-msg hook: once per clone, after which a commit that should carry a note is stopped right there
npm run archive:note -- <path> # archive and seal (the script computes the hashes — never hand-edit the manifest)
npm run doc:budget             # documentation size budget (going over goes red and asks you to condense rather than raise the ceiling)
```

`fault-injection` injects, for each gate, the exact defect it should catch (illegal class, bad filename, missing alternatives, a proposal title left in `implemented`, a tampered or deleted sealed archive, …), asserts a non-zero exit, then removes the defect and asserts a return to zero. **If any gate fails to react, the script itself exits non-zero** — and I verified that by injecting a deliberately failing assertion into the script.

`hooks:install` deserves its own note: it attaches the "this change should carry a decision note" check to your local `commit-msg`, so you get the feedback at commit time. But a hook can be bypassed with `git commit --no-verify`, so **the CI gate is the authoritative one** — you want both.

> `npm run evidence` and the integration tests need to locate a DSH installation. They auto-detect `$DSH_HOME`, `~/.dsh`, and each profile's `node_modules`; for non-standard layouts such as a bundled desktop install, point at it explicitly:
>
> ```sh
> DSH_DIST=/path/to/dsh/lib/bin.js npm run evidence
> ```
>
> When detection fails, `evidence` **fails loudly (exit code 2)** rather than pretending to pass; the integration tests degrade to a same-contract harness and state which mode they used in their output.

## Design constraint (why zero `@deepseek-ai` dependencies)

This plugin **imports no `@deepseek-ai/*` package**: a profile's `node_modules` resolves `@deepseek-ai` only to `cosmokit`/`schemastery`, so a plugin cannot reach the DSH type packages at runtime. Therefore:

- host APIs are used **structurally** (`ctx.skills` / `ctx.tools` / `ctx.commands` / `ctx.systemPrompt` / `ctx.agents`), and a missing capability degrades to off instead of crashing;
- under `lib/`, only Node built-ins are used (both the browser half and the host half);
- tools are registered as **plain objects** (DSH accepts a raw `ToolDefinition`; MCP tools arrive that way).

`lib/` must not import `@deepseek-ai/*`. The existing `mdast-util-from-markdown` dependency is used for checks and loaded on demand by note queries.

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
- Upstream syncing depends on jsDelivr reachability; when unreachable, `sync` fails loudly rather than skipping silently.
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
