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

async function getTasksForResource(
  transport: AsanaHttpTransport,
  token: string,
  path: string,
  options: Readonly<{
    fields: readonly string[];
    limit: number;
    offset?: string;
    completedSince?: string;
  }>,
): Promise<Result<TaskListPage, TaskReadError>> {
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
    path,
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
  options: Readonly<{
    fields: readonly string[];
    limit: number;
    offset?: string;
    completedSince: string;
  }>,
): Promise<Result<TaskListPage, TaskReadError>> {
  if (!/^\d+$/.test(sectionGid)) {
    return err({
      kind: "invalid_response",
      message: "Section GID is not digit-only",
    });
  }
  return getTasksForResource(
    transport,
    token,
    `sections/${sectionGid}/tasks`,
    options,
  );
}

export async function getProjectTasks(
  transport: AsanaHttpTransport,
  token: string,
  projectGid: string,
  options: Readonly<{
    fields: readonly string[];
    limit: number;
    offset?: string;
    completedSince: string;
  }>,
): Promise<Result<TaskListPage, TaskReadError>> {
  if (!/^\d+$/.test(projectGid)) {
    return err({
      kind: "invalid_response",
      message: "Project GID is not digit-only",
    });
  }
  return getTasksForResource(
    transport,
    token,
    `projects/${projectGid}/tasks`,
    options,
  );
}

export async function getTaskSubtasks(
  transport: AsanaHttpTransport,
  token: string,
  parentGid: string,
  options: Readonly<{
    fields: readonly string[];
    limit: number;
    offset?: string;
  }>,
): Promise<Result<TaskListPage, TaskReadError>> {
  if (!/^\d+$/.test(parentGid)) {
    return err({
      kind: "invalid_response",
      message: "Parent task GID is not digit-only",
    });
  }
  return getTasksForResource(
    transport,
    token,
    `tasks/${parentGid}/subtasks`,
    options,
  );
}
