import { spawnSync } from "node:child_process";

import { version } from "../package.json";

export const checkoutVersion = (cwd = import.meta.dir): string => {
  const tag = `v${version}`;
  const result = spawnSync(
    "git",
    [
      "describe",
      "--tags",
      "--match",
      tag,
      "--long",
      "--always",
      "--abbrev=12",
      "--dirty",
    ],
    { cwd, encoding: "utf8" },
  );
  if (result.status !== 0) return `${version}+unknown`;
  const revision = result.stdout.trim();
  if (revision.startsWith(`${tag}-0-g`) && !revision.endsWith("-dirty"))
    return version;
  const sha = revision
    .replace(/-dirty$/, "")
    .split("-g")
    .at(-1);
  return `${version}+${sha}`;
};
