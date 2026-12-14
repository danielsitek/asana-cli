# Add or change a CLI command

1. **Declare the command.** In the owning module under [src/cli](../src/cli),
   declare the Commander name, one-line `.description()`, arguments, options,
   and action. [tasks get](../src/cli/task-read-command.ts) is a small example.
2. **Register a new command with its parent.** For example,
   [task-commands.ts](../src/cli/task-commands.ts) registers the task subcommands.
3. **Check the help.** In the command registration, describe accepted inputs
   and set the `example` in `withCommandCapabilities`. Check the rendered
   example with `bun run src/main.ts <command path> --help`.
4. **Enable field selection if supported.** Add a new command's path to
   [field-selection.ts](../src/cli/field-selection.ts) so the parser, help,
   and capabilities expose the inherited `--fields` option.
5. **Update the user guide.** In the [README](../README.md), show a runnable
   example and explain any changed flags, defaults, or side effects.
6. **Render the supported output formats.** For ordinary data commands, reuse
   the human renderer and `renderJson` from [src/output/index.ts](../src/output/index.ts).
   The latter formats one `{data, meta}` envelope on success. Preserve specialized
   formats such as shell scripts from `completion` and JSON-only `capabilities`.
7. **Map failures in the handler.** Use the [CLI error helpers](../src/cli/errors.ts)
   for ordinary failures and include a recovery hint when possible. For staged
   writes, record progress after confirmed writes. If a later stage fails, use
   [partialWrite](../src/cli/partial-write.ts) to report confirmed results on stdout.
8. **Register any new error code.** Define its exit status and retryability in
   [ERROR_CONTRACT](../src/shared/errors.ts).
9. **Describe capabilities.** In the registration's `withCommandCapabilities`
   call, set the operation (`local`, `read`, `write`, or `mixed`), authentication
   and configuration requirements, possible errors, and applicable markers.
   Set `partial: true` for commands that can return a partial result. Verify
   the entry with `bun run src/main.ts capabilities <command path> --json`.
10. **Test through the parser.** In [src/cli/index.test.ts](../src/cli/index.test.ts),
    inject test doubles into `execute`. Check success in each supported format
    and invalid input, including exit status, output stream, error code, and
    any promised hint. Assert human output where supported and parse any
    expected JSON envelope. For staged writes, fail a later stage and assert that
    stdout contains the confirmed work. For `--dry-run`, assert the preview
    and verify each applicable write path (zero gateway writes, unchanged files).
11. **Update the bundled skill.** In [skills/asana-cli/SKILL.md](../skills/asana-cli/SKILL.md),
    revise affected workflows and examples. If a workflow requires a new
    capability, update its compatibility check.
12. **Record the change.** Add a user-facing entry under `Unreleased` in the
    [changelog](../CHANGELOG.md).
13. **Run the repository checks.** From the repository root, run `bun run check`.
