# Add or change a CLI command

1. **Register the command.** In the owning module under [src/cli](../src/cli),
   declare the Commander path, one-line `.description()`, arguments, options,
   and action. Wire a new registration into its parent. For example,
   [task-commands.ts](../src/cli/task-commands.ts) registers the task subcommands.
2. **Check the help.** In the command registration, describe accepted inputs
   and set the `example` in `withCommandCapabilities`. Check the rendered
   example with `bun run src/main.ts <command path> --help`.
3. **Update the user guide.** In the [README](../README.md), show a runnable
   example and explain any changed flags, defaults, or side effects.
4. **Render the result.** Reuse the human renderer and `renderJson` from
   [src/output/index.ts](../src/output/index.ts), adding a renderer there if
   needed. A successful `--json` invocation writes one `{data, meta}` envelope
   to stdout. [tasks get](../src/cli/task-read-command.ts) shows both paths.
5. **Map failures.** In the command handler, return a structured error with
   an actionable hint when recovery is possible. Use the existing
   [CLI error helpers](../src/cli/errors.ts). Define any new code's exit
   status and retryability in [ERROR_CONTRACT](../src/shared/errors.ts).
6. **Describe capabilities.** In the registration's `withCommandCapabilities`
   call, set the operation (`local`, `read`, `write`, or `mixed`), authentication
   and configuration requirements, possible errors, and applicable markers.
   Verify the entry with `bun run src/main.ts capabilities <command path> --json`.
7. **Test through the parser.** In [src/cli/index.test.ts](../src/cli/index.test.ts),
   inject test doubles into `execute`. Cover human success, the parsed `--json`
   result, and invalid input, including exit status, output stream, error code,
   and any promised hint. For `--dry-run`, assert the preview and verify that
   the write gateway received zero calls or that the filesystem stayed unchanged.
8. **Update the bundled skill.** In [skills/asana-cli/SKILL.md](../skills/asana-cli/SKILL.md),
   revise affected workflows and examples. If a workflow requires a new
   capability, update its compatibility check.
9. **Record the change.** Add a user-facing entry under `Unreleased` in the
   [changelog](../CHANGELOG.md).
10. **Run the repository checks.** From the repository root, run `bun run check`.
