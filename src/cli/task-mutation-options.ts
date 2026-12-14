import { resourceIdentifier } from "../shared/resource-url.ts";
import type { Command } from "commander";

export const withTaskMutationOptions = (command: Command): Command => {
  const creating = command.name() === "create";
  return command
    .option("--dry-run", "preview the resolved changes without writing")
    .option("--name <text>", "set the task name")
    .option(
      "--notes <text>",
      creating ? "set initial task notes" : "replace task notes",
    )
    .option(
      "--notes-file <path>",
      creating
        ? "read initial notes from a file or stdin with -"
        : "replace notes from a file or stdin with -",
    )
    .option(
      "--assignee <value>",
      creating
        ? "assign to me or a user by GID or URL; use null to override a configured default"
        : "set me, a user GID or URL, or null",
      resourceIdentifier("users"),
    )
    .option(
      "--due-on <date>",
      creating
        ? "use YYYY-MM-DD for the due date or null for no due date"
        : "set YYYY-MM-DD or null",
    )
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
      creating
        ? "set a My Tasks field by GID, API URL or @alias; use a number, enabled enum option GID or exact name, or null for an empty field; repeatable"
        : "set a My Tasks field by GID, API URL or @alias, or a current project field by GID or API URL; use a number, enabled enum option GID or exact name, or null; repeatable",
      (value: string, previous: readonly string[] | undefined) => [
        ...(previous ?? []),
        value,
      ],
    );
};
