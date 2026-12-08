import { expect, test } from "bun:test";

import type {
  CapabilityDocument,
  CapabilityOption,
} from "../src/cli/capabilities.ts";

const skill = await Bun.file(
  new URL("../skills/asana-cli/SKILL.md", import.meta.url),
).text();
const result = await Bun.$`bun run src/main.ts capabilities --json`.json();
const capabilities: CapabilityDocument = result.data;
const { commands } = capabilities;
const paths = new Map(commands.map((command) => [command.path, command]));
const groups = new Set(commands.map((command) => command.path.split(" ")[1]));
const rootOptions = commands.flatMap((command) =>
  command.options.inherited.filter(
    (option) => option.source_path === "asana-cli",
  ),
);
const optionFor = (options: readonly CapabilityOption[], flag: string) =>
  options.find((option) => option.flags.includes(flag));

test("the bundled skill requires a versioned partial-result contract", () => {
  const minimumVersion = skill.match(
    /minimum\s+CLI\s+version\s+for\s+this\s+skill,\s+\*\*(\d+\.\d+\.\d+)\*\*/,
  )?.[1];
  const schemaVersion = skill.match(
    /require\s+`markers\.partial_result\.schema_version`\s+to\s+equal\s+`(\d+)`/,
  )?.[1];
  if (!minimumVersion || !schemaVersion)
    throw new Error(
      "Missing CLI or partial-result schema requirement in skill",
    );

  const matchesVersion = (version: string) =>
    Bun.semver.satisfies(version.split("+")[0]!, `>=${minimumVersion}`);
  const matchesSchema = (marker: object | undefined) =>
    marker !== undefined &&
    "schema_version" in marker &&
    marker.schema_version === Number(schemaVersion);
  const releasedMarker = { exit_code: 1, output: "stdout" };
  const currentMarker = paths.get("asana-cli tasks create")?.markers
    .partial_result;

  expect(matchesVersion("0.14.0")).toBe(false);
  expect(matchesVersion("0.14.0+4ce8b99")).toBe(false);
  expect(matchesSchema(releasedMarker)).toBe(false);
  expect(matchesVersion(capabilities.cli_version)).toBe(true);
  expect(matchesSchema(currentMarker)).toBe(true);
});

function validateSpan(span: string) {
  const [, ...words] = span.split(/\s+/);
  const flags: string[] = [];
  const args: string[] = [];
  let path = "asana-cli";
  let options: readonly CapabilityOption[] = rootOptions;

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith("-") && word !== "-") {
      const flag = word.split("=")[0]!;
      const option = optionFor(options, flag);
      if (!option) throw new Error(`${span}: unknown flag ${flag} on ${path}`);
      flags.push(flag);
      if (option.value === "required" && !word.includes("=")) {
        const value = words[++i];
        if (!value || (value.startsWith("-") && value !== "-"))
          throw new Error(`${span}: missing value for ${flag}`);
      }
      continue;
    }
    const child = paths.get(`${path} ${word}`);
    if (child && !args.length) {
      path = child.path;
      options = [...child.options.local, ...child.options.inherited];
    } else args.push(word);
  }

  for (const flag of flags)
    if (!optionFor(options, flag))
      throw new Error(`${span}: unsupported flag ${flag} on ${path}`);

  if (path === "asana-cli capabilities" && args.length)
    expect(paths.has(`asana-cli ${args.join(" ")}`), span).toBe(true);
  const positionals = paths.get(path)?.arguments ?? [];
  if (!positionals.some((arg) => arg.repeatable))
    expect(
      args.length,
      `${span}: unknown command or excess argument after ${path}`,
    ).toBeLessThanOrEqual(positionals.length);
}

test("checks global options before and between subcommands", () => {
  validateSpan("asana-cli --json tasks --timeout 5 get <id>");
});

test.each(["--fields", "--fields --removed-flag"])(
  "rejects a missing option value in %s",
  (suffix) => {
    expect(() => validateSpan(`asana-cli tasks get <id> ${suffix}`)).toThrow(
      "missing value for --fields",
    );
  },
);

test("bundled skill examples match the installed command and flag contract", () => {
  const spans = new Set<string>();
  for (const [, code] of skill.matchAll(/`([^`\n]+)`/g)) {
    if (!code) continue;
    if (code.startsWith("asana-cli ")) spans.add(code);
    else if (groups.has(code.split(" ")[0])) spans.add(`asana-cli ${code}`);
  }
  expect(spans.size).toBeGreaterThan(0);
  for (const span of spans) {
    if (span === "asana-cli <group> <command> --help") {
      for (const path of paths.keys()) validateSpan(`${path} --help`);
    } else validateSpan(span);
  }
});
