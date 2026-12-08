import { renderJson } from "../output/index.ts";
import type { ErrorCode } from "../shared/errors.ts";
import type { WriteRecovery } from "../shared/write-progress.ts";
import type { WriteFailureOutcome } from "../identity/index.ts";
import type { Execution } from "./contracts.ts";

export type Recovery = WriteRecovery & Readonly<{ stages?: readonly object[] }>;

export type WriteProgress = (
  completed: Readonly<Record<string, unknown>>,
  pending: string,
  json: boolean,
  recovery?: WriteRecovery &
    Readonly<{ stages?: (interrupted: boolean) => readonly object[] }>,
) => void;

type PartialError = Readonly<{
  code: ErrorCode | "interrupted";
  message: string;
  outcome: WriteFailureOutcome;
  hint?: string;
}>;

const humanOutcome: Record<WriteFailureOutcome, string> = {
  failed: "",
  unknown: "The write may have taken effect.\n",
  not_run: "No write was started at this stage.\n",
};

export const partialWrite = (
  completed: Readonly<Record<string, unknown>>,
  failed: string,
  json: boolean,
  error: PartialError,
  recovery: Recovery = {},
  exitCode = 1,
): Execution => {
  const { message } = error;
  const { target, stages } = recovery;
  const hint = error.hint ?? recovery.hint;
  return {
    stdout: json
      ? renderJson(
          { completed, failed, message },
          {
            partial: true,
            error: { ...error, hint, retryable: false },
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
    stderr:
      `partial write: ${failed}: ${message}\n` +
      (json
        ? ""
        : humanOutcome[error.outcome] + (hint ? `hint: ${hint}\n` : "")),
    exitCode,
  };
};

export const checkpointFailure = (
  progress: Parameters<WriteProgress>,
  interrupted: boolean,
): Execution => {
  const [completed, pending, json, recovery] = progress;
  const finalized = pending === "finalize";
  const { stages: resolveStages, ...writeRecovery } = recovery ?? {};
  const stages = resolveStages?.(interrupted);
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
    { ...writeRecovery, ...(stages ? { stages } : {}) },
    interrupted ? 130 : 1,
  );
};
