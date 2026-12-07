import type { WriteProgress } from "./partial-write.ts";
import type { Command } from "commander";

import type {
  MyTaskSectionsDiscoveryGateway,
  MyTasksDiscoveryGateway,
  ConfigContext,
} from "../config/index.ts";
import type { AttachmentGateway } from "../attachments/index.ts";
import type { AttachmentWriteGateway } from "../attachments/upload.ts";
import type { FetchAttachment } from "../attachments/download.ts";
import type {
  TaskCommentCreationGateway,
  TaskStoryGateway,
} from "../comments/index.ts";
import type { IdentityGateway } from "../identity/index.ts";
import type {
  ProjectCustomFieldSettingGateway,
  ProjectGateway,
  ProjectReadGateway,
  ProjectSectionGateway,
} from "../projects/index.ts";
import type {
  TaskCreationGateway,
  TaskGateway,
  TaskTargetReader,
  TaskListGateway,
  TaskMutationGateway,
  TaskParentMutationGateway,
  TaskProjectMutationGateway,
  TaskSectionMutationGateway,
} from "../tasks/index.ts";
import type { CliError } from "../shared/errors.ts";
import type { UpdateNotice } from "../update/index.ts";
import type { WorkspaceGateway } from "../workspaces/index.ts";

export type Execution = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number;
}>;

export type CommandResult =
  | Execution
  | Readonly<{ error: CliError; exitCode: number }>;

export type CommandRegistration = Readonly<{
  program: Command;
  beginCommand: () => { json: boolean };
  complete: (execution: CommandResult) => void;
}>;

export type ExecuteDependencies = Readonly<{
  environment: Readonly<Record<string, string | undefined>>;
  stdoutIsTTY?: boolean;
  onWriteProgress?: WriteProgress;
  identity: IdentityGateway;
  taskReader?: TaskGateway;
  taskTargetReader?: TaskTargetReader;
  taskCreator?: TaskCreationGateway;
  taskWriter?: TaskMutationGateway;
  taskParentWriter?: TaskParentMutationGateway;
  taskProjectWriter?: TaskProjectMutationGateway;
  taskSectionWriter?: TaskSectionMutationGateway;
  taskListReader?: TaskListGateway;
  attachmentReader?: AttachmentGateway;
  attachmentWriter?: AttachmentWriteGateway;
  fetchAttachment?: FetchAttachment;
  commentReader?: TaskStoryGateway;
  commentWriter?: TaskCommentCreationGateway;
  workspaceReader?: WorkspaceGateway;
  projectReader?: ProjectGateway;
  projectDetailReader?: ProjectReadGateway;
  projectSectionReader?: ProjectSectionGateway;
  projectCustomFieldSettingReader?: ProjectCustomFieldSettingGateway;
  readFile?: (path: string) => Promise<string>;
  readStdin?: () => Promise<string>;
  discovery?: MyTasksDiscoveryGateway;
  myTaskSectionsDiscovery?: MyTaskSectionsDiscoveryGateway;
  configuration?: ConfigContext;
  version?: string;
  checkForUpdate?: (completed: Execution) => Promise<UpdateNotice | undefined>;
}>;
