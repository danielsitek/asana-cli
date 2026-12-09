import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";

import { err, ok, type Result } from "../shared/result.ts";
import {
  parseTaskId,
  type TaskGateway,
  type TaskReadError,
  type TaskWriteError,
} from "../tasks/index.ts";
import {
  readTaskHtmlNotes,
  splitTaskHtmlNotes,
  type TaskHtmlNotesBody,
} from "../tasks/task-html-notes.ts";

export const MAX_ATTACHMENT_BYTES = 100_000_000;

export type InlinePosition = "append" | "prepend";

export type UploadedAttachment = Readonly<{
  gid: string;
  name: string;
  size: number;
  content_type: string;
}>;

export interface AttachmentWriteGateway {
  uploadTaskAttachment(
    token: string,
    taskId: string,
    file: Readonly<{ name: string; bytes: Uint8Array; contentType: string }>,
  ): Promise<Result<UploadedAttachment, TaskWriteError>>;
  setTaskHtmlNotes(
    token: string,
    taskId: string,
    htmlNotes: string,
  ): Promise<Result<void, TaskWriteError>>;
}

export type AttachmentUploadError =
  | TaskWriteError
  | Readonly<{ kind: "invalid_usage"; message: string }>
  | Readonly<{ kind: "internal_error"; message: string }>
  | Readonly<{
      kind: "partial";
      uploaded: UploadedAttachment;
      failed: TaskWriteError;
    }>;

export type PreparedUpload = Readonly<{
  taskId: string;
  name: string;
  bytes: Uint8Array;
  contentType: string;
  inline?: InlinePosition;
}>;

export const inlineMode = (
  value: string | boolean | undefined,
): Result<
  InlinePosition | undefined,
  Readonly<{ kind: "invalid_usage"; message: string }>
> =>
  value === undefined || value === false
    ? ok(undefined)
    : value === true || value === "append"
      ? ok("append")
      : value === "prepend"
        ? ok("prepend")
        : err({
            kind: "invalid_usage",
            message: "--inline must be append or prepend",
          });

const loadAttachmentFile = async (
  options: Readonly<{ file: string; name?: string }>,
): Promise<
  Result<
    Pick<PreparedUpload, "name" | "bytes" | "contentType">,
    AttachmentUploadError
  >
> => {
  const name = options.name ?? basename(options.file);
  if (
    name.trim() === "" ||
    name === "." ||
    name === ".." ||
    /[/\\]/.test(name)
  ) {
    return err({ kind: "invalid_usage", message: "Invalid attachment name" });
  }
  let bytes: Uint8Array;
  try {
    const info = await stat(options.file);
    if (!info.isFile())
      return err({
        kind: "invalid_usage",
        message: "Attachment path must be a readable file",
      });
    if (info.size > MAX_ATTACHMENT_BYTES)
      return err({
        kind: "invalid_usage",
        message: "Attachment exceeds Asana's 100 MB upload limit",
      });
    bytes = await readFile(options.file);
  } catch {
    return err({
      kind: "invalid_usage",
      message: "Attachment path must be a readable file",
    });
  }
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    return err({
      kind: "invalid_usage",
      message: "Attachment exceeds Asana's 100 MB upload limit",
    });
  }
  const contentType = Bun.file(options.file).type;
  return ok({ name, bytes, contentType });
};

export const prepareAttachmentUpload = async (
  taskIdInput: string,
  options: Readonly<{ file: string; name?: string; inline?: string | boolean }>,
): Promise<Result<PreparedUpload, AttachmentUploadError>> => {
  const task = parseTaskId(taskIdInput);
  if (!task.ok) return err({ kind: "invalid_usage", message: task.error });
  const inline = inlineMode(options.inline);
  if (!inline.ok) return inline;
  const file = await loadAttachmentFile(options);
  if (!file.ok) return file;
  if (inline.value && !file.value.contentType.startsWith("image/")) {
    return err({
      kind: "invalid_usage",
      message: "--inline requires an image file",
    });
  }
  return ok({
    taskId: task.value,
    ...file.value,
    ...(inline.value ? { inline: inline.value } : {}),
  });
};

export const placeInlineImage = (
  body: TaskHtmlNotesBody,
  gid: string,
  position: InlinePosition,
): string => {
  const { opening, content, closing } = body;
  const image = `<img data-asana-gid="${gid}">`;
  return (
    opening +
    (position === "prepend" ? image + content : content + image) +
    closing
  );
};

export const insertInlineImage = (
  htmlNotes: string,
  gid: string,
  position: InlinePosition,
): Result<string, TaskReadError> => {
  const body = splitTaskHtmlNotes(htmlNotes);
  return body.ok ? ok(placeInlineImage(body.value, gid, position)) : body;
};

const readInlineNotes = async (
  token: string,
  prepared: PreparedUpload,
  reader: TaskGateway | undefined,
): Promise<
  Result<
    string | undefined,
    TaskReadError | Readonly<{ kind: "internal_error"; message: string }>
  >
> => {
  if (!prepared.inline) return ok(undefined);
  if (!reader)
    return err({
      kind: "internal_error",
      message: "Task reader is required for inline uploads",
    });
  const notes = await readTaskHtmlNotes(reader, token, prepared.taskId);
  if (!notes.ok) return notes;
  const checked = splitTaskHtmlNotes(notes.value);
  return checked.ok ? notes : checked;
};

export const previewAttachmentUpload = async (
  token: string,
  prepared: PreparedUpload,
  reader: TaskGateway,
) => {
  const checked = prepared.inline
    ? await readInlineNotes(token, prepared, reader)
    : await reader.getTask(token, prepared.taskId, ["gid"]);
  if (!checked.ok) return checked;
  return ok({
    task_gid: prepared.taskId,
    file: {
      name: prepared.name,
      size: prepared.bytes.byteLength,
      content_type: prepared.contentType,
    },
    ...(prepared.inline === undefined ? {} : { inline: prepared.inline }),
  });
};

export const executeAttachmentUpload = async (
  token: string,
  prepared: PreparedUpload,
  reader: TaskGateway | undefined,
  writer: AttachmentWriteGateway,
  onProgress?: (
    uploaded: UploadedAttachment,
    pending: "inline" | "finalize",
  ) => void,
): Promise<Result<UploadedAttachment, AttachmentUploadError>> => {
  const notes = await readInlineNotes(token, prepared, reader);
  if (!notes.ok) return notes;
  const uploaded = await writer.uploadTaskAttachment(
    token,
    prepared.taskId,
    prepared,
  );
  if (!uploaded.ok) return uploaded;
  if (!prepared.inline || notes.value === undefined) {
    onProgress?.(uploaded.value, "finalize");
    return uploaded;
  }
  onProgress?.(uploaded.value, "inline");
  const updated = insertInlineImage(
    notes.value,
    uploaded.value.gid,
    prepared.inline,
  );
  if (!updated.ok)
    return err({
      kind: "partial",
      uploaded: uploaded.value,
      failed: { kind: "invalid_response", message: updated.error.message },
    });
  const written = await writer.setTaskHtmlNotes(
    token,
    prepared.taskId,
    updated.value,
  );
  if (!written.ok)
    return err({
      kind: "partial",
      uploaded: uploaded.value,
      failed: written.error,
    });
  onProgress?.(uploaded.value, "finalize");
  return uploaded;
};
