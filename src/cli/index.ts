import { Command, type OutputConfiguration } from "commander";

import { version as packageVersion } from "../../package.json";
import { resolveToken } from "../auth/index.ts";
import type { Result } from "../shared/result.ts";
import { renderUpdateNotice } from "../update/index.ts";
import { registerAttachmentCommands } from "./attachment-commands.ts";
import { isLocalCommand } from "./capabilities.ts";
import { createCliParser } from "./cli-parser.ts";
import { formatCommandResult } from "./command-output.ts";
import { registerConfigCommands } from "./config-commands.ts";
import type {
  CommandRegistration,
  CommandResult,
  ExecuteDependencies,
  Execution,
} from "./contracts.ts";
import { registerProjectCommands } from "./project-commands.ts";
import { registerSkillCommands } from "./skill-commands.ts";
import { terminalColorsEnabled } from "./skill-list-output.ts";
import { registerTaskCommands } from "./task-commands.ts";
import {
  registerCapabilitiesCommand,
  registerCompletionCommand,
  registerWhoamiCommand,
  registerWorkspaceCommands,
} from "./core-commands.ts";
import { checkpointFailure, type WriteProgress } from "./partial-write.ts";
import { commandError, usageError } from "./errors.ts";

export type { ExecuteDependencies, Execution } from "./contracts.ts";

const requireToken = (
  dependencies: Pick<ExecuteDependencies, "environment">,
): Result<string, CommandResult> => {
  const token = resolveToken(dependencies.environment);
  return token.ok
    ? token
    : { ok: false, error: commandError("authentication", token.error.message) };
};

const appendUpdateNotice = async (
  execution: Execution,
  dependencies: ExecuteDependencies,
): Promise<Execution> => {
  if (execution.exitCode !== 0 || !dependencies.checkForUpdate) {
    return execution;
  }

  try {
    const notice = await dependencies.checkForUpdate(execution);
    return notice
      ? { ...execution, stderr: execution.stderr + renderUpdateNotice(notice) }
      : execution;
  } catch {
    return execution;
  }
};

const registerCommands = (
  registration: CommandRegistration,
  dependencies: ExecuteDependencies,
  version: string,
  outputConfiguration: OutputConfiguration,
  onWriteProgress: WriteProgress,
): void => {
  const { program, beginCommand, complete } = registration;
  const authenticatedRegistration = {
    ...registration,
    dependencies,
    requireToken: () => requireToken(dependencies),
    usageError,
  };
  registerWhoamiCommand(authenticatedRegistration);

  const localContext = (
    json: boolean,
  ): ExecuteDependencies["configuration"] => {
    const { configuration } = dependencies;
    if (!configuration) return undefined;
    return {
      ...configuration,
      onWriteProgress: (completed, pending, recovery) => {
        onWriteProgress(completed, pending, json, recovery);
        if (!dependencies.onWriteProgress) {
          configuration.onWriteProgress?.(completed, pending, recovery);
        }
      },
    };
  };

  registerConfigCommands({
    ...authenticatedRegistration,
    beginCommand: () => {
      const { json } = beginCommand();
      const context = localContext(json);
      if (!context) {
        complete(usageError("Configuration context is unavailable"));
        return undefined;
      }
      return { context, json };
    },
  });

  registerSkillCommands({
    ...registration,
    beginCommand: () => {
      const { json } = beginCommand();
      const context = localContext(json);
      if (!context) {
        complete(
          commandError("internal_error", "Skill context is unavailable"),
        );
        return undefined;
      }
      return {
        context,
        json,
        colorsEnabled: terminalColorsEnabled(
          dependencies.stdoutIsTTY === true,
          dependencies.environment,
        ),
      };
    },
  });

  const fieldCommandRegistration = {
    ...authenticatedRegistration,
    outputConfiguration,
    beginCommand: () => {
      const { json } = beginCommand();
      const fields = program.opts<{ fields?: string }>().fields;
      return { json, ...(fields === undefined ? {} : { fields }) };
    },
  };
  registerTaskCommands({ ...fieldCommandRegistration, onWriteProgress });
  registerAttachmentCommands({
    ...authenticatedRegistration,
    outputConfiguration,
  });
  registerProjectCommands(fieldCommandRegistration);

  registerWorkspaceCommands(authenticatedRegistration);
  registerCompletionCommand(registration);
  registerCapabilitiesCommand(registration, version);
};

export const execute = async (
  argv: readonly string[],
  dependencies: ExecuteDependencies,
): Promise<Execution> => {
  const version = dependencies.version ?? packageVersion;
  const program = new Command()
    .name("asana-cli")
    .description("Read and manage Asana tasks, projects, and workspaces.")
    .version(version, "-v, --version");
  const parser = createCliParser(program);
  let invoked = false;
  let result: CommandResult | undefined;
  let checkpoint: Parameters<WriteProgress> | undefined;

  registerCommands(
    {
      program,
      beginCommand: () => {
        invoked = true;
        return { json: parser.invocation.json };
      },
      complete: (execution) => {
        result = execution;
      },
    },
    dependencies,
    version,
    parser.outputConfiguration,
    (...progress) => {
      checkpoint = progress;
      dependencies.onWriteProgress?.(...progress);
    },
  );

  try {
    const parserExecution = await parser.parse(argv);
    if (parserExecution) return parserExecution;

    const { json, command } = parser.invocation;
    const execution =
      result ??
      usageError(
        invoked ? "Command did not complete" : "A command is required",
      );
    const formatted = formatCommandResult(execution, json, command);
    if (
      json ||
      isLocalCommand(command) ||
      command.opts().dryRun === true ||
      program.opts().timeout !== undefined
    )
      return formatted;
    return appendUpdateNotice(formatted, dependencies);
  } catch {
    if (checkpoint) return checkpointFailure(checkpoint, false);
    return formatCommandResult(
      commandError("internal_error", "An unexpected internal error occurred"),
      parser.invocation.json,
      parser.invocation.command,
    );
  }
};
