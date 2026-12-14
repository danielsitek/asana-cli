import { resourceIdentifier } from "../shared/resource-url.ts";
import { partialWrite } from "./partial-write.ts";
import { writeFailureOutcome } from "../identity/index.ts";
import { ASANA_ERROR_CODES, asanaFailure } from "./errors.ts";
import {
  executeAttachmentUpload,
  MAX_ATTACHMENT_BYTES,
  prepareAttachmentUpload,
  previewAttachmentUpload,
} from "../attachments/upload.ts";
import {
  executeExistingInline,
  planExistingInline,
  prepareExistingInline,
} from "../attachments/inline.ts";
import type { TaskWriteError } from "../tasks/index.ts";
import { renderJson, renderTaskDetail } from "../output/index.ts";
import type { CommandResult } from "./contracts.ts";
import { withCommandCapabilities } from "./capabilities.ts";
import {
  internalError,
  renderTaskPreview,
  type TaskInvocation,
  type TaskCommandContext,
} from "./task-command-context.ts";

type Options = Readonly<{
  file?: string;
  attachmentGid?: string;
  dryRun?: boolean;
  name?: string;
  inline?: string | boolean;
}>;

const inlineRecoveryHint = (
  taskId: string,
  gid: string,
  position: "append" | "prepend" = "append",
) =>
  `Verify with asana-cli tasks get ${taskId} --fields=html_notes --json. To finish safely, run asana-cli tasks attach ${taskId} --attachment-gid=${gid} --inline=${position} --json.`;

const inlineFailure = (
  completed: Readonly<Record<string, unknown>>,
  failed: TaskWriteError,
  json: boolean,
  target: Readonly<{ task_gid: string }>,
  hint: string,
) => {
  const { error } = asanaFailure(failed);
  return partialWrite(
    completed,
    "inline",
    json,
    {
      code: error.code,
      message: error.message,
      outcome: writeFailureOutcome(failed),
    },
    { target, hint },
  );
};

const attachSuccess = (
  value: Readonly<Record<string, unknown>>,
  json: boolean,
) => ({
  stdout: json ? renderJson(value) : renderTaskDetail(value),
  stderr: "",
  exitCode: 0,
});

const runExistingInline = async (
  context: TaskCommandContext,
  invocation: TaskInvocation,
  id: string,
  gid: string,
  options: Options,
): Promise<CommandResult> => {
  if (options.name !== undefined)
    return context.usageError("--name requires --file");
  const prepared = prepareExistingInline(id, gid, options.inline);
  if (!prepared.ok) return context.usageError(prepared.error);
  const token = context.requireToken();
  if (!token.ok) return token.error;
  const { attachmentReader, taskReader, attachmentWriter } =
    context.dependencies;
  if (!attachmentReader || !taskReader)
    return internalError("Attachment and task readers are required");
  const target = prepared.value;
  const { json } = invocation;
  if (options.dryRun) {
    const plan = await planExistingInline(
      token.value,
      target,
      attachmentReader,
      taskReader,
    );
    return renderTaskPreview(
      json,
      plan.ok
        ? {
            ok: true,
            value: {
              ...target,
              would_insert: plan.value.status === "needs_insert",
            },
          }
        : plan,
      context.usageError,
    );
  }
  if (!attachmentWriter) return internalError("Attachment writer is required");
  const completed = { attachment: { gid } };
  const hint = inlineRecoveryHint(target.task_gid, gid, target.inline);
  const result = await executeExistingInline(
    token.value,
    target,
    {
      attachments: attachmentReader,
      tasks: taskReader,
      writer: attachmentWriter,
    },
    () => context.onWriteProgress(completed, "inline", json, { target, hint }),
  );
  if (!result.ok) {
    const error = result.error;
    if (error.kind === "partial")
      return inlineFailure(completed, error.failed, json, target, hint);
    return error.kind === "invalid_usage"
      ? context.usageError(error.message)
      : asanaFailure(error);
  }
  return attachSuccess({ ...target, status: result.value }, json);
};

const runLocalUpload = async (
  context: TaskCommandContext,
  invocation: TaskInvocation,
  id: string,
  file: string,
  options: Options,
): Promise<CommandResult> => {
  const prepared = await prepareAttachmentUpload(id, { ...options, file });
  if (!prepared.ok) {
    return prepared.error.kind === "invalid_usage"
      ? context.usageError(prepared.error.message)
      : internalError("Attachment preparation failed");
  }
  const token = context.requireToken();
  if (!token.ok) return token.error;
  const writer = context.dependencies.attachmentWriter;
  const reader = context.dependencies.taskReader;
  if (options.dryRun) {
    if (!reader) return internalError("Task reader is required");
    return renderTaskPreview(
      invocation.json,
      await previewAttachmentUpload(token.value, prepared.value, reader),
      context.usageError,
    );
  }
  if (!writer) return internalError("Attachment writer is required");
  const target = { task_gid: prepared.value.taskId };
  const attached = await executeAttachmentUpload(
    token.value,
    prepared.value,
    reader,
    writer,
    (upload, pending) =>
      context.onWriteProgress({ upload }, pending, invocation.json, {
        target,
        hint: inlineRecoveryHint(
          target.task_gid,
          upload.gid,
          prepared.value.inline,
        ),
      }),
  );
  if (!attached.ok) {
    if (attached.error.kind === "invalid_usage")
      return context.usageError(attached.error.message);
    if (attached.error.kind === "internal_error")
      return internalError(attached.error.message);
    if (attached.error.kind !== "partial") return asanaFailure(attached.error);
    return inlineFailure(
      { upload: attached.error.uploaded },
      attached.error.failed,
      invocation.json,
      target,
      inlineRecoveryHint(
        target.task_gid,
        attached.error.uploaded.gid,
        prepared.value.inline,
      ),
    );
  }
  return attachSuccess(attached.value, invocation.json);
};

const runTaskAttach = (
  context: TaskCommandContext,
  id: string,
  options: Options,
): Promise<CommandResult> | CommandResult => {
  const invocation = context.beginCommand();
  const { file, attachmentGid } = options;
  if (file !== undefined && attachmentGid === undefined)
    return runLocalUpload(context, invocation, id, file, options);
  if (file === undefined && attachmentGid !== undefined)
    return runExistingInline(context, invocation, id, attachmentGid, options);
  return context.usageError(
    "Specify exactly one of --file or --attachment-gid",
  );
};

export const registerTaskAttachCommand = (
  context: TaskCommandContext,
): void => {
  const command = context.tasks
    .command("attach")
    .argument("<id>", "task GID or Asana task URL")
    .usage("<id> (--file <path> | --attachment-gid <gid> --inline) [options]")
    .description(
      "upload a file to a task or insert an existing attachment inline",
    )
    .option("--file <path>", "local file to upload")
    .option(
      "--attachment-gid <gid>",
      "existing task attachment GID or URL (requires --inline)",
      resourceIdentifier("attachments"),
    )
    .option(
      "--dry-run",
      "preview the upload or inline insertion without writing",
    )
    .option("--name <name>", "attachment filename for --file")
    .option(
      "--inline [position]",
      "insert an image into html_notes (append or prepend)",
    )
    .action(async (id: string, options: Options) =>
      context.complete(await runTaskAttach(context, id, options)),
    );
  withCommandCapabilities(command, {
    example: "123 --file screenshot.png --dry-run",
    operation: "write",
    requirements: { authentication: "required", configuration: "never" },
    errors: [...ASANA_ERROR_CODES, "not_found", "outcome_unknown"],
    partial: true,
    markers: {
      transmits_local_files: {
        option: "--file",
        max_bytes: MAX_ATTACHMENT_BYTES,
      },
    },
  });
  command.exitOverride();
  command.configureOutput(context.outputConfiguration);
};
