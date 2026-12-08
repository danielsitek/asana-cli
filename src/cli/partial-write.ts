import { renderJson } from "../output/index.ts";
import type { ErrorCode } from "../shared/errors.ts";
import type { WriteRecovery } from "../shared/write-progress.ts";
import type { TaskCreationStage } from "../tasks/index.ts";
import type { Execution } from "./contracts.ts";

export type Recovery = WriteRecovery &
  Readonly<{ stages?: readonly TaskCreationStage[] }>;

export type WriteProgress = (
  completed: Readonly<Record<string, unknown>>,
  pending: string,
  json: boolean,
  recovery?: Recovery,
) => void;

type PartialError = Readonly<{
  code: ErrorCode | "interrupted";
  message: string;
  outcome: "failed" | "unknown" | "not_run";
  hint?: string;
}>;

export const partialWrite = (
  completed: Readonly<Record<string, unknown>>,
  failed: string,
  json: boolean,
  error: PartialError,
  recovery: Recovery = {},
  exitCode = 1,
): Execution => {
  const { message } = error;
  const { hint, target, stages } = recovery;
  return {
    stdout: json
      ? renderJson(
          { completed, failed, message },
          {
            partial: true,
            error: { hint, ...error, retryable: false },
            ...(target ? { target } : {}),
            ...(stages ? { stages } : {}),
          },
        )
      : [
          ...Object.entries(completed).map(
            ([stage, value]) => `completed ${stage}: ${JSON.stringify(value)}`,
          ),
          `failed: ${failed}\n`,
        ].join("\n"),
    stderr: `partial write: ${failed}: ${message}\n`,
    exitCode,
  };
};

export const checkpointFailure = (
  progress: Parameters<WriteProgress>,
  interrupted: boolean,
): Execution => {
  const [completed, pending, json, recovery] = progress;
  const finalized = pending === "finalize";
  const stages = recovery?.stages?.map((stage) =>
    stage.status === "unknown" && interrupted
      ? { ...stage, status: "interrupted" as const }
      : stage,
  );
  return partialWrite(
    completed,
    pending,
    json,
    {
      code: interrupted ? "interrupted" : "internal_error",
      message: interrupted
        ? "Interrupted."
        : "An unexpected internal error occurred",
      outcome:
        finalized || recovery?.pendingWrite === false ? "not_run" : "unknown",
      ...(finalized ? { hint: "Use the confirmed results above." } : {}),
    },
    { ...recovery, ...(stages ? { stages } : {}) },
    interrupted ? 130 : 1,
  );
};

export const asanaWriteOutcome = (code: ErrorCode, status?: number) =>
  code === "outcome_unknown" ||
  code === "invalid_response" ||
  code === "network" ||
  code === "upstream_unavailable" ||
  code === "timeout" ||
  (status !== undefined && status >= 500)
    ? "unknown"
    : "failed";
