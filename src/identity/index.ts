import type { Result } from "../shared/result.ts";

export type Identity = Readonly<{ gid: string; name: string }>;

export type WriteFailureOutcome = "failed" | "unknown" | "not_run";

export type IdentityError<Kind extends string = never> = Readonly<{
  kind:
    | Kind
    | "authentication"
    | "permission_denied"
    | "upstream_unavailable"
    | "api"
    | "rate_limit"
    | "network"
    | "timeout"
    | "invalid_response";
  message: string;
  status?: number;
  hint?: string;
  asanaMessage?: string;
  writeOutcome?: WriteFailureOutcome;
}>;

export const writeFailureOutcome = ({
  kind,
  status,
  writeOutcome,
}: Pick<
  IdentityError<"outcome_unknown" | "not_found">,
  "kind" | "status" | "writeOutcome"
>): WriteFailureOutcome => {
  if (writeOutcome !== undefined) return writeOutcome;
  return kind === "outcome_unknown" ||
    kind === "invalid_response" ||
    kind === "network" ||
    kind === "upstream_unavailable" ||
    kind === "timeout" ||
    status === 408 ||
    (status !== undefined && status >= 500)
    ? "unknown"
    : "failed";
};

export interface IdentityGateway {
  getAuthenticatedUser(token: string): Promise<Result<Identity, IdentityError>>;
}

export const ASANA_FAILURE_MESSAGES: Record<IdentityError["kind"], string> = {
  authentication: "Asana authentication failed",
  permission_denied: "Asana permission denied",
  api: "Asana API request failed",
  rate_limit: "Asana request retries exhausted",
  upstream_unavailable: "Asana is temporarily unavailable",
  network: "Unable to reach Asana",
  timeout: "Command network deadline exceeded",
  invalid_response: "Asana returned an invalid response",
};
