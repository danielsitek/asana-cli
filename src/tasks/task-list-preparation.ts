import {
  prepareListBounds,
  type ListBounds,
  type ListOptions,
} from "../pagination/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import type { ResourceSelector } from "./index.ts";
import {
  parseResourceSelector,
  parseTaskId,
  prepareSelectedFields,
} from "./task-input.ts";

type TaskListPreparationError = Readonly<{
  kind: "invalid_usage";
  message: string;
}>;

const withTaskListInternalFields = (
  fields: readonly string[],
  needsAssignee: boolean,
): readonly string[] => {
  const withCompleted = fields.includes("completed")
    ? fields
    : [...fields, "completed"];
  if (!needsAssignee || withCompleted.includes("assignee.gid")) {
    return withCompleted;
  }
  return [...withCompleted, "assignee.gid"];
};

const assemblePreparedTaskListRead = (
  source: TaskListSource,
  assigneeFilter: TaskListAssigneeFilter | undefined,
  completed: boolean,
  outputFields: readonly string[],
  bounds: ListBounds,
): PreparedTaskListRead => ({
  source,
  ...(assigneeFilter === undefined ? {} : { assigneeFilter }),
  completed,
  outputFields,
  requestFields: withTaskListInternalFields(
    outputFields,
    assigneeFilter !== undefined,
  ),
  ...bounds,
});

export type TaskListSource = Readonly<
  | { kind: "section"; sectionGid: string }
  | { kind: "project"; projectGid: string }
  | { kind: "parent"; parentGid: string }
  | { kind: "my_section"; selector: ResourceSelector }
>;

export type TaskListOptions = ListOptions &
  Readonly<{
    mySection?: string;
    section?: string;
    project?: string;
    parent?: string;
    assignee?: string;
    completed?: string;
  }>;

export type TaskListAssigneeFilter = Readonly<
  { kind: "me" } | { kind: "gid"; value: string }
>;

export type PreparedTaskListRead = ListBounds &
  Readonly<{
    source: TaskListSource;
    assigneeFilter?: TaskListAssigneeFilter;
    completed: boolean;
    outputFields: readonly string[];
    requestFields: readonly string[];
  }>;

export const DEFAULT_TASK_LIST_FIELDS = [
  "gid",
  "name",
  "completed",
  "assignee.gid",
  "assignee.name",
] as const;

const prepareMySectionTaskListSource = (
  input: string,
): Result<TaskListSource, TaskListPreparationError> => {
  const selector = parseResourceSelector(input, "--my-section");
  return selector.ok
    ? ok({ kind: "my_section", selector: selector.value })
    : err({ kind: "invalid_usage", message: selector.error });
};

const prepareParentTaskListSource = (
  input: string | undefined,
): Result<TaskListSource, TaskListPreparationError> => {
  const parent = input === undefined ? undefined : parseTaskId(input);
  return parent?.ok
    ? ok({ kind: "parent", parentGid: parent.value })
    : err({
        kind: "invalid_usage",
        message: "--parent must use a digit-only GID or Asana task URL",
      });
};

const prepareTaskListSource = (
  options: TaskListOptions,
): Result<TaskListSource, TaskListPreparationError> => {
  const supplied = [
    options.mySection,
    options.section,
    options.project,
    options.parent,
  ].filter((value) => value !== undefined).length;
  if (supplied !== 1) {
    return err({
      kind: "invalid_usage",
      message:
        "Exactly one of --my-section, --section, --project, or --parent is required",
    });
  }
  if (options.mySection !== undefined) {
    return prepareMySectionTaskListSource(options.mySection);
  }
  if (options.section !== undefined) {
    return /^\d+$/.test(options.section)
      ? ok({ kind: "section", sectionGid: options.section })
      : err({
          kind: "invalid_usage",
          message: "--section must be a section GID or Asana section URL",
        });
  }
  if (options.project !== undefined) {
    return /^\d+$/.test(options.project)
      ? ok({ kind: "project", projectGid: options.project })
      : err({
          kind: "invalid_usage",
          message: "--project must be a project GID or Asana project URL",
        });
  }
  return prepareParentTaskListSource(options.parent);
};

const prepareTaskListAssignee = (
  input: string | undefined,
): Result<TaskListAssigneeFilter | undefined, TaskListPreparationError> => {
  if (input === undefined) return ok(undefined);
  if (input === "me") return ok({ kind: "me" });
  if (/^\d+$/.test(input)) return ok({ kind: "gid", value: input });
  return err({
    kind: "invalid_usage",
    message: "--assignee must be me, a user GID, or an Asana user URL",
  });
};

const prepareTaskListCompleted = (
  input: string | undefined,
): Result<boolean, TaskListPreparationError> => {
  if (input === undefined) return ok(false);
  if (input === "true" || input === "false") return ok(input === "true");
  return err({
    kind: "invalid_usage",
    message: "--completed must be true or false",
  });
};

export const prepareTaskListRead = (
  options: TaskListOptions,
  fieldsInput?: string,
): Result<
  PreparedTaskListRead,
  Readonly<{ kind: "invalid_usage"; message: string }>
> => {
  const source = prepareTaskListSource(options);
  if (!source.ok) return source;
  const assigneeFilter = prepareTaskListAssignee(options.assignee);
  if (!assigneeFilter.ok) return assigneeFilter;
  const completed = prepareTaskListCompleted(options.completed);
  if (!completed.ok) return completed;
  const bounds = prepareListBounds(options);
  if (!bounds.ok) return bounds;
  const selectedFields = prepareSelectedFields(fieldsInput);
  if (!selectedFields.ok) return selectedFields;
  const outputFields = selectedFields.value ?? DEFAULT_TASK_LIST_FIELDS;
  return ok(
    assemblePreparedTaskListRead(
      source.value,
      assigneeFilter.value,
      completed.value,
      outputFields,
      bounds.value,
    ),
  );
};
