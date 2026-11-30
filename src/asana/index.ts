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

  listTaskAttachments(
    ...args: Parameters<AttachmentGateway["listTaskAttachments"]>
  ) {
    return listTaskAttachments(this.#transport, ...args);
  }

  getAttachment(...args: Parameters<AttachmentGateway["getAttachment"]>) {
    return getAttachment(this.#transport, ...args);
  }

  listWorkspaces(...args: Parameters<WorkspaceGateway["listWorkspaces"]>) {
    return listWorkspaces(this.#transport, ...args);
  }

  listProjects(...args: Parameters<ProjectGateway["listProjects"]>) {
    return listProjects(this.#transport, ...args);
  }

  getProject(...args: Parameters<ProjectReadGateway["getProject"]>) {
    return getProject(this.#transport, ...args);
  }

  listProjectSections(
    ...args: Parameters<ProjectSectionGateway["listProjectSections"]>
  ) {
    return listProjectSections(this.#transport, ...args);
  }

  listProjectCustomFieldSettings(
    ...args: Parameters<
      ProjectCustomFieldSettingGateway["listProjectCustomFieldSettings"]
    >
  ) {
    return listProjectCustomFieldSettings(this.#transport, ...args);
  }

  discoverMyTaskSections(
    ...args: Parameters<
      MyTaskSectionsDiscoveryGateway["discoverMyTaskSections"]
    >
  ) {
    return discoverMyTaskSections(this.#transport, ...args);
  }

  discoverMyTasks(
    ...args: Parameters<MyTasksDiscoveryGateway["discoverMyTasks"]>
  ) {
    return discoverMyTasks(this.#transport, this, ...args);
  }

  getTask(...args: Parameters<TaskGateway["getTask"]>) {
    return getTask(this.#transport, ...args);
  }

  updateTask(...args: Parameters<TaskMutationGateway["updateTask"]>) {
    return updateTask(this.#transport, ...args);
  }

  setTaskParent(
    ...args: Parameters<TaskParentMutationGateway["setTaskParent"]>
  ) {
    return setTaskParent(this.#transport, ...args);
  }

  moveTaskToSection(
    ...args: Parameters<TaskSectionMutationGateway["moveTaskToSection"]>
  ) {
    return moveTaskToSection(this.#transport, ...args);
  }

  addTaskToProject(
    ...args: Parameters<TaskProjectMutationGateway["addTaskToProject"]>
  ) {
    return addTaskToProject(this.#transport, ...args);
  }

  inspectTaskTarget(
    ...args: Parameters<TaskTargetReader["inspectTaskTarget"]>
  ) {
    return inspectTaskTarget(this.#transport, this, ...args);
  }

  createTask(...args: Parameters<TaskCreationGateway["createTask"]>) {
    return createTask(this.#transport, ...args);
  }

  getTaskStories(...args: Parameters<TaskStoryGateway["getTaskStories"]>) {
    return getTaskStories(this.#transport, ...args);
  }

  getSectionTasks(...args: Parameters<TaskListGateway["getSectionTasks"]>) {
    return getSectionTasks(this.#transport, ...args);
  }

  getProjectTasks(...args: Parameters<TaskListGateway["getProjectTasks"]>) {
    return getProjectTasks(this.#transport, ...args);
  }

  getTaskSubtasks(...args: Parameters<TaskListGateway["getTaskSubtasks"]>) {
    return getTaskSubtasks(this.#transport, ...args);
  }

  getCommentReplyTarget(
    ...args: Parameters<TaskCommentCreationGateway["getCommentReplyTarget"]>
  ) {
    return getCommentReplyTarget(this.#transport, ...args);
  }

  createTaskComment(
    ...args: Parameters<TaskCommentCreationGateway["createTaskComment"]>
  ) {
    return createTaskComment(this.#transport, ...args);
  }
}
