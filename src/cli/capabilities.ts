import type { Argument, Command, Option } from "commander";

import { ERROR_CONTRACT, type ErrorCode } from "../shared/errors.ts";
import { acceptsFieldsOptionAtPath } from "./field-selection.ts";

export type CapabilityOperation = "local" | "read" | "write" | "mixed";
export type CapabilityRequirement = "never" | "conditional" | "required";

const EXIT_CATEGORIES = {
  0: "success",
  1: "partial_result",
  2: "usage_or_configuration",
  3: "authentication_or_permission",
  4: "api_or_network",
  5: "transient_or_scan_limit",
  6: "internal_error",
  130: "interrupted",
} as const;

const PARTIAL_RESULT = {
  schema_version: 2,
  exit_code: 1,
  interrupted_exit_code: 130,
  output: "stdout",
} as const;

type ExitCode = keyof typeof EXIT_CATEGORIES;

type CapabilityMarkers = Readonly<{
  paginated?: true;
  transmits_local_files?: Readonly<{ option: string; max_bytes?: number }>;
  overwrites_local_files?: Readonly<{ option: string }>;
}>;

type CommandCapabilityMetadata = Readonly<{
  example: string;
  operation: CapabilityOperation;
  requirements: Readonly<{
    authentication: CapabilityRequirement;
    configuration: CapabilityRequirement;
  }>;
  errors?: readonly ErrorCode[];
  partial?: boolean;
  markers?: CapabilityMarkers;
  argumentChoices?: Readonly<Record<string, readonly string[]>>;
  options?: Readonly<
    Record<
      string,
      Readonly<{
        required?: boolean;
        repeatable?: boolean;
      }>
    >
  >;
}>;

export type CapabilityArgument = Readonly<{
  name: string;
  description: string;
  required: boolean;
  repeatable: boolean;
  allowed_values?: readonly string[];
}>;

export type CapabilityOption = Readonly<{
  flags: readonly string[];
  description: string;
  required: boolean;
  repeatable: boolean;
  value: "none" | "required" | "optional";
}>;

export type InheritedCapabilityOption = CapabilityOption &
  Readonly<{
    source_path: string;
  }>;

export type CommandCapability = Readonly<{
  path: string;
  description: string;
  arguments: readonly CapabilityArgument[];
  options: Readonly<{
    local: readonly CapabilityOption[];
    inherited: readonly InheritedCapabilityOption[];
  }>;
  operation: CapabilityOperation;
  requirements: Readonly<{
    authentication: CapabilityRequirement;
    configuration: CapabilityRequirement;
  }>;
  exit_codes: readonly ExitCode[];
  exit_categories: Readonly<Partial<typeof EXIT_CATEGORIES>>;
  error_codes: readonly ErrorCode[];
  markers: CapabilityMarkers &
    Readonly<{ partial_result?: typeof PARTIAL_RESULT }>;
}>;

export type CapabilityDocument = Readonly<{
  schema_version: 1;
  cli_version: string;
  errors: typeof ERROR_CONTRACT;
  commands: readonly CommandCapability[];
}>;

const metadataByCommand = new WeakMap<Command, CommandCapabilityMetadata>();

export const isLocalCommand = (command: Command): boolean =>
  metadataByCommand.get(command)?.operation === "local";

export const withCommandCapabilities = (
  command: Command,
  metadata: CommandCapabilityMetadata,
): Command => {
  metadataByCommand.set(command, metadata);
  return command;
};

const commandPathParts = (command: Command): readonly string[] => {
  const parts: string[] = [];
  let current: Command | null = command;
  while (current?.parent) {
    parts.unshift(current.name());
    current = current.parent;
  }
  return parts;
};

const rootCommand = (command: Command): Command => {
  let root = command;
  while (root.parent) root = root.parent;
  return root;
};

export const commandPath = (command: Command): string =>
  [rootCommand(command).name(), ...commandPathParts(command)].join(" ");

export const exampleHelp = (command: Command): string => {
  const path = commandPath(command);
  const argumentsExample =
    metadataByCommand.get(command)?.example ?? "tasks get 123 --json";
  const example = [path, argumentsExample].filter(Boolean).join(" ");
  const hint = command.commands.length
    ? `\n\nRun ${path} <command> --help for command details.`
    : "";
  return `\nExample:\n  ${example}${hint}`;
};

export const internalCommandPath = (command: Command): string =>
  commandPathParts(command).join("/");

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const optionFlags = (option: Option): readonly string[] =>
  [option.short, option.long]
    .filter((flag): flag is string => flag !== undefined)
    .sort(compareText);

const optionValue = (option: Option): CapabilityOption["value"] =>
  option.required ? "required" : option.optional ? "optional" : "none";

const optionKey = (option: CapabilityOption): string =>
  option.flags.join("\u0000");

const toOption = (
  option: Option,
  metadata: CommandCapabilityMetadata | undefined,
  ownerMetadata?: CommandCapabilityMetadata,
): CapabilityOption => {
  const override = metadata?.options?.[option.attributeName()];
  const ownerOverride = ownerMetadata?.options?.[option.attributeName()];
  return {
    flags: optionFlags(option),
    description: option.description,
    required: override?.required ?? ownerOverride?.required ?? option.mandatory,
    repeatable:
      override?.repeatable ?? ownerOverride?.repeatable ?? option.variadic,
    value: optionValue(option),
  };
};

const compareOptions = (
  left: CapabilityOption,
  right: CapabilityOption,
): number => compareText(optionKey(left), optionKey(right));

const optionAppliesAtPath = (option: CapabilityOption, path: string): boolean =>
  !option.flags.includes("--fields") || acceptsFieldsOptionAtPath(path);

const localOptions = (command: Command): readonly CapabilityOption[] =>
  command
    .createHelp()
    .visibleOptions(command)
    .map((option) => toOption(option, metadataByCommand.get(command)))
    .sort(compareOptions);

const inheritedOptions = (
  command: Command,
  local: readonly CapabilityOption[],
): readonly InheritedCapabilityOption[] => {
  const seenFlags = new Set(local.flatMap((option) => option.flags));
  const inherited: InheritedCapabilityOption[] = [];
  let ancestor = command.parent;
  const path = internalCommandPath(command);
  const commandMetadata = metadataByCommand.get(command);

  while (ancestor) {
    const sourcePath = commandPath(ancestor);
    const metadata = metadataByCommand.get(ancestor);
    for (const option of ancestor.options) {
      if (option.hidden) continue;
      const descriptor = toOption(option, commandMetadata, metadata);
      if (
        !optionAppliesAtPath(descriptor, path) ||
        descriptor.flags.some((flag) => seenFlags.has(flag))
      ) {
        continue;
      }
      descriptor.flags.forEach((flag) => seenFlags.add(flag));
      inherited.push({ ...descriptor, source_path: sourcePath });
    }
    ancestor = ancestor.parent;
  }

  return inherited.sort((left, right) => {
    const byOption = compareOptions(left, right);
    return byOption !== 0
      ? byOption
      : compareText(left.source_path, right.source_path);
  });
};

const toArgument = (
  argument: Argument,
  allowedValues: readonly string[] | undefined,
): CapabilityArgument => ({
  name: argument.name(),
  description: argument.description,
  required: argument.required,
  repeatable: argument.variadic,
  ...(allowedValues ? { allowed_values: allowedValues } : {}),
});

const toCommandCapability = (command: Command): CommandCapability => {
  const metadata = metadataByCommand.get(command);
  if (!metadata) {
    throw new Error(`Missing capability metadata for ${commandPath(command)}`);
  }
  const local = localOptions(command);
  const errors = [
    ...new Set<ErrorCode>([
      "invalid_usage",
      "internal_error",
      ...(metadata.errors ?? []),
    ]),
  ].sort(compareText);
  const exitCodes = new Set<ExitCode>([
    0,
    130,
    ...errors.map((code) => ERROR_CONTRACT[code].exit_code),
  ]);
  if (metadata.partial) exitCodes.add(PARTIAL_RESULT.exit_code);
  const sortedExitCodes = [...exitCodes].sort((left, right) => left - right);
  return {
    path: commandPath(command),
    description: command.description(),
    arguments: command.registeredArguments.map((argument) =>
      toArgument(argument, metadata.argumentChoices?.[argument.name()]),
    ),
    options: {
      local,
      inherited: inheritedOptions(command, local),
    },
    operation: metadata.operation,
    requirements: metadata.requirements,
    exit_codes: sortedExitCodes,
    exit_categories: Object.fromEntries(
      sortedExitCodes.map((code) => [code, EXIT_CATEGORIES[code]]),
    ),
    error_codes: errors,
    markers: {
      ...metadata.markers,
      ...(metadata.partial ? { partial_result: PARTIAL_RESULT } : {}),
    },
  };
};

const registeredCommands = (program: Command): readonly Command[] => {
  const commands: Command[] = [];
  const visit = (command: Command): void => {
    command.commands.forEach((child) => {
      commands.push(child);
      visit(child);
    });
  };
  visit(program);
  return commands;
};

export const capabilitiesForProgram = (
  program: Command,
  version: string,
  path: readonly string[],
): CapabilityDocument | undefined => {
  let scope = program;
  for (const part of path) {
    const child = scope.commands.find((command) => command.name() === part);
    if (!child) return undefined;
    scope = child;
  }

  const descendants = registeredCommands(scope);
  const commands = scope === program ? descendants : [scope, ...descendants];
  return {
    schema_version: 1,
    cli_version: version,
    errors: ERROR_CONTRACT,
    commands: commands
      .map(toCommandCapability)
      .sort((left, right) => compareText(left.path, right.path)),
  };
};
