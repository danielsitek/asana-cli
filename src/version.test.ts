import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { version } from "../package.json";
import { checkoutVersion } from "./version.ts";

test("only a clean matching release tag reports the bare package version", () => {
  const cwd = mkdtempSync(join(tmpdir(), "asana-version-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    expect(checkoutVersion(cwd)).toBe(`${version}+unknown`);
    git("init", "--quiet");
    writeFileSync(join(cwd, "tracked"), "initial");
    git("add", "tracked");
    const commit = () =>
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgSign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "test",
      );
    const devVersion = () =>
      `${version}+${git("rev-parse", "--short=12", "HEAD")}`;
    commit();
    expect(checkoutVersion(cwd)).toBe(devVersion());
    git("-c", "tag.gpgSign=false", "tag", `v${version}`);
    expect(checkoutVersion(cwd)).toBe(version);
    writeFileSync(join(cwd, "tracked"), "changed");
    expect(checkoutVersion(cwd)).toBe(devVersion());
    commit();
    expect(checkoutVersion(cwd)).toBe(devVersion());
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
