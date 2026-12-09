import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { execute } from "../cli/index.ts";
import { withNetworkDeadline } from "../shared/network-deadline.ts";
import { AsanaAttachmentWriter } from "./attachment-writes.ts";
import { AsanaHttpClient } from "./index.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => servers.splice(0).forEach((server) => server.stop(true)));

const serverFor = (
  fetcher: (request: Request) => Response | Promise<Response>,
): string => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fetcher });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/api/1.0`;
};

describe("CLI existing inline attachment", () => {
  const markup =
    '<strong>Existing</strong><a href="https://example.com?a=1&amp;b=2">link</a>' +
    "<!-- <img data-asana-gid='7'> --><img data-asana-gid='70'/>";
  const image = '<img data-asana-gid="7">';
  const args = ["tasks", "attach", "42", "--attachment-gid=7"];

  const fixture = ({
    parent = { gid: "42" },
    subtype = "asana",
    contentType = "image/png",
    notes = `<body>${markup}</body>`,
    notesAfterProbe,
    loseResponse = false,
  }: {
    parent?: { gid: string } | null;
    subtype?: string;
    contentType?: string;
    notes?: string;
    notesAfterProbe?: string;
    loseResponse?: boolean;
  } = {}) => {
    const calls: string[] = [];
    const writes: string[] = [];
    const baseUrl = serverFor(async (request) => {
      const url = new URL(request.url);
      const path = url.pathname.replace("/api/1.0", "");
      calls.push(`${request.method} ${path}`);
      if (request.method === "GET" && path === "/attachments/7") {
        expect(url.searchParams.get("opt_fields")).toContain("parent.gid");
        return Response.json({
          data: {
            gid: "7",
            name: "capture.png",
            resource_subtype: subtype,
            parent,
            download_url: "https://example.com/signed-image",
          },
        });
      }
      if (request.method === "GET" && path === "/tasks/42") {
        expect(url.searchParams.get("opt_fields")).toContain("html_notes");
        return Response.json({ data: { gid: "42", html_notes: notes } });
      }
      if (request.method === "PUT" && path === "/tasks/42") {
        const { data } = (await request.json()) as {
          data: { html_notes: string };
        };
        notes = data.html_notes;
        writes.push(notes);
        return Response.json({ data: { gid: "42" } });
      }
      return new Response(null, { status: 400 });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const originalFetch = globalThis.fetch;
    const mockedFetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (
          url: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          if (String(url) === "https://example.com/signed-image") {
            calls.push("GET signed image");
            if (notesAfterProbe !== undefined) notes = notesAfterProbe;
            expect(new Headers(init?.headers).get("authorization")).toBeNull();
            expect(new Headers(init?.headers).get("range")).toBe("bytes=0-0");
            return new Response("x", {
              status: 206,
              headers: { "content-type": contentType },
            });
          }
          const response = await originalFetch(url, init);
          if (loseResponse && init?.method === "PUT") {
            await response.body?.cancel();
            throw new Error("Connection lost after write");
          }
          return response;
        },
        { preconnect: originalFetch.preconnect },
      ),
    );
    return {
      calls,
      writes,
      run: async (...flags: string[]) => {
        return execute([...args, ...flags, "--json"], {
          environment: { ASANA_CLI_TOKEN: "test-token" },
          identity: client,
          taskReader: client,
          attachmentReader: client,
          attachmentWriter: new AsanaAttachmentWriter({ baseUrl }),
        });
      },
      restore: () => mockedFetch.mockRestore(),
    };
  };

  test.each([
    ["--inline", `<body>${markup}${image}</body>`],
    ["--inline=prepend", `<body>${image}${markup}</body>`],
  ])(
    "inserts with %s and preserves markup without uploading",
    async (flag, expected) => {
      const { run, calls, writes, restore } = fixture();
      try {
        const result = await run(flag);
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout).data).toMatchObject({
          task_gid: "42",
          attachment_gid: "7",
          status: "inserted",
        });
        expect(writes).toEqual([expected]);
        expect(calls).toEqual([
          "GET /attachments/7",
          "GET /tasks/42",
          "GET signed image",
          "GET /tasks/42",
          "PUT /tasks/42",
        ]);
      } finally {
        restore();
      }
    },
  );

  test("skips an existing image with Asana attributes and single quotes", async () => {
    const { run, calls, restore } = fixture({
      notes: `<body>${markup}<img alt="a > b" data-asana-type="attachment" data-asana-gid='7' /></body>`,
    });
    try {
      const result = await run("--inline");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).data.status).toBe("unchanged");
      expect(calls).toEqual(["GET /attachments/7", "GET /tasks/42"]);
      const preview = await run("--inline", "--dry-run");
      expect(JSON.parse(preview.stdout).data.would_insert).toBe(false);
    } finally {
      restore();
    }
  });

  test.each([
    {
      change: "<em>New edit</em>",
      status: "inserted",
      expected: [`<body>${markup}<em>New edit</em>${image}</body>`],
    },
    { change: image, status: "unchanged", expected: [] },
  ])(
    "preserves edits committed during image verification ($status)",
    async ({ change, status, expected }) => {
      const { run, writes, restore } = fixture({
        notesAfterProbe: `<body>${markup}${change}</body>`,
      });
      try {
        const result = await run("--inline");
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout).data.status).toBe(status);
        expect(writes).toEqual([...expected]);
      } finally {
        restore();
      }
    },
  );

  test.each([
    { parent: { gid: "99" } },
    { parent: null },
    { subtype: "external" },
    { contentType: "application/pdf" },
    { contentType: "" },
  ])("rejects unverifiable ownership or image type (%j)", async (options) => {
    const { run, calls, restore } = fixture(options);
    try {
      const result = await run("--inline");
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr).error.code).toBe("invalid_usage");
      expect(calls.every((call) => call.startsWith("GET "))).toBe(true);
    } finally {
      restore();
    }
  });

  test.each([
    { flags: [] },
    { flags: ["--inline", "--file=local.png"] },
    { flags: ["--inline", "--name=file.png"] },
    { flags: ["--inline=sideways"] },
  ])("validates flags before requests (%j)", async ({ flags }) => {
    const { run, calls, restore } = fixture();
    try {
      const result = await run(...flags);
      expect(result.exitCode).toBe(2);
      expect(calls).toEqual([]);
    } finally {
      restore();
    }
  });

  test("dry run performs only reads and reports the intended insertion", async () => {
    const { run, calls, restore } = fixture();
    try {
      const result = await run("--inline=prepend", "--dry-run");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        data: {
          task_gid: "42",
          attachment_gid: "7",
          inline: "prepend",
          would_insert: true,
        },
        meta: { preview: true },
      });
      expect(calls).toEqual([
        "GET /attachments/7",
        "GET /tasks/42",
        "GET signed image",
        "GET /tasks/42",
      ]);
    } finally {
      restore();
    }
  });

  test("re-reads after a lost write response and does not upload or write again", async () => {
    const { run, calls, writes, restore } = fixture({ loseResponse: true });
    try {
      const failed = await run("--inline");
      expect(failed.exitCode).toBe(1);
      expect(JSON.parse(failed.stdout)).toMatchObject({
        data: { completed: { attachment: { gid: "7" } }, failed: "inline" },
        meta: {
          error: {
            code: "outcome_unknown",
            outcome: "unknown",
            hint: expect.stringContaining("--attachment-gid=7 --inline=append"),
          },
        },
      });
      const retry = await run("--inline");
      expect(retry.exitCode).toBe(0);
      expect(JSON.parse(retry.stdout).data.status).toBe("unchanged");
      expect(writes).toEqual([`<body>${markup}${image}</body>`]);
      expect(calls).toEqual([
        "GET /attachments/7",
        "GET /tasks/42",
        "GET signed image",
        "GET /tasks/42",
        "PUT /tasks/42",
        "GET /attachments/7",
        "GET /tasks/42",
      ]);
    } finally {
      restore();
    }
  });
});

describe("CLI task dry runs", () => {
  test.each([
    {
      args: ["create", "--name=New task", "--section=456", "--assignee=me"],
      paths: ["users/me", "sections/456"],
      data: {
        target: { kind: "section", sectionGid: "456", projectGid: "789" },
        stages: [
          { stage: "create", mutation: { name: "New task" } },
          { stage: "assignee", mutation: { assignee: "321" } },
        ],
      },
    },
    {
      args: ["update", "123", "--notes-file=-"],
      paths: ["tasks/123"],
      data: { task_gid: "123", mutation: { notes: "Replacement text" } },
    },
    {
      args: ["update", "123", "--parent=456"],
      paths: ["tasks/123", "tasks/456"],
      data: { task_gid: "123", mutation: { parent: "456" } },
    },
    {
      args: ["update", "123", "--section=456"],
      paths: ["tasks/123", "sections/456"],
      data: {
        task_gid: "123",
        target: { kind: "section", sectionGid: "456", projectGid: "789" },
      },
    },
    {
      args: ["attach", "123", `--file=${import.meta.path}`],
      paths: ["tasks/123"],
      data: {
        task_gid: "123",
        file: {
          name: "index.test.ts",
          size: expect.any(Number),
          content_type: expect.any(String),
        },
      },
    },
  ])("resolves $args using reads only", async ({ args, paths, data }) => {
    const requests: string[] = [];
    const baseUrl = serverFor((request) => {
      const path = new URL(request.url).pathname.replace("/api/1.0/", "");
      requests.push(`${request.method} ${path}`);
      return Response.json({
        data:
          path === "sections/456"
            ? { project: { gid: "789" } }
            : path === "users/me"
              ? { gid: "321", name: "Ada" }
              : { gid: path.split("/").at(-1) },
      });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const result = await execute(["tasks", ...args, "--dry-run", "--json"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity: client,
      taskReader: client,
      taskTargetReader: client,
      readStdin: async () => "Replacement text",
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      data,
      meta: { preview: true },
    });
    expect(requests).toEqual(paths.map((path) => `GET ${path}`));
  });

  test("validates required mutations and reports missing targets", async () => {
    let requests = 0;
    const client = new AsanaHttpClient({
      baseUrl: serverFor(() => {
        requests++;
        return new Response(null, { status: 404 });
      }),
    });
    const dependencies = {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity: client,
      taskReader: client,
    };
    const invalid = await execute(
      ["tasks", "update", "123", "--dry-run", "--json"],
      dependencies,
    );
    expect(JSON.parse(invalid.stderr).error.code).toBe("invalid_usage");
    expect(requests).toBe(0);
    const missing = await execute(
      ["tasks", "update", "123", "--name=Name", "--dry-run", "--json"],
      dependencies,
    );
    expect(JSON.parse(missing.stderr).error.code).toBe("not_found");
    expect(requests).toBe(1);
  });
});

describe("CLI task notes append", () => {
  const existing =
    '<strong>Existing</strong><img data-asana-gid="700" data-asana-type="attachment" src="https://example.com/image?a=1&amp;b=2"/>';
  const text = 'First & <example>\nSecond > "example"\n';
  const escaped = 'First &amp; &lt;example&gt;\nSecond &gt; "example"\n';

  test.each([
    {
      args: ["--notes-file=addition.txt", "--name=Updated"],
      current: `<body>${existing}</body>`,
      mutation: {
        name: "Updated",
        html_notes: `<body>${existing}\n\n${escaped}</body>`,
      },
      preview: false,
    },
    {
      args: ["--notes-file=-", "--dry-run"],
      current: `<body>${existing}</body>`,
      mutation: { html_notes: `<body>${existing}\n\n${escaped}</body>` },
      preview: true,
    },
    {
      args: [`--notes=${text}`],
      current: "<body/>",
      mutation: { html_notes: `<body>${escaped}</body>` },
      preview: false,
    },
  ])(
    "preserves rich notes with $args",
    async ({ args, current, mutation, preview }) => {
      const requests: string[] = [];
      let payload: unknown;
      const client = new AsanaHttpClient({
        baseUrl: serverFor(async (request) => {
          const url = new URL(request.url);
          requests.push(
            `${request.method} ${url.pathname}?${url.searchParams.get("opt_fields")}`,
          );
          if (request.method === "GET") {
            return Response.json({ data: { html_notes: current } });
          }
          payload = await request.json();
          return Response.json({ data: { gid: "123", notes: "unselected" } });
        }),
      });
      const result = await execute(
        [
          "tasks",
          "update",
          "123",
          "--append-notes",
          ...args,
          "--fields=gid",
          "--json",
        ],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity: client,
          taskReader: client,
          ...(preview ? {} : { taskWriter: client }),
          readFile: async (path) => {
            expect(path).toBe("addition.txt");
            return text;
          },
          readStdin: async () => text,
        },
      );
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      const read = "GET /api/1.0/tasks/123?html_notes";
      if (preview) {
        expect(requests).toEqual([read]);
        expect(JSON.parse(result.stdout)).toEqual({
          data: { task_gid: "123", mutation },
          meta: { preview: true },
        });
      } else {
        expect(requests).toEqual([read, "PUT /api/1.0/tasks/123?gid"]);
        expect(payload).toEqual({ data: mutation });
        expect(JSON.parse(result.stdout)).toEqual({
          data: { gid: "123" },
          meta: { applied: mutation },
        });
      }
    },
  );

  test.each([
    { args: [], html: undefined, requests: [], error: "invalid_usage" },
    {
      args: ["--notes=", "--assignee=me"],
      html: undefined,
      requests: [],
      error: "invalid_usage",
    },
    {
      args: ["--notes-file=-", "--assignee=me"],
      html: undefined,
      requests: [],
      error: "invalid_usage",
    },
    {
      args: ["--notes=text", "--notes-file=-"],
      html: undefined,
      requests: [],
      error: "invalid_usage",
    },
    {
      args: ["--notes=text", "--parent=456"],
      html: undefined,
      requests: [],
      error: "invalid_usage",
    },
    {
      args: ["--notes=text", "--section=456"],
      html: undefined,
      requests: [],
      error: "invalid_usage",
    },
    {
      args: ["--notes=text"],
      html: undefined,
      requests: ["GET"],
      error: "invalid_response",
    },
    {
      args: ["--notes=text"],
      html: "<strong>Missing body</strong>",
      requests: ["GET"],
      error: "invalid_response",
    },
  ])(
    "does not write on $error for $args",
    async ({ args, html, requests, error }) => {
      const methods: string[] = [];
      const client = new AsanaHttpClient({
        baseUrl: serverFor((request) => {
          methods.push(request.method);
          return Response.json({ data: { html_notes: html } });
        }),
      });
      const result = await execute(
        ["tasks", "update", "123", "--append-notes", ...args, "--json"],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity: client,
          taskReader: client,
          taskWriter: client,
          readStdin: async () => "",
        },
      );
      expect(JSON.parse(result.stderr).error.code).toBe(error);
      expect(methods).toEqual([...requests]);
    },
  );

  test.each([200, 503])(
    "reports an unknown outcome after a PUT with status %i and an unreadable response",
    async (status) => {
      let description = `<body>${existing}</body>`;
      const methods: string[] = [];
      const client = new AsanaHttpClient({
        baseUrl: serverFor(async (request) => {
          methods.push(request.method);
          if (request.method === "GET") {
            return Response.json({ data: { html_notes: description } });
          }
          const { data } = (await request.json()) as {
            data: { html_notes: string };
          };
          description = data.html_notes;
          return new Response("invalid response", { status });
        }),
        sleep: async () => {},
      });
      const result = await execute(
        [
          "tasks",
          "update",
          "123",
          "--append-notes",
          "--notes=Addition",
          "--json",
        ],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity: client,
          taskReader: client,
          taskWriter: client,
        },
      );
      expect(description).toBe(`<body>${existing}\n\nAddition</body>`);
      expect(methods).toEqual(["GET", "PUT"]);
      expect(result.exitCode).toBe(4);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: "outcome_unknown",
        retryable: false,
        hint: expect.stringContaining("tasks get 123 --fields=html_notes"),
      });
    },
  );
});

describe("CLI network deadlines", () => {
  test.each(["0", "-1", "Infinity", "999999999"])(
    "rejects --timeout=%s before authentication or network access",
    async (timeout) => {
      const result = await execute(
        ["whoami", `--timeout=${timeout}`, "--json"],
        {
          environment: {},
          identity: {
            getAuthenticatedUser: async () => {
              throw new Error("unexpected read");
            },
          },
        },
      );
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: "invalid_usage",
        message: expect.stringContaining("--timeout"),
      });
    },
  );

  test("interrupts Retry-After without starting another request", async () => {
    let requests = 0;
    const client = new AsanaHttpClient({
      baseUrl: serverFor(() => {
        requests++;
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "3600" },
        });
      }),
    });
    const result = await execute(["--timeout=0.25", "whoami", "--json"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity: client,
    });
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "timeout",
      retryable: false,
    });
    expect(requests).toBe(1);
  });

  test("shares the deadline with later stages and preserves partial results", async () => {
    const methods: string[] = [];
    const client = new AsanaHttpClient({
      baseUrl: serverFor(async (request) => {
        methods.push(request.method);
        await Bun.sleep(request.method === "POST" ? 100 : 350);
        return Response.json({ data: { gid: "123" } });
      }),
    });
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent=456",
        "--name=New",
        "--assignee=789",
        "--timeout=0.4",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity: client,
        taskCreator: client,
        taskWriter: client,
      },
    );
    expect(methods).toEqual(["POST", "PUT"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        completed: { task: { gid: "123" }, stages: ["create"] },
        failed: "assignee",
        message: "Command network deadline exceeded",
      },
      meta: {
        partial: true,
        stages: [
          { stage: "create", status: "completed" },
          { stage: "assignee", status: "unknown", error: { kind: "timeout" } },
          { stage: "my_section", status: "not_run" },
          { stage: "custom_fields", status: "not_run" },
        ],
        error: {
          code: "timeout",
          outcome: "unknown",
          retryable: false,
          hint: expect.stringContaining("tasks update 123"),
        },
      },
    });
  });

  test.each([
    [429, "failed"],
    [503, "unknown"],
  ] as const)(
    "reports a rejected retry according to the outcome of the first PUT (%i)",
    async (firstStatus, outcome) => {
      const methods: string[] = [];
      const client = new AsanaHttpClient({
        baseUrl: serverFor((request) => {
          methods.push(request.method);
          if (request.method === "POST")
            return Response.json({ data: { gid: "123" } });
          return new Response(null, {
            status: methods.length === 2 ? firstStatus : 403,
          });
        }),
        sleep: async () => {},
      });
      const result = await execute(
        [
          "tasks",
          "create",
          "--parent=456",
          "--name=New",
          "--assignee=789",
          "--json",
        ],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity: client,
          taskCreator: client,
          taskWriter: client,
        },
      );

      expect(methods).toEqual(["POST", "PUT", "PUT"]);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        data: { completed: { task: { gid: "123" } }, failed: "assignee" },
        meta: {
          error: { code: "permission_denied", outcome, retryable: false },
          stages: [
            { stage: "create", status: "completed" },
            {
              stage: "assignee",
              status: outcome,
              error: { kind: "permission_denied", status: 403 },
            },
            { stage: "my_section", status: "not_run" },
            { stage: "custom_fields", status: "not_run" },
          ],
        },
      });
    },
  );

  test("reports a rejected write when the deadline expires in rate-limit backoff", async () => {
    const methods: string[] = [];
    const client = new AsanaHttpClient({
      baseUrl: serverFor((request) => {
        methods.push(request.method);
        if (request.method === "POST")
          return Response.json({ data: { gid: "123" } });
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "60" },
        });
      }),
    });
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent=456",
        "--name=New",
        "--assignee=789",
        "--timeout=0.25",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity: client,
        taskCreator: client,
        taskWriter: client,
      },
    );

    expect(methods).toEqual(["POST", "PUT"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: { completed: { task: { gid: "123" } }, failed: "assignee" },
      meta: {
        error: { code: "timeout", outcome: "failed" },
        stages: [
          { stage: "create", status: "completed" },
          { stage: "assignee", status: "failed", error: { kind: "timeout" } },
          { stage: "my_section", status: "not_run" },
          { stage: "custom_fields", status: "not_run" },
        ],
      },
    });
  });

  test("reports a stage as not run when its deadline expires before sending", async () => {
    const methods: string[] = [];
    const client = new AsanaHttpClient({
      baseUrl: serverFor((request) => {
        methods.push(request.method);
        return Response.json({ data: { gid: "123" } });
      }),
    });
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent=456",
        "--name=New",
        "--assignee=789",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity: client,
        taskCreator: client,
        taskWriter: {
          updateTask: (...args) =>
            withNetworkDeadline(AbortSignal.abort(), () =>
              client.updateTask(...args),
            ),
        },
      },
    );

    expect(methods).toEqual(["POST"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: { completed: { task: { gid: "123" } }, failed: "assignee" },
      meta: {
        error: { code: "timeout", outcome: "not_run" },
        stages: [
          { stage: "create", status: "completed" },
          {
            stage: "assignee",
            status: "not_run",
            mutation: { assignee: "789" },
            error: { kind: "timeout" },
          },
          { stage: "my_section", status: "not_run" },
          { stage: "custom_fields", status: "not_run" },
        ],
      },
    });
  });

  test("keeps a confirmed rejection when the deadline expires during error body reading", async () => {
    const client = new AsanaHttpClient();
    const deadline = new AbortController();
    const response = new ReadableStream(
      {
        pull(controller) {
          deadline.abort();
          controller.error(new Error("Body interrupted"));
        },
      },
      { highWaterMark: 0 },
    );
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(response, { status: 403 }),
    );
    try {
      const result = await withNetworkDeadline(deadline.signal, () =>
        client.updateTask("token", "123", { assignee: "789" }),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "timeout", writeOutcome: "failed" },
      });
      if (!result.ok) expect(result.error.hint).toBeUndefined();
    } finally {
      fetch.mockRestore();
    }
  });

  test("advises checking the result of a timed-out POST", async () => {
    let posts = 0;
    const client = new AsanaHttpClient({
      baseUrl: serverFor(async () => {
        posts++;
        await Bun.sleep(500);
        return Response.json({ data: { gid: "123" } });
      }),
    });
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent=456",
        "--name=New",
        "--timeout=0.2",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity: client,
        taskCreator: client,
      },
    );
    expect(posts).toBe(1);
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "timeout",
      retryable: false,
      hint: expect.stringContaining("Asana may have applied the write"),
    });
  });
});

describe("CLI reporting for ambiguous Asana writes", () => {
  test.each([
    {
      args: ["create", "--parent=123", "--name=New task"],
      check: "List tasks in the destination",
    },
    { args: ["comment", "123", "hello"], check: "Check the task's comments" },
    {
      args: ["attach", "123", `--file=${import.meta.path}`],
      check: "Check the task's attachments",
    },
    {
      args: ["update", "123", "--parent=456"],
      check: "Read the task's parent",
    },
    {
      args: ["update", "123", "--section=456"],
      check: "List tasks in the destination section",
    },
    {
      args: ["update", "123", "--project=456"],
      check: "Read the task's projects",
    },
  ])("reports the uncertain outcome for $args", async ({ args, check }) => {
    let posts = 0;
    const baseUrl = serverFor((request) => {
      if (request.method === "POST") {
        posts += 1;
        return new Response("private server details", { status: 503 });
      }
      return Response.json({ data: { gid: "123" } });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const dependencies = {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity: client,
      taskCreator: client,
      taskWriter: client,
      taskParentWriter: client,
      taskProjectWriter: client,
      taskSectionWriter: client,
      commentWriter: client,
      attachmentWriter: new AsanaAttachmentWriter({ baseUrl }),
    };

    const result = await execute(["tasks", ...args, "--json"], dependencies);

    expect(result.exitCode).toBe(4);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "outcome_unknown",
        message: "Asana may have applied the write",
        retryable: false,
        hint: expect.stringContaining(check),
        hints: [expect.stringContaining(check)],
        details: { status: 503 },
      },
    });
    expect(posts).toBe(1);
  });

  test("prints verification guidance in human-readable mode", async () => {
    const baseUrl = serverFor(() => new Response(null, { status: 500 }));
    const client = new AsanaHttpClient({ baseUrl });

    const result = await execute(["tasks", "comment", "123", "hello"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity: client,
      commentWriter: client,
    });

    expect(result).toEqual({
      exitCode: 4,
      stdout: "",
      stderr:
        "error: Asana may have applied the write\n" +
        "hint: Check the task's comments with tasks comments before retrying.\n",
    });
  });
});

describe("AsanaHttpClient", () => {
  test("lists task attachments and keeps signed URLs out of default output", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/attachments");
      expect(url.searchParams.get("parent")).toBe("42");
      expect(url.searchParams.get("limit")).toBe("20");
      expect(request.headers.get("authorization")).toBe("Bearer token");
      return Response.json({
        data: [
          {
            gid: "7",
            name: "image.png",
            resource_subtype: "asana",
            parent: { gid: "42" },
            download_url: "https://example.com/signed",
          },
        ],
        next_page: null,
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listTaskAttachments(
      "token",
      "42",
      {
        fields: ["gid", "name", "size", "parent.gid"],
        limit: 20,
      },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        attachments: [{ gid: "7", name: "image.png", parent: { gid: "42" } }],
      },
    });
  });

  test("requests a fresh attachment download URL by GID", async () => {
    const baseUrl = serverFor((request) => {
      expect(new URL(request.url).pathname).toBe("/api/1.0/attachments/7");
      return Response.json({
        data: {
          gid: "7",
          name: "image.png",
          resource_subtype: "asana",
          download_url: "https://example.com/signed",
          parent: { gid: "42" },
        },
      });
    });
    expect(
      await new AsanaHttpClient({ baseUrl }).getAttachment("token", "7"),
    ).toEqual({
      ok: true,
      value: {
        gid: "7",
        name: "image.png",
        resource_subtype: "asana",
        download_url: "https://example.com/signed",
        parent: { gid: "42" },
      },
    });
  });
  test("gets the authenticated user with Asana authorization", async () => {
    const baseUrl = serverFor((request) => {
      expect(request.headers.get("authorization")).toBe("Bearer top-secret");
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        "gid,name",
      );
      return Response.json({ data: { gid: "1", name: "Ada" } });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getAuthenticatedUser(
      "top-secret",
    );
    expect(result).toEqual({ ok: true, value: { gid: "1", name: "Ada" } });
  });

  test("retries GET rate limits and honors Retry-After", async () => {
    let attempts = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, { status: 429, headers: { "Retry-After": "2" } })
        : Response.json({ data: { gid: "1", name: "Ada" } });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
      sleep: async (ms) => {
        waits.push(ms);
      },
    }).getAuthenticatedUser("x");
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(waits).toEqual([2000]);
  });

  test.each(["3600", "Thu, 01 Jan 1970 00:01:00 GMT"])(
    "caps Retry-After %s",
    async (retryAfter) => {
      let attempts = 0;
      const waits: number[] = [];
      const baseUrl = serverFor(() => {
        attempts++;
        return attempts === 1
          ? new Response(null, {
              status: 429,
              headers: { "Retry-After": retryAfter },
            })
          : Response.json({ data: { gid: "1", name: "Ada" } });
      });
      const result = await new AsanaHttpClient({
        baseUrl,
        now: () => 0,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }).getAuthenticatedUser("x");
      expect(result.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(waits).toEqual([10_000]);
    },
  );

  test("honors an HTTP-date Retry-After before jitter", async () => {
    let attempts = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, {
            status: 429,
            headers: { "Retry-After": "Thu, 01 Jan 1970 00:00:12 GMT" },
          })
        : Response.json({ data: { gid: "1", name: "Ada" } });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
      now: () => 10_000,
      random: () => 0.99,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    }).getAuthenticatedUser("x");
    expect(result.ok).toBe(true);
    expect(waits).toEqual([2000]);
  });

  test("uses exponential backoff with jitter for retryable GET failures", async () => {
    let attempts = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, { status: 503 })
        : Response.json({ data: { gid: "1", name: "Ada" } });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
      random: () => 0.25,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    }).getAuthenticatedUser("x");
    expect(result.ok).toBe(true);
    expect(waits).toEqual([1250]);
  });

  test.each([502, 503, 504])("retries GET %i responses", async (status) => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, { status })
        : Response.json({ data: { gid: "1", name: "Ada" } });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
      sleep: async () => undefined,
    }).getAuthenticatedUser("x");
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  test("returns upstream unavailable after the maximum retry count", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response(null, { status: 503 });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
      maxRetries: 2,
      sleep: async () => undefined,
    }).getAuthenticatedUser("x");
    expect(attempts).toBe(3);
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "upstream_unavailable",
        status: 503,
        message: "Asana is temporarily unavailable",
      },
    });
  });

  test("aborts a request at the configured timeout", async () => {
    const baseUrl = serverFor(() => new Promise<Response>(() => undefined));
    const result = await new AsanaHttpClient({
      baseUrl,
      maxRetries: 0,
      requestTimeoutMs: 1,
    }).getAuthenticatedUser("x");
    expect(result).toEqual({
      ok: false,
      error: { kind: "network", message: "Unable to reach Asana" },
    });
  });

  test("returns a network failure when the server is unavailable", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ data: { gid: "1", name: "Ada" } }),
    });
    const baseUrl = `http://127.0.0.1:${server.port}/api/1.0`;
    server.stop(true);

    const result = await new AsanaHttpClient({
      baseUrl,
      maxRetries: 0,
    }).getAuthenticatedUser("x");
    expect(result).toEqual({
      ok: false,
      error: { kind: "network", message: "Unable to reach Asana" },
    });
  });

  test("execute maps real adapter retry exhaustion to exit code 5", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response(null, { status: 429 });
    });
    const client = new AsanaHttpClient({
      baseUrl,
      maxRetries: 1,
      sleep: async () => undefined,
    });
    const result = await execute(["whoami", "--json"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity: client,
      discovery: client,
    });
    expect(attempts).toBe(2);
    expect(result.exitCode).toBe(5);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "rate_limit", retryable: true, details: { status: 429 } },
    });
    expect(result.stderr).not.toContain("secret");
  });

  test.each([
    [401, 3, "authentication", false, 1],
    [403, 3, "permission_denied", false, 1],
    [404, 4, "not_found", false, 1],
    [502, 5, "upstream_unavailable", true, 2],
    [503, 5, "upstream_unavailable", true, 2],
    [504, 5, "upstream_unavailable", true, 2],
  ] as const)(
    "reports HTTP %i with the right error code and retryability",
    async (status, exitCode, code, retryable, calls) => {
      let attempts = 0;
      const baseUrl = serverFor(() => {
        attempts += 1;
        return Response.json(
          { errors: [{ message: "Asana detail" }] },
          { status },
        );
      });
      const client = new AsanaHttpClient({
        baseUrl,
        maxRetries: 1,
        sleep: async () => undefined,
      });
      const result = await execute(["tasks", "get", "123", "--json"], {
        environment: { ASANA_CLI_TOKEN: "test-token" },
        identity: client,
        taskReader: client,
      });
      expect(attempts).toBe(calls);
      expect(result).toMatchObject({ exitCode, stdout: "" });
      expect(JSON.parse(result.stderr)).toMatchObject({
        error: {
          code,
          retryable,
          details: { status, message: "Asana detail" },
        },
      });
    },
  );

  test("reports a bounded and sanitized Asana field error in both output modes", async () => {
    const baseUrl = serverFor(() =>
      Response.json(
        {
          errors: [
            {
              message:
                "Unknown field: bogus.\n test-token Bearer other-secret https://example.org/?signature=hidden \u001b\r" +
                "a".repeat(600),
              phrase: "internal phrase",
            },
          ],
        },
        { status: 400 },
      ),
    );
    const client = new AsanaHttpClient({ baseUrl });
    const dependencies = {
      environment: { ASANA_CLI_TOKEN: "test-token" },
      identity: client,
      taskReader: client,
    };
    const args = ["tasks", "get", "123", "--fields", "bogus"];
    const result = await execute([...args, "--json"], dependencies);
    expect(result).toMatchObject({ exitCode: 4, stdout: "" });
    const detail = "Unknown field: bogus. [redacted] Bearer [redacted] [url] ";
    const sanitized = detail + "a".repeat(511 - detail.length) + "…";
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "api",
        message: "Asana API request failed",
        retryable: false,
        details: { status: 400, message: sanitized },
      },
    });
    const human = await execute(args, dependencies);
    expect(human.stderr).toBe(
      "error: Asana API request failed\nAsana: " + sanitized + "\n",
    );
  });

  test("keeps the HTTP status when the error body exceeds the diagnostic budget", async () => {
    const baseUrl = serverFor(() =>
      Response.json(
        {
          errors: [{ message: "a".repeat(17_000) }],
        },
        { status: 400 },
      ),
    );
    const identity = new AsanaHttpClient({ baseUrl });
    const result = await execute(["whoami", "--json"], {
      environment: { ASANA_CLI_TOKEN: "test-token" },
      identity,
    });
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stderr).error.details).toEqual({ status: 400 });
  });

  test("uses the default retry wait for a retryable GET response", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, { status: 503 })
        : Response.json({ data: { gid: "1", name: "Ada" } });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getAuthenticatedUser(
      "x",
    );
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  test("returns safe authentication and malformed-response failures", async () => {
    const authBaseUrl = serverFor(
      () => new Response("secret", { status: 401 }),
    );
    const auth = await new AsanaHttpClient({
      baseUrl: authBaseUrl,
    }).getAuthenticatedUser("secret");
    expect(auth).toEqual({
      ok: false,
      error: {
        kind: "authentication",
        status: 401,
        message: "Asana authentication failed",
      },
    });

    const malformedBaseUrl = serverFor(() => Response.json({ nope: true }));
    const malformed = await new AsanaHttpClient({
      baseUrl: malformedBaseUrl,
    }).getAuthenticatedUser("secret");
    expect(malformed).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("discoverMyTasks succeeds with all required GET requests and opt_fields", async () => {
    let utlCalled = false;
    let sectionsCalled = false;
    let fieldsCalled = false;

    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");

      if (url.pathname.endsWith("/users/me/user_task_list")) {
        expect(url.searchParams.get("workspace")).toBe("1201947864389005");
        expect(url.searchParams.get("opt_fields")).toBe("gid,workspace.gid");
        utlCalled = true;
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }

      if (url.pathname.endsWith("/projects/1213894072990299/sections")) {
        expect(url.searchParams.get("limit")).toBe("100");
        expect(url.searchParams.get("opt_fields")).toBe("gid,name");
        sectionsCalled = true;
        return Response.json({
          data: [
            { gid: "1213894072991394", name: "In Progress" },
            { gid: "1213894072991395", name: "Done" },
          ],
        });
      }

      if (
        url.pathname.endsWith(
          "/projects/1213894072990299/custom_field_settings",
        )
      ) {
        expect(url.searchParams.get("limit")).toBe("100");
        expect(url.searchParams.get("opt_fields")).toBe(
          "custom_field.gid,custom_field.name,custom_field.resource_subtype,custom_field.is_value_read_only,custom_field.enum_options.gid,custom_field.enum_options.name,custom_field.enum_options.enabled",
        );
        fieldsCalled = true;
        return Response.json({
          data: [
            {
              custom_field: {
                gid: "1213894072991499",
                name: "Hours Estimate",
                resource_subtype: "number",
                is_value_read_only: false,
              },
            },
            {
              custom_field: {
                gid: "1213894072991503",
                name: "Priority",
                resource_subtype: "enum",
                is_value_read_only: false,
                enum_options: [
                  { gid: "1213894072991601", name: "Low", enabled: true },
                  { gid: "1213894072991602", name: "High", enabled: false },
                ],
              },
            },
            {
              custom_field: {
                gid: "1213894072991504",
                name: "Reference",
                resource_subtype: "text",
                is_value_read_only: true,
              },
            },
          ],
        });
      }

      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTasks(
      "secret-token",
      "1201947864389005",
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.userTaskListGid).toBe("1213894072990299");
      expect(result.value.sections).toEqual([
        { gid: "1213894072991394", name: "In Progress" },
        { gid: "1213894072991395", name: "Done" },
      ]);
      expect(result.value.customFields).toEqual([
        {
          gid: "1213894072991499",
          name: "Hours Estimate",
          resourceSubtype: "number",
          isReadOnly: false,
        },
        {
          gid: "1213894072991503",
          name: "Priority",
          resourceSubtype: "enum",
          isReadOnly: false,
          enumOptions: [
            { gid: "1213894072991601", name: "Low", enabled: true },
            { gid: "1213894072991602", name: "High", enabled: false },
          ],
        },
        {
          gid: "1213894072991504",
          name: "Reference",
          resourceSubtype: "unsupported",
          originalResourceSubtype: "text",
          isReadOnly: true,
        },
      ]);
    }
    expect(utlCalled).toBe(true);
    expect(sectionsCalled).toBe(true);
    expect(fieldsCalled).toBe(true);
  });

  test("discovers My Tasks sections without requesting custom fields", async () => {
    const requestedPaths: string[] = [];
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      requestedPaths.push(url.pathname);
      if (url.pathname.endsWith("/users/me/user_task_list")) {
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }
      if (url.pathname.endsWith("/projects/1213894072990299/sections")) {
        return Response.json({
          data: [{ gid: "1213894072991394", name: "In Progress" }],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTaskSections(
      "secret-token",
      "1201947864389005",
    );

    expect(result).toEqual({
      ok: true,
      value: {
        userTaskListGid: "1213894072990299",
        sections: [{ gid: "1213894072991394", name: "In Progress" }],
      },
    });
    expect(requestedPaths).toHaveLength(2);
    expect(requestedPaths.some((path) => path.includes("custom_field"))).toBe(
      false,
    );
  });

  test("discoverMyTasks fails if next_page pagination is non-null for sections", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/users/me/user_task_list")) {
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }
      if (url.pathname.endsWith("/projects/1213894072990299/sections")) {
        return Response.json({
          data: [{ gid: "1", name: "Sec" }],
          next_page: { offset: "foo" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTasks("token", "1201947864389005");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid_response");
      expect(result.error.message).toContain("sections; next_page is present");
    }
  });

  test("discoverMyTasks fails if next_page pagination is non-null for custom fields", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/users/me/user_task_list")) {
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }
      if (url.pathname.endsWith("/projects/1213894072990299/sections")) {
        return Response.json({
          data: [{ gid: "1", name: "Sec" }],
        });
      }
      if (
        url.pathname.endsWith(
          "/projects/1213894072990299/custom_field_settings",
        )
      ) {
        return Response.json({
          data: [
            {
              custom_field: {
                gid: "1",
                name: "CF",
                resource_subtype: "number",
                is_value_read_only: false,
              },
            },
          ],
          next_page: { offset: "foo" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTasks("token", "1201947864389005");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid_response");
      expect(result.error.message).toContain(
        "custom field settings; next_page is present",
      );
    }
  });

  test("discoverMyTasks fails if an enum custom field is missing enum_options", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/users/me/user_task_list")) {
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }
      if (url.pathname.endsWith("/projects/1213894072990299/sections")) {
        return Response.json({ data: [] });
      }
      if (
        url.pathname.endsWith(
          "/projects/1213894072990299/custom_field_settings",
        )
      ) {
        return Response.json({
          data: [
            {
              custom_field: {
                gid: "1",
                name: "Priority",
                resource_subtype: "enum",
                is_value_read_only: false,
              },
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTasks("token", "1201947864389005");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid_response");
      expect(result.error.message).toContain("enum_options");
    }
  });

  test("discoverMyTasks rejects a malformed enum option GID", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/users/me/user_task_list")) {
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }
      if (url.pathname.endsWith("/projects/1213894072990299/sections")) {
        return Response.json({ data: [] });
      }
      if (
        url.pathname.endsWith(
          "/projects/1213894072990299/custom_field_settings",
        )
      ) {
        return Response.json({
          data: [
            {
              custom_field: {
                gid: "1",
                name: "Priority",
                resource_subtype: "enum",
                is_value_read_only: false,
                enum_options: [
                  { gid: "not-a-gid", name: "In Review", enabled: true },
                ],
              },
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTasks("token", "1201947864389005");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("invalid_response");
  });

  test("discoverMyTasks fails if returned user task list workspace GID does not match requested workspace GID", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/users/me/user_task_list")) {
        return Response.json({
          data: {
            gid: "1213894072990299",
            workspace: { gid: "1201947864389005" },
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.discoverMyTasks("token", "9999999");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid_response");
      expect(result.error.message).toContain(
        "Returned user task list workspace GID 1201947864389005 does not match requested workspace GID 9999999",
      );
    }
  });

  test("getTask fetches a task with exact required and optional fields", async () => {
    const taskPayload = {
      gid: "1215978111726134",
      name: "Implement the change",
      notes: "This is a task description",
      completed: true,
      due_on: "2026-12-31",
      assignee: {
        gid: "12345",
        name: "Ada Lovelace",
      },
      extra_field: "extra_value",
    };

    let called = false;
    const baseUrl = serverFor((request) => {
      called = true;
      expect(request.method).toBe("GET");
      expect(request.headers.get("authorization")).toBe("Bearer test-token");
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/tasks/1215978111726134");
      expect(url.searchParams.get("opt_fields")).toBe(
        "gid,name,notes,completed,due_on,assignee.gid,assignee.name,extra_field",
      );
      return Response.json({ data: taskPayload });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.getTask("test-token", "1215978111726134", [
      "gid",
      "name",
      "notes",
      "completed",
      "due_on",
      "assignee.gid",
      "assignee.name",
      "extra_field",
    ]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual(taskPayload);
    }
    expect(called).toBe(true);
  });

  test("exact default opt_fields success with realistic resource_type/extra payload", async () => {
    const taskPayload = {
      gid: "1215978111726134",
      name: "Default Task",
      notes: "Some notes",
      completed: false,
      due_on: null,
      assignee: null,
      resource_type: "task",
      resource_subtype: "default_task",
    };

    let called = false;
    const baseUrl = serverFor((request) => {
      called = true;
      const url = new URL(request.url);
      expect(url.searchParams.get("opt_fields")).toBe(
        "gid,name,notes,completed,due_on,assignee.gid,assignee.name",
      );
      return Response.json({ data: taskPayload });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.getTask("test-token", "1215978111726134", [
      "gid",
      "name",
      "notes",
      "completed",
      "due_on",
      "assignee.gid",
      "assignee.name",
    ]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual(taskPayload);
    }
    expect(called).toBe(true);
  });

  test("exact custom selection such as gid,name,permalink_url returning only those fields", async () => {
    const taskPayload = {
      gid: "9876543210",
      name: "Custom Field Selection Task",
      permalink_url: "https://app.asana.com/0/123/9876543210",
    };

    let called = false;
    const baseUrl = serverFor((request) => {
      called = true;
      const url = new URL(request.url);
      expect(url.searchParams.get("opt_fields")).toBe("gid,name,permalink_url");
      return Response.json({ data: taskPayload });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.getTask("test-token", "9876543210", [
      "gid",
      "name",
      "permalink_url",
    ]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual(taskPayload);
    }
    expect(called).toBe(true);
  });

  test("preserves requested response field order in human output", async () => {
    const baseUrl = serverFor((request) => {
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        "notes,name,assignee.name,assignee.gid",
      );
      return Response.json({
        data: {
          notes: "Notes first",
          name: "Name second",
          assignee: {
            name: "Assignee name third",
            gid: "12345",
          },
        },
      });
    });
    const client = new AsanaHttpClient({ baseUrl });

    const result = await execute(
      [
        "tasks",
        "get",
        "9876543210",
        "--fields",
        "notes,name,assignee.name,assignee.gid",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "test-token" },
        identity: client,
        taskReader: client,
      },
    );

    expect(result).toEqual({
      stdout:
        [
          "notes: Notes first",
          "name: Name second",
          "assignee.name: Assignee name third",
          "assignee.gid: 12345",
        ].join("\n") + "\n",
      stderr: "",
      exitCode: 0,
    });
  });

  test("requires requested fields and validates known present fields", async () => {
    const cases: ReadonlyArray<
      Readonly<{
        fields: readonly string[];
        data: Record<string, unknown>;
      }>
    > = [
      { fields: ["name"], data: {} },
      { fields: ["name"], data: { name: false } },
      { fields: ["name"], data: { name: "Task", gid: "not-digits" } },
      {
        fields: ["assignee.gid"],
        data: { assignee: { name: "Ada" } },
      },
      {
        fields: ["assignee.name"],
        data: { assignee: { gid: "123" } },
      },
      {
        fields: ["assignee.gid"],
        data: { assignee: { gid: "not-digits" } },
      },
      {
        fields: ["name"],
        data: { name: "Task", completed: "false" },
      },
    ];

    for (const testCase of cases) {
      const baseUrl = serverFor(() => Response.json({ data: testCase.data }));
      const result = await new AsanaHttpClient({ baseUrl }).getTask(
        "test-token",
        "123",
        testCase.fields,
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("invalid_response");
    }
  });

  test("task 404 mapped to not_found and not retried", async () => {
    let callCount = 0;
    const baseUrl = serverFor(() => {
      callCount += 1;
      return new Response("Not Found", { status: 404 });
    });

    const client = new AsanaHttpClient({ baseUrl });
    const result = await client.getTask("test-token", "123", ["gid", "name"]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("not_found");
      expect(result.error.status).toBe(404);
    }
    expect(callCount).toBe(1);
  });

  test("429 retry exhaustion honoring Retry-After", async () => {
    let callCount = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      callCount += 1;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "1" },
      });
    });

    const client = new AsanaHttpClient({
      baseUrl,
      maxRetries: 2,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const result = await client.getTask("test-token", "123", ["gid", "name"]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("rate_limit");
      expect(result.error.status).toBe(429);
    }
    expect(callCount).toBe(3);
    expect(waits).toEqual([1000, 1000]);
  });

  test("503 retry then success", async () => {
    let callCount = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      callCount += 1;
      return callCount === 1
        ? new Response("Service Unavailable", { status: 503 })
        : Response.json({ data: { gid: "123", name: "Recovered Task" } });
    });

    const client = new AsanaHttpClient({
      baseUrl,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const result = await client.getTask("test-token", "123", ["gid", "name"]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.name).toBe("Recovered Task");
    }
    expect(callCount).toBe(2);
    expect(waits.length).toBe(1);
  });

  test("malformed JSON/schema", async () => {
    let baseUrl = serverFor(() => {
      return new Response("This is not JSON", { status: 200 });
    });
    let client = new AsanaHttpClient({ baseUrl });
    let result = await client.getTask("test-token", "123", ["gid", "name"]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid_response");
    }

    baseUrl = serverFor(() => {
      return Response.json({
        data: {
          gid: "non-digits-123",
          name: "Invalid GID Task",
        },
      });
    });
    client = new AsanaHttpClient({ baseUrl });
    result = await client.getTask("test-token", "123", ["gid", "name"]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid_response");
    }
  });

  test("updates a task with the exact PUT request", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(request.method).toBe("PUT");
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(new URL(request.url).pathname).toBe("/api/1.0/tasks/123");
      expect(await request.json()).toEqual({
        data: {
          name: "Renamed",
          notes: "Replacement\n",
          assignee: null,
          due_on: "2028-02-29",
          completed: true,
        },
      });
      return Response.json({
        data: {
          gid: "123",
          name: "Renamed",
          notes: "Replacement\n",
          assignee: null,
          due_on: "2028-02-29",
          completed: true,
        },
      });
    });

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      {
        name: "Renamed",
        notes: "Replacement\n",
        assignee: null,
        due_on: "2028-02-29",
        completed: true,
      },
    );

    expect(result).toEqual({
      ok: true,
      value: {
        gid: "123",
        name: "Renamed",
        notes: "Replacement\n",
        assignee: null,
        due_on: "2028-02-29",
        completed: true,
      },
    });
  });

  test("sends no opt_fields when no fields are selected", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(new URL(request.url).searchParams.has("opt_fields")).toBe(false);
      return Response.json({ data: { gid: "123", name: "Renamed" } });
    });

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Renamed" },
    );

    expect(result.ok).toBe(true);
  });

  test("requests the selected fields plus gid on update", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        "gid,due_on",
      );
      return Response.json({ data: { gid: "123", due_on: "2026-08-15" } });
    });

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { due_on: "2026-08-15" },
      ["due_on"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", due_on: "2026-08-15" },
    });
  });

  test("drops unrequested fields from a narrowed update response", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: {
          gid: "123",
          due_on: "2026-08-15",
          name: "Leaked",
          notes: "Leaked notes",
          completed: false,
          custom_fields: [{ gid: "500", number_value: 3 }],
          memberships: [{ project: { gid: "9" } }],
          permalink_url: "https://app.asana.com/0/9/123",
        },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { due_on: "2026-08-15" },
      ["due_on"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", due_on: "2026-08-15" },
    });
  });

  test("keeps only the requested leaves of a nested selected object", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: {
          gid: "123",
          name: "Kept",
          assignee: {
            gid: "1001",
            name: "Ada",
            email: "ada@example.com",
            photo: { image_60x60: "https://example.com/a.png" },
          },
          workspace: { gid: "5", name: "Acme" },
        },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Kept" },
      ["name", "assignee.gid"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", name: "Kept", assignee: { gid: "1001" } },
    });
  });

  test("projects arbitrary nested paths outside the known task fields", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: {
          gid: "123",
          workspace: { gid: "5", name: "Acme", is_organization: true },
        },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Kept" },
      ["workspace.name"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", workspace: { name: "Acme" } },
    });
  });

  test("projects selected paths through arrays", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: {
          gid: "123",
          memberships: [
            {
              project: { gid: "9", name: "Alpha" },
              section: { gid: "10", name: "Doing" },
            },
            {
              project: { gid: "11", name: "Beta" },
              section: null,
            },
          ],
        },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Kept" },
      ["memberships.project.name", "memberships.section.name"],
    );

    expect(result).toEqual({
      ok: true,
      value: {
        gid: "123",
        memberships: [
          { project: { name: "Alpha" }, section: { name: "Doing" } },
          { project: { name: "Beta" }, section: null },
        ],
      },
    });
  });

  test.each([
    {
      fields: ["custom_fields.gid", "custom_fields.number_value"],
      mutation: { custom_fields: { "500": 239 } },
      expected: [
        { gid: "500", number_value: 239 },
        { gid: "501" },
        { gid: "502", number_value: null },
      ],
    },
    {
      fields: ["custom_fields.number_value"],
      mutation: { name: "Renamed" },
      expected: [{ number_value: 239 }, {}, { number_value: null }],
    },
  ])("projects conditional number values for $fields", async (testCase) => {
    const { fields, mutation, expected } = testCase;
    let requests = 0;
    const baseUrl = serverFor(async (request) => {
      requests += 1;
      expect(request.method).toBe("PUT");
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        ["gid", ...fields].join(","),
      );
      expect(await request.json()).toEqual({ data: mutation });
      return Response.json({
        data: {
          gid: "123",
          name: "Renamed",
          custom_fields: [
            { gid: "500", format: "duration", number_value: 239 },
            { gid: "501", text_value: "Example" },
            { gid: "502", number_value: null },
          ],
        },
      });
    });

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      mutation,
      fields,
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", custom_fields: expected },
    });
    expect(requests).toBe(1);
  });

  test("rejects an update response whose requested nested leaf is absent", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: { gid: "123", assignee: { name: "Ada" } },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Kept" },
      ["assignee.gid"],
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("keeps a null nullable resource on a requested nested path", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: { gid: "123", assignee: null, name: "Leaked" },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { assignee: null },
      ["assignee.gid", "assignee.name"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", assignee: null },
    });
  });

  test("returns the full response when no fields are selected", async () => {
    const verbose = {
      gid: "123",
      name: "Renamed",
      custom_fields: [{ gid: "500" }],
      permalink_url: "https://app.asana.com/0/9/123",
    };
    const baseUrl = serverFor(async () => Response.json({ data: verbose }));

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Renamed" },
    );

    expect(result).toEqual({ ok: true, value: verbose });
  });

  test("does not duplicate an explicitly selected gid on update", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        "gid,name",
      );
      return Response.json({ data: { gid: "123", name: "Renamed" } });
    });

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { name: "Renamed" },
      ["gid", "name"],
    );

    expect(result.ok).toBe(true);
  });

  test("rejects an update response missing a selected field", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({ data: { gid: "123" } }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      { due_on: "2026-08-15" },
      ["due_on"],
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("requests the selected fields plus gid on setParent", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        "gid,name",
      );
      return Response.json({ data: { gid: "222", name: "Child" } });
    });

    const result = await new AsanaHttpClient({ baseUrl }).setTaskParent(
      "secret-token",
      "222",
      "456",
      ["name"],
    );

    expect(result).toEqual({ ok: true, value: { gid: "222", name: "Child" } });
  });

  test("requests the selected fields plus gid on create", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(new URL(request.url).searchParams.get("opt_fields")).toBe(
        "gid,due_on",
      );
      return Response.json({ data: { gid: "777", due_on: "2026-08-15" } });
    });

    const result = await new AsanaHttpClient({ baseUrl }).createTask(
      "secret-token",
      { kind: "subtask", parentId: "9" },
      { name: "Child" },
      ["due_on"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "777", due_on: "2026-08-15" },
    });
  });

  test("narrows a setParent response to gid and the selected fields", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: {
          gid: "222",
          name: "Child",
          parent: { gid: "456", name: "Parent" },
          permalink_url: "https://app.asana.com/0/9/222",
        },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).setTaskParent(
      "secret-token",
      "222",
      "456",
      ["name"],
    );

    expect(result).toEqual({ ok: true, value: { gid: "222", name: "Child" } });
  });

  test("narrows a create response to gid and the selected fields", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({
        data: {
          gid: "777",
          due_on: "2026-08-15",
          name: "Leaked",
          projects: [{ gid: "9" }],
          permalink_url: "https://app.asana.com/0/9/777",
        },
      }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).createTask(
      "secret-token",
      { kind: "subtask", parentId: "9" },
      { name: "Child" },
      ["due_on"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "777", due_on: "2026-08-15" },
    });
  });

  test("rejects a create response whose requested nested leaf is absent", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({ data: { gid: "777", assignee: { name: "Ada" } } }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).createTask(
      "secret-token",
      { kind: "subtask", parentId: "9" },
      { name: "Child" },
      ["assignee.gid"],
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("rejects a create response missing a selected field", async () => {
    const baseUrl = serverFor(async () =>
      Response.json({ data: { gid: "777" } }),
    );

    const result = await new AsanaHttpClient({ baseUrl }).createTask(
      "secret-token",
      { kind: "subtask", parentId: "9" },
      { name: "Child" },
      ["due_on"],
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("combines My Tasks fields in one exact PUT request", async () => {
    let calls = 0;
    const baseUrl = serverFor(async (request) => {
      calls += 1;
      expect(request.method).toBe("PUT");
      expect(new URL(request.url).pathname).toBe("/api/1.0/tasks/123");
      expect(await request.json()).toEqual({
        data: {
          assignee: "9001",
          assignee_section: "300",
          custom_fields: { "400": null, "500": 2.5 },
        },
      });
      return Response.json({
        data: {
          gid: "123",
          assignee: { gid: "9001", name: "Ada" },
          assignee_section: { gid: "300", name: "In Review" },
          custom_fields: [
            { gid: "400", number_value: null },
            { gid: "500", number_value: 2.5 },
          ],
        },
      });
    });

    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret-token",
      "123",
      {
        assignee: "9001",
        assignee_section: "300",
        custom_fields: { "400": null, "500": 2.5 },
      },
    );

    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
  });

  test.each([429, 502, 503, 504])(
    "retries PUT %i responses",
    async (status) => {
      let attempts = 0;
      const waits: number[] = [];
      const baseUrl = serverFor(() => {
        attempts += 1;
        return attempts === 1
          ? new Response(
              null,
              status === 429
                ? { status, headers: { "Retry-After": "3" } }
                : { status },
            )
          : Response.json({ data: { gid: "123", name: "Updated" } });
      });
      const result = await new AsanaHttpClient({
        baseUrl,
        random: () => 0,
        sleep: async (milliseconds) => {
          waits.push(milliseconds);
        },
      }).updateTask("token", "123", { name: "Updated" });

      expect(result.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(waits).toEqual([status === 429 ? 3000 : 1000]);
    },
  );

  test("retries a timed-out PUT network request", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Promise<Response>(() => undefined)
        : Response.json({ data: { gid: "123", completed: true } });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
      maxRetries: 1,
      requestTimeoutMs: 250,
      sleep: async () => undefined,
    }).updateTask("token", "123", { completed: true });

    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  test("maps PUT API failures without retrying unsafe statuses", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response("unsafe response details", { status: 400 });
    });
    const result = await new AsanaHttpClient({ baseUrl }).updateTask(
      "secret",
      "123",
      { name: "Updated" },
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "api",
        status: 400,
        message: "Asana API request failed (400)",
      },
    });
    expect(attempts).toBe(1);
  });

  test("returns retry exhaustion and malformed PUT response failures", async () => {
    const exhaustedUrl = serverFor(() => new Response(null, { status: 503 }));
    const exhausted = await new AsanaHttpClient({
      baseUrl: exhaustedUrl,
      maxRetries: 1,
      sleep: async () => undefined,
    }).updateTask("token", "123", { name: "Updated" });
    expect(exhausted).toEqual({
      ok: false,
      error: {
        kind: "upstream_unavailable",
        status: 503,
        message: "Asana is temporarily unavailable",
      },
    });

    const malformedUrl = serverFor(() => Response.json({ data: "invalid" }));
    const malformed = await new AsanaHttpClient({
      baseUrl: malformedUrl,
    }).updateTask("token", "123", { name: "Updated" });
    expect(malformed).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("reparents a task with the exact setParent POST request", async () => {
    let calls = 0;
    const baseUrl = serverFor(async (request) => {
      calls += 1;
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(new URL(request.url).pathname).toBe(
        "/api/1.0/tasks/222/setParent",
      );
      expect(await request.json()).toEqual({ data: { parent: "456" } });
      return Response.json({
        data: { gid: "222", name: "Moved", completed: false },
      });
    });

    const result = await new AsanaHttpClient({ baseUrl }).setTaskParent(
      "secret-token",
      "222",
      "456",
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "222", name: "Moved", completed: false },
    });
    expect(calls).toBe(1);
  });

  test("promotes a task with a null parent", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(new URL(request.url).pathname).toBe(
        "/api/1.0/tasks/222/setParent",
      );
      expect(await request.json()).toEqual({ data: { parent: null } });
      return Response.json({ data: { gid: "222", name: "Promoted" } });
    });

    const result = await new AsanaHttpClient({ baseUrl }).setTaskParent(
      "secret-token",
      "222",
      null,
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "222", name: "Promoted" },
    });
  });

  test("rejects non-digit setParent GIDs without any request", async () => {
    let calls = 0;
    const baseUrl = serverFor(() => {
      calls += 1;
      return Response.json({ data: { gid: "222" } });
    });
    const client = new AsanaHttpClient({ baseUrl });

    expect(await client.setTaskParent("token", "not-a-gid", "456")).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Task GID is not digit-only",
      },
    });
    expect(await client.setTaskParent("token", "222", "not-a-gid")).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Parent task GID is not digit-only",
      },
    });
    expect(calls).toBe(0);
  });

  test("maps a setParent 404 to not_found without retrying", async () => {
    let calls = 0;
    const baseUrl = serverFor(() => {
      calls += 1;
      return new Response("unsafe response details", { status: 404 });
    });

    const result = await new AsanaHttpClient({ baseUrl }).setTaskParent(
      "token",
      "222",
      "456",
    );

    expect(result).toEqual({
      ok: false,
      error: { kind: "not_found", status: 404, message: "Task not found" },
    });
    expect(calls).toBe(1);
  });

  test.each([500, 502, 503, 504])(
    "does not retry ambiguous setParent %i failures",
    async (status) => {
      let calls = 0;
      const baseUrl = serverFor(() => {
        calls += 1;
        return new Response("unsafe response details", { status });
      });

      const result = await new AsanaHttpClient({
        baseUrl,
        sleep: async () => undefined,
      }).setTaskParent("token", "222", "456");

      expect(result).toEqual({
        ok: false,
        error: {
          kind: "outcome_unknown",
          status,
          message: "Asana may have applied the write",
          retryable: false,
          hint: "Read the task's parent with tasks get --fields=parent.gid before retrying.",
        },
      });
      expect(calls).toBe(1);
    },
  );

  test("retries a 429 setParent response honoring Retry-After", async () => {
    let calls = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      calls += 1;
      return calls === 1
        ? new Response(null, { status: 429, headers: { "Retry-After": "2" } })
        : Response.json({ data: { gid: "222", name: "Moved" } });
    });

    const result = await new AsanaHttpClient({
      baseUrl,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    }).setTaskParent("token", "222", "456");

    expect(result.ok).toBe(true);
    expect(calls).toBe(2);
    expect(waits).toEqual([2000]);
  });

  test("returns a safe failure for a malformed setParent response", async () => {
    const baseUrl = serverFor(() => Response.json({ data: "invalid" }));

    expect(
      await new AsanaHttpClient({ baseUrl }).setTaskParent(
        "token",
        "222",
        "456",
      ),
    ).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("moves a task to a section and returns the refreshed task", async () => {
    let calls = 0;
    const baseUrl = serverFor(async (request) => {
      calls += 1;
      const url = new URL(request.url);
      if (calls === 1) {
        expect(request.method).toBe("GET");
        expect(url.pathname).toBe("/api/1.0/tasks/123");
        expect(url.searchParams.get("opt_fields")).toBe("gid,name");
        return Response.json({ data: { gid: "123", name: "Moved" } });
      }
      expect(request.method).toBe("POST");
      expect(url.pathname).toBe("/api/1.0/sections/456/addTask");
      expect(await request.json()).toEqual({ data: { task: "123" } });
      return Response.json({ data: {} });
    });

    const result = await new AsanaHttpClient({ baseUrl }).moveTaskToSection(
      "secret-token",
      "123",
      "456",
      ["name"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", name: "Moved" },
    });
    expect(calls).toBe(2);
  });

  test("adds a task to a project and returns the selected task fields", async () => {
    let calls = 0;
    const baseUrl = serverFor(async (request) => {
      calls += 1;
      const url = new URL(request.url);
      if (calls === 1) {
        expect(request.method).toBe("GET");
        expect(url.pathname).toBe("/api/1.0/tasks/123");
        expect(url.searchParams.get("opt_fields")).toBe("gid,name");
        return Response.json({ data: { gid: "123", name: "Subtask" } });
      }
      expect(request.method).toBe("POST");
      expect(url.pathname).toBe("/api/1.0/tasks/123/addProject");
      expect(await request.json()).toEqual({ data: { project: "456" } });
      return Response.json({ data: {} });
    });

    const result = await new AsanaHttpClient({ baseUrl }).addTaskToProject(
      "secret-token",
      "123",
      "456",
      ["name"],
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "123", name: "Subtask" },
    });
    expect(calls).toBe(2);
  });

  test("creates a subtask with the exact POST request", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(new URL(request.url).pathname).toBe("/api/1.0/tasks/123/subtasks");
      expect(await request.json()).toEqual({
        data: {
          name: "Child",
          notes: "Prepared\n",
          due_on: "2028-02-29",
          completed: false,
        },
      });
      return Response.json(
        { data: { gid: "456", name: "Child" } },
        { status: 201 },
      );
    });

    const result = await new AsanaHttpClient({ baseUrl }).createTask(
      "secret-token",
      { kind: "subtask", parentId: "123" },
      {
        name: "Child",
        notes: "Prepared\n",
        due_on: "2028-02-29",
        completed: false,
      },
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "456", name: "Child" },
    });
  });

  test.each([
    [
      { kind: "workspace", workspaceGid: "700" } as const,
      { name: "My task", workspace: "700" },
    ],
    [
      { kind: "project", projectGid: "800" } as const,
      { name: "Project task", projects: ["800"] },
    ],
  ])(
    "creates a standalone task with its explicit target",
    async (target, data) => {
      const baseUrl = serverFor(async (request) => {
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/api/1.0/tasks");
        expect(await request.json()).toEqual({ data });
        return Response.json({ data: { gid: "456" } }, { status: 201 });
      });

      const result = await new AsanaHttpClient({ baseUrl }).createTask(
        "token",
        target,
        { name: data.name },
      );

      expect(result.ok).toBe(true);
    },
  );

  test("infers a section's project when creating a task", async () => {
    let calls = 0;
    const baseUrl = serverFor(async (request) => {
      calls += 1;
      const url = new URL(request.url);
      if (calls === 1) {
        expect(request.method).toBe("GET");
        expect(url.pathname).toBe("/api/1.0/sections/456");
        expect(url.searchParams.get("opt_fields")).toBe("project.gid");
        return Response.json({ data: { project: { gid: "800" } } });
      }
      expect(request.method).toBe("POST");
      expect(url.pathname).toBe("/api/1.0/tasks");
      expect(await request.json()).toEqual({
        data: {
          name: "Section task",
          projects: ["800"],
          memberships: [{ project: "800", section: "456" }],
        },
      });
      return Response.json(
        { data: { gid: "789", name: "Section task" } },
        {
          status: 201,
        },
      );
    });

    const result = await new AsanaHttpClient({ baseUrl }).createTask(
      "token",
      { kind: "section", sectionGid: "456" },
      { name: "Section task" },
    );

    expect(result).toEqual({
      ok: true,
      value: { gid: "789", name: "Section task" },
    });
    expect(calls).toBe(2);
  });

  test("rejects every malformed creation target before any request", async () => {
    let calls = 0;
    const baseUrl = serverFor(() => {
      calls += 1;
      return Response.json({ data: { gid: "789" } });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const targets = [
      { kind: "subtask", parentId: "bad" },
      { kind: "workspace", workspaceGid: "bad" },
      { kind: "project", projectGid: "bad" },
      { kind: "section", sectionGid: "bad" },
    ] as const;

    for (const target of targets) {
      await expect(
        client.createTask("token", target, { name: "Task" }),
      ).resolves.toEqual({
        ok: false,
        error: {
          kind: "invalid_response",
          message: "Task creation target GID is not digit-only",
        },
      });
    }
    expect(calls).toBe(0);
  });

  test.each([
    [
      "missing section",
      new Response(null, { status: 404 }),
      {
        kind: "not_found",
        status: 404,
        message: "Section not found",
      },
    ],
    [
      "malformed project",
      Response.json({ data: { project: { gid: "bad" } } }),
      {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    ],
  ] as const)(
    "does not create a task after %s lookup",
    async (_case, sectionResponse, error) => {
      let calls = 0;
      const baseUrl = serverFor(() => {
        calls += 1;
        return sectionResponse;
      });

      const result = await new AsanaHttpClient({ baseUrl }).createTask(
        "token",
        { kind: "section", sectionGid: "456" },
        { name: "Section task" },
      );

      expect(result).toEqual({ ok: false, error });
      expect(calls).toBe(1);
    },
  );

  test("retries only explicit POST rate limits and honors Retry-After", async () => {
    let attempts = 0;
    const waits: number[] = [];
    const baseUrl = serverFor(() => {
      attempts += 1;
      return attempts === 1
        ? new Response(null, {
            status: 429,
            headers: { "Retry-After": "3" },
          })
        : Response.json({ data: { gid: "456" } }, { status: 201 });
    });

    const result = await new AsanaHttpClient({
      baseUrl,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    }).createTask(
      "token",
      { kind: "subtask", parentId: "123" },
      {
        name: "Child",
      },
    );

    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(waits).toEqual([3000]);
  });

  test.each([500, 502, 503, 504])(
    "does not retry ambiguous POST %i responses",
    async (status) => {
      let attempts = 0;
      const baseUrl = serverFor(() => {
        attempts += 1;
        return new Response(null, { status });
      });

      const result = await new AsanaHttpClient({
        baseUrl,
        maxRetries: 3,
        sleep: async () => undefined,
      }).createTask(
        "token",
        { kind: "subtask", parentId: "123" },
        {
          name: "Child",
        },
      );

      expect(result).toEqual({
        ok: false,
        error: {
          kind: "outcome_unknown",
          status,
          message: "Asana may have applied the write",
          retryable: false,
          hint: "List tasks in the destination and look for the new task before retrying.",
        },
      });
      expect(attempts).toBe(1);
    },
  );

  test("does not retry an ambiguous timed-out POST", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Promise<Response>(() => undefined);
    });

    const result = await new AsanaHttpClient({
      baseUrl,
      maxRetries: 3,
      requestTimeoutMs: 250,
      sleep: async () => undefined,
    }).createTask(
      "token",
      { kind: "subtask", parentId: "123" },
      {
        name: "Child",
      },
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "outcome_unknown",
        message: "Asana may have applied the write",
        retryable: false,
        hint: "List tasks in the destination and look for the new task before retrying.",
      },
    });
    expect(attempts).toBe(1);
  });

  test("does not retry an unavailable POST network request", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ data: { gid: "456" } }),
    });
    const baseUrl = `http://127.0.0.1:${server.port}/api/1.0`;
    server.stop(true);
    const waits: number[] = [];

    const result = await new AsanaHttpClient({
      baseUrl,
      maxRetries: 3,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
    }).createTask(
      "token",
      { kind: "subtask", parentId: "123" },
      {
        name: "Child",
      },
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "outcome_unknown",
        message: "Asana may have applied the write",
        retryable: false,
        hint: "List tasks in the destination and look for the new task before retrying.",
      },
    });
    expect(waits).toEqual([]);
  });
});

describe("AsanaHttpClient comments", () => {
  test("gets task stories with exact pagination query and schema", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/tasks/123/stories");
      expect(url.searchParams.get("limit")).toBe("50");
      expect(url.searchParams.get("opt_fields")).toBe(
        "gid,created_at,text,created_by.gid,created_by.name,resource_subtype",
      );
      expect(url.searchParams.get("offset")).toBe("abc");
      return Response.json({
        data: [
          {
            gid: "1",
            created_at: "2024-01-01T00:00:00.000Z",
            text: "hi",
            created_by: { gid: "1001", name: "Ada" },
            resource_subtype: "comment_added",
          },
        ],
        next_page: { offset: "next-token" },
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getTaskStories(
      "token",
      "123",
      {
        fields: [
          "gid",
          "created_at",
          "text",
          "created_by.gid",
          "created_by.name",
          "resource_subtype",
        ],
        limit: 50,
        offset: "abc",
      },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        stories: [
          {
            gid: "1",
            created_at: "2024-01-01T00:00:00.000Z",
            text: "hi",
            created_by: { gid: "1001", name: "Ada" },
            resource_subtype: "comment_added",
          },
        ],
        nextOffset: "next-token",
      },
    });
  });

  test("omits nextOffset when there is no next page", async () => {
    const baseUrl = serverFor(() =>
      Response.json({ data: [], next_page: null }),
    );
    const result = await new AsanaHttpClient({ baseUrl }).getTaskStories(
      "token",
      "123",
      { fields: ["gid"], limit: 100 },
    );
    expect(result).toEqual({ ok: true, value: { stories: [] } });
  });

  test("validates page limits before making a request", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({ data: [] });
    });
    for (const limit of [0, 101, 1.5]) {
      const result = await new AsanaHttpClient({ baseUrl }).getTaskStories(
        "token",
        "123",
        { fields: ["gid"], limit },
      );
      expect(result.ok).toBe(false);
    }
    expect(attempts).toBe(0);
  });

  test("validates requested nested leaves and permits a null creator", async () => {
    let response: unknown = {
      data: [
        {
          gid: "1",
          created_by: { gid: "1001", email: "ada@example.com" },
          resource_subtype: "comment_added",
        },
      ],
    };
    const baseUrl = serverFor(() => Response.json(response));
    const client = new AsanaHttpClient({ baseUrl });
    const fields = ["gid", "created_by.email", "resource_subtype"];

    expect(
      (await client.getTaskStories("token", "123", { fields, limit: 1 })).ok,
    ).toBe(true);
    response = {
      data: [
        {
          gid: "1",
          created_by: { gid: "1001" },
          resource_subtype: "comment_added",
        },
      ],
    };
    const missingLeaf = await client.getTaskStories("token", "123", {
      fields,
      limit: 1,
    });
    expect(missingLeaf).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
    response = {
      data: [{ gid: "1", created_by: null, resource_subtype: "comment_added" }],
    };
    expect(
      (await client.getTaskStories("token", "123", { fields, limit: 1 })).ok,
    ).toBe(true);
  });

  test("tolerates non-comment stories missing requested fields", async () => {
    const baseUrl = serverFor(() =>
      Response.json({
        data: [
          {
            gid: "1",
            created_at: "2026-08-11T12:47:21.296Z",
            created_by: { gid: "1001", name: "Ada" },
            text: "a real comment",
            resource_subtype: "comment_added",
          },
          {
            gid: "2",
            created_at: "2026-08-13T09:55:47.716Z",
            created_by: null,
            resource_subtype: "unknown",
          },
        ],
      }),
    );
    const fields = [
      "gid",
      "created_at",
      "text",
      "created_by.gid",
      "created_by.name",
      "resource_subtype",
    ];
    const result = await new AsanaHttpClient({ baseUrl }).getTaskStories(
      "token",
      "123",
      { fields, limit: 100 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.stories).toHaveLength(2);
    expect(result.value.stories[1]).toEqual({
      gid: "2",
      created_at: "2026-08-13T09:55:47.716Z",
      created_by: null,
      resource_subtype: "unknown",
    });
  });

  test("still rejects a comment_added story missing a requested field", async () => {
    const baseUrl = serverFor(() =>
      Response.json({
        data: [
          {
            gid: "1",
            created_by: { gid: "1001" },
            resource_subtype: "comment_added",
          },
        ],
      }),
    );
    const result = await new AsanaHttpClient({ baseUrl }).getTaskStories(
      "token",
      "123",
      { fields: ["gid", "text", "resource_subtype"], limit: 1 },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("maps 404 to not_found for stories", async () => {
    const baseUrl = serverFor(() => new Response(null, { status: 404 }));
    const result = await new AsanaHttpClient({ baseUrl }).getTaskStories(
      "token",
      "123",
      { fields: ["gid"], limit: 100 },
    );
    expect(result).toEqual({
      ok: false,
      error: { kind: "not_found", status: 404, message: "Task not found" },
    });
  });

  test("posts a comment with exact body and opt_fields, returning the schema-validated comment", async () => {
    const baseUrl = serverFor(async (request) => {
      expect(request.method).toBe("POST");
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/tasks/123/stories");
      expect(url.searchParams.get("opt_fields")).toBe("gid,text");
      expect(await request.json()).toEqual({ data: { text: "hello" } });
      return Response.json({ data: { gid: "9", text: "hello" } });
    });
    const result = await new AsanaHttpClient({ baseUrl }).createTaskComment(
      "token",
      "123",
      "hello",
      ["gid", "text"],
    );
    expect(result).toEqual({ ok: true, value: { gid: "9", text: "hello" } });
  });

  const replyTarget = {
    gid: "7",
    resource_subtype: "comment_added",
    target: { gid: "123" },
    comment_gid: "8",
    anchor_gid: "123",
  };

  test("replies from stdin using the target comment envelope and returns the new story", async () => {
    const text = "First line\nSecond line\n";
    const calls: string[] = [];
    const baseUrl = serverFor(async (request) => {
      const url = new URL(request.url);
      calls.push(request.method);
      if (request.method === "GET") {
        expect(url.pathname).toBe("/api/1.0/stories/7");
        expect(url.searchParams.get("opt_fields")).toBe(
          "resource_subtype,target.gid,comment_gid,anchor_gid",
        );
        return Response.json({ data: replyTarget });
      }
      expect(url.pathname).toBe("/api/1.0/tasks/123/stories");
      expect(url.searchParams.get("opt_fields")).toBe("gid,text");
      expect(await request.json()).toEqual({
        data: { text, parent_comment: "8" },
      });
      return Response.json({ data: { gid: "9", text } }, { status: 201 });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const result = await execute(
      [
        "tasks",
        "comment",
        "123",
        "--reply-to=7",
        "--file=-",
        "--json",
        "--fields=gid,text",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity: client,
        commentWriter: client,
        readStdin: async () => text,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      data: { gid: "9", text },
      meta: {},
    });
    expect(calls).toEqual(["GET", "POST"]);
  });

  test.each([
    [
      "another task",
      { ...replyTarget, target: { gid: "456" }, anchor_gid: "456" },
    ],
    ["system story", { resource_subtype: "assigned" }],
    ["existing reply", { ...replyTarget, anchor_gid: "6" }],
    ["legacy comment", { ...replyTarget, comment_gid: null, anchor_gid: null }],
    ["missing story", null],
  ])("rejects a reply target in %s without posting", async (_label, target) => {
    const calls: string[] = [];
    const baseUrl = serverFor((request) => {
      calls.push(request.method);
      return target === null
        ? new Response(null, { status: 404 })
        : Response.json({ data: target });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const result = await execute(
      ["tasks", "comment", "123", "Answer", "--reply-to=7"],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity: client,
        commentWriter: client,
      },
    );

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(calls).toEqual(["GET"]);
  });
});

describe("AsanaHttpClient task list", () => {
  test("gets section tasks with exact query and schema", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/sections/500/tasks");
      expect(url.searchParams.get("limit")).toBe("50");
      expect(url.searchParams.get("opt_fields")).toBe(
        "gid,name,completed,assignee.gid",
      );
      expect(url.searchParams.get("completed_since")).toBe(
        "2026-01-01T00:00:00.000Z",
      );
      expect(url.searchParams.get("offset")).toBe("abc");
      return Response.json({
        data: [
          {
            gid: "1",
            name: "Task 1",
            completed: false,
            assignee: { gid: "9001" },
          },
        ],
        next_page: { offset: "next-token" },
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getSectionTasks(
      "token",
      "500",
      {
        fields: ["gid", "name", "completed", "assignee.gid"],
        limit: 50,
        offset: "abc",
        completedSince: "2026-01-01T00:00:00.000Z",
      },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        tasks: [
          {
            gid: "1",
            name: "Task 1",
            completed: false,
            assignee: { gid: "9001" },
          },
        ],
        nextOffset: "next-token",
      },
    });
  });

  test("gets project tasks with exact query and schema", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/projects/600/tasks");
      return Response.json({ data: [], next_page: null });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getProjectTasks(
      "token",
      "600",
      {
        fields: ["gid"],
        limit: 100,
        completedSince: "1970-01-01T00:00:00.000Z",
      },
    );
    expect(result).toEqual({ ok: true, value: { tasks: [] } });
  });

  test("gets task subtasks without an unsupported completed_since query", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/tasks/700/subtasks");
      expect(url.searchParams.get("limit")).toBe("25");
      expect(url.searchParams.get("offset")).toBe("abc");
      expect(url.searchParams.get("opt_fields")).toBe("gid,name,completed");
      expect(url.searchParams.has("completed_since")).toBe(false);
      return Response.json({
        data: [{ gid: "701", name: "Child", completed: false }],
        next_page: null,
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getTaskSubtasks(
      "token",
      "700",
      {
        fields: ["gid", "name", "completed"],
        limit: 25,
        offset: "abc",
      },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        tasks: [{ gid: "701", name: "Child", completed: false }],
      },
    });
  });

  test("rejects a non digit-only list source GID before requesting", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({ data: [] });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const options = {
      fields: ["gid"],
      limit: 10,
      completedSince: "1970-01-01T00:00:00.000Z",
    };
    expect(
      (await client.getSectionTasks("token", "not-a-gid", options)).ok,
    ).toBe(false);
    expect(
      (await client.getProjectTasks("token", "not-a-gid", options)).ok,
    ).toBe(false);
    expect(
      (
        await client.getTaskSubtasks("token", "not-a-gid", {
          fields: ["gid"],
          limit: 10,
        })
      ).ok,
    ).toBe(false);
    expect(attempts).toBe(0);
  });

  test("validates page limits before making a request", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({ data: [] });
    });
    const client = new AsanaHttpClient({ baseUrl });
    for (const limit of [0, 101, 1.5]) {
      const result = await client.getSectionTasks("token", "1", {
        fields: ["gid"],
        limit,
        completedSince: "1970-01-01T00:00:00.000Z",
      });
      expect(result.ok).toBe(false);
    }
    expect(attempts).toBe(0);
  });

  test("maps 404 to not_found for task lists", async () => {
    const baseUrl = serverFor(() => new Response(null, { status: 404 }));
    const client = new AsanaHttpClient({ baseUrl });
    const options = {
      fields: ["gid"],
      limit: 100,
      completedSince: "1970-01-01T00:00:00.000Z",
    };
    expect(await client.getSectionTasks("token", "1", options)).toEqual({
      ok: false,
      error: { kind: "not_found", status: 404, message: "Resource not found" },
    });
    expect(await client.getProjectTasks("token", "1", options)).toEqual({
      ok: false,
      error: { kind: "not_found", status: 404, message: "Resource not found" },
    });
    expect(
      await client.getTaskSubtasks("token", "1", {
        fields: ["gid"],
        limit: 100,
      }),
    ).toEqual({
      ok: false,
      error: { kind: "not_found", status: 404, message: "Resource not found" },
    });
  });
});

describe("AsanaHttpClient workspaces", () => {
  test("lists workspaces with exact pagination query and schema", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/workspaces");
      expect(url.searchParams.get("limit")).toBe("50");
      expect(url.searchParams.get("opt_fields")).toBe("gid,name");
      expect(url.searchParams.get("offset")).toBe("abc");
      return Response.json({
        data: [{ gid: "1", name: "Acme" }],
        next_page: { offset: "next-token" },
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listWorkspaces(
      "token",
      { limit: 50, offset: "abc" },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        workspaces: [{ gid: "1", name: "Acme" }],
        nextOffset: "next-token",
      },
    });
  });

  test("omits nextOffset when there is no next page", async () => {
    const baseUrl = serverFor(() =>
      Response.json({ data: [], next_page: null }),
    );
    const result = await new AsanaHttpClient({ baseUrl }).listWorkspaces(
      "token",
      { limit: 100 },
    );
    expect(result).toEqual({ ok: true, value: { workspaces: [] } });
  });

  test("rejects an empty next_page offset before another request can be made", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({
        data: [{ gid: "1", name: "Acme" }],
        next_page: { offset: "" },
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listWorkspaces(
      "token",
      { limit: 100 },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
    expect(attempts).toBe(1);
  });

  test("tolerates unrelated Asana fields but omits them from the projected workspace", async () => {
    const baseUrl = serverFor(() =>
      Response.json({
        data: [
          {
            gid: "1",
            name: "Acme",
            resource_type: "workspace",
            is_organization: true,
          },
        ],
      }),
    );
    const result = await new AsanaHttpClient({ baseUrl }).listWorkspaces(
      "token",
      { limit: 100 },
    );
    expect(result).toEqual({
      ok: true,
      value: { workspaces: [{ gid: "1", name: "Acme" }] },
    });
  });

  test("rejects a workspace with a non-digit gid or missing name", async () => {
    let response: unknown = {
      data: [{ gid: "not-a-gid", name: "Acme" }],
    };
    const baseUrl = serverFor(() => Response.json(response));
    const client = new AsanaHttpClient({ baseUrl });

    const invalidGid = await client.listWorkspaces("token", { limit: 100 });
    expect(invalidGid).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });

    response = { data: [{ gid: "1" }] };
    const missingName = await client.listWorkspaces("token", { limit: 100 });
    expect(missingName).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("validates page limits before making a request", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({ data: [] });
    });
    for (const limit of [0, 101, 1.5]) {
      const result = await new AsanaHttpClient({ baseUrl }).listWorkspaces(
        "token",
        { limit },
      );
      expect(result.ok).toBe(false);
    }
    expect(attempts).toBe(0);
  });

  test("maps authentication failures without retrying", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response(null, { status: 401 });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listWorkspaces(
      "token",
      { limit: 100 },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "authentication",
        status: 401,
        message: "Asana authentication failed",
      },
    });
    expect(attempts).toBe(1);
  });
});

describe("AsanaHttpClient project custom fields", () => {
  test("lists project custom-field settings with exact query and strict nested projection", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      expect(request.headers.get("authorization")).toBe("Bearer token");
      expect(url.pathname).toBe("/api/1.0/projects/123/custom_field_settings");
      expect(url.searchParams.get("limit")).toBe("25");
      expect(url.searchParams.get("offset")).toBe("page-2");
      expect(url.searchParams.get("opt_fields")).toBe(
        "gid,custom_field.enum_options.gid,custom_field.enum_options.name,custom_field.enum_options.enabled",
      );
      return Response.json({
        data: [
          {
            gid: "1",
            is_important: true,
            custom_field: {
              gid: "10",
              name: "Priority",
              resource_subtype: "enum",
              enum_options: [
                { gid: "2", name: "High", enabled: true, ignored: "no" },
              ],
              ignored: "no",
            },
            ignored: "no",
          },
        ],
        next_page: { offset: "page-3", path: "/ignored" },
      });
    });
    const result = await new AsanaHttpClient({
      baseUrl,
    }).listProjectCustomFieldSettings({
      token: "token",
      projectGid: "123",
      limit: 25,
      offset: "page-2",
      fields: [
        "gid",
        "custom_field.enum_options.gid",
        "custom_field.enum_options.name",
        "custom_field.enum_options.enabled",
      ],
    });
    expect(result).toEqual({
      ok: true,
      value: {
        settings: [
          {
            gid: "1",
            custom_field: {
              enum_options: [{ gid: "2", name: "High", enabled: true }],
            },
          },
        ],
        nextOffset: "page-3",
      },
    });
  });

  test("omits next offset when Asana has no next page", async () => {
    const baseUrl = serverFor(() =>
      Response.json({
        data: [{ gid: "1", custom_field: { gid: "2" } }],
        next_page: null,
      }),
    );
    await expect(
      new AsanaHttpClient({ baseUrl }).listProjectCustomFieldSettings({
        token: "token",
        projectGid: "123",
        limit: 100,
        fields: ["gid", "custom_field.gid"],
      }),
    ).resolves.toEqual({
      ok: true,
      value: { settings: [{ gid: "1", custom_field: { gid: "2" } }] },
    });
  });

  test("projects conditional definition fields across mixed custom-field types", async () => {
    const baseUrl = serverFor(() =>
      Response.json({
        data: [
          {
            gid: "1",
            custom_field: {
              resource_subtype: "number",
              precision: 2,
              format: "currency",
              currency_code: "EUR",
              custom_label: null,
              custom_label_position: null,
            },
          },
          {
            gid: "2",
            custom_field: {
              resource_subtype: "enum",
              enum_options: [{ gid: "3", name: "High", enabled: true }],
            },
          },
        ],
      }),
    );
    const fields = [
      "gid",
      "custom_field.resource_subtype",
      "custom_field.precision",
      "custom_field.format",
      "custom_field.currency_code",
      "custom_field.custom_label",
      "custom_field.custom_label_position",
      "custom_field.enum_options.gid",
      "custom_field.enum_options.name",
      "custom_field.enum_options.enabled",
    ];
    await expect(
      new AsanaHttpClient({ baseUrl }).listProjectCustomFieldSettings({
        token: "token",
        projectGid: "123",
        limit: 100,
        fields,
      }),
    ).resolves.toEqual({
      ok: true,
      value: {
        settings: [
          {
            gid: "1",
            custom_field: {
              resource_subtype: "number",
              precision: 2,
              format: "currency",
              currency_code: "EUR",
              custom_label: null,
              custom_label_position: null,
            },
          },
          {
            gid: "2",
            custom_field: {
              resource_subtype: "enum",
              enum_options: [{ gid: "3", name: "High", enabled: true }],
            },
          },
        ],
      },
    });
  });

  test.each([
    [
      "setting gid",
      { gid: "bad", custom_field: { gid: "2" } },
      ["gid", "custom_field.gid"],
    ],
    [
      "is important",
      { gid: "1", is_important: "yes" },
      ["gid", "is_important"],
    ],
    [
      "custom field object",
      { gid: "1", custom_field: "bad" },
      ["gid", "custom_field.gid"],
    ],
    [
      "custom field gid",
      { gid: "1", custom_field: { gid: "bad" } },
      ["gid", "custom_field.gid"],
    ],
    [
      "custom field name",
      { gid: "1", custom_field: { name: 1 } },
      ["gid", "custom_field.name"],
    ],
    [
      "resource subtype",
      { gid: "1", custom_field: { resource_subtype: 1 } },
      ["gid", "custom_field.resource_subtype"],
    ],
    [
      "enum option gid",
      { gid: "1", custom_field: { enum_options: [{ gid: "bad" }] } },
      ["gid", "custom_field.enum_options.gid"],
    ],
    [
      "enum option name",
      { gid: "1", custom_field: { enum_options: [{ name: 1 }] } },
      ["gid", "custom_field.enum_options.name"],
    ],
    [
      "enum option enabled",
      { gid: "1", custom_field: { enum_options: [{ enabled: "yes" }] } },
      ["gid", "custom_field.enum_options.enabled"],
    ],
    [
      "number precision",
      { gid: "1", custom_field: { precision: 1.5 } },
      ["gid", "custom_field.precision"],
    ],
    [
      "number format",
      { gid: "1", custom_field: { format: 1 } },
      ["gid", "custom_field.format"],
    ],
    [
      "currency code",
      { gid: "1", custom_field: { currency_code: 1 } },
      ["gid", "custom_field.currency_code"],
    ],
    [
      "custom label",
      { gid: "1", custom_field: { custom_label: false } },
      ["gid", "custom_field.custom_label"],
    ],
    [
      "custom label position",
      { gid: "1", custom_field: { custom_label_position: 1 } },
      ["gid", "custom_field.custom_label_position"],
    ],
    [
      "missing nested leaf",
      { gid: "1", custom_field: {} },
      ["gid", "custom_field.name"],
    ],
  ])(
    "rejects malformed custom-field setting %s",
    async (_name, setting, fields) => {
      const baseUrl = serverFor(() => Response.json({ data: [setting] }));
      await expect(
        new AsanaHttpClient({ baseUrl }).listProjectCustomFieldSettings({
          token: "token",
          projectGid: "123",
          limit: 100,
          fields,
        }),
      ).resolves.toEqual({
        ok: false,
        error: {
          kind: "invalid_response",
          message: "Asana returned an invalid response",
        },
      });
    },
  );

  test("rejects empty next offsets and invalid requests before the network", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({
        data: [{ gid: "1" }],
        next_page: { offset: "" },
      });
    });
    const client = new AsanaHttpClient({ baseUrl });
    const request = {
      token: "token",
      projectGid: "123",
      limit: 100,
      fields: ["gid"],
    } as const;
    await expect(
      client.listProjectCustomFieldSettings(request),
    ).resolves.toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
    await expect(
      client.listProjectCustomFieldSettings({ ...request, projectGid: "bad" }),
    ).resolves.toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Project GID must contain digits only",
      },
    });
    for (const limit of [0, 101, 1.5])
      await expect(
        client.listProjectCustomFieldSettings({ ...request, limit }),
      ).resolves.toEqual({
        ok: false,
        error: {
          kind: "invalid_response",
          message:
            "Project custom field setting page limit must be between 1 and 100",
        },
      });
    expect(attempts).toBe(1);
  });

  test("maps a missing custom-field setting collection without retrying", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response(null, { status: 404 });
    });
    await expect(
      new AsanaHttpClient({ baseUrl }).listProjectCustomFieldSettings({
        token: "token",
        projectGid: "123",
        limit: 100,
        fields: ["gid"],
      }),
    ).resolves.toEqual({
      ok: false,
      error: { kind: "not_found", message: "Project not found", status: 404 },
    });
    expect(attempts).toBe(1);
  });
});

describe("AsanaHttpClient projects", () => {
  test("gets one project with exact fields and projects the response", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(url.pathname).toBe("/api/1.0/projects/123");
      expect(url.searchParams.get("opt_fields")).toBe(
        "gid,name,archived,owner.name",
      );
      return Response.json({
        data: {
          gid: "123",
          name: "Launch",
          archived: false,
          owner: { gid: "900", name: "Ada" },
          resource_type: "project",
        },
      });
    });

    const result = await new AsanaHttpClient({ baseUrl }).getProject({
      token: "secret-token",
      projectGid: "123",
      fields: ["gid", "name", "archived", "owner.name"],
    });
    expect(result).toEqual({
      ok: true,
      value: {
        gid: "123",
        name: "Launch",
        archived: false,
        owner: { name: "Ada" },
      },
    });
  });

  test("rejects invalid project responses and GIDs", async () => {
    let attempts = 0;
    let response: unknown = { data: { gid: "123", archived: "false" } };
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json(response);
    });
    const client = new AsanaHttpClient({ baseUrl });

    expect(
      await client.getProject({
        token: "token",
        projectGid: "123",
        fields: ["gid", "archived"],
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });

    response = { data: { gid: "123" } };
    expect(
      await client.getProject({
        token: "token",
        projectGid: "123",
        fields: ["gid", "name"],
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });

    expect(
      await client.getProject({
        token: "token",
        projectGid: "invalid",
        fields: ["gid"],
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Project GID must contain digits only",
      },
    });
    expect(attempts).toBe(2);
  });

  test("maps a missing project to not_found without retrying", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response(null, { status: 404 });
    });
    const result = await new AsanaHttpClient({ baseUrl }).getProject({
      token: "token",
      projectGid: "123",
      fields: ["gid"],
    });
    expect(result).toEqual({
      ok: false,
      error: { kind: "not_found", message: "Project not found", status: 404 },
    });
    expect(attempts).toBe(1);
  });

  test("lists project sections with exact query and selected fields", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      expect(request.headers.get("authorization")).toBe("Bearer token");
      expect(url.pathname).toBe("/api/1.0/projects/123/sections");
      expect(url.searchParams.get("limit")).toBe("25");
      expect(url.searchParams.get("offset")).toBe("page-2");
      expect(url.searchParams.get("opt_fields")).toBe("name,gid");
      return Response.json({
        data: [{ gid: "1", name: "Planning", resource_type: "section" }],
        next_page: { offset: "page-3", path: "/ignored" },
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listProjectSections({
      token: "token",
      projectGid: "123",
      limit: 25,
      offset: "page-2",
      fields: ["name", "gid"],
    });
    expect(result).toEqual({
      ok: true,
      value: {
        sections: [{ name: "Planning", gid: "1" }],
        nextOffset: "page-3",
      },
    });
  });

  test("rejects malformed project sections, offsets, and request values", async () => {
    let attempts = 0;
    let response: unknown = { data: [{ gid: "not-a-gid", name: "Bad" }] };
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json(response);
    });
    const client = new AsanaHttpClient({ baseUrl });
    const request = {
      token: "token",
      projectGid: "123",
      limit: 100,
      fields: ["gid", "name"],
    } as const;

    expect((await client.listProjectSections(request)).ok).toBe(false);
    response = { data: [{ gid: "1" }] };
    expect((await client.listProjectSections(request)).ok).toBe(false);
    response = {
      data: [{ gid: "1", name: "Fine" }],
      next_page: { offset: "" },
    };
    expect((await client.listProjectSections(request)).ok).toBe(false);
    expect(
      (
        await client.listProjectSections({
          ...request,
          projectGid: "bad",
        })
      ).ok,
    ).toBe(false);
    for (const limit of [0, 101, 1.5]) {
      expect((await client.listProjectSections({ ...request, limit })).ok).toBe(
        false,
      );
    }
    expect(attempts).toBe(3);
  });

  test("maps a missing project section collection to not_found", async () => {
    const baseUrl = serverFor(() => new Response(null, { status: 404 }));
    const result = await new AsanaHttpClient({ baseUrl }).listProjectSections({
      token: "token",
      projectGid: "123",
      limit: 100,
      fields: ["gid", "name"],
    });
    expect(result).toEqual({
      ok: false,
      error: { kind: "not_found", message: "Project not found", status: 404 },
    });
  });

  test("lists workspace projects with exact pagination query and schema", async () => {
    const baseUrl = serverFor((request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/api/1.0/workspaces/123/projects");
      expect(url.searchParams.get("limit")).toBe("50");
      expect(url.searchParams.get("opt_fields")).toBe("gid,name");
      expect(url.searchParams.get("offset")).toBe("abc");
      return Response.json({
        data: [{ gid: "1", name: "Launch" }],
        next_page: { offset: "next-token" },
      });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listProjects(
      "token",
      "123",
      { limit: 50, offset: "abc" },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        projects: [{ gid: "1", name: "Launch" }],
        nextOffset: "next-token",
      },
    });
  });

  test("omits unrelated fields and nextOffset without a next page", async () => {
    const baseUrl = serverFor(() =>
      Response.json({
        data: [{ gid: "1", name: "Launch", archived: false }],
        next_page: null,
      }),
    );
    const result = await new AsanaHttpClient({ baseUrl }).listProjects(
      "token",
      "123",
      { limit: 100 },
    );
    expect(result).toEqual({
      ok: true,
      value: { projects: [{ gid: "1", name: "Launch" }] },
    });
  });

  test("rejects malformed projects and pagination offsets", async () => {
    let response: unknown = { data: [{ gid: "invalid", name: "Launch" }] };
    const baseUrl = serverFor(() => Response.json(response));
    const client = new AsanaHttpClient({ baseUrl });

    expect(await client.listProjects("token", "123", { limit: 100 })).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });

    response = {
      data: [{ gid: "1", name: "Launch" }],
      next_page: { offset: "" },
    };
    expect(await client.listProjects("token", "123", { limit: 100 })).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      },
    });
  });

  test("validates page limits before making a request", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({ data: [] });
    });
    for (const limit of [0, 101, 1.5]) {
      const result = await new AsanaHttpClient({ baseUrl }).listProjects(
        "token",
        "123",
        { limit },
      );
      expect(result.ok).toBe(false);
    }
    expect(attempts).toBe(0);
  });

  test("rejects a non-digit workspace GID before making a request", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return Response.json({ data: [] });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listProjects(
      "token",
      "invalid",
      { limit: 100 },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "invalid_response",
        message: "Workspace GID must contain digits only",
      },
    });
    expect(attempts).toBe(0);
  });

  test("maps authentication failures without retrying", async () => {
    let attempts = 0;
    const baseUrl = serverFor(() => {
      attempts += 1;
      return new Response(null, { status: 401 });
    });
    const result = await new AsanaHttpClient({ baseUrl }).listProjects(
      "token",
      "123",
      { limit: 100 },
    );
    expect(result).toEqual({
      ok: false,
      error: {
        kind: "authentication",
        status: 401,
        message: "Asana authentication failed",
      },
    });
    expect(attempts).toBe(1);
  });
});
