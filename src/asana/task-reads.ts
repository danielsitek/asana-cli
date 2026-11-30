import { z } from "zod";
import {
  type Task,
  type TaskListPage,
  type TaskReadError,
} from "../tasks/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { type AsanaHttpTransport } from "./http-transport.ts";
import { mapResourceError } from "./resource-errors.ts";
import { buildTaskSchema } from "./task-fields.ts";

const buildTaskListPageSchema = (fields: readonly string[]) =>
  z.object({
    data: z.array(buildTaskSchema(fields)),
    next_page: z
      .object({ offset: z.string() })
      .passthrough()
      .nullable()
      .optional(),
  });

export async function getTask(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  fields: readonly string[],
): Promise<Result<Task, TaskReadError>> {
  if (!/^\d+$/.test(taskId)) {
    return err({
      kind: "invalid_response",
      message: "Task GID is not digit-only",
    });
  }

  const taskSchema = buildTaskSchema(fields);
  const schema = z.object({ data: taskSchema });

  const result = await transport.request(
    token,
    `tasks/${taskId}`,
    { method: "GET", searchParams: { opt_fields: fields.join(",") } },
    schema,
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Task not found"));
  }
  return ok(result.value.data);
}

type TaskPageOptions = Readonly<{
  fields: readonly string[];
  limit: number;
  offset?: string;
}>;

type ResourceTaskPageOptions = TaskPageOptions &
  Readonly<{ completedSince: string }>;

const taskSourcePaths = {
  Section: (gid: string) => `sections/${gid}/tasks`,
  Project: (gid: string) => `projects/${gid}/tasks`,
  "Parent task": (gid: string) => `tasks/${gid}/subtasks`,
};

async function getTasksForResource(
  transport: AsanaHttpTransport,
  token: string,
  source: keyof typeof taskSourcePaths,
  gid: string,
  options: TaskPageOptions & Readonly<{ completedSince?: string }>,
): Promise<Result<TaskListPage, TaskReadError>> {
  if (!/^\d+$/.test(gid)) {
    return err({
      kind: "invalid_response",
      message: `${source} GID is not digit-only`,
    });
  }
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  ) {
    return err({
      kind: "invalid_response",
      message: "Task page limit must be between 1 and 100",
    });
  }

  const result = await transport.request(
    token,
    taskSourcePaths[source](gid),
    {
      method: "GET",
      searchParams: {
        limit: String(options.limit),
        opt_fields: options.fields.join(","),
        ...(options.completedSince === undefined
          ? {}
          : { completed_since: options.completedSince }),
        ...(options.offset === undefined ? {} : { offset: options.offset }),
      },
    },
    buildTaskListPageSchema(options.fields),
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Resource not found"));
  }
  return ok({
    tasks: result.value.data,
    ...(result.value.next_page?.offset === undefined
      ? {}
      : { nextOffset: result.value.next_page.offset }),
  });
}

export async function getSectionTasks(
  transport: AsanaHttpTransport,
  token: string,
  sectionGid: string,
  options: ResourceTaskPageOptions,
): Promise<Result<TaskListPage, TaskReadError>> {
  return getTasksForResource(transport, token, "Section", sectionGid, options);
}

export async function getProjectTasks(
  transport: AsanaHttpTransport,
  token: string,
  projectGid: string,
  options: ResourceTaskPageOptions,
): Promise<Result<TaskListPage, TaskReadError>> {
  return getTasksForResource(transport, token, "Project", projectGid, options);
}

export async function getTaskSubtasks(
  transport: AsanaHttpTransport,
  token: string,
  parentGid: string,
  options: TaskPageOptions,
): Promise<Result<TaskListPage, TaskReadError>> {
  return getTasksForResource(
    transport,
    token,
    "Parent task",
    parentGid,
    options,
  );
}
