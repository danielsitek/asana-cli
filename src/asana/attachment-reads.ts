import { z } from "zod";
import { selectAttachment, type Attachment } from "../attachments/index.ts";
import { type TaskReadError } from "../tasks/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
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
): Promise<
  Result<
    Readonly<{ gid: string; name: string; download_url: string | null }>,
    TaskReadError
  >
> {
  const result = await transport.request(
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
