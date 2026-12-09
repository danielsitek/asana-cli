import { err, ok, type Result } from "../shared/result.ts";
import {
  parseTaskId,
  type TaskGateway,
  type TaskReadError,
} from "../tasks/index.ts";
import {
  readTaskHtmlNotes,
  splitTaskHtmlNotes,
} from "../tasks/task-html-notes.ts";
import { readAttachmentContentType } from "./download.ts";
import type { AttachmentGateway } from "./index.ts";
import { inlineMode, insertInlineImage } from "./upload.ts";

type InlineTarget = Readonly<{
  task_gid: string;
  attachment_gid: string;
  inline: "append" | "prepend";
}>;

type InlineError =
  | TaskReadError
  | Readonly<{ kind: "invalid_usage"; message: string }>;

export const prepareExistingInline = (
  id: string,
  gid: string,
  position: string | boolean | undefined,
): Result<InlineTarget, string> => {
  const task = parseTaskId(id);
  if (!task.ok) return task;
  if (!/^\d+$/.test(gid)) return err("Invalid attachment GID");
  const mode = inlineMode(position);
  if (!mode.ok) return err(mode.error.message);
  if (mode.value === undefined)
    return err("--attachment-gid requires --inline");
  return ok({ task_gid: task.value, attachment_gid: gid, inline: mode.value });
};

const containsInlineImage = (content: string, gid: string): boolean => {
  let found = false;
  new HTMLRewriter()
    .on("img[data-asana-gid]", {
      element(image) {
        found ||= image.getAttribute("data-asana-gid") === gid;
      },
    })
    .transform(content);
  return found;
};

const readInlineAttachment = async (
  token: string,
  target: InlineTarget,
  attachments: AttachmentGateway,
): Promise<Result<Readonly<{ download_url: string | null }>, InlineError>> => {
  const { task_gid: taskId, attachment_gid: gid } = target;
  const attachment = await attachments.getAttachment(token, gid);
  if (!attachment.ok) return attachment;
  if (attachment.value.gid !== gid || attachment.value.parent?.gid !== taskId) {
    return err({
      kind: "invalid_usage",
      message:
        "Could not verify that the attachment belongs to the target task",
    });
  }
  if (attachment.value.resource_subtype !== "asana") {
    return err({
      kind: "invalid_usage",
      message: "--attachment-gid requires an Asana-hosted image",
    });
  }
  return attachment;
};

export const planExistingInline = async (
  token: string,
  target: InlineTarget,
  attachments: AttachmentGateway,
  tasks: TaskGateway,
): Promise<
  Result<
    | Readonly<{ status: "unchanged" }>
    | Readonly<{ status: "inserted"; htmlNotes: string }>,
    InlineError
  >
> => {
  const { task_gid: taskId, attachment_gid: gid, inline } = target;
  const attachment = await readInlineAttachment(token, target, attachments);
  if (!attachment.ok) return attachment;
  const notes = await readTaskHtmlNotes(tasks, token, taskId);
  if (!notes.ok) return notes;
  const body = splitTaskHtmlNotes(notes.value);
  if (!body.ok) return body;
  if (containsInlineImage(body.value.content, gid)) {
    return ok({ status: "unchanged" });
  }
  const contentType = await readAttachmentContentType(
    attachment.value.download_url,
  );
  if (!contentType.ok) return contentType;
  if (!/^image\/[a-z\d][a-z\d.+-]*(?:\s*;|$)/.test(contentType.value)) {
    return err({
      kind: "invalid_usage",
      message: "Could not verify that the attachment has an image content type",
    });
  }
  const updated = insertInlineImage(notes.value, gid, inline);
  return updated.ok
    ? ok({ status: "inserted", htmlNotes: updated.value })
    : updated;
};
