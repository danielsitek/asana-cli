import type { Command } from "commander";

import { withCommandCapabilities } from "./capabilities.ts";
import type { CommandResult } from "./contracts.ts";
import { registerSkillInstallCommand } from "./skill-install-command.ts";
import { registerSkillListCommand } from "./skill-list-command.ts";
import type { SkillInvocation } from "./skill-command-context.ts";
import { registerSkillUninstallCommand } from "./skill-uninstall-command.ts";
import { registerSkillUpdateCommand } from "./skill-update-command.ts";

type SkillCommandRegistration = Readonly<{
  program: Command;
  beginCommand: () => SkillInvocation | undefined;
  complete: (execution: CommandResult) => void;
}>;

export const registerSkillCommands = (
  registration: SkillCommandRegistration,
): void => {
  const skill = registration.program
    .command("skill")
    .description("manage the bundled asana-cli agent skill");
  withCommandCapabilities(skill, {
    example: "list",
    operation: "mixed",
    requirements: { authentication: "never", configuration: "never" },
  });
  skill.exitOverride();

  const context = { ...registration, skill };
  registerSkillListCommand(context);
  registerSkillInstallCommand(context);
  registerSkillUpdateCommand(context);
  registerSkillUninstallCommand(context);
};
