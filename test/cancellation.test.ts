import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { bundledInstallationContents } from "../src/skill/index.ts";

const fixtures: string[] = [];
const entrypoint = resolve("src/main.ts");

const fixture = async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "asana-cli-sigint-")),
  );
  fixtures.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const run = async (dir: string, args: string[], script: string) => {
  const preload = join(dir, "preload.ts");
  await writeFile(
    preload,
    `
    const interrupt = async () => {
      process.kill(process.pid, "SIGINT");
      await Bun.sleep(20000);
      throw new Error("SIGINT was not handled");
    };
    globalThis.fetch = () => { throw new Error("Unexpected network request"); };
    ${script}
  `,
  );
  const child = Bun.spawn(
    [process.execPath, "--preload", preload, entrypoint, ...args],
    {
      cwd: dir,
      env: {
        ...process.env,
        ASANA_CLI_TOKEN: "test-token",
        ASANA_CLI_DISABLE_UPDATE_CHECK: "0",
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_CACHE_HOME: join(dir, "cache"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timer = setTimeout(() => child.kill(), 4000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(timer);
    child.kill();
  }
};

const partial = ({ exit, stdout, stderr }: Awaited<ReturnType<typeof run>>) => {
  expect({ exit, stderr }).toEqual({
    exit: 130,
    stderr: expect.stringContaining("Interrupted"),
  });
  const parsed = JSON.parse(stdout);
  expect(stdout).toBe(JSON.stringify(parsed) + "\n");
  expect(parsed.meta).toMatchObject({
    partial: true,
    error: { code: "interrupted", outcome: "unknown", retryable: false },
  });
  return parsed;
};

test.each(["POST", "PUT"])(
  "SIGINT during inline attachment %s flushes only confirmed writes",
  async (interruptedMethod) => {
    const dir = await fixture();
    await writeFile(join(dir, "image.png"), "image bytes");
    const result = await run(
      dir,
      ["tasks", "attach", "42", "--file", "image.png", "--inline", "--json"],
      `
      globalThis.fetch = async (_url, init) => {
        if (init.method === ${JSON.stringify(interruptedMethod)}) await interrupt();
        const data = init.method === "POST"
          ? { gid: "7", name: "image.png" }
          : { gid: "42", html_notes: "<body></body>" };
        return Response.json({ data });
      };
    `,
    );
    if (interruptedMethod === "POST") {
      expect(result.exit).toBe(130);
      expect(result.stdout).toBe("");
    } else {
      expect(partial(result)).toMatchObject({
        data: { completed: { upload: { gid: "7" } }, failed: "inline" },
        meta: {
          target: { task_gid: "42" },
          error: {
            hint: expect.stringContaining("--attachment-gid=7 --inline=append"),
          },
        },
      });
    }
  },
);

test("SIGINT during existing attachment insertion keeps the confirmed GID", async () => {
  const result = await run(
    await fixture(),
    [
      "tasks",
      "attach",
      "42",
      "--attachment-gid=7",
      "--inline=prepend",
      "--json",
    ],
    `
    globalThis.fetch = async (url, init) => {
      if (init.method === "PUT") await interrupt();
      if (init.method !== "GET") throw new Error("Unexpected request");
      if (url.toString() === "https://example.com/image") {
        return new Response("x", { headers: { "content-type": "image/png" } });
      }
      if (new URL(url).pathname.endsWith("/attachments/7")) {
        return Response.json({ data: {
          gid: "7", name: "image.png", resource_subtype: "asana",
          parent: { gid: "42" }, download_url: "https://example.com/image",
        } });
      }
      return Response.json({ data: { gid: "42", html_notes: "<body></body>" } });
    };
    `,
  );
  expect(partial(result)).toMatchObject({
    data: { completed: { attachment: { gid: "7" } }, failed: "inline" },
    meta: {
      target: { task_gid: "42" },
      error: {
        hint: expect.stringContaining("--attachment-gid=7 --inline=prepend"),
      },
    },
  });
});

const discovery = `
  const myTasks = (path) => {
    if (path.endsWith("/users/me")) return { gid: "9001", name: "Mock user" };
    if (path.endsWith("/user_task_list")) return { gid: "200", workspace: { gid: "100" } };
    if (path.endsWith("/projects/200/sections")) return [{ gid: "300", name: "In Progress" }];
    if (path.endsWith("/projects/200/custom_field_settings")) return [{
      custom_field: { gid: "400", name: "Estimate", resource_subtype: "number", is_value_read_only: false },
    }];
    throw new Error("Unexpected lookup: " + path);
  };
`;

const configFixture = async (dir: string, localConfig: object) => {
  const git = Bun.spawnSync(["git", "init", "--quiet"], { cwd: dir });
  expect(git.exitCode).toBe(0);
  await writeFile(
    join(dir, ".asana-cli.json"),
    '{"workspace":{"gid":"100"}}\n',
  );
  await writeFile(
    join(dir, ".asana-cli.local.json"),
    JSON.stringify(localConfig),
  );
};

test.each(["create", "assignee", "my_section", "custom_fields"])(
  "SIGINT during task creation at %s keeps confirmed stages",
  async (pending) => {
    const dir = await fixture();
    await configFixture(dir, {
      myTasks: { userTaskListGid: "200", sections: {}, customFields: {} },
    });
    const mutations = [
      { name: "Child" },
      { assignee: "9001" },
      { assignee_section: "300" },
      { custom_fields: { "400": 4 } },
    ];
    const stages = ["create", "assignee", "my_section", "custom_fields"];
    const barrier = stages.indexOf(pending);
    const logPath = join(dir, "requests.jsonl");
    const fetch = (interruptAt: number) => `
      import { appendFileSync } from "node:fs";
      ${discovery}
      let writes = 0;
      globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname.replace("/api/1.0", "");
        if (init.method === "GET") return Response.json({ data: myTasks(path) });
        appendFileSync(${JSON.stringify(logPath)}, JSON.stringify([
          init.method, path, JSON.parse(init.body).data,
        ]) + "\\n");
        if (writes++ === ${interruptAt}) await interrupt();
        return Response.json({ data: { gid: "456", name: "Child" } });
      };
    `;
    const result = await run(
      dir,
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
        "--my-section",
        "300",
        "--custom-field",
        "400:4",
        "--fields",
        "name",
        "--json",
      ],
      fetch(barrier),
    );
    const parsed = partial(result);
    expect(parsed.data.failed).toBe(pending);
    expect(parsed.data.completed).toEqual(
      barrier === 0
        ? { stages: [] }
        : {
            task: { gid: "456", name: "Child" },
            stages: stages.slice(0, barrier),
          },
    );
    expect(parsed.meta.stages).toEqual(
      stages.map((stage, index) => {
        if (index < barrier)
          return { stage, status: "completed", applied: mutations[index] };
        if (index === barrier)
          return { stage, status: "interrupted", mutation: mutations[index] };
        return {
          stage,
          status: "not_run",
          reason: "stopped_before_stage",
          mutation: mutations[index],
        };
      }),
    );
    const writes = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(writes).toEqual(
      mutations
        .slice(0, barrier + 1)
        .map((mutation, index) =>
          index === 0
            ? ["POST", "/tasks/123/subtasks", mutation]
            : ["PUT", "/tasks/456", mutation],
        ),
    );

    if (pending === "assignee") {
      const continuation = await run(
        dir,
        [
          "tasks",
          "update",
          parsed.data.completed.task.gid,
          "--assignee",
          "9001",
          "--json",
        ],
        fetch(-1),
      );
      expect(continuation.exit).toBe(0);
      expect(await readFile(logPath, "utf8")).toBe(
        [...writes, ["PUT", "/tasks/456", mutations[1]]]
          .map((write) => JSON.stringify(write))
          .join("\n") + "\n",
      );
    }
  },
);

const mockRename = (destination: string) => `
  import { mock } from "bun:test";
  import * as fs from "node:fs/promises";
  const original = { ...fs };
  mock.module("node:fs/promises", () => ({
    ...original,
    rename: async (from, to) => {
      if (to === ${JSON.stringify(destination)}) await interrupt();
      return original.rename(from, to);
    },
  }));
`;

test("SIGINT between config renames preserves .gitignore and supports retry", async () => {
  const dir = await fixture();
  const localConfig = { defaultAssignee: "9001" };
  await configFixture(dir, localConfig);
  const localPath = join(dir, ".asana-cli.local.json");
  const gitignore = join(dir, ".gitignore");
  await writeFile(gitignore, "*.log\n");
  const args = ["config", "init", "--local", "--write-gitignore", "--json"];
  const fetch = `
    ${discovery}
    globalThis.fetch = (url) => Response.json({ data: myTasks(new URL(url).pathname) });
  `;
  expect(
    partial(await run(dir, args, mockRename(localPath) + fetch)),
  ).toMatchObject({
    data: { completed: { gitignore }, failed: "local_config" },
    meta: { target: { path: localPath } },
  });
  expect(JSON.parse(await readFile(localPath, "utf8"))).toEqual(localConfig);
  expect(await readFile(gitignore, "utf8")).toBe(
    "*.log\n/.asana-cli.local.json\n",
  );
  const retry = await run(dir, args, fetch);
  expect(retry.exit).toBe(0);
  expect(await readFile(gitignore, "utf8")).toBe(
    "*.log\n/.asana-cli.local.json\n",
  );
  expect(JSON.parse(await readFile(localPath, "utf8"))).toMatchObject({
    ...localConfig,
    myTasks: { userTaskListGid: "200", sections: { in_progress: "300" } },
  });
});

test("SIGINT during skill update all identifies the shared pending installation", async () => {
  const dir = await fixture();
  const first = join(dir, ".claude/skills/asana-cli/SKILL.md");
  const next = join(dir, ".agents/skills/asana-cli/SKILL.md");
  for (const path of [first, next]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "older installation");
  }
  expect(
    partial(
      await run(
        dir,
        ["skill", "update", "all", "--local", "--force", "--json"],
        mockRename(next),
      ),
    ),
  ).toMatchObject({
    data: {
      completed: {
        updated: [{ path: first, agent: "claude-code", action: "updated" }],
      },
      failed: "update_skill",
    },
    meta: {
      target: { path: next, agents: ["codex", "universal"], scope: "local" },
    },
  });
  expect(await readFile(first, "utf8")).toBe(bundledInstallationContents());
  expect(await readFile(next, "utf8")).toBe("older installation");
});

test("SIGINT after skill unlink leaves unrelated files intact", async () => {
  const dir = await fixture();
  const directory = join(dir, ".agents/skills/asana-cli");
  const skill = join(directory, "SKILL.md");
  const unrelated = join(directory, "notes.txt");
  await mkdir(directory, { recursive: true });
  await writeFile(skill, bundledInstallationContents());
  await writeFile(unrelated, "keep me");
  const args = ["skill", "uninstall", "universal", "--local", "--json"];
  const barrier = `
    import { mock } from "bun:test";
    import * as fs from "node:fs/promises";
    mock.module("node:fs/promises", () => ({ ...fs, rmdir: interrupt }));
  `;
  expect(partial(await run(dir, args, barrier))).toMatchObject({
    data: {
      completed: { uninstalled: { path: skill } },
      failed: "remove_directory",
    },
    meta: { target: { path: directory } },
  });
  expect(await Bun.file(skill).exists()).toBe(false);
  const retry = await run(dir, args, "");
  expect(retry.exit).toBe(2);
  expect(await readFile(unrelated, "utf8")).toBe("keep me");
});

test("SIGINT during an optional update check preserves the full command result", async () => {
  const result = await run(
    await fixture(),
    ["tasks", "create", "--parent", "123", "--name", "Child"],
    `
    Object.defineProperty(process.stderr, "isTTY", { value: true });
    globalThis.fetch = async (url) => {
      if (new URL(url).hostname === "api.github.com") await interrupt();
      return Response.json({ data: { gid: "456", name: "Child" } });
    };
  `,
  );
  expect(result).toMatchObject({
    exit: 130,
    stdout: expect.stringContaining(
      "gid: 456\nname: Child\nstages:\n  create: completed",
    ),
    stderr: "Interrupted during update check.\n",
  });
});
