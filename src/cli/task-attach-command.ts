import { partialWrite } from "./partial-write.ts";
import { ASANA_ERROR_CODES, asanaFailure } from "./errors.ts";
import {
  executeAttachmentUpload,
  MAX_ATTACHMENT_BYTES,
  prepareAttachmentUpload,
  previewAttachmentUpload,
} from "../attachments/upload.ts";
import { renderJson, renderTaskDetail } from "../output/index.ts";
import type { CommandResult } from "./contracts.ts";
import { withCommandCapabilities } from "./capabilities.ts";
import {
  internalError,
  renderTaskPreview,
  type TaskCommandContext,
} from "./task-command-context.ts";

type Options = Readonly<{
  file: string;
  dryRun?: boolean;
  name?: string;
  inline?: string | boolean;
}>;

const runTaskAttach = async (
  context: TaskCommandContext,
  id: string,
  options: Options,
): Promise<CommandResult> => {
  const invocation = context.beginCommand();
  const prepared = await prepareAttachmentUpload(id, options);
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
  const attached = await executeAttachmentUpload(
    token.value,
    prepared.value,
    reader,
    writer,
    (upload) =>
      context.dependencies.onWriteProgress?.(
        { upload },
        "inline",
        invocation.json,
      ),
  );
  if (!attached.ok) {
    if (attached.error.kind === "invalid_usage")
      return context.usageError(attached.error.message);
    if (attached.error.kind === "internal_error")
      return internalError(attached.error.message);
    if (attached.error.kind !== "partial") return asanaFailure(attached.error);
    return partialWrite(
      { upload: attached.error.uploaded },
      "inline",
      asanaFailure(attached.error.failed).error.message,
      invocation.json,
    );
  }
  return {
    stdout: invocation.json
      ? renderJson(attached.value)
      : renderTaskDetail(attached.value),
    stderr: "",
    exitCode: 0,
  };
};

export const registerTaskAttachCommand = (
  context: TaskCommandContext,
): void => {
  const command = context.tasks
    .command("attach")
    .argument("<id>", "task GID or Asana task URL")
    .usage("--file <path> [options] <id>")
    .description(
      "upload a file to a task and optionally insert an inline image",
    )
    .requiredOption("--file <path>", "local file to upload")
    .option("--dry-run", "preview the upload without writing")
    .option("--name <name>", "attachment filename")
    .option(
      "--inline [position]",
      "insert an image into html_notes (append or prepend)",
    )
    .action(async (id: string, options: Options) =>
      context.complete(await runTaskAttach(context, id, options)),
    );
  withCommandCapabilities(command, {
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
