const FIELD_SELECTING_COMMANDS = new Set([
  "tasks/get",
  "tasks/comments",
  "tasks/comment",
  "tasks/update",
  "tasks/create",
  "tasks/list",
  "tasks/attachments",
  "projects/get",
  "projects/sections",
  "projects/custom-fields",
]);

export const acceptsFieldsOptionAtPath = (commandPath: string): boolean =>
  commandPath === "root" ||
  commandPath === "projects" ||
  commandPath === "tasks" ||
  FIELD_SELECTING_COMMANDS.has(commandPath);
