import { z } from "zod";
import type { Comment, CommentReplyTarget } from "../comments/index.ts";
import { type TaskReadError, type TaskWriteError } from "../tasks/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { type AsanaHttpTransport } from "./http-transport.ts";
import { isDigitOnlyGid } from "./response-validation.ts";
import {
  buildCommentSchema,
  commentReplyTargetSchema,
  prepareTaskStoriesRequest,
  type TaskStoriesOptions,
} from "./stories.ts";
import { mapResourceError } from "./resource-errors.ts";

export async function getTaskStories(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  options: TaskStoriesOptions,
): Promise<
  Result<
    Readonly<{
      stories: readonly Comment[];
      nextOffset?: string;
    }>,
    TaskReadError
  >
> {
  const request = prepareTaskStoriesRequest(taskId, options);
  if (!request.ok) return request;
  const result = await transport.request(
    token,
    request.value.path,
    request.value.options,
    request.value.schema,
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Task not found"));
  }
  return ok({
    stories: result.value.data,
    ...(result.value.next_page?.offset === undefined
      ? {}
      : { nextOffset: result.value.next_page.offset }),
  });
}

export async function getCommentReplyTarget(
  transport: AsanaHttpTransport,
  token: string,
  storyId: string,
): Promise<Result<CommentReplyTarget, TaskReadError>> {
  if (!isDigitOnlyGid(storyId)) {
    return err({
      kind: "invalid_response",
      message: "Story GID is not digit-only",
    });
  }
  const result = await transport.request(
    token,
    `stories/${storyId}`,
    {
      method: "GET",
      searchParams: {
        opt_fields: "resource_subtype,target.gid,comment_gid,anchor_gid",
      },
    },
    commentReplyTargetSchema,
  );
  return result.ok
    ? ok(result.value.data)
    : err(mapResourceError(result.error, "Story not found"));
}

export async function createTaskComment(
  transport: AsanaHttpTransport,
  token: string,
  taskId: string,
  text: string,
  fields: readonly string[],
  parentCommentGid?: string,
): Promise<Result<Comment, TaskWriteError>> {
  if (!/^\d+$/.test(taskId)) {
    return err({
      kind: "invalid_response",
      message: "Task GID is not digit-only",
    });
  }

  const result = await transport.request(
    token,
    `tasks/${taskId}/stories`,
    {
      method: "POST",
      outcomeUnknownHint:
        "Check the task's comments with tasks comments before retrying.",
      searchParams: { opt_fields: fields.join(",") },
      body: {
        data: {
          text,
          ...(parentCommentGid === undefined
            ? {}
            : { parent_comment: parentCommentGid }),
        },
      },
    },
    z.object({ data: buildCommentSchema(fields) }),
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Task not found"));
  }
  return ok(result.value.data);
}
