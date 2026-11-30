import { z } from "zod";
import {
  type Task,
  type TaskMutation,
  type TaskWriteError,
} from "../tasks/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import {
  type AsanaHttpTransport,
  type HttpRequestOptions,
} from "./http-transport.ts";
import { mapResourceError } from "./resource-errors.ts";
import {
  buildMutatedTaskSchema,
  mutationFieldSelection,
} from "./task-fields.ts";

export async function updateTask(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  mutation: TaskMutation,
  fields?: readonly string[],
): Promise<Result<Task, TaskWriteError>> {
  if (!/^\d+$/.test(taskId)) {
    return err({
      kind: "invalid_response",
      message: "Task GID is not digit-only",
    });
  }

  const selection = mutationFieldSelection(fields);
  const schema = z.object({ data: buildMutatedTaskSchema(selection.fields) });
  const path = `tasks/${taskId}`;
  const options = {
    method: "PUT",
    ...(selection.searchParams === undefined
      ? {}
      : { searchParams: selection.searchParams }),
    body: { data: mutation },
  } as const satisfies HttpRequestOptions;
  const result =
    mutation.html_notes === undefined
      ? await transport.request(token, path, options, schema)
      : await transport.request(
          token,
          path,
          {
            ...options,
            outcomeUnknownHint: `Check the task description with tasks get ${taskId} --fields=html_notes before retrying.`,
          },
          schema,
        );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Task not found"));
  }
  return ok(result.value.data);
}

export async function setTaskParent(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  parentId: string | null,
  fields?: readonly string[],
): Promise<Result<Task, TaskWriteError>> {
  if (!/^\d+$/.test(taskId)) {
    return err({
      kind: "invalid_response",
      message: "Task GID is not digit-only",
    });
  }
  if (parentId !== null && !/^\d+$/.test(parentId)) {
    return err({
      kind: "invalid_response",
      message: "Parent task GID is not digit-only",
    });
  }

  const selection = mutationFieldSelection(fields);
  const schema = z.object({ data: buildMutatedTaskSchema(selection.fields) });
  const result = await transport.request(
    token,
    `tasks/${taskId}/setParent`,
    {
      method: "POST",
      outcomeUnknownHint:
        "Read the task's parent with tasks get --fields=parent.gid before retrying.",
      ...(selection.searchParams === undefined
        ? {}
        : { searchParams: selection.searchParams }),
      body: { data: { parent: parentId } },
    },
    schema,
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Task not found"));
  }
  return ok(result.value.data);
}

export async function moveTaskToSection(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  sectionGid: string,
  fields?: readonly string[],
): Promise<Result<Task, TaskWriteError>> {
  if (!/^\d+$/.test(taskId) || !/^\d+$/.test(sectionGid)) {
    return err({
      kind: "invalid_response",
      message: "Task and section GIDs must be digit-only",
    });
  }

  const selection = mutationFieldSelection(fields);
  const read = await transport.request(
    token,
    `tasks/${taskId}`,
    {
      method: "GET",
      ...(selection.searchParams === undefined
        ? {}
        : { searchParams: selection.searchParams }),
    },
    z.object({ data: buildMutatedTaskSchema(selection.fields) }),
  );
  if (!read.ok) {
    return err(mapResourceError(read.error, "Task not found"));
  }

  const moved = await transport.request(
    token,
    `sections/${sectionGid}/addTask`,
    {
      method: "POST",
      outcomeUnknownHint:
        "List tasks in the destination section and look for the task before retrying.",
      body: { data: { task: taskId } },
    },
    z.object({ data: z.object({}).passthrough() }),
  );
  return moved.ok
    ? ok(read.value.data)
    : err(mapResourceError(moved.error, "Task or section not found"));
}

export async function addTaskToProject(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  projectGid: string,
  fields?: readonly string[],
): Promise<Result<Task, TaskWriteError>> {
  if (!/^\d+$/.test(taskId) || !/^\d+$/.test(projectGid)) {
    return err({
      kind: "invalid_response",
      message: "Task and project GIDs must be digit-only",
    });
  }

  const selection = mutationFieldSelection(fields);
  const read = await transport.request(
    token,
    `tasks/${taskId}`,
    {
      method: "GET",
      ...(selection.searchParams === undefined
        ? {}
        : { searchParams: selection.searchParams }),
    },
    z.object({ data: buildMutatedTaskSchema(selection.fields) }),
  );
  if (!read.ok) {
    return err(mapResourceError(read.error, "Task not found"));
  }

  const added = await transport.request(
    token,
    `tasks/${taskId}/addProject`,
    {
      method: "POST",
      outcomeUnknownHint:
        "Read the task's projects with tasks get --fields=projects.gid before retrying.",
      body: { data: { project: projectGid } },
    },
    z.object({ data: z.object({}).passthrough() }),
  );
  return added.ok
    ? ok(read.value.data)
    : err(mapResourceError(added.error, "Task or project not found"));
}
