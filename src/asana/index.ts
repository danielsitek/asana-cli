import { z } from "zod";
import {
  selectAttachment,
  type Attachment,
  type AttachmentGateway,
} from "../attachments/index.ts";
import type {
  Comment,
  CommentReplyTarget,
  TaskCommentCreationGateway,
  TaskStoryGateway,
} from "../comments/index.ts";
import type {
  MyTasksDiscoveryGateway,
  MyTaskSectionsDiscoveryGateway,
} from "../config/index.ts";
import type {
  Identity,
  IdentityError,
  IdentityGateway,
} from "../identity/index.ts";
import type {
  ProjectGateway,
  ProjectReadGateway,
  ProjectSectionGateway,
  ProjectCustomFieldSettingGateway,
} from "../projects/index.ts";
import {
  type Task,
  type TaskGateway,
  type TaskCreationGateway,
  type TaskCreationTarget,
  type TaskListGateway,
  type TaskListPage,
  type TaskMutation,
  type TaskMutationGateway,
  type TaskParentMutationGateway,
  type TaskReadError,
  type ResolvedTaskCreationTarget,
  type TaskWriteError,
} from "../tasks/index.ts";
import type { WorkspaceGateway } from "../workspaces/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { projectFields } from "../utils/project-fields.ts";
import {
  AsanaHttpTransport,
  type HttpRequestOptions,
  type HttpTransportOptions,
  type PostRequestOptions,
} from "./http-transport.ts";
import {
  hasOwn,
  isDigitOnlyGid,
  isRecord,
  knownTaskFieldsAreValid,
} from "./response-validation.ts";
import {
  buildCommentSchema,
  commentReplyTargetSchema,
  prepareTaskStoriesRequest,
  type TaskStoriesOptions,
} from "./stories.ts";
import { mapResourceError } from "./resource-errors.ts";
import { listWorkspaces } from "./workspace-reads.ts";
import {
  listProjects,
  getProject,
  listProjectSections,
  listProjectCustomFieldSettings,
} from "./project-reads.ts";
import {
  discoverMyTaskSections,
  discoverMyTasks,
} from "./my-tasks-discovery.ts";

const userSchema = z
  .object({ gid: z.string(), name: z.string() })
  .passthrough();

export type AsanaClientOptions = HttpTransportOptions;

const assigneeFieldsOf = (fields: readonly string[]): ReadonlySet<string> =>
  new Set(
    fields
      .filter((field) => field === "assignee.gid" || field === "assignee.name")
      .map((field) => field.slice("assignee.".length)),
  );

const taskMatchesFields = (
  value: unknown,
  fields: readonly string[],
): boolean => {
  const requestedTopLevelFields = new Set(
    fields.map((field) => field.split(".", 1)[0] ?? field),
  );
  return (
    isRecord(value) &&
    [...requestedTopLevelFields].every((field) => hasOwn(value, field)) &&
    knownTaskFieldsAreValid(value, assigneeFieldsOf(fields))
  );
};

const buildTaskSchema = (fields: readonly string[]): z.ZodType<Task> =>
  z.custom<Task>((value) => taskMatchesFields(value, fields));

const projectTaskFields = (
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> | undefined => {
  // Asana omits number_value from custom fields of other types.
  const projected = projectFields(value, fields, [
    "custom_fields.number_value",
  ]);
  return projected.found ? projected.value : undefined;
};

// Mutations narrow the response to the selected paths, so unrequested Asana
// fields never leak into the output; reads keep their passthrough object.
const mutatedTaskMatches = (
  value: unknown,
  fields: readonly string[],
): boolean =>
  isRecord(value) &&
  knownTaskFieldsAreValid(value, assigneeFieldsOf(fields)) &&
  projectTaskFields(value, fields) !== undefined;

const buildMutatedTaskSchema = (
  fields: readonly string[] | undefined,
): z.ZodType<Task> =>
  fields === undefined
    ? buildTaskSchema([])
    : z
        .custom<Task>((value) => mutatedTaskMatches(value, fields))
        .transform((value) => projectTaskFields(value, fields) as Task);

const createdTaskMatches = (
  value: unknown,
  fields: readonly string[] | undefined,
): boolean =>
  isRecord(value) &&
  isDigitOnlyGid(value.gid) &&
  (fields === undefined
    ? knownTaskFieldsAreValid(value, new Set())
    : mutatedTaskMatches(value, fields));

const buildCreatedTaskSchema = (
  fields: readonly string[] | undefined,
): z.ZodType<Task & Readonly<{ gid: string }>> => {
  const schema = z.custom<Task & Readonly<{ gid: string }>>((value) =>
    createdTaskMatches(value, fields),
  );
  return fields === undefined
    ? schema
    : schema.transform(
        (value) =>
          projectTaskFields(value, fields) as Task & Readonly<{ gid: string }>,
      );
};

// Asana omits gid unless it is requested, but gid is the stable task identity
// and the handle staged creation writes need, so it is always selected.
const withGidField = (fields: readonly string[]): readonly string[] =>
  fields.includes("gid") ? fields : ["gid", ...fields];

const mutationFieldSelection = (
  fields: readonly string[] | undefined,
): Readonly<{
  searchParams?: Readonly<Record<string, string>>;
  fields?: readonly string[];
}> => {
  if (fields === undefined) return {};
  const selected = withGidField(fields);
  return {
    searchParams: { opt_fields: selected.join(",") },
    fields: selected,
  };
};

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

const buildTaskListPageSchema = (fields: readonly string[]) =>
  z.object({
    data: z.array(buildTaskSchema(fields)),
    next_page: z
      .object({ offset: z.string() })
      .passthrough()
      .nullable()
      .optional(),
  });

const attachmentSchema = z
  .object({
    gid: z.string().regex(/^\d+$/),
    name: z.string(),
    resource_subtype: z.string(),
    size: z.number().nonnegative().nullable().optional(),
    created_at: z.string().optional(),
    parent: z
      .object({ gid: z.string().regex(/^\d+$/) })
      .passthrough()
      .nullable()
      .optional(),
    download_url: z.string().nullable().optional(),
  })
  .passthrough();

const attachmentPageSchema = z.object({
  data: z.array(attachmentSchema),
  next_page: z
    .object({ offset: z.string() })
    .passthrough()
    .nullable()
    .optional(),
});

export class AsanaHttpClient
  implements
    AttachmentGateway,
    IdentityGateway,
    MyTasksDiscoveryGateway,
    MyTaskSectionsDiscoveryGateway,
    ProjectSectionGateway,
    ProjectCustomFieldSettingGateway,
    TaskGateway,
    TaskCreationGateway,
    TaskListGateway,
    TaskMutationGateway,
    TaskParentMutationGateway,
    TaskStoryGateway,
    TaskCommentCreationGateway,
    WorkspaceGateway,
    ProjectGateway,
    ProjectReadGateway
{
  readonly #transport: AsanaHttpTransport;

  constructor(options: AsanaClientOptions = {}) {
    this.#transport = new AsanaHttpTransport(options);
  }

  async #request<T>(
    token: string,
    path: string,
    options: HttpRequestOptions,
    schema: z.ZodType<T>,
  ): Promise<Result<T, IdentityError>> {
    return this.#transport.request(token, path, options, schema);
  }

  async getAuthenticatedUser(
    token: string,
  ): Promise<Result<Identity, IdentityError>> {
    const schema = z.object({ data: userSchema });
    const result = await this.#request(
      token,
      "users/me",
      { method: "GET", searchParams: { opt_fields: "gid,name" } },
      schema,
    );
    if (!result.ok) return result;
    return ok({ gid: result.value.data.gid, name: result.value.data.name });
  }

  async listTaskAttachments(
    token: string,
    taskId: string,
    options: Readonly<{
      fields: readonly string[];
      limit: number;
      offset?: string;
    }>,
  ): Promise<
    Result<
      Readonly<{ attachments: readonly Attachment[]; nextOffset?: string }>,
      TaskReadError
    >
  > {
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 100
    ) {
      return err({
        kind: "invalid_response",
        message: "Attachment page limit must be between 1 and 100",
      });
    }
    const fields = [
      ...new Set(["gid", "name", "resource_subtype", ...options.fields]),
    ];
    const result = await this.#request(
      token,
      "attachments",
      {
        method: "GET",
        searchParams: {
          parent: taskId,
          limit: String(options.limit),
          opt_fields: fields.join(","),
          ...(options.offset === undefined ? {} : { offset: options.offset }),
        },
      },
      attachmentPageSchema,
    );
    if (!result.ok)
      return err(mapResourceError(result.error, "Task not found"));
    return ok({
      attachments: result.value.data.map((attachment) =>
        selectAttachment(attachment, options.fields),
      ),
      ...(result.value.next_page?.offset === undefined
        ? {}
        : { nextOffset: result.value.next_page.offset }),
    });
  }

  async getAttachment(
    token: string,
    gid: string,
  ): Promise<
    Result<
      Readonly<{ gid: string; name: string; download_url: string | null }>,
      TaskReadError
    >
  > {
    const result = await this.#request(
      token,
      `attachments/${gid}`,
      {
        method: "GET",
        searchParams: { opt_fields: "gid,name,resource_subtype,download_url" },
      },
      z.object({ data: attachmentSchema }),
    );
    if (!result.ok)
      return err(mapResourceError(result.error, "Attachment not found"));
    return ok({
      gid: result.value.data.gid,
      name: result.value.data.name,
      download_url: result.value.data.download_url ?? null,
    });
  }

  listWorkspaces(
    token: string,
    options: Readonly<{ limit: number; offset?: string }>,
  ) {
    return listWorkspaces(this.#transport, token, options);
  }
  listProjects(
    token: string,
    workspaceGid: string,
    options: Readonly<{ limit: number; offset?: string }>,
  ) {
    return listProjects(this.#transport, token, workspaceGid, options);
  }
  getProject(
    request: Readonly<{
      token: string;
      projectGid: string;
      fields: readonly string[];
    }>,
  ) {
    return getProject(this.#transport, request);
  }
  listProjectSections(
    request: Parameters<ProjectSectionGateway["listProjectSections"]>[0],
  ) {
    return listProjectSections(this.#transport, request);
  }
  listProjectCustomFieldSettings(
    request: Parameters<
      ProjectCustomFieldSettingGateway["listProjectCustomFieldSettings"]
    >[0],
  ) {
    return listProjectCustomFieldSettings(this.#transport, request);
  }
  discoverMyTaskSections(token: string, workspaceGid: string) {
    return discoverMyTaskSections(this.#transport, token, workspaceGid);
  }
  discoverMyTasks(token: string, workspaceGid: string) {
    return discoverMyTasks(this.#transport, token, workspaceGid);
  }
  async getTask(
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

    const result = await this.#request(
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

  async updateTask(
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
        ? await this.#request(token, path, options, schema)
        : await this.#transport.request(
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

  async setTaskParent(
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
    const result = await this.#transport.request(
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

  async moveTaskToSection(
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
    const read = await this.#request(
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

    const moved = await this.#transport.request(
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

  async addTaskToProject(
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
    const read = await this.#request(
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

    const added = await this.#transport.request(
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

  async inspectTaskTarget(
    token: string,
    target: TaskCreationTarget,
  ): Promise<Result<ResolvedTaskCreationTarget, TaskReadError>> {
    const resolved = await this.#resolveTaskCreationTarget(token, target);
    if (!resolved.ok || resolved.value.kind === "section") return resolved;
    const { value } = resolved;
    const fields = ["gid"];
    if (value.kind === "subtask") {
      const parent = await this.getTask(token, value.parentId, fields);
      return parent.ok ? resolved : parent;
    }
    if (value.kind === "project") {
      const project = await this.getProject({
        token,
        projectGid: value.projectGid,
        fields,
      });
      return project.ok ? resolved : project;
    }
    const workspace = await this.#request(
      token,
      `workspaces/${value.workspaceGid}`,
      { method: "GET", searchParams: { opt_fields: "gid" } },
      z.object({ data: z.object({ gid: z.string().regex(/^\d+$/) }) }),
    );
    return workspace.ok
      ? resolved
      : err(mapResourceError(workspace.error, "Workspace not found"));
  }

  async #resolveTaskCreationTarget(
    token: string,
    target: TaskCreationTarget,
  ): Promise<Result<ResolvedTaskCreationTarget, TaskReadError>> {
    const validated = validateTaskCreationTargetGid(target);
    if (!validated.ok) return validated;
    if (target.kind !== "section") return ok(target);
    const project = await this.#sectionProjectGid(token, target.sectionGid);
    return project.ok ? ok({ ...target, projectGid: project.value }) : project;
  }

  async createTask(
    token: string,
    target: TaskCreationTarget,
    mutation: TaskMutation,
    fields?: readonly string[],
  ): Promise<Result<Task & Readonly<{ gid: string }>, TaskWriteError>> {
    const resolvedTarget = await this.#resolveTaskCreationTarget(token, target);
    if (!resolvedTarget.ok) return resolvedTarget;
    const planned = planTaskCreationWrite(
      resolvedTarget.value,
      mutation,
      fields,
    );
    const result = await this.#transport.request(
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

  async #sectionProjectGid(
    token: string,
    sectionGid: string,
  ): Promise<Result<string, TaskReadError>> {
    const section = await this.#request(
      token,
      `sections/${sectionGid}`,
      { method: "GET", searchParams: { opt_fields: "project.gid" } },
      sectionProjectSchema,
    );
    return section.ok
      ? ok(section.value.data.project.gid)
      : err(mapResourceError(section.error, "Section not found"));
  }

  async getTaskStories(
    token: string,
    taskId: string,
    options: TaskStoriesOptions,
  ): Promise<
    Result<
      Readonly<{
        stories: readonly Comment[];
        nextOffset?: string;
      }>,
      TaskReadError
    >
  > {
    const request = prepareTaskStoriesRequest(taskId, options);
    if (!request.ok) return request;
    const result = await this.#request(
      token,
      request.value.path,
      request.value.options,
      request.value.schema,
    );
    if (!result.ok) {
      return err(mapResourceError(result.error, "Task not found"));
    }
    return ok({
      stories: result.value.data,
      ...(result.value.next_page?.offset === undefined
        ? {}
        : { nextOffset: result.value.next_page.offset }),
    });
  }

  async #getTasksForResource(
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

    const result = await this.#request(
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

  async getSectionTasks(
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
    return this.#getTasksForResource(
      token,
      `sections/${sectionGid}/tasks`,
      options,
    );
  }

  async getProjectTasks(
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
    return this.#getTasksForResource(
      token,
      `projects/${projectGid}/tasks`,
      options,
    );
  }

  async getTaskSubtasks(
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
    return this.#getTasksForResource(
      token,
      `tasks/${parentGid}/subtasks`,
      options,
    );
  }

  async getCommentReplyTarget(
    token: string,
    storyId: string,
  ): Promise<Result<CommentReplyTarget, TaskReadError>> {
    if (!isDigitOnlyGid(storyId)) {
      return err({
        kind: "invalid_response",
        message: "Story GID is not digit-only",
      });
    }
    const result = await this.#request(
      token,
      `stories/${storyId}`,
      {
        method: "GET",
        searchParams: {
          opt_fields: "resource_subtype,target.gid,comment_gid,anchor_gid",
        },
      },
      commentReplyTargetSchema,
    );
    return result.ok
      ? ok(result.value.data)
      : err(mapResourceError(result.error, "Story not found"));
  }

  async createTaskComment(
    token: string,
    taskId: string,
    text: string,
    fields: readonly string[],
    parentCommentGid?: string,
  ): Promise<Result<Comment, TaskWriteError>> {
    if (!/^\d+$/.test(taskId)) {
      return err({
        kind: "invalid_response",
        message: "Task GID is not digit-only",
      });
    }

    const result = await this.#transport.request(
      token,
      `tasks/${taskId}/stories`,
      {
        method: "POST",
        outcomeUnknownHint:
          "Check the task's comments with tasks comments before retrying.",
        searchParams: { opt_fields: fields.join(",") },
        body: {
          data: {
            text,
            ...(parentCommentGid === undefined
              ? {}
              : { parent_comment: parentCommentGid }),
          },
        },
      },
      z.object({ data: buildCommentSchema(fields) }),
    );
    if (!result.ok) {
      return err(mapResourceError(result.error, "Task not found"));
    }
    return ok(result.value.data);
  }
}
