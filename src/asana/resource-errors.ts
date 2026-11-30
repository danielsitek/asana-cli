import type { IdentityError } from "../identity/index.ts";
import { type WriteOutcomeUnknown } from "../tasks/index.ts";

export const mapResourceError = <E extends IdentityError | WriteOutcomeUnknown>(
  error: E,
  message: string,
): E | IdentityError<"not_found"> =>
  error.kind === "api" && error.status === 404
    ? { ...error, kind: "not_found", message }
    : error;
