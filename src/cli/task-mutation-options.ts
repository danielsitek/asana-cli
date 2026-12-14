import { resourceIdentifier } from "../shared/resource-url.ts";
import type { Command } from "commander";

export const withTaskMutationOptions = (command: Command): Command =>
  command
    .option("--dry-run", "preview the resolved changes without writing")
    .option("--name <text>", "set the task name")
    .option("--notes <text>", "replace task notes")
    .option("--notes-file <path>", "replace notes from a file or stdin with -")
    .option(
      "--assignee <value>",
      "set me, a user GID or URL, or null",
      resourceIdentifier("users"),
    )
    .option("--due-on <date>", "set YYYY-MM-DD or null")
    .option("--completed <boolean>", "set true or false")
    .option(
      "--my-section <section>",
      "choose a My Tasks section by GID, URL, or @alias",
      resourceIdentifier("sections"),
    )
    .option(
      "--section <gid>",
      "place in a project section by GID or URL",
      resourceIdentifier("sections"),
    )
    .option(
      "--custom-field <field:value>",
      "set a My Tasks field by GID or @alias; tasks update also accepts a field GID from a current project; use a number, enabled enum option GID or exact name, or null; repeatable",
      (value: string, previous: readonly string[] | undefined) => [
        ...(previous ?? []),
        value,
      ],
    );
