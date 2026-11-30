import { z } from "zod";
import { type AttachmentGateway } from "../attachments/index.ts";
import type {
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
  type TaskGateway,
  type TaskMutation,
  type TaskCreationTarget,
  type TaskCreationGateway,
  type TaskTargetReader,
  type TaskListGateway,
  type TaskSectionMutationGateway,
  type TaskProjectMutationGateway,
  type TaskMutationGateway,
  type TaskParentMutationGateway,
} from "../tasks/index.ts";
import type { WorkspaceGateway } from "../workspaces/index.ts";
import { ok, type Result } from "../shared/result.ts";
import {
  AsanaHttpTransport,
  type HttpTransportOptions,
} from "./http-transport.ts";
import type { TaskStoriesOptions } from "./stories.ts";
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
import {
  getTask,
  getSectionTasks,
  getProjectTasks,
  getTaskSubtasks,
} from "./task-reads.ts";
import {
  updateTask,
  setTaskParent,
  moveTaskToSection,
  addTaskToProject,
} from "./task-mutations.ts";
import { inspectTaskTarget, createTask } from "./task-creation.ts";
import { listTaskAttachments, getAttachment } from "./attachment-reads.ts";
import {
  getTaskStories,
  getCommentReplyTarget,
  createTaskComment,
} from "./comment-requests.ts";

const userSchema = z
  .object({ gid: z.string(), name: z.string() })
  .passthrough();

export type AsanaClientOptions = HttpTransportOptions;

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
    TaskTargetReader,
    TaskSectionMutationGateway,
    TaskProjectMutationGateway,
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

  async getAuthenticatedUser(
    token: string,
  ): Promise<Result<Identity, IdentityError>> {
    const schema = z.object({ data: userSchema });
    const result = await this.#transport.request(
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
    options: Parameters<AttachmentGateway["listTaskAttachments"]>[2],
  ) {
    return listTaskAttachments(this.#transport, token, taskId, options);
  }

  async getAttachment(token: string, gid: string) {
    return getAttachment(this.#transport, token, gid);
  }

  async listWorkspaces(
    token: string,
    options: Parameters<WorkspaceGateway["listWorkspaces"]>[1],
  ) {
    return listWorkspaces(this.#transport, token, options);
  }

  async listProjects(
    token: string,
    workspaceGid: string,
    options: Parameters<ProjectGateway["listProjects"]>[2],
  ) {
    return listProjects(this.#transport, token, workspaceGid, options);
  }

  async getProject(request: Parameters<ProjectReadGateway["getProject"]>[0]) {
    return getProject(this.#transport, request);
  }

  async listProjectSections(
    request: Parameters<ProjectSectionGateway["listProjectSections"]>[0],
  ) {
    return listProjectSections(this.#transport, request);
  }

  async listProjectCustomFieldSettings(
    request: Parameters<
      ProjectCustomFieldSettingGateway["listProjectCustomFieldSettings"]
    >[0],
  ) {
    return listProjectCustomFieldSettings(this.#transport, request);
  }

  async discoverMyTaskSections(token: string, workspaceGid: string) {
    return discoverMyTaskSections(this.#transport, token, workspaceGid);
  }

  async discoverMyTasks(token: string, workspaceGid: string) {
    return discoverMyTasks(this.#transport, this, token, workspaceGid);
  }

  async getTask(token: string, taskId: string, fields: readonly string[]) {
    return getTask(this.#transport, token, taskId, fields);
  }

  async updateTask(
    token: string,
    taskId: string,
    mutation: TaskMutation,
    fields?: readonly string[],
  ) {
    return updateTask(this.#transport, token, taskId, mutation, fields);
  }

  async setTaskParent(
    token: string,
    taskId: string,
    parentId: string | null,
    fields?: readonly string[],
  ) {
    return setTaskParent(this.#transport, token, taskId, parentId, fields);
  }

  async moveTaskToSection(
    token: string,
    taskId: string,
    sectionGid: string,
    fields?: readonly string[],
  ) {
    return moveTaskToSection(
      this.#transport,
      token,
      taskId,
      sectionGid,
      fields,
    );
  }

  async addTaskToProject(
    token: string,
    taskId: string,
    projectGid: string,
    fields?: readonly string[],
  ) {
    return addTaskToProject(this.#transport, token, taskId, projectGid, fields);
  }

  async inspectTaskTarget(token: string, target: TaskCreationTarget) {
    return inspectTaskTarget(this.#transport, this, token, target);
  }

  async createTask(
    token: string,
    target: TaskCreationTarget,
    mutation: TaskMutation,
    fields?: readonly string[],
  ) {
    return createTask(this.#transport, token, target, mutation, fields);
  }

  async getTaskStories(
    token: string,
    taskId: string,
    options: TaskStoriesOptions,
  ) {
    return getTaskStories(this.#transport, token, taskId, options);
  }

  async getSectionTasks(
    token: string,
    sectionGid: string,
    options: Parameters<TaskListGateway["getSectionTasks"]>[2],
  ) {
    return getSectionTasks(this.#transport, token, sectionGid, options);
  }

  async getProjectTasks(
    token: string,
    projectGid: string,
    options: Parameters<TaskListGateway["getProjectTasks"]>[2],
  ) {
    return getProjectTasks(this.#transport, token, projectGid, options);
  }

  async getTaskSubtasks(
    token: string,
    parentGid: string,
    options: Parameters<TaskListGateway["getTaskSubtasks"]>[2],
  ) {
    return getTaskSubtasks(this.#transport, token, parentGid, options);
  }

  async getCommentReplyTarget(token: string, storyId: string) {
    return getCommentReplyTarget(this.#transport, token, storyId);
  }

  async createTaskComment(
    token: string,
    taskId: string,
    text: string,
    fields: readonly string[],
    parentCommentGid?: string,
  ) {
    return createTaskComment(
      this.#transport,
      token,
      taskId,
      text,
      fields,
      parentCommentGid,
    );
  }
}
