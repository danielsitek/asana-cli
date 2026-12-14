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
import { readAttachmentContentType } from "./download.ts";
import type { AttachmentGateway } from "./index.ts";
import {
  inlineMode,
  placeInlineImage,
  type AttachmentWriteGateway,
  type InlinePosition,
} from "./upload.ts";

type InlineTarget = Readonly<{
  task_gid: string;
  attachment_gid: string;
  inline: InlinePosition;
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
  if (!/^\d+$/.test(gid))
    return err(
      "Invalid attachment identifier. Use an attachment GID or Asana attachment URL.",
    );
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

type InlinePlacement =
  | Readonly<{ status: "unchanged" }>
  | Readonly<{ status: "needs_insert"; body: TaskHtmlNotesBody }>;

const readInlinePlacement = async (
  token: string,
  target: InlineTarget,
  tasks: TaskGateway,
): Promise<Result<InlinePlacement, TaskReadError>> => {
  const { task_gid: taskId, attachment_gid: gid } = target;
  const notes = await readTaskHtmlNotes(tasks, token, taskId);
  if (!notes.ok) return notes;
  const body = splitTaskHtmlNotes(notes.value);
  if (!body.ok) return body;
  return containsInlineImage(body.value.content, gid)
    ? ok({ status: "unchanged" })
    : ok({ status: "needs_insert", body: body.value });
};

export const planExistingInline = async (
  token: string,
  target: InlineTarget,
  attachments: AttachmentGateway,
  tasks: TaskGateway,
): Promise<Result<InlinePlacement, InlineError>> => {
  const attachment = await readInlineAttachment(token, target, attachments);
  if (!attachment.ok) return attachment;
  const placement = await readInlinePlacement(token, target, tasks);
  if (!placement.ok || placement.value.status === "unchanged") return placement;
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
  // A description edit or another insertion may have landed during the image probe.
  return readInlinePlacement(token, target, tasks);
};

export const executeExistingInline = async (
  token: string,
  target: InlineTarget,
  gateways: Readonly<{
    attachments: AttachmentGateway;
    tasks: TaskGateway;
    writer: Pick<AttachmentWriteGateway, "setTaskHtmlNotes">;
  }>,
  onWrite: () => void,
): Promise<
  Result<
    "inserted" | "unchanged",
    InlineError | Readonly<{ kind: "partial"; failed: TaskWriteError }>
  >
> => {
  const plan = await planExistingInline(
    token,
    target,
    gateways.attachments,
    gateways.tasks,
  );
  if (!plan.ok) return plan;
  if (plan.value.status === "unchanged") return ok("unchanged");
  const htmlNotes = placeInlineImage(
    plan.value.body,
    target.attachment_gid,
    target.inline,
  );
  onWrite();
  const written = await gateways.writer.setTaskHtmlNotes(
    token,
    target.task_gid,
    htmlNotes,
  );
  return written.ok
    ? ok("inserted")
    : err({ kind: "partial", failed: written.error });
};
