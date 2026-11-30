import { z } from "zod";
import {
  type Task,
  type TaskCreationTarget,
  type TaskGateway,
  type TaskMutation,
  type TaskReadError,
  type ResolvedTaskCreationTarget,
  type TaskWriteError,
} from "../tasks/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import {
  type AsanaHttpTransport,
  type PostRequestOptions,
} from "./http-transport.ts";
import { mapResourceError } from "./resource-errors.ts";
import type { ProjectReadGateway } from "../projects/index.ts";
import {
  buildCreatedTaskSchema,
  mutationFieldSelection,
} from "./task-fields.ts";

const validateTaskCreationTargetGid = (
  target: TaskCreationTarget,
): Result<TaskCreationTarget, TaskReadError> => {
  const gid =
    target.kind === "subtask"
      ? target.parentId
      : target.kind === "workspace"
        ? target.workspaceGid
        : target.kind === "project"
          ? target.projectGid
          : target.sectionGid;
  return /^\d+$/.test(gid)
    ? ok(target)
    : err({
        kind: "invalid_response",
        message: "Task creation target GID is not digit-only",
      });
};

const planTaskCreationWrite = (
  target: ResolvedTaskCreationTarget,
  mutation: TaskMutation,
  fields: readonly string[] | undefined,
): Readonly<{
  path: string;
  options: PostRequestOptions;
  schema: z.ZodType<{ data: Task & Readonly<{ gid: string }> }>;
}> => {
  const data =
    target.kind === "workspace"
      ? { ...mutation, workspace: target.workspaceGid }
      : target.kind === "project"
        ? { ...mutation, projects: [target.projectGid] }
        : target.kind === "section"
          ? {
              ...mutation,
              projects: [target.projectGid],
              memberships: [
                { project: target.projectGid, section: target.sectionGid },
              ],
            }
          : mutation;
  const selection = mutationFieldSelection(fields);
  return {
    path:
      target.kind === "subtask" ? `tasks/${target.parentId}/subtasks` : "tasks",
    options: {
      method: "POST",
      outcomeUnknownHint:
        target.kind === "workspace"
          ? "Search the workspace in Asana for the new task before retrying."
          : "List tasks in the destination and look for the new task before retrying.",
      ...(selection.searchParams === undefined
        ? {}
        : { searchParams: selection.searchParams }),
      body: { data },
    },
    schema: z.object({ data: buildCreatedTaskSchema(selection.fields) }),
  };
};

const sectionProjectSchema = z.object({
  data: z.object({
    project: z.object({ gid: z.string().regex(/^\d+$/) }),
  }),
});

export async function inspectTaskTarget(
  transport: AsanaHttpTransport,
  reader: TaskGateway & ProjectReadGateway,
  token: string,
  target: TaskCreationTarget,
): Promise<Result<ResolvedTaskCreationTarget, TaskReadError>> {
  const resolved = await resolveTaskCreationTarget(transport, token, target);
  if (!resolved.ok || resolved.value.kind === "section") return resolved;
  const { value } = resolved;
  const fields = ["gid"];
  if (value.kind === "subtask") {
    const parent = await reader.getTask(token, value.parentId, fields);
    return parent.ok ? resolved : parent;
  }
  if (value.kind === "project") {
    const project = await reader.getProject({
      token,
      projectGid: value.projectGid,
      fields,
    });
    return project.ok ? resolved : project;
  }
  const workspace = await transport.request(
    token,
    `workspaces/${value.workspaceGid}`,
    { method: "GET", searchParams: { opt_fields: "gid" } },
    z.object({ data: z.object({ gid: z.string().regex(/^\d+$/) }) }),
  );
  return workspace.ok
    ? resolved
    : err(mapResourceError(workspace.error, "Workspace not found"));
}

async function resolveTaskCreationTarget(
  transport: AsanaHttpTransport,
  token: string,
  target: TaskCreationTarget,
): Promise<Result<ResolvedTaskCreationTarget, TaskReadError>> {
  const validated = validateTaskCreationTargetGid(target);
  if (!validated.ok) return validated;
  if (target.kind !== "section") return ok(target);
  const project = await sectionProjectGid(transport, token, target.sectionGid);
  return project.ok ? ok({ ...target, projectGid: project.value }) : project;
}

export async function createTask(
  transport: AsanaHttpTransport,
  token: string,
  target: TaskCreationTarget,
  mutation: TaskMutation,
  fields?: readonly string[],
): Promise<Result<Task & Readonly<{ gid: string }>, TaskWriteError>> {
  const resolvedTarget = await resolveTaskCreationTarget(
    transport,
    token,
    target,
  );
  if (!resolvedTarget.ok) return resolvedTarget;
  const planned = planTaskCreationWrite(resolvedTarget.value, mutation, fields);
  const result = await transport.request(
    token,
    planned.path,
    planned.options,
    planned.schema,
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Task not found"));
  }
  return ok(result.value.data);
}

async function sectionProjectGid(
  transport: AsanaHttpTransport,
  token: string,
  sectionGid: string,
): Promise<Result<string, TaskReadError>> {
  const section = await transport.request(
    token,
    `sections/${sectionGid}`,
    { method: "GET", searchParams: { opt_fields: "project.gid" } },
    sectionProjectSchema,
  );
  return section.ok
    ? ok(section.value.data.project.gid)
    : err(mapResourceError(section.error, "Section not found"));
}
