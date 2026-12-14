# Asana CLI

[![CI](https://img.shields.io/github/actions/workflow/status/danielsitek/asana-cli/ci.yml?branch=main&label=CI)](https://github.com/danielsitek/asana-cli/actions/workflows/ci.yml)
[![Codacy Badge](https://app.codacy.com/project/badge/Grade/e02d5c2275c145faad4146797c85b809)](https://app.codacy.com/gh/danielsitek/asana-cli/dashboard?utm_source=gh&utm_medium=referral&utm_content=&utm_campaign=Badge_grade)
[![Release](https://img.shields.io/github/v/release/danielsitek/asana-cli)](https://github.com/danielsitek/asana-cli/releases)
[![License: MIT](https://img.shields.io/github/license/danielsitek/asana-cli)](LICENSE)

Fast, script-friendly CLI for working with Asana from a terminal or autonomous agent. It favors explicit fields, bounded reads, deterministic JSON, and honest reporting of partial writes.

## Install

### macOS (Homebrew)

```sh
brew install danielsitek/homebrew-tap/asana-cli
```

### Install script (macOS, Linux, WSL2)

```sh
bash <(curl -Ls https://raw.githubusercontent.com/danielsitek/asana-cli/main/install.sh)
```

The script resolves the latest stable GitHub release, downloads the matching
archive and pinned `SHA256SUMS`, and aborts if verification fails. It installs
to `/usr/local/bin` when writable; otherwise it uses `$HOME/.local/bin`.

### Direct archive (macOS, Linux, WSL2)

Download the archive for your platform from the release assets, verify its
checksum, then install the binary:

| Platform              | Architecture   | Archive                                       |
| --------------------- | -------------- | --------------------------------------------- |
| macOS (Apple Silicon) | arm64          | `asana-cli-v0.14.0-darwin-arm64.tar.gz`       |
| macOS (Intel)         | x64            | `asana-cli-v0.14.0-darwin-x64.tar.gz`         |
| Linux / WSL2 (x86_64) | x64 (baseline) | `asana-cli-v0.14.0-linux-x64-baseline.tar.gz` |
| Linux / WSL2 (arm64)  | arm64          | `asana-cli-v0.14.0-linux-arm64.tar.gz`        |

```sh
curl -LO https://github.com/danielsitek/asana-cli/releases/download/v0.14.0/asana-cli-v0.14.0-<target>.tar.gz
curl -LO https://github.com/danielsitek/asana-cli/releases/download/v0.14.0/SHA256SUMS

# Linux / WSL2: verify the checksum before installing
grep " asana-cli-v0.14.0-<target>.tar.gz$" SHA256SUMS | sha256sum -c -

# macOS: use the system-provided checksum utility instead
grep " asana-cli-v0.14.0-<target>.tar.gz$" SHA256SUMS | shasum -a 256 -c -

tar -xzf asana-cli-v0.14.0-<target>.tar.gz
sudo install -m 0755 asana-cli /usr/local/bin/asana-cli
```

Replace `<target>` with the value from the table above (e.g. `darwin-arm64`).
To upgrade, repeat these steps with the newer archive.

When stderr is an interactive terminal, the CLI checks GitHub Releases at
most once every 24 hours after eligible commands and prints a notice when an
update is available. The CLI skips this check for help, version, completion,
`capabilities`, `skill` commands, and invocations with `--json`, `--dry-run`,
or an explicit `--timeout`.
The cached result is stored under `${XDG_CACHE_HOME:-~/.cache}/asana-cli`.
Set `ASANA_CLI_DISABLE_UPDATE_CHECK=1` to disable the check.

macOS binaries carry an ad-hoc signature (no Developer ID signing or
notarization yet); Gatekeeper may require an explicit approval on first run.

### Uninstall

```sh
brew uninstall asana-cli                         # Homebrew package
brew untap danielsitek/homebrew-tap              # optional tap cleanup
sudo rm /usr/local/bin/asana-cli                 # direct archive install
```

## AI agent skill

This repository includes a ready-to-use skill that teaches AI agents how to
configure and operate `asana-cli` safely. The CLI bundles the matching version
and can manage it without authentication or network access:

```sh
asana-cli skill list
asana-cli skill install universal
asana-cli skill install claude-code --local
asana-cli skill update all
asana-cli skill uninstall universal
```

Installation is global by default; `--local` targets the current project.
`install` adds an ownership stamp with the bundled version and a checksum.
`skill list` uses it to report `current`, `outdated`, or `newer` installations.
Symlinks, edited copies, and older installations without a stamp appear as
`foreign`.

Use `skill update <agent> --force` to take over an unstamped copy or downgrade
a newer one. Use `skill uninstall <agent> --force` to remove a foreign copy.
When a directory in the installation path is symlinked, these
forced commands can change the file in the linked directory. When
`SKILL.md` itself is a symlink, they replace or remove the link.

`skill update all` reports absent, foreign, and newer copies as skipped by
default. A failure after changes have already been made exits with code 1
and reports the completed changes. CLI upgrades never modify agent
directories automatically.

Supported targets append `asana-cli/SKILL.md` to these directories:

| Agent         | Project directory | Global directory     |
| ------------- | ----------------- | -------------------- |
| `claude-code` | `.claude/skills`  | `~/.claude/skills`   |
| `codex`       | `.agents/skills`  | `~/.agents/skills`   |
| `copilot`     | `.github/skills`  | `~/.copilot/skills`  |
| `cursor`      | `.cursor/skills`  | `~/.cursor/skills`   |
| `gemini`      | `.gemini/skills`  | `~/.gemini/skills`   |
| `pi`          | `.pi/skills`      | `~/.pi/agent/skills` |
| `universal`   | `.agents/skills`  | `~/.agents/skills`   |

Alternatively, install through the skills.sh ecosystem:

```sh
npx skills@latest add danielsitek/asana-cli
```

## Authentication

Asana CLI reads the token only from `ASANA_CLI_TOKEN`. It never accepts a
token as a CLI argument, writes it to a shell profile, or loads it
automatically from a `.env` file.

### Create a personal access token

1. Open the [Asana developer console](https://app.asana.com/0/my-apps), or in
   Asana open **Settings → Apps → View developer console**.
2. Open **Personal access tokens**, create a token, and give it a recognizable
   description such as `asana-cli`.
3. Copy the token when Asana displays it and store it as a secret.

The account must be able to read/edit the relevant tasks, access its My Tasks
list and sections, read custom-field definitions, and read/write comments.
See Asana's [PAT guide](https://developers.asana.com/docs/personal-access-token).

### Set the token

For one shell invocation:

```sh
ASANA_CLI_TOKEN="your-token" asana-cli whoami
```

For persistent use:

```sh
echo 'export ASANA_CLI_TOKEN="your-token"' >> ~/.zshrc
```

Never commit the token; if exposed, revoke it in the Asana developer console
and create a replacement.

## Configuration

```sh
# Discover workspace GIDs
asana-cli workspaces list --json

# Initialize shared config (.asana-cli.json, committed)
asana-cli config init --shared --workspace=1201947864389005

# Resolve personal My Tasks config (.asana-cli.local.json, gitignored)
asana-cli config init --local --write-gitignore
```

`config init --local` and `asana-cli config resolve my-tasks` both
re-discover and overwrite the entire `myTasks` block in
`.asana-cli.local.json`; neither is read-only. Rerun `config resolve
my-tasks` after sections or custom fields change in Asana.

Example `.asana-cli.local.json`:

```json
{
  "myTasks": {
    "userTaskListGid": "1213894072990299",
    "sections": {
      "in_progress": "1213894072991394",
      "in_review": "1213894072991395"
    },
    "customFields": {
      "hours_estimate": "1213894072991499"
    }
  }
}
```

Inspect resolved configuration and its source:

```sh
asana-cli config show --json --sources
asana-cli config get myTasks.userTaskListGid --source
```

Set a default assignee for `tasks create` (ignored by `tasks update`):

```sh
asana-cli config set defaultAssignee me
asana-cli config set defaultAssignee 1201947864389005 --local
```

The default assignee must be `me` or a digit-only user GID. An explicit
`--assignee`, including `--assignee=null`, always overrides it.

`config set` checks the key and value before looking up the repository. For
an unknown key, the error lists valid keys for the selected configuration layer.

## Usage

Run `asana-cli <command> --help` for the full flag reference. Common
workflows:

```sh
# Read a task, including its description
asana-cli tasks get 1215978111726134

# List a task's attachments and download one to a directory
asana-cli tasks attachments 1215978111726134 --json
asana-cli attachments download 123456789 --out=./downloads --json

# Upload a screenshot and show it inline at the end of the task description
asana-cli tasks attach 1215978111726134 --file=./screenshot.png --inline --json

# Read only the newest 3 comments, newest first, scanning up to 200 stories
asana-cli tasks comments 1215978111726134 --max=200 --latest=3

# List incomplete tasks in a My Tasks section assigned to you
asana-cli tasks list --my-section=@in_progress --assignee=me

# List projects in the configured workspace
asana-cli projects list

# Read one project's metadata
asana-cli projects get 1215978111726134

# List the direct subtasks of a parent task
asana-cli tasks list --parent=1215978111726134

# Move the task in your personal My Tasks board and comment
asana-cli tasks update 1215978111726134 --my-section=@in_review
asana-cli tasks comment 1215978111726134 "Ready for review"

# Move a task into any project section
asana-cli tasks update 1215978111726134 --section=1201947864389010

# Replace a description safely from a file
asana-cli tasks update 1215978111726134 --notes-file=task-description.md

# Create a subtask, assign it to yourself, and set a numeric custom field
asana-cli tasks create \
  --parent=1215978111726134 \
  --name="Implement the change" \
  --assignee=me \
  --my-section=@in_progress \
  --custom-field=@hours_estimate:4

# Create a standalone task in a project
asana-cli tasks create \
  --name="Prepare the release" \
  --project=1201947864389005

# Create a standalone task directly in a project section
asana-cli tasks create \
  --name="Review the release" \
  --section=1201947864389010
```

## Command reference

Run `asana-cli <command> --help` for the command's arguments, applicable
global options and a working example. A group such as `asana-cli projects`
shows its subcommands. With `--json`, omitting the subcommand returns
`invalid_usage` on stderr (exit 2).

Resource selectors accept a numeric GID or an Asana API resource URL such as
`https://app.asana.com/api/1.0/sections/123`. For tasks and projects you can
also paste links from the Asana web app:

| Resource                 | Example web URL                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| Task                     | `https://app.asana.com/0/100/456/f` or `https://app.asana.com/1/11/project/100/task/456` |
| Task outside a project   | `https://app.asana.com/1/11/task/456`                                                    |
| Project                  | `https://app.asana.com/0/100/list` or `https://app.asana.com/1/11/project/100`           |
| Comment for `--reply-to` | `https://app.asana.com/1/11/project/100/task/456/comment/789`                            |
| Attachment               | `https://app.asana.com/app/asana/-/get_asset?asset_id=789`                               |

The `/1/` task URLs also accept trailing path segments and query parameters.
On `tasks create`, `tasks update`, and `tasks list`, `--my-section` accepts a section GID, URL, or `@<alias>`.

See [Safety and mutation contract](#safety-and-mutation-contract) below for
bounded-read caps, write-retry behavior, and partial-write reporting.

### Shell-safe text input

Shells expand `$<digit>` sequences inside double-quoted arguments before
`asana-cli` receives them, which can silently change literal dollar amounts.
Write the exact text to a file and use `tasks comment --file=<path>` or
`tasks update --notes-file=<path>`:

```sh
printf '%s\n' 'Standard rate is $2.00/$10.00 per Mtok.' > message.txt
asana-cli tasks comment 1215978111726134 --file=message.txt
asana-cli tasks update 1215978111726134 --notes-file=message.txt
```

### Mutation options (`tasks create` / `tasks update`)

Both commands accept the same mutation flags:

- `--name=<text>`
- `--notes=<text>` / `--notes-file=<path|->` — mutually exclusive; both
  replace the entire description by default, including any inline images.
  `-` reads from stdin.
- `--assignee=me|<gid>|null`
- `--due-on=<YYYY-MM-DD>|null`
- `--completed=true|false`
- `--my-section=<gid>|<url>|@<alias>` — place or move within My Tasks
- `--section=<gid>` — place or move in any project section
- `--custom-field=(<field-gid>|@<alias>):<value>` — repeatable, see
  [Custom fields](#custom-fields---custom-field) below

Use `tasks update --append-notes` with either notes input to append non-empty
plain text while keeping existing inline images. Pass only the new text.

```sh
asana-cli tasks update 1215978111726134 --append-notes --notes-file=addition.txt
```

The CLI reads and updates `html_notes`. An edit made between the two requests
can be overwritten. Add `--dry-run --json` to preview the resulting
`mutation.html_notes`.

Asana API compatibility settings can flatten block quotes and code blocks
during a read. Appending preserves the markup the API returns. See
[Asana's rich-text compatibility documentation](https://developers.asana.com/docs/rich-text#compatibility-representations-of-quotes-and-code-blocks).

`--my-section` and My Tasks custom fields require the final assignee to be
the authenticated user, checked after all other flags are applied: on `tasks
create` this is an explicit `--assignee=me|<gid>` or a configured
`defaultAssignee` (see [Configuration](#configuration)); on `tasks update`
without `--assignee`, it's the task's existing assignee. Otherwise the
command fails with exit 2. Updating a project custom field by GID on an
existing task does not require this assignee check.

### `tasks create`

- Requires `--name` and at least one destination:
  - `--parent=<gid-or-url>` — subtask
  - `--my-section=<gid>|<url>|@<alias>` — standalone My Tasks task (uses configured `workspace.gid`)
  - `--section=<gid>` — standalone task in the section's inferred project
  - `--project=<gid>` — standalone project task
- `--parent` and `--my-section` may be combined. `--section` is exclusive with
  every other destination; `--project` cannot be combined with `--parent` or
  `--my-section`.

### `tasks update`

- Applies the mutation options above for a normal update.
- `--project=<gid>` adds the task to a project without changing its parent.
  It is a dedicated single-write operation and cannot be combined with any
  other update flag.
- `--section=<gid>` is a dedicated single-write placement operation and cannot
  be combined with any other update flag. It adds the task to the section's
  project if needed and preserves memberships in other projects. It does not
  use My Tasks configuration or impose an assignee requirement.
- `--parent=<gid>|null` reparents instead of updating:
  - GID or task URL — moves it under that parent
  - literal `null` — promotes it to a top-level task
  - dedicated single-write operation, cannot be combined with any other `tasks update` flag; a task cannot be its own parent.

### Continuing bounded lists

Use `--offset=<token>` to continue `tasks list`, `tasks comments`,
`tasks attachments`, `projects list`, `projects sections`, or
`projects custom-fields` with the same filters and flags. Human output prints
the next command on stderr. In JSON mode, `meta.has_more: true` includes the
cursor in `meta.next_offset`. `meta.scan_truncated` is true when the scan cap
leaves unread items. A result cap can leave more items even when
`scan_truncated` is false. The `tasks comments --latest` mode reads to the end
of the story stream and has no continuation.

### `tasks list`

- Requires exactly one source:
  - `--my-section=<gid>|<url>|@<alias>` — a My Tasks section (live-validated the same way as `tasks update --my-section`)
  - `--section=<gid>` — any section
  - `--project=<gid>` — a project
  - `--parent=<gid-or-url>` — a task's direct subtasks
- Filters apply client-side, so they work even when `--fields` omits the field:
  - `--assignee=me|<gid>`
  - `--completed=true|false` (default `false`)
- Bounded like `tasks comments`: default scan cap 100, result cap 20; `--max=<n>` raises the scan cap; `--all` (requires `--max`) removes the result cap.
- Default fields: `gid,name,completed,assignee.gid,assignee.name`.

### Task attachments

- `tasks attachments <id>` lists task files and inline images. It defaults to `gid,name,resource_subtype,size,created_at,parent.gid`; `size` may be absent. `--fields=download_url` explicitly selects a signed URL.
- Reads are bounded: scan cap 100, result cap 20 by default. Use `--all --max=<n>` to return all attachments within the cap.
- `attachments download <attachment-gid> --out=<path-or-directory>` obtains a fresh URL and saves the file. It checks an explicit output filename before authentication and returns `already_exists` if it would replace a file without `--force`. For directory output, it checks the final filename after resolving the attachment name. `--json` returns `gid`, absolute `path`, `bytes`, and `content_type`.
- Attachments on comments are not included.
- `tasks attach <id> --file=<path> [--name=<name>]` uploads a readable file up to 100 MB. `--json` returns `gid`, `name`, `size`, and `content_type`.
- Add `--inline` to append an image to the existing rich text description, or `--inline=prepend` to place it first. Inline accepts image MIME types only. The CLI reads the current `html_notes` and uploads before writing the updated description.
- Use `tasks attach <id> --attachment-gid=<gid> --inline[=append|prepend]` to insert an existing Asana-hosted image. The CLI verifies that the attachment belongs to the task and checks its image content type before writing. This mode requires only the attachment GID.
- Existing-attachment JSON returns `task_gid`, `attachment_gid`, `inline`, and `status` (`inserted` or `unchanged`). If the image is already embedded, the CLI leaves the description as it is. Add `--dry-run --json` to preview `would_insert` using read requests only.

If an inline upload exits 1 or 130 with `data.completed.upload.gid` in the
partial JSON result, use that GID to finish the insertion. For example, if
task `123` received attachment `456`, run:

```sh
asana-cli tasks attach 123 --attachment-gid=456 --inline --json
```

Use the original `--inline=prepend` position if applicable. If the recovery
command itself exits 1 or 130 during the inline write, the partial result
keeps the GID in `data.completed.attachment.gid`. Inspect the current
description with `asana-cli tasks get 123 --fields=html_notes --json` or
repeat the GID-based command. Each invocation reads the current description
and checks for the image before writing.

### `projects list`

- Lists projects in `--workspace=<gid>`, defaulting to configured `workspace.gid`.
- Bounded like `tasks list`: default scan cap 100, result cap 20; `--max=<n>` raises the scan cap; `--all` (requires `--max`) removes the result cap.

### `projects get`

- Reads one project by GID or Asana project URL.
- Default fields: `gid,name,archived`; use `--fields=<comma-separated>` to select others.

### `projects sections`

- `projects sections <gid>` lists visible sections in API order.
- Bounded like `projects list`: default scan cap 100, result cap 20; `--max=<n>` raises the scan cap; `--all` (requires `--max`) removes the result cap.
- Default fields: `gid,name`; use `--fields=<comma-separated>` to select others.

### `projects custom-fields`

- `projects custom-fields <gid>` lists project custom-field settings in API order.
- Defaults: `gid,is_important,custom_field.gid,custom_field.name,custom_field.resource_subtype`.
- Bounded like `projects list`: default scan cap 100, result cap 20; `--max=<n>` raises the scan cap; `--all` (requires `--max`) removes the result cap.
- `gid` identifies the setting; `custom_field.gid` identifies the field definition. Use `custom_field.enum_options.gid,name,enabled` to select enum options.

### Comments (`tasks comment` / `tasks comments`)

- `tasks comment <id> "text"` or `--file=<path|->` posts a comment; `--file=-` reads from stdin.
- `tasks comment <id> --reply-to=<story-gid> --file=reply.txt` posts a threaded reply. Use the `gid` from `tasks comments <id> --json`. Positional text and stdin work here too.
- The reply target must be a top-level comment on the same task with an Asana `comment_gid`. Invalid targets, existing replies, and legacy comments without a `comment_gid` exit with code 2.
- `tasks comments <id> [--max=<n>] [--all]` reads existing comments, bounded the same way as `tasks list`: default scan cap 100, result cap 20; `--max=<n>` raises the scan cap; `--all` (requires `--max`) removes the result cap.

### Custom fields (`--custom-field`)

- Syntax: `--custom-field=(<field-gid>|@<alias>):<value>`, repeatable.
- Writes number or enum custom fields.
- Number values use finite integer or dot-decimal syntax.
- Enum values resolve by GID first, then by case-sensitive exact name; invalid or ambiguous names list the valid options.
- `null` clears either type.
- Field definitions and options are live-validated before writing.
- On `tasks update`, a field GID enabled on one of the task's projects is
  resolved from that project's live custom-field settings. It needs no My Tasks
  configuration and works for tasks assigned to another user. The task must
  already belong to the project. Aliases still refer to My Tasks fields.

```sh
asana-cli tasks update 1219742046666668 \
  --custom-field=1217538274384158:"To release" --json
```

### Output (`--json` / `--fields`)

- `--fields=<comma-separated>` selects explicit Asana fields; supported on `tasks get`, `comments`, `comment`, `update`, `create`, `list`, `projects get`, `projects sections`, and `projects custom-fields`.
- `tasks create`/`tasks update` always include `gid` in the response, even if `--fields` omits it.
- `--json` and `--fields` may appear before or after the subcommand.
- On success, `--json` prints one compact, minified line: `{"data":...,"meta":...}`.
- In human mode, a group without a subcommand prints help to stdout and exits 0. With `--json`, it reports `invalid_usage` on stderr and exits 2.
- Without `--json`, errors print a human-readable `error: …` message to stderr. Syntax errors and `invalid_usage` errors also print the relevant command help and exit 2.
- With `--json`, errors on exits 2–6 print one compact `{"error":{"code":"...","message":"..."}}` line to stderr and leave stdout empty.
- Partial writes (exit 1) report their results on **stdout** in both modes. See [Safety and mutation contract](#safety-and-mutation-contract).

## Machine-readable capabilities

Inspect the installed CLI contract without authentication or configuration:

```sh
asana-cli capabilities --json
asana-cli capabilities tasks --json
asana-cli capabilities tasks attach --json
```

Omit the path to list every command. A group path lists the group and its
descendants. A leaf path lists one command. Use command names relative to
`asana-cli`. An unknown path returns `invalid_usage` with exit 2.
Discovery runs locally without reading credentials, configuration, files,
stdin, or the Asana API.

The compact JSON `data` document contains an explicit schema version, the CLI
version, and a deterministic list of command paths, arguments, local and
inherited options, operational requirements, and operation classification.
Arguments with a fixed set of choices include `allowed_values`. The `local`
operation includes filesystem changes from `skill install`, `skill update`,
and `skill uninstall`.

Each command lists its possible `error_codes` and numeric `exit_codes`.
Its `exit_categories` object maps those exit codes to names. The top-level
`data.errors` object maps each symbolic error code to its `exit_code` and
`retryable` value.

Each command has a `markers` object. The following keys appear where applicable.

| Key                      | Meaning                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `paginated`              | The command supports resuming from an offset. Use `meta.next_offset` when `meta.has_more` is true.               |
| `transmits_local_files`  | `option` identifies the flag that sends file contents to Asana. `max_bytes`, when present, gives its byte limit. |
| `overwrites_local_files` | `option` identifies the download flag that permits replacing an existing output file.                            |
| `partial_result`         | Identifies the [partial-result schema and exit codes](#partial-writes-and-cancellation).                         |

## Errors and exit codes

With `--json`, an error on exits 2–6 writes one compact JSON object to stderr and leaves
stdout empty. Every envelope includes `error.code`, `error.message`, and
`error.retryable`. A command that rejects a field selection may return this
error:

```json
{
  "error": {
    "code": "api",
    "message": "Asana API request failed",
    "retryable": false,
    "details": { "status": 400, "message": "Unknown field: bogus" }
  }
}
```

`invalid_usage` includes a `usage` string with the command syntax and may also
include `allowed_values` (up to 20 choices). Some errors include a `hints`
array with recovery steps. `outcome_unknown` also includes the original
singular `hint` field for compatibility.

HTTP failures include `details.status`. When available, `details.message`
contains the first Asana error message, with the request token, bearer
credentials, and URLs redacted. The CLI replaces control characters with
spaces and caps this message at 512 characters.
[Asana API error format](https://developers.asana.com/docs/errors)

| Error code             | Exit | Retryable | Meaning                                                                    |
| ---------------------- | ---- | --------- | -------------------------------------------------------------------------- |
| `invalid_usage`        | 2    | No        | Command syntax or input validation failed.                                 |
| `already_exists`       | 2    | No        | The attachment download would overwrite an existing path.                  |
| `configuration`        | 2    | No        | Configuration is missing or invalid.                                       |
| `invalid_state`        | 2    | No        | Current state prevents the requested operation.                            |
| `authentication`       | 3    | No        | The token is missing or Asana returned HTTP 401.                           |
| `permission_denied`    | 3    | No        | Asana denied access with HTTP 403.                                         |
| `api`                  | 4    | No        | An API request failed. Inspect `details` when present.                     |
| `not_found`            | 4    | No        | The requested resource was not found.                                      |
| `timeout`              | 4    | No        | The command reached its total network deadline.                            |
| `network`              | 4    | Yes       | A network failure prevented the request from completing.                   |
| `invalid_response`     | 4    | No        | The response failed validation.                                            |
| `outcome_unknown`      | 4    | No        | Asana may have applied a write. Check its effect before retrying.          |
| `rate_limit`           | 5    | Yes       | Asana kept returning HTTP 429 through the configured retries.              |
| `upstream_unavailable` | 5    | Yes       | Asana kept returning HTTP 502, 503, or 504 through the configured retries. |
| `scan_limit`           | 5    | No        | A complete latest-comment scan requires a higher `--max`.                  |
| `internal_error`       | 6    | No        | An unexpected CLI failure occurred.                                        |

Exit 0 means success. Exit 1 reports a partial write on stdout. A
`retryable: true` error indicates a transient failure. Before replaying a
write, check its effect in Asana.

## Shell completion

Homebrew installs command completion for Bash, Zsh, and Fish automatically.
Restart the shell after installing or upgrading `asana-cli`.

For a direct archive installation, generate the completion script for the
current shell. Zsh:

```sh
mkdir -p ~/.zfunc
asana-cli completion zsh > ~/.zfunc/_asana-cli
```

Add the completion directory before `compinit` in `~/.zshrc`:

```sh
fpath=(~/.zfunc $fpath)
autoload -Uz compinit
compinit
```

Bash with `bash-completion` installed:

```sh
asana-cli completion bash > ~/.asana-cli-completion.bash
```

Source it from `~/.bashrc`:

```sh
source ~/.asana-cli-completion.bash
```

Fish:

```sh
mkdir -p ~/.config/fish/completions
asana-cli completion fish > ~/.config/fish/completions/asana-cli.fish
```

Completion is generated locally and never reads configuration, authentication
credentials, or the Asana API.

## Safety and mutation contract

- The CLI is non-interactive; missing required input fails immediately.
- Reads are bounded; complete traversal requires `--max=<n>` with `--all` for
  `tasks comments`, `tasks list`, `projects list`, and `projects sections`.
- `tasks comments --latest=<n>` returns only the globally newest `n` comments,
  newest first, and requires an explicit `--max=<scan-cap>`; it is mutually
  exclusive with `--all` and `--offset`. If the cap is reached before the
  source is fully scanned, it fails and returns no data — rerun with a higher
  `--max`.
- Use `--dry-run` on `tasks create`, `tasks update`, and `tasks attach` to
  resolve targets and preview the planned changes without writing. The CLI
  authenticates and reads Asana when resolving targets. JSON previews include
  `meta.preview: true`. For example, preview a full notes replacement with
  `asana-cli tasks update 123 --notes-file=notes.md --dry-run --json`.
- `--timeout <seconds>` sets a single network deadline for the command, with a
  default of 120 seconds. It covers all stages, retry waits, and signed
  attachment downloads. Fractional seconds are supported. Each
  `Retry-After` wait is capped at 10 seconds. Deadline expiry reports
  `timeout`. If a write was in flight, check its effect before retrying.
- An ambiguous per-request `POST` timeout, network error, or 5xx returns exit 4 with
  `outcome_unknown`. JSON errors include `retryable: false` and an
  operation-specific `hint`. Check the resulting state in Asana before
  retrying.
- An ambiguous `tasks update --append-notes` write also returns
  `outcome_unknown`. Read the current description before retrying to avoid
  appending the same text twice.
- Staged task creation validates all requested inputs before the first write.
- The application implements no telemetry or analytics.

### Partial writes and cancellation

Starting with v0.15.0, commands that can return a partial result advertise
`markers.partial_result.schema_version: 2` in `capabilities --json`.
The marker applies to that command's output and is independent of
`data.schema_version`, which describes the discovery document itself.
`exit_code: 1` identifies a partial result on stdout.
`interrupted_exit_code: 130` means interruption can return a checkpoint on
stdout. Check for `meta.partial: true` before using the partial decoder.

If a later stage stops after a confirmed write, the CLI exits 1. Human-readable
stdout lists the completed work and the stage where processing stopped. Stderr
reports the error and gives recovery guidance. With `--json`, stdout contains
one compact envelope and stderr contains a short diagnostic.
For example, if task creation succeeds and the assignee update is denied:

```json
{
  "data": {
    "completed": { "task": { "gid": "123" }, "stages": ["create"] },
    "failed": "assignee",
    "message": "Asana permission denied"
  },
  "meta": {
    "partial": true,
    "error": {
      "code": "permission_denied",
      "message": "Asana permission denied",
      "outcome": "failed",
      "retryable": false,
      "hint": "Verify with tasks get 123 and apply only missing updates with tasks update 123."
    },
    "stages": [
      {
        "stage": "create",
        "status": "completed",
        "applied": { "name": "Example" }
      },
      {
        "stage": "assignee",
        "status": "failed",
        "mutation": { "assignee": "456" },
        "error": {
          "kind": "permission_denied",
          "message": "Asana permission denied",
          "status": 403
        }
      },
      { "stage": "my_section", "status": "not_run", "reason": "not_requested" },
      {
        "stage": "custom_fields",
        "status": "not_run",
        "reason": "not_requested"
      }
    ]
  }
}
```

`data.completed` holds confirmed results such as a task GID, attachment GID,
or changed file paths. `data.failed` names the stage where processing stopped.
Read `meta.error.code` and `meta.error.outcome` to distinguish a failure
(`failed`), a write that may have taken effect (`unknown`), and a pending write
that never started (`not_run`). An earlier attempt with an uncertain outcome
keeps that outcome even if a later retry is rejected. `meta.error.retryable`
is false for the whole command. Follow `meta.error.hint` and inspect `meta.target` when present.
Task creation includes `meta.stages` with the applied or intended mutations and
the reason for each stage that never ran. A `finalize` checkpoint preserves
confirmed writes if result preparation stops after the last write.

Ctrl-C (SIGINT) exits 130. The CLI flushes any checkpoint using the same
envelope with `meta.error.code: "interrupted"`. If the optional update check
is already running, stdout can contain the full command result with exit 130.
An unacknowledged write may have taken effect even if stdout is empty.
Verify its effect before deciding whether to repeat it.

- For `tasks create` with a confirmed GID, inspect the task with
  `asana-cli tasks get <gid>` and apply only missing updates with
  `asana-cli tasks update <gid>`. Calling `tasks create` again can create a
  duplicate. If the GID is unknown, look for the task in its destination first.
- For an inline attachment, use the confirmed attachment GID to
  [finish the inline insertion](#task-attachments).
- For `config init --local`, inspect both `.gitignore` and the local config
  before rerunning. For skill updates or uninstall, inspect the installation or
  directory named in `meta.target`. Preserve unrelated files and keep foreign
  or newer skills unless the user explicitly requests replacement.

#### Migrate a partial-result parser from v0.14.0

The released v0.14.0 marker contains only `exit_code` and `output`. Its
exit-1 JSON shape depends on the command.

| Command                   | Released v0.14.0                                                                                  | Schema 2                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `tasks create`            | Read the task GID from `data.gid` and stage details from `meta.stages`.                           | Read the confirmed GID from `data.completed.task.gid` and stage details from `meta.stages`.                                     |
| `tasks attach`            | Read the uploaded attachment from the top-level `completed.upload` and the failure from `failed`. | Read the attachment from `data.completed.upload` and the error from `meta.error`.                                               |
| `config init --local`     | Read arrays of stage names in `data.completed` and `data.failed`.                                 | Read confirmed paths such as `data.completed.gitignore` and a single stage name in `data.failed`.                               |
| `config resolve my-tasks` | The command advertises the legacy marker. It writes one config file and emits no partial result.  | A checkpoint after the rename reports `data.completed.local_config` and the `finalize` stage.                                   |
| `skill update all`        | Read the mutation array from `data.completed` and the error object from `data.failed`.            | Read updated installations from `data.completed.updated`, the stage from `data.failed`, and the error from `meta.error`.        |
| `skill uninstall`         | Read the mutation array from `data.completed` and the error object from `data.failed`.            | Read the removed installation from `data.completed.uninstalled`, the stage from `data.failed`, and the error from `meta.error`. |

Select the parser from capabilities before running a write. Use the legacy
command-specific parser only for a known released v0.14.0 build. Unversioned
partial results from `0.14.0+…` development builds have no stable schema.
If a build lacks the required marker or advertises an unfamiliar schema, use
a CLI version that supports your parser. If the write already ran, retain
stdout and stderr and verify its effect before retrying.

## Contributing

Requires the pinned Bun version in `package.json`.

```sh
bun install --frozen-lockfile
bun run check   # format, lint, typecheck, coverage, build, smoke test
```

The project is licensed under the [MIT License](LICENSE).
