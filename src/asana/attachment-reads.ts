import { z } from "zod";
import {
  selectAttachment,
  type AttachmentGateway,
} from "../attachments/index.ts";
import { err, ok } from "../shared/result.ts";
import { type AsanaHttpTransport } from "./http-transport.ts";
import { mapResourceError } from "./resource-errors.ts";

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

export async function listTaskAttachments(
  transport: AsanaHttpTransport,
  ...[token, taskId, options]: Parameters<
    AttachmentGateway["listTaskAttachments"]
  >
): ReturnType<AttachmentGateway["listTaskAttachments"]> {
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
  const result = await transport.request(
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
  if (!result.ok) return err(mapResourceError(result.error, "Task not found"));
  return ok({
    attachments: result.value.data.map((attachment) =>
      selectAttachment(attachment, options.fields),
    ),
    ...(result.value.next_page?.offset === undefined
      ? {}
      : { nextOffset: result.value.next_page.offset }),
  });
}

export async function getAttachment(
  transport: AsanaHttpTransport,
  token: string,
  gid: string,
): ReturnType<AttachmentGateway["getAttachment"]> {
  const result = await transport.request(
    token,
    `attachments/${gid}`,
    {
      method: "GET",
      searchParams: {
        opt_fields: "gid,name,resource_subtype,download_url,parent.gid",
      },
    },
    z.object({ data: attachmentSchema }),
  );
  if (!result.ok)
    return err(mapResourceError(result.error, "Attachment not found"));
  const {
    gid: foundGid,
    name,
    resource_subtype,
    download_url,
    parent,
  } = result.value.data;
  return ok({
    gid: foundGid,
    name,
    resource_subtype,
    download_url: download_url ?? null,
    ...(parent === undefined ? {} : { parent }),
  });
}
