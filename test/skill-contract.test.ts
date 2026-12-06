import { expect, test } from "bun:test";

import type {
  CapabilityDocument,
  CommandCapability,
} from "../src/cli/capabilities.ts";

const skill = await Bun.file(
  new URL("../skills/asana-cli/SKILL.md", import.meta.url),
).text();
const result = await Bun.$`bun run src/main.ts capabilities --json`.json();
const { commands }: CapabilityDocument = result.data;
const paths = new Map(commands.map((command) => [command.path, command]));
const groups = new Set(commands.map((command) => command.path.split(" ")[1]));
const rootFlags = new Set(
  commands.flatMap((command) =>
    command.options.inherited
      .filter((option) => option.source_path === "asana-cli")
      .flatMap((option) => option.flags),
  ),
);

function validateSpan(span: string) {
  const [, ...words] = span.split(/\s+/);
  let path = "asana-cli";
  let command: CommandCapability | undefined;
  while (words.length && paths.has(`${path} ${words[0]}`)) {
    path += ` ${words.shift()}`;
    command = paths.get(path);
  }

  const options = command
    ? [...command.options.local, ...command.options.inherited]
    : [];
  const args: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (!word.startsWith("-")) {
      args.push(word);
      continue;
    }
    const flag = word.split("=")[0]!;
    const option = options.find((entry) => entry.flags.includes(flag));
    expect(
      Boolean(option) || (!command && rootFlags.has(flag)),
      `${span}: unknown flag ${flag} on ${path}`,
    ).toBe(true);
    if (option?.value === "required" && !word.includes("=")) i++;
  }

  if (path === "asana-cli capabilities" && args.length)
    expect(paths.has(`asana-cli ${args.join(" ")}`), span).toBe(true);
  if (!command?.arguments.some((arg) => arg.repeatable))
    expect(
      args.length,
      `${span}: unknown command or excess argument after ${path}`,
    ).toBeLessThanOrEqual(command?.arguments.length ?? 0);
}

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
