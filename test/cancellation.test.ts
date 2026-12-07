import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each(["POST", "PUT"])(
  "SIGINT during inline attachment %s flushes only confirmed writes",
  async (interruptedMethod) => {
    const dir = await mkdtemp(join(tmpdir(), "asana-cli-sigint-"));
    try {
      const file = join(dir, "image.png");
      const preload = join(dir, "mock-fetch.js");
      await writeFile(file, "image bytes");
      await writeFile(
        preload,
        `
        globalThis.fetch = async (_url, init) => {
          if (init.method === ${JSON.stringify(interruptedMethod)}) {
            process.kill(process.pid, "SIGINT");
            await Bun.sleep(30000);
          }
          const data = init.method === "POST"
            ? { gid: "7", name: "image.png" }
            : { gid: "42", html_notes: "<body></body>" };
          return Response.json({ data });
        };
      `,
      );
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preload,
          "src/main.ts",
          "tasks",
          "attach",
          "42",
          "--file",
          file,
          "--inline",
          "--json",
        ],
        {
          env: { ...process.env, ASANA_CLI_TOKEN: "test-token" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      try {
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(exit).toBe(130);
        if (interruptedMethod === "POST") {
          expect(stdout).toBe("");
        } else {
          expect(JSON.parse(stdout)).toMatchObject({
            data: { completed: { upload: { gid: "7" } }, failed: "inline" },
            meta: { partial: true },
          });
          expect(stderr).toContain("Interrupted");
        }
      } finally {
        child.kill();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
