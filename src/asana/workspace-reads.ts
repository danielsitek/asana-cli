import { z } from "zod";
import type { Workspace, WorkspaceListError } from "../workspaces/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { type AsanaHttpTransport } from "./http-transport.ts";
import { isDigitOnlyGid, isRecord } from "./response-validation.ts";

const workspaceSchema = z
  .custom<Workspace>(
    (value) =>
      isRecord(value) &&
      isDigitOnlyGid(value.gid) &&
      typeof value.name === "string",
  )
  .transform((value): Workspace => ({ gid: value.gid, name: value.name }));

const workspacesPageSchema = z.object({
  data: z.array(workspaceSchema),
  next_page: z
    .object({ offset: z.string().min(1) })
    .passthrough()
    .nullable()
    .optional(),
});

export async function listWorkspaces(
  transport: AsanaHttpTransport,
  token: string,
  options: Readonly<{ limit: number; offset?: string }>,
): Promise<
  Result<
    Readonly<{ workspaces: readonly Workspace[]; nextOffset?: string }>,
    WorkspaceListError
  >
> {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  ) {
    return err({
      kind: "invalid_response",
      message: "Workspace page limit must be between 1 and 100",
    });
  }

  const result = await transport.request(
    token,
    "workspaces",
    {
      method: "GET",
      searchParams: {
        limit: String(options.limit),
        opt_fields: "gid,name",
        ...(options.offset === undefined ? {} : { offset: options.offset }),
      },
    },
    workspacesPageSchema,
  );
  if (!result.ok) return result;
  return ok({
    workspaces: result.value.data,
    ...(result.value.next_page?.offset === undefined
      ? {}
      : { nextOffset: result.value.next_page.offset }),
  });
}
