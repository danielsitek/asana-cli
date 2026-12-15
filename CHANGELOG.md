# Changelog

All notable changes to this project are documented in this file. This project
follows [Semantic Versioning](https://semver.org/).

## 0.15.0

- **Breaking change for JSON consumers** — partial writes now use a shared
  schema on stdout. Check `markers.partial_result.schema_version` for `2`
  in `capabilities --json` and follow the [migration guide](README.md#migrate-a-partial-result-parser-from-v0140)
  to update parsers for v0.14.0.
- Preserve confirmed writes on Ctrl-C and distinguish failed, uncertain and
  unattempted writes, even after retries.
- Insert an existing task image with `tasks attach --attachment-gid` and
  `--inline`. Retrying after a partial upload or interrupted inline write
  checks the task description for the image before writing.
- Accept Asana resource URLs in selectors, including links to tasks, projects,
  comments and attachments.
- Show command-specific options and examples in `--help` and explain empty
  lists in human-readable output.
- Require CLI v0.15.0 and verify the partial-result schema in the bundled skill.
- Include the Git revision in development versions without affecting update
  checks.

## 0.14.0

- Append plain text to task notes with `tasks update --append-notes`, preserving
  existing inline images. Ambiguous writes report `outcome_unknown` so callers
  can verify the description before retrying.
- Preview task creation, updates, and attachment uploads with `--dry-run`.
- Bound network requests and retry waits with one configurable `--timeout`
  per command, including signed attachment downloads.
- Inspect capabilities for a command group or a single command. The JSON
  contract describes choices, requirements, and operation behavior.
- Make errors more actionable with command syntax, recovery hints, and retry
  guidance. A bare `tasks list` now returns a usage error.
- Skip update checks for local commands, JSON output, and write previews.
- Validate configuration inputs and attachment download destinations earlier.
- Separate CLI parsing and execution and simplify command registration.

## 0.13.0

- Post threaded replies to task comments with `tasks comment --reply-to`.
- Resume bounded task, comment, attachment, and project lists with `--offset`.
  JSON output includes the next cursor when more results are available.
- Report ambiguous Asana writes as `outcome_unknown` with guidance to verify
  the result before retrying.
- Track bundled skill ownership and protect edited, unstamped, or symlinked
  installations during updates and uninstalls. Skip newer copies on update
  unless `--force` is supplied.
- Resolve nested command help with paths such as `asana-cli help tasks list`.
- Accept sparse numeric custom field values in task write responses.
- Clarify that moving a task to a section adds it to the section's project
  when needed and preserves its other project memberships.

## 0.12.0

- Update project custom fields by GID on existing tasks with `tasks update`,
  including tasks assigned to another user.
- Print human-readable errors and contextual help for usage errors in the
  terminal. With `--json`, emit one structured error on stderr.

## 0.11.0

- Add bounded task attachment listing and safe streamed downloads using fresh
  signed URLs without exposing Asana credentials.
- Add authenticated task attachment uploads, including inline image insertion
  into rich task notes and explicit partial-write reporting.
- Improve configuration and bundled skill mutation maintainability.

## 0.10.2

- Show update notices after successful help and version output.

## 0.10.1

- Show contextual help for a bare `tasks list` command and explain bounded
  list flags directly in CLI help.
- Preserve specific CLI parser failures in `--json` output instead of
  collapsing them into generic usage errors.
- Improve task URL parser clarity, bundled skill guidance, and Codacy
  duplication analysis.

## 0.10.0

- Accept current Asana task URLs, including URLs with project context, wherever
  task identifiers are supported.
- Improve internal task discovery, task creation, configuration writes, and
  comment workflow maintainability.

## 0.9.1

- Show contextual help for command groups, missing arguments, and unknown
  subcommands while keeping `--json` usage errors machine-readable.
- Improve internal project command and project metadata maintainability.

## 0.9.0

- Improve the human-readable `skill list` output with agent descriptions,
  concise installation badges, and terminal colors.
- Preserve the complete unstyled diagnostic payload for `skill list --json`.

## 0.8.0

- Add native `skill list`, `install`, `update`, and `uninstall` commands for
  managing the bundled agent skill across supported agents and scopes.
- Include the skill in compiled executables and verify its packaged behavior
  in executable smoke tests.
- Document native skill management, overwrite protection, and target paths.

## 0.7.0

- Add `capabilities --json` for versioned, machine-readable command and option
  discovery by autonomous agents and integrations.
- Add a verified one-line installer for macOS, Linux, and WSL2, including
  retries for transient download failures.
- Document shell-safe comment and notes input for text containing `$<digit>`.
- Improve internal task-list and task-mutation workflow maintainability.

## 0.6.1

- Automate Homebrew tap updates after stable releases. Formula generation and
  macOS installation checks now run in the tap repository.

## 0.6.0

- Notify users when a newer GitHub release is available, with bounded cached
  checks that do not affect command results when the network is unavailable.
- Improve internal command registration, request handling, validation,
  pagination, packaging, and smoke-check maintainability.

## 0.5.0

- Add bounded `projects sections` and `projects custom-fields` discovery.
- Fix `tasks create --section` by including the inferred project in the
  creation payload (issues #104 and #100).
- Improve internal task, pagination, static-analysis, and release tooling
  maintainability.

## 0.4.0

- Add `projects list` and `projects get` commands for workspace project
  discovery and detailed project reads.
- Extend `tasks update` with project membership updates and moves to arbitrary
  project sections, while keeping multi-step section moves atomic.
- Upload test coverage to Codacy and add the Codacy badge to the README.
- Consolidate shared CLI guards, error mapping, completion rendering, table
  sizing, comment preparation, and My Tasks configuration and mutation logic.

## 0.3.1

- Fix `tasks comments` returning an `invalid_response` error for tasks whose
  activity history includes non-comment stories (e.g. Asana's system-generated
  stories) that omit fields like `text`.
- Document the release process across `asana-cli` and `homebrew-tap`.

## 0.3.0

- List a task's direct subtasks with `tasks list --parent=<gid-or-url>`,
  combinable with `--my-section`.
- Harden GitHub Actions workflow permissions.
- Fix a ReDoS-prone dynamic regex in `.gitignore` matching by replacing it
  with a safe glob matcher, and replace an unsafe-regex numeric check with a
  manual digit walk.
- Remove non-null assertions across output, tasks, comments, and Homebrew
  formula scripts for stricter type safety.
- Fix README and asana-cli skill documentation inconsistencies against actual
  CLI behavior.

## 0.2.0

- Add generated command completion for Bash, Zsh, and Fish, including nested
  commands, supported global options, enum values, and file paths.
- Install shell completions automatically through the Homebrew formula and
  document setup for direct archive installations.
- Include an installable AI agent skill with a complete project initialization
  workflow that configures the personal default assignee as `me`.

## 0.1.0

Initial public release. Implements the My Tasks-first workflow:

- Identity and discovery commands: `whoami`, `workspaces list`, and
  `config init|get|set|show|resolve my-tasks`.
- Read, list, create, update, reparent, and comment on tasks. Creation supports
  standalone tasks and subtasks; listing supports My Tasks sections, project
  sections, and projects.
- My Tasks section aliases, personal default assignees, and numeric or enum
  custom-field values.
- Bounded comment traversal and exact newest-first reads with
  `tasks comments --latest`.
- Global `--json`, `--fields`, `--help`, and `--version` flags with compact,
  single-line JSON output.
- Authentication via `ASANA_CLI_TOKEN` only; no login, keychain, or `.env`
  support.
- Bounded reads, explicit note replacement, method-aware retries, and
  multi-stage partial-write reporting.
- Standard exit codes `0`–`6` (success, partial write, invalid usage, auth
  failure, API error, retry exhaustion, internal error).
- Standalone Bun-compiled executables for `darwin-arm64`, `darwin-x64`,
  `linux-x64-baseline`, and `linux-arm64` with SHA-256 checksums.
- Homebrew tap installation for macOS.
- Manually gated draft release workflow; no automatic publication.
