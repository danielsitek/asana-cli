import { renderJson } from "../output/index.ts";
import type { Execution } from "./contracts.ts";

export type WriteProgress = (
  completed: Readonly<Record<string, unknown>>,
  pending: string,
  json: boolean,
) => void;

export const partialWrite = (
  completed: Readonly<Record<string, unknown>>,
  failed: string,
  message: string,
  json: boolean,
): Execution => ({
  stdout: json
    ? renderJson({ completed, failed, message }, { partial: true })
    : [
        ...Object.entries(completed).map(
          ([stage, value]) => `completed ${stage}: ${JSON.stringify(value)}`,
        ),
        `failed: ${failed}\n`,
      ].join("\n"),
  stderr: `partial write: ${failed}: ${message}\n`,
  exitCode: 1,
});
