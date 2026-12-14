import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../../package.json";
import type { AttachmentGateway } from "../attachments/index.ts";
import type { AttachmentWriteGateway } from "../attachments/upload.ts";

import {
  type MyTaskSectionsDiscoveryGateway,
  type MyTasksDiscoveryGateway,
  type DiscoveredMyTasks,
  type DiscoveryError,
} from "../config/index.ts";
import type {
  Identity,
  IdentityError,
  IdentityGateway,
} from "../identity/index.ts";
import type { TaskStoryGateway } from "../comments/index.ts";
import type {
  Workspace,
  WorkspaceGateway,
  WorkspaceListError,
} from "../workspaces/index.ts";
import type {
  Project,
  ProjectGateway,
  ProjectListItem,
  ProjectListError,
  ProjectReadError,
  ProjectReadGateway,
  ProjectSection,
  ProjectSectionGateway,
  ProjectCustomFieldSettingGateway,
} from "../projects/index.ts";
import {
  DEFAULT_TASK_LIST_FIELDS,
  type Task,
  type TaskCreationGateway,
  type TaskCreationTarget,
  type TaskGateway,
  type TaskListGateway,
  type TaskListPage,
  type TaskMutation,
  type TaskMutationGateway,
  type TaskParentMutationGateway,
  type TaskProjectMutationGateway,
  type TaskReadError,
  type TaskSectionMutationGateway,
} from "../tasks/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { bundledInstallationContents, SKILL_AGENTS } from "../skill/index.ts";
import type { CapabilityDocument } from "./capabilities.ts";
import { execute, type ExecuteDependencies } from "./index.ts";

describe("attachment commands", () => {
  const identity = new InMemoryIdentity(ok({ gid: "1", name: "Ada" }));
  const attachmentReader: AttachmentGateway = {
    listTaskAttachments: async () =>
      ok({
        attachments: [
          {
            gid: "7",
            name: "image.png",
            resource_subtype: "asana",
            download_url: "https://example.com/signed",
          },
        ],
      }),
    getAttachment: async () =>
      ok({
        gid: "7",
        name: "image.png",
        download_url: "https://example.com/signed",
      }),
  };

  test("lists task attachments with selected fields and no signed URL by default", async () => {
    const dependencies: ExecuteDependencies = {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      attachmentReader,
    };
    const listed = await execute(
      ["tasks", "attachments", "42", "--json"],
      dependencies,
    );
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).not.toContain("signed");
    expect(JSON.parse(listed.stdout).data).toEqual([
      {
        gid: "7",
        name: "image.png",
        resource_subtype: "asana",
      },
    ]);
    const explicit = await execute(
      ["tasks", "attachments", "42", "--fields=download_url", "--json"],
      dependencies,
    );
    expect(explicit.exitCode).toBe(0);
    expect(JSON.parse(explicit.stdout).data).toEqual([
      { download_url: "https://example.com/signed" },
    ]);
  });

  test("downloads through CLI with a JSON result and refuses overwrite", async () => {
    const directory = await mkdtemp(join(tmpdir(), "asana-cli-cli-download-"));
    try {
      const out = join(directory, "image.png");
      const dependencies: ExecuteDependencies = {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        attachmentReader,
        fetchAttachment: async () =>
          new Response("binary", { headers: { "content-type": "image/png" } }),
      };
      const downloaded = await execute(
        ["attachments", "download", "7", "--out", out, "--json"],
        dependencies,
      );
      expect(downloaded.exitCode).toBe(0);
      expect(JSON.parse(downloaded.stdout).data).toEqual({
        gid: "7",
        path: out,
        bytes: 6,
        content_type: "image/png",
      });
      expect(await readFile(out, "utf8")).toBe("binary");
      const refused = await execute(
        ["attachments", "download", "7", "--out", out, "--json"],
        { environment: {}, identity },
      );
      expect(refused.exitCode).toBe(2);
      expect(JSON.parse(refused.stderr).error).toMatchObject({
        code: "already_exists",
        retryable: false,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("times out a signed download and leaves the existing file intact", async () => {
    const directory = await mkdtemp(join(tmpdir(), "asana-cli-cli-download-"));
    try {
      const out = join(directory, "image.png");
      await writeFile(out, "original");
      const result = await execute(
        [
          "attachments",
          "download",
          "7",
          "--out",
          out,
          "--force",
          "--timeout=0.1",
          "--json",
        ],
        {
          environment: { ASANA_CLI_TOKEN: "secret" },
          identity,
          attachmentReader,
          fetchAttachment: async (_url, init) => {
            const signal = init?.signal;
            expect(signal).toBeDefined();
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("replacement"));
                  signal!.addEventListener(
                    "abort",
                    () => controller.error(signal!.reason),
                    { once: true },
                  );
                },
              }),
            );
          },
        },
      );
      expect(result.exitCode).toBe(4);
      expect(JSON.parse(result.stderr).error.code).toBe("timeout");
      expect(await readFile(out, "utf8")).toBe("original");
      expect(await readdir(directory)).toEqual(["image.png"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("uploads an image inline and reports partial failure with its attachment GID", async () => {
    const directory = await mkdtemp(join(tmpdir(), "asana-cli-cli-attach-"));
    try {
      const file = join(directory, "capture.png");
      await writeFile(file, "image bytes");
      let htmlWritten = "";
      const writer: AttachmentWriteGateway = {
        uploadTaskAttachment: async () =>
          ok({
            gid: "7",
            name: "capture.png",
            size: 11,
            content_type: "image/png",
          }),
        setTaskHtmlNotes: async (_token, _taskId, html) => {
          htmlWritten = html;
          return err({
            kind: "permission_denied",
            message: "private server detail",
          });
        },
      };
      const dependencies: ExecuteDependencies = {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskReader: {
          getTask: async () =>
            ok({ html_notes: "<body><p>Existing</p></body>" }),
        },
        attachmentWriter: writer,
      };
      const result = await execute(
        ["tasks", "attach", "42", "--file", file, "--inline=prepend", "--json"],
        dependencies,
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe(
        "partial write: inline: Asana permission denied\n",
      );
      expect(result.stdout + result.stderr).not.toContain(
        "private server detail",
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        data: {
          completed: {
            upload: {
              gid: "7",
              name: "capture.png",
              size: 11,
              content_type: "image/png",
            },
          },
          failed: "inline",
          message: "Asana permission denied",
        },
        meta: {
          partial: true,
          error: {
            code: "permission_denied",
            outcome: "failed",
            retryable: false,
            hint: expect.stringContaining(
              "--attachment-gid=7 --inline=prepend",
            ),
          },
        },
      });
      const human = await execute(
        ["tasks", "attach", "42", "--file", file, "--inline=prepend"],
        dependencies,
      );
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain("7");
      expect(human.stdout.trimStart().startsWith("{")).toBe(false);
      expect(human.stderr).toBe(
        "partial write: inline: Asana permission denied\n" +
          "hint: Verify with asana-cli tasks get 42 --fields=html_notes --json. To finish safely, run asana-cli tasks attach 42 --attachment-gid=7 --inline=prepend --json.\n",
      );
      expect(htmlWritten).toBe(
        '<body><img data-asana-gid="7"><p>Existing</p></body>',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects a non-image inline upload before invoking a writer", async () => {
    const directory = await mkdtemp(join(tmpdir(), "asana-cli-cli-attach-"));
    try {
      const file = join(directory, "notes.txt");
      await writeFile(file, "notes");
      const result = await execute(
        ["tasks", "attach", "42", "--file", file, "--inline", "--json"],
        {
          environment: { ASANA_CLI_TOKEN: "secret" },
          identity,
          taskReader: {
            getTask: async () => {
              throw new Error("read called");
            },
          },
          attachmentWriter: {
            uploadTaskAttachment: async () => {
              throw new Error("upload called");
            },
            setTaskHtmlNotes: async () => {
              throw new Error("write called");
            },
          },
        },
      );
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe("invalid_usage");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("uploads a plain file without reading task notes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "asana-cli-cli-attach-"));
    try {
      const file = join(directory, "spec.pdf");
      await writeFile(file, "PDF bytes");
      const result = await execute(
        ["tasks", "attach", "42", "--file", file, "--json"],
        {
          environment: { ASANA_CLI_TOKEN: "secret" },
          identity,
          attachmentWriter: {
            uploadTaskAttachment: async (_token, taskId, payload) => {
              expect(taskId).toBe("42");
              expect(payload.contentType).toBe("application/pdf");
              return ok({
                gid: "8",
                name: payload.name,
                size: payload.bytes.byteLength,
                content_type: payload.contentType,
              });
            },
            setTaskHtmlNotes: async () => {
              throw new Error("unexpected notes write");
            },
          },
        },
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).data).toEqual({
        gid: "8",
        name: "spec.pdf",
        size: 9,
        content_type: "application/pdf",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

const taskReadErrorCases = <
  const Cases extends readonly (readonly [TaskReadError["kind"], number])[],
>(
  cases: Exclude<TaskReadError["kind"], Cases[number][0]> extends never
    ? Cases
    : never,
): Cases => cases;

class InMemoryIdentity implements IdentityGateway {
  constructor(private readonly response: Result<Identity, IdentityError>) {}

  async getAuthenticatedUser(): Promise<Result<Identity, IdentityError>> {
    return this.response;
  }
}

class InMemoryDiscovery
  implements MyTasksDiscoveryGateway, MyTaskSectionsDiscoveryGateway
{
  constructor(
    private readonly response: Result<DiscoveredMyTasks, DiscoveryError>,
  ) {}

  async discoverMyTasks(): Promise<Result<DiscoveredMyTasks, DiscoveryError>> {
    return this.response;
  }

  async discoverMyTaskSections() {
    if (!this.response.ok) return this.response;
    const { userTaskListGid, sections } = this.response.value;
    return ok({ userTaskListGid, sections });
  }
}

class InMemoryTaskReader implements TaskGateway {
  public lastToken?: string;
  public lastTaskId?: string;
  public lastFields?: readonly string[];
  public callCount = 0;

  constructor(private readonly response: Result<Task, TaskReadError>) {}

  async getTask(
    token: string,
    taskId: string,
    fields: readonly string[],
  ): Promise<Result<Task, TaskReadError>> {
    this.callCount += 1;
    this.lastToken = token;
    this.lastTaskId = taskId;
    this.lastFields = fields;
    return this.response;
  }
}

class InMemoryTaskWriter implements TaskMutationGateway {
  public calls: Array<
    Readonly<{
      token: string;
      taskId: string;
      mutation: TaskMutation;
      fields?: readonly string[];
    }>
  > = [];

  constructor(private readonly response: Result<Task, TaskReadError>) {}

  async updateTask(
    token: string,
    taskId: string,
    mutation: TaskMutation,
    fields?: readonly string[],
  ): Promise<Result<Task, TaskReadError>> {
    this.calls.push({
      token,
      taskId,
      mutation,
      ...(fields === undefined ? {} : { fields }),
    });
    return this.response;
  }
}

class InMemoryTaskParentWriter implements TaskParentMutationGateway {
  public calls: Array<
    Readonly<{
      token: string;
      taskId: string;
      parentId: string | null;
      fields?: readonly string[];
    }>
  > = [];

  constructor(private readonly response: Result<Task, TaskReadError>) {}

  async setTaskParent(
    token: string,
    taskId: string,
    parentId: string | null,
    fields?: readonly string[],
  ): Promise<Result<Task, TaskReadError>> {
    this.calls.push({
      token,
      taskId,
      parentId,
      ...(fields === undefined ? {} : { fields }),
    });
    return this.response;
  }
}

class InMemoryTaskSectionWriter implements TaskSectionMutationGateway {
  public calls: Array<
    Readonly<{
      token: string;
      taskId: string;
      sectionGid: string;
      fields?: readonly string[];
    }>
  > = [];

  constructor(private readonly response: Result<Task, TaskReadError>) {}

  moveTaskToSection(
    token: string,
    taskId: string,
    sectionGid: string,
    fields?: readonly string[],
  ): Promise<Result<Task, TaskReadError>> {
    this.calls.push({
      token,
      taskId,
      sectionGid,
      ...(fields === undefined ? {} : { fields }),
    });
    return Promise.resolve(this.response);
  }
}

class InMemoryTaskProjectWriter implements TaskProjectMutationGateway {
  public calls: Array<
    Readonly<{
      token: string;
      taskId: string;
      projectGid: string;
      fields?: readonly string[];
    }>
  > = [];

  constructor(private readonly response: Result<Task, TaskReadError>) {}

  addTaskToProject(
    token: string,
    taskId: string,
    projectGid: string,
    fields?: readonly string[],
  ): Promise<Result<Task, TaskReadError>> {
    this.calls.push({
      token,
      taskId,
      projectGid,
      ...(fields === undefined ? {} : { fields }),
    });
    return Promise.resolve(this.response);
  }
}

class InMemoryTaskCreator implements TaskCreationGateway {
  public calls: Array<
    Readonly<{
      token: string;
      target: TaskCreationTarget;
      mutation: TaskMutation;
      fields?: readonly string[];
    }>
  > = [];

  constructor(
    private readonly response: Result<
      Task & Readonly<{ gid: string }>,
      TaskReadError
    >,
  ) {}

  async createTask(
    token: string,
    target: TaskCreationTarget,
    mutation: TaskMutation,
    fields?: readonly string[],
  ): Promise<Result<Task & Readonly<{ gid: string }>, TaskReadError>> {
    this.calls.push({
      token,
      target,
      mutation,
      ...(fields === undefined ? {} : { fields }),
    });
    return this.response;
  }
}

class StagedTaskWriter implements TaskMutationGateway {
  public calls: Array<
    Readonly<{
      token: string;
      taskId: string;
      mutation: TaskMutation;
      fields?: readonly string[];
    }>
  > = [];

  constructor(
    private readonly responses: readonly Result<Task, TaskReadError>[],
  ) {}

  async updateTask(
    token: string,
    taskId: string,
    mutation: TaskMutation,
    fields?: readonly string[],
  ): Promise<Result<Task, TaskReadError>> {
    this.calls.push({
      token,
      taskId,
      mutation,
      ...(fields === undefined ? {} : { fields }),
    });
    return (
      this.responses[this.calls.length - 1] ??
      err({ kind: "invalid_response", message: "Missing fake response" })
    );
  }
}

class InMemoryWorkspaceReader implements WorkspaceGateway {
  public calls: Array<Readonly<{ limit: number; offset?: string }>> = [];

  constructor(
    private readonly pages: readonly Result<
      Readonly<{ workspaces: readonly Workspace[]; nextOffset?: string }>,
      WorkspaceListError
    >[],
  ) {}

  async listWorkspaces(
    _token: string,
    options: Readonly<{ limit: number; offset?: string }>,
  ) {
    this.calls.push(options);
    const page = this.pages[this.calls.length - 1];
    if (!page) throw new Error("no more pages queued");
    return page;
  }
}

class InMemoryProjectReader implements ProjectGateway {
  public calls: Array<
    Readonly<{
      token: string;
      workspaceGid: string;
      limit: number;
      offset?: string;
    }>
  > = [];

  constructor(
    private readonly pages: readonly Result<
      Readonly<{ projects: readonly ProjectListItem[]; nextOffset?: string }>,
      ProjectListError
    >[],
  ) {}

  listProjects(
    token: string,
    workspaceGid: string,
    options: Readonly<{ limit: number; offset?: string }>,
  ) {
    this.calls.push({ token, workspaceGid, ...options });
    const page = this.pages[this.calls.length - 1];
    if (!page) throw new Error("no more pages queued");
    return Promise.resolve(page);
  }
}

class InMemoryProjectDetailReader implements ProjectReadGateway {
  public calls: Array<
    Readonly<{ token: string; projectGid: string; fields: readonly string[] }>
  > = [];

  private readonly response: Result<Project, ProjectReadError>;

  constructor(response: Result<Project, ProjectReadError>) {
    this.response = response;
  }

  getProject(
    request: Readonly<{
      token: string;
      projectGid: string;
      fields: readonly string[];
    }>,
  ): Promise<Result<Project, ProjectReadError>> {
    this.calls.push(request);
    return Promise.resolve(this.response);
  }
}

class InMemoryProjectSectionReader implements ProjectSectionGateway {
  public readonly calls: Parameters<
    ProjectSectionGateway["listProjectSections"]
  >[0][] = [];

  constructor(
    private readonly pages: readonly Result<
      Readonly<{ sections: readonly ProjectSection[]; nextOffset?: string }>,
      ProjectReadError
    >[],
  ) {}

  listProjectSections(
    request: Parameters<ProjectSectionGateway["listProjectSections"]>[0],
  ) {
    this.calls.push(request);
    const page = this.pages[this.calls.length - 1];
    if (page === undefined) throw new Error("no section page queued");
    return Promise.resolve(page);
  }
}

class ThrowingIdentity implements IdentityGateway {
  async getAuthenticatedUser(): Promise<Result<Identity, IdentityError>> {
    const error = new Error("token=secret-value");
    Object.assign(error, { code: "ECONNRESET" });
    throw error;
  }
}

describe("execute", () => {
  const identity = new InMemoryIdentity(
    ok({ gid: "123", name: "Ada Lovelace" }),
  );

  test("renders identity for humans", async () => {
    expect(
      await execute(["whoami"], {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
      }),
    ).toEqual({
      stdout: "gid: 123\nname: Ada Lovelace\n",
      stderr: "",
      exitCode: 0,
    });
  });

  test("renders stable JSON to stdout", async () => {
    const result = await execute(["whoami", "--json"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      '{"data":{"gid":"123","name":"Ada Lovelace"},"meta":{}}\n',
    );
  });

  test("adds an update notice to stderr without changing command output", async () => {
    const result = await execute(["whoami"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      checkForUpdate: async () => ({
        currentVersion: "0.5.0",
        latestVersion: "0.6.0",
        releaseUrl: "https://example.com/releases/v0.6.0",
      }),
    });

    expect(result).toEqual({
      stdout: "gid: 123\nname: Ada Lovelace\n",
      stderr:
        "\nUpdate available: 0.5.0 → 0.6.0\n" +
        "Run `brew upgrade asana-cli` or visit https://example.com/releases/v0.6.0\n",
      exitCode: 0,
    });
  });

  test.each([
    ["no arguments", [], "Usage: asana-cli"],
    ["short help", ["-h"], "Usage: asana-cli"],
    ["long help", ["--help"], "Usage: asana-cli"],
    ["help command", ["tasks", "help", "get"], "Usage: asana-cli tasks get"],
    ["bare parent", ["tasks"], "Usage: asana-cli tasks"],
    ["short version", ["-v"], `${version}\n`],
    ["long version", ["--version"], `${version}\n`],
    ["subcommand version", ["whoami", "--version"], `${version}\n`],
    ["completion", ["completion", "zsh"], "#compdef asana-cli"],
    ["discovery", ["capabilities", "--json"], '"schema_version":1'],
    ["skill list", ["skill", "list"], "Codex"],
    ["JSON before command", ["--json", "whoami"], '"gid":"123"'],
    ["JSON after command", ["whoami", "--json"], '"gid":"123"'],
  ])(
    "skips the update check after %s",
    async (_label, argv, expectedStdout) => {
      const root = await mkdtemp(join(tmpdir(), "asana-cli-update-check-"));
      let checked = false;
      try {
        const result = await execute(argv, {
          environment: { ASANA_CLI_TOKEN: "secret" },
          identity,
          configuration: { cwd: root, home: root, environment: {} },
          checkForUpdate: async () => {
            checked = true;
            return undefined;
          },
        });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(expectedStdout);
        expect(result.stderr).toBe("");
        expect(checked).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("ignores update-check failures and skips the check after command errors", async () => {
    const successful = await execute(["whoami"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      checkForUpdate: async () => {
        throw new Error("offline");
      },
    });
    expect(successful.stderr).toBe("");
    expect(successful.exitCode).toBe(0);

    let checked = false;
    const failed = await execute(["whoami"], {
      environment: {},
      identity,
      checkForUpdate: async () => {
        checked = true;
        return undefined;
      },
    });
    expect(failed.exitCode).toBe(3);
    expect(checked).toBe(false);
  });

  test("rejects a missing token without leaking values", async () => {
    const result = await execute(["whoami"], { environment: {}, identity });
    expect(result).toEqual({
      stdout: "",
      stderr: "error: ASANA_CLI_TOKEN is required\n",
      exitCode: 3,
    });
  });

  test("maps adapter failures to documented errors without token leakage", async () => {
    const failing = new InMemoryIdentity(
      err({ kind: "authentication", message: "Denied Bearer secret" }),
    );
    const result = await execute(["whoami"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity: failing,
    });
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("secret");
  });

  test("maps API and retry exhaustion failures to their exit codes", async () => {
    const api = await execute(["whoami", "--json"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity: new InMemoryIdentity(
        err({ kind: "api", message: "body with secret", status: 500 }),
      ),
    });
    expect(api).toEqual({
      stdout: "",
      stderr:
        '{"error":{"code":"api","message":"Asana API request failed","retryable":false,"details":{"status":500}}}\n',
      exitCode: 4,
    });

    const exhausted = await execute(["whoami"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity: new InMemoryIdentity(
        err({ kind: "rate_limit", message: "secret", status: 429 }),
      ),
    });
    expect(exhausted.exitCode).toBe(5);
    expect(exhausted.stderr).not.toContain("secret");
  });

  test("renders version and help without authenticating", async () => {
    for (const argv of [
      ["-v"],
      ["--version"],
      ["whoami", "-v"],
      ["whoami", "--version"],
    ]) {
      expect(await execute(argv, { environment: {}, identity })).toEqual({
        stdout: `${version}\n`,
        stderr: "",
        exitCode: 0,
      });
    }

    const helpBefore = await execute(["--help", "whoami"], {
      environment: {},
      identity,
    });
    const helpAfter = await execute(["whoami", "--help"], {
      environment: {},
      identity,
    });
    expect(helpBefore.exitCode).toBe(0);
    expect(helpBefore.stderr).toBe("");
    expect(helpBefore.stdout).toContain("Commands:");
    expect(helpBefore.stdout).toContain("select explicit Asana fields");
    expect(helpBefore.stdout).toContain("show the authenticated Asana user");
    expect(helpBefore.stdout).toContain("generate shell completion script");
    expect(helpBefore.stdout).toContain(
      "describe the CLI contract for automation",
    );
    expect(helpAfter.exitCode).toBe(0);
    expect(helpAfter.stderr).toBe("");
    expect(helpAfter.stdout).toContain("show the authenticated Asana user");
  });

  test("documents shell-safe comment and notes input", async () => {
    const commentHelp = await execute(["tasks", "comment", "--help"], {
      environment: {},
      identity,
    });
    const updateHelp = await execute(["tasks", "update", "--help"], {
      environment: {},
      identity,
    });

    for (const help of [commentHelp, updateHelp]) {
      expect(help.exitCode).toBe(0);
      expect(help.stderr).toBe("");
      expect(help.stdout).toContain("$<digit> sequence in double-quoted text");
      expect(help.stdout).toContain("before asana-cli receives it");
    }
    expect(commentHelp.stdout).toContain("Use --file <path>");
    expect(updateHelp.stdout).toContain("Use --notes-file <path>");
  });

  test("explains explicit null values when creating a task", async () => {
    const help = await execute(["tasks", "create", "--help"], {
      environment: {},
      identity,
    });
    const text = help.stdout.replace(/\s+/g, " ");
    expect(text).toContain("null for no due date");
    expect(text).toContain("null for an empty field");
  });

  test("shows applicable global options, argument forms and examples at each level", async () => {
    const deps = { environment: {}, identity };
    for (const path of [[], ["projects"], ["projects", "get"]]) {
      const help = await execute([...path, "--help"], deps);
      expect(help.stdout).toContain("Example:");
      expect(help.stdout).toContain("--fields");
      expect(help.stdout).toContain("--json");
    }
    const leaf = await execute(["projects", "get", "--help"], deps);
    expect(leaf.stdout).toContain("project GID or Asana project URL");
    const unsupported = await execute(["config", "show", "--help"], deps);
    expect(unsupported.stdout).not.toContain("--fields");
    for (const argv of [
      ["tasks", "--json"],
      ["--json", "config", "resolve"],
    ]) {
      const missing = await execute(argv, deps);
      expect(missing).toMatchObject({ stdout: "", exitCode: 2 });
      expect(JSON.parse(missing.stderr).error).toMatchObject({
        code: "invalid_usage",
        usage: expect.stringContaining(
          argv.includes("tasks")
            ? "asana-cli tasks"
            : "asana-cli config resolve",
        ),
      });
    }
  });

  test("empty invocation returns top-level help without dependencies", async () => {
    const environment = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get: () => {
          throw new Error("environment accessed");
        },
      },
    );
    const dependencies: ExecuteDependencies = {
      environment,
      identity: {
        getAuthenticatedUser: async () => {
          throw new Error("identity called");
        },
      },
      discovery: {
        discoverMyTasks: async () => {
          throw new Error("discovery called");
        },
      },
      taskReader: {
        getTask: async () => {
          throw new Error("task reader called");
        },
      },
      get configuration(): never {
        throw new Error("configuration accessed");
      },
    };

    const explicitHelp = await execute(["--help"], dependencies);
    const emptyInvocation = await execute([], dependencies);

    expect(emptyInvocation).toEqual(explicitHelp);
    expect(emptyInvocation.exitCode).toBe(0);
    expect(emptyInvocation.stderr).toBe("");
    expect(emptyInvocation.stdout).toContain("Usage: asana-cli");
  });

  test.each([
    ["config", "manage layered configuration"],
    ["skill", "manage the bundled asana-cli agent skill"],
    ["tasks", "manage tasks"],
    ["projects", "inspect projects"],
    ["workspaces", "inspect workspaces"],
  ])(
    "renders %s group help as a successful command",
    async (group, description) => {
      const result = await execute([group], { environment: {}, identity });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`Usage: asana-cli ${group}`);
      expect(result.stdout).toContain(description);
      expect(result.stdout).toContain("Commands:");
    },
  );

  test("help with no path matches root --help", async () => {
    const dependencies = { environment: {}, identity };
    const expected = await execute(["--help"], dependencies);
    expect(await execute(["help"], dependencies)).toEqual(expected);
  });

  test.each([
    [["attachments"], "download"],
    [["config"], "get"],
    [["config", "resolve"], "my-tasks"],
    [["projects"], "get"],
    [["skill"], "list"],
    [["tasks"], "list"],
    [["workspaces"], "list"],
  ])("matches --help for %j and its subcommand", async (parent, child) => {
    const dependencies = { environment: {}, identity };
    const group = await execute([...parent, "--help"], dependencies);
    const operation = await execute([...parent, child, "--help"], dependencies);

    expect(group).toMatchObject({ exitCode: 0, stderr: "" });
    expect(group.stdout).toContain(`Usage: asana-cli ${parent.join(" ")}`);
    expect(operation).toMatchObject({ exitCode: 0, stderr: "" });
    expect(operation.stdout).toContain(
      `Usage: asana-cli ${[...parent, child].join(" ")}`,
    );
    expect(await execute(["help", ...parent], dependencies)).toEqual(group);
    expect(await execute([...parent, "help"], dependencies)).toEqual(group);
    expect(await execute(["help", ...parent, child], dependencies)).toEqual(
      operation,
    );
    expect(await execute([...parent, "help", child], dependencies)).toEqual(
      operation,
    );
  });

  test("prints help for root operations that require arguments", async () => {
    const dependencies = { environment: {}, identity };
    const expected = await execute(["completion", "--help"], dependencies);
    expect(expected).toMatchObject({ exitCode: 0, stderr: "" });
    expect(expected.stdout).toContain("Usage: asana-cli completion");
    expect(await execute(["help", "completion"], dependencies)).toEqual(
      expected,
    );
  });

  test.each([
    [[], ["help", "bogus"]],
    [["tasks"], ["help", "tasks", "bogus"]],
    [["tasks"], ["tasks", "help", "bogus"]],
    [
      ["config", "resolve"],
      ["help", "config", "resolve", "bogus"],
    ],
  ])("reports an invalid help path under %j", async (parent, argv) => {
    const dependencies = { environment: {}, identity };
    expect(await execute(argv, dependencies)).toEqual(
      await execute([...parent, "bogus"], dependencies),
    );
  });

  test("reuses JSON usage errors for invalid help paths", async () => {
    const dependencies = { environment: {}, identity };
    const expected = await execute(["tasks", "bogus", "--json"], dependencies);
    expect(
      await execute(["--json", "help", "tasks", "bogus"], dependencies),
    ).toEqual(expected);
    expect(
      await execute(["tasks", "help", "bogus", "--json"], dependencies),
    ).toEqual(expected);
  });

  test("rejects extra help path segments after a leaf command", async () => {
    const result = await execute(["help", "tasks", "get", "bogus"], {
      environment: {},
      identity,
    });
    expect(result).toMatchObject({ exitCode: 2, stdout: "" });
    expect(result.stderr).toContain("error: unknown command 'bogus'");
    expect(result.stderr).toContain("Usage: asana-cli tasks get");
  });

  test.each([
    ["tasks comments", ["tasks", "comments", "123"], "--all", undefined],
    ["tasks comments latest", ["tasks", "comments", "123"], "--latest", "10"],
    ["tasks list", ["tasks", "list", "--project", "100"], "--all", undefined],
    ["projects sections", ["projects", "sections", "100"], "--all", undefined],
    [
      "projects custom-fields",
      ["projects", "custom-fields", "100"],
      "--all",
      undefined,
    ],
    [
      "projects list",
      ["projects", "list", "--workspace", "100"],
      "--all",
      undefined,
    ],
  ])(
    "makes %s bounded reads discoverable and actionable",
    async (_case, command, option, value) => {
      const help = await execute([...command, "--help"], {
        environment: {},
        identity,
      });
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toMatch(/requires\s+--max/);
      expect(help.stdout).toMatch(/alone does not return\s+all/);

      const result = await execute(
        [...command, option, ...(value === undefined ? [] : [value]), "--json"],
        { environment: {}, identity },
      );
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr)).toEqual({
        error: {
          code: "invalid_usage",
          retryable: false,
          usage: expect.stringContaining(
            `asana-cli ${command.slice(0, 2).join(" ")} `,
          ),
          message:
            option === "--latest"
              ? "--latest requires --max (e.g. --latest 10 --max 200)"
              : "--all requires --max (e.g. --all --max 200)",
        },
      });
    },
  );

  test("renders actionable operation help for a missing argument", async () => {
    const result = await execute(["projects", "get"], {
      environment: {},
      identity,
    });

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: missing required argument 'id'");
    expect(result.stderr).toContain("Usage: asana-cli projects get");
    expect(result.stderr).toContain("project GID");
  });

  test("renders parent help for an unknown subcommand", async () => {
    const result = await execute(["projects", "unknown"], {
      environment: {},
      identity,
    });

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: unknown command 'unknown'");
    expect(result.stderr).toContain("Usage: asana-cli projects");
    expect(result.stderr).toContain("Commands:");
  });

  test.each([
    [
      "missing argument",
      ["projects", "get", "--json"],
      "missing required argument 'id'",
      "asana-cli projects get [options] <id>",
    ],
    [
      "unknown subcommand",
      ["projects", "unknown", "--json"],
      "unknown command 'unknown'",
      "asana-cli projects [options] [command]",
    ],
    [
      "unknown option",
      ["tasks", "create", "--file=notes.txt", "--json"],
      "unknown option '--file=notes.txt'",
      "asana-cli tasks create --name",
    ],
    [
      "misspelled option",
      ["tasks", "create", "--notes-fil", "--json"],
      "unknown option '--notes-fil'\n(Did you mean --notes-file?)",
      "asana-cli tasks create --name",
    ],
  ])(
    "keeps %s errors machine-readable with --json",
    async (_case, argv, message, usagePrefix) => {
      const result = await execute(argv, { environment: {}, identity });

      expect(result).toMatchObject({ stdout: "", exitCode: 2 });
      expect(JSON.parse(result.stderr)).toEqual({
        error: {
          code: "invalid_usage",
          message,
          retryable: false,
          usage: expect.stringContaining(usagePrefix),
        },
      });
    },
  );

  test("generates completion scripts without authentication or configuration", async () => {
    const dependencies: ExecuteDependencies = {
      environment: new Proxy(
        {},
        {
          get: () => {
            throw new Error("environment accessed");
          },
        },
      ),
      identity: {
        getAuthenticatedUser: async () => {
          throw new Error("identity called");
        },
      },
      get configuration(): never {
        throw new Error("configuration accessed");
      },
    };

    const bash = await execute(["completion", "bash"], dependencies);
    const zsh = await execute(["completion", "zsh"], dependencies);
    const fish = await execute(["completion", "fish"], dependencies);

    expect(bash).toMatchObject({ exitCode: 0, stderr: "" });
    expect(bash.stdout).toContain(
      "'tasks') candidates='get update create comments comment list attachments attach",
    );
    expect(bash.stdout).toContain(
      "'tasks/get') candidates='-v --version --json --timeout --fields",
    );
    expect(bash.stdout).toContain(
      "'whoami') candidates='-v --version --json --timeout -h --help'",
    );
    expect(bash.stdout).toContain(
      "'root') candidates='whoami config skill tasks attachments projects workspaces completion capabilities",
    );
    expect(zsh).toMatchObject({ exitCode: 0, stderr: "" });
    expect(zsh.stdout).toContain("#compdef asana-cli");
    expect(fish).toMatchObject({ exitCode: 0, stderr: "" });
    expect(fish.stdout).toContain("function __asana_cli_context_is");
  });

  test("describes capabilities without accessing operational dependencies", async () => {
    const dependencies = new Proxy(
      { version: "test-version" } as ExecuteDependencies,
      {
        get: (target, property, receiver) => {
          if (property === "version")
            return Reflect.get(target, property, receiver);
          throw new Error(`dependency accessed: ${String(property)}`);
        },
      },
    );

    const result = await execute(["capabilities", "--json"], dependencies);

    expect(result).toEqual({
      stdout: expect.stringMatching(/^\{"data":.*,"meta":\{\}\}\n$/),
      stderr: "",
      exitCode: 0,
    });
    const envelope = JSON.parse(result.stdout) as {
      data: {
        schema_version: number;
        cli_version: string;
        errors: Record<string, { exit_code: number; retryable: boolean }>;
        commands: Array<{
          path: string;
          description: string;
          arguments: Array<{
            name: string;
            description: string;
            required: boolean;
            repeatable: boolean;
            allowed_values?: string[];
          }>;
          options: {
            local: Array<{
              flags: string[];
              description: string;
              required: boolean;
              repeatable: boolean;
              value: string;
            }>;
            inherited: Array<{
              flags: string[];
              source_path: string;
            }>;
          };
          operation: string;
          requirements: {
            authentication: string;
            configuration: string;
          };
          exit_codes: number[];
          exit_categories: Record<string, string>;
          error_codes: string[];
          markers: Record<string, unknown>;
        }>;
      };
      meta: Record<string, never>;
    };
    expect(envelope.meta).toEqual({});
    expect(envelope.data.schema_version).toBe(1);
    expect(envelope.data.cli_version).toBe("test-version");

    const paths = envelope.data.commands.map((command) => command.path);
    expect(paths).toEqual([
      "asana-cli attachments",
      "asana-cli attachments download",
      "asana-cli capabilities",
      "asana-cli completion",
      "asana-cli config",
      "asana-cli config get",
      "asana-cli config init",
      "asana-cli config resolve",
      "asana-cli config resolve my-tasks",
      "asana-cli config set",
      "asana-cli config show",
      "asana-cli projects",
      "asana-cli projects custom-fields",
      "asana-cli projects get",
      "asana-cli projects list",
      "asana-cli projects sections",
      "asana-cli skill",
      "asana-cli skill install",
      "asana-cli skill list",
      "asana-cli skill uninstall",
      "asana-cli skill update",
      "asana-cli tasks",
      "asana-cli tasks attach",
      "asana-cli tasks attachments",
      "asana-cli tasks comment",
      "asana-cli tasks comments",
      "asana-cli tasks create",
      "asana-cli tasks get",
      "asana-cli tasks list",
      "asana-cli tasks update",
      "asana-cli whoami",
      "asana-cli workspaces",
      "asana-cli workspaces list",
    ]);
    expect(new Set(paths)).toHaveLength(paths.length);
    expect(
      envelope.data.commands
        .filter((command) => command.exit_codes.includes(1))
        .map((command) => command.path),
    ).toEqual([
      "asana-cli config init",
      "asana-cli config resolve my-tasks",
      "asana-cli skill uninstall",
      "asana-cli skill update",
      "asana-cli tasks attach",
      "asana-cli tasks create",
    ]);

    for (const command of envelope.data.commands) {
      expect(command.description).not.toBe("");
      for (const argument of command.arguments) {
        expect(argument.description).not.toBe("");
      }
      expect(command.operation).toMatch(/^(local|read|write|mixed)$/);
      expect(command.requirements.authentication).toMatch(
        /^(never|conditional|required)$/,
      );
      expect(command.requirements.configuration).toMatch(
        /^(never|conditional|required)$/,
      );
      expect(command.exit_codes).toEqual(
        [...command.exit_codes].sort((left, right) => left - right),
      );
      expect(Object.keys(command.exit_categories).map(Number)).toEqual(
        command.exit_codes,
      );
      expect(command.markers.partial_result).toEqual(
        command.exit_codes.includes(1)
          ? {
              schema_version: 2,
              exit_code: 1,
              interrupted_exit_code: 130,
              output: "stdout",
            }
          : undefined,
      );
      expect(command.error_codes).toEqual(
        [...new Set(command.error_codes)].sort(),
      );
      expect(command.exit_categories[130]).toBe("interrupted");
      expect(
        command.exit_codes.filter((code) => code > 1 && code !== 130),
      ).toEqual(
        [
          ...new Set(
            command.error_codes.map(
              (code) => envelope.data.errors[code]?.exit_code ?? -1,
            ),
          ),
        ].sort(),
      );
      for (const options of [
        command.options.local,
        command.options.inherited,
      ]) {
        const keys = options.map((option) => option.flags.join("\u0000"));
        expect(keys).toEqual([...keys].sort());
        for (const option of options) {
          expect(option.flags).toEqual([...option.flags].sort());
        }
      }
      const optionFlags = [
        ...command.options.local,
        ...command.options.inherited,
      ].flatMap((option) => option.flags);
      expect(new Set(optionFlags)).toHaveLength(optionFlags.length);
    }

    const byPath = new Map(
      envelope.data.commands.map((command) => [command.path, command]),
    );
    expect(byPath.get("asana-cli skill list")).toMatchObject({
      exit_codes: [0, 2, 6, 130],
      exit_categories: {
        0: "success",
        2: "usage_or_configuration",
        6: "internal_error",
      },
      error_codes: ["internal_error", "invalid_usage"],
      markers: {},
    });
    const agents = SKILL_AGENTS.map(({ name }) => name);
    for (const action of ["install", "update", "uninstall"]) {
      expect(byPath.get(`asana-cli skill ${action}`)).toMatchObject({
        operation: "local",
        requirements: { authentication: "never", configuration: "never" },
        arguments: [
          {
            name: "agent",
            allowed_values: action === "update" ? [...agents, "all"] : agents,
          },
        ],
      });
    }
    expect(byPath.get("asana-cli completion")?.arguments).toMatchObject([
      { name: "shell", allowed_values: ["bash", "zsh", "fish"] },
    ]);
    expect(
      envelope.data.commands
        .filter(({ markers }) => markers.paginated)
        .map(({ path }) => path),
    ).toEqual([
      "asana-cli projects custom-fields",
      "asana-cli projects list",
      "asana-cli projects sections",
      "asana-cli tasks attachments",
      "asana-cli tasks comments",
      "asana-cli tasks list",
    ]);
    expect(byPath.get("asana-cli tasks attach")).toMatchObject({
      exit_categories: { 1: "partial_result" },
      options: {
        local: expect.arrayContaining([
          expect.objectContaining({
            flags: ["--attachment-gid"],
            value: "required",
          }),
        ]),
      },
      markers: {
        transmits_local_files: { option: "--file", max_bytes: 100_000_000 },
      },
    });
    expect(byPath.get("asana-cli attachments download")?.markers).toEqual({
      overwrites_local_files: { option: "--force" },
    });
    expect(byPath.get("asana-cli tasks comments")?.error_codes).toContain(
      "scan_limit",
    );
    expect(byPath.get("asana-cli tasks list")?.error_codes).not.toContain(
      "scan_limit",
    );
    expect(byPath.get("asana-cli tasks comment")?.error_codes).toContain(
      "outcome_unknown",
    );
    expect(byPath.get("asana-cli tasks get")?.error_codes).not.toContain(
      "outcome_unknown",
    );
    expect(envelope.data.errors).toMatchObject({
      scan_limit: { exit_code: 5, retryable: false },
      rate_limit: { exit_code: 5, retryable: true },
      upstream_unavailable: { exit_code: 5, retryable: true },
      permission_denied: { exit_code: 3, retryable: false },
    });
    const invalidSkillList = await execute(
      ["skill", "list", "--bogus", "--json"],
      { environment: {}, identity },
    );
    expect(invalidSkillList).toMatchObject({ exitCode: 2, stdout: "" });
    expect(JSON.parse(invalidSkillList.stderr)).toEqual({
      error: {
        code: "invalid_usage",
        message: "unknown option '--bogus'",
        retryable: false,
        usage: "asana-cli skill list [options]",
      },
    });
    expect(byPath.get("asana-cli tasks get")?.options.inherited).toContainEqual(
      expect.objectContaining({
        flags: ["--fields"],
        source_path: "asana-cli",
      }),
    );
    for (const path of ["asana-cli capabilities", "asana-cli projects list"]) {
      expect(
        byPath
          .get(path)
          ?.options.inherited.some((option) =>
            option.flags.includes("--fields"),
          ),
      ).toBe(false);
    }
    expect(byPath.get("asana-cli capabilities")).toMatchObject({
      arguments: [{ name: "path", required: false, repeatable: true }],
      options: {
        local: expect.arrayContaining([
          {
            flags: ["--help", "-h"],
            description: "display help for command",
            required: false,
            repeatable: false,
            value: "none",
          },
        ]),
        inherited: expect.arrayContaining([
          {
            flags: ["--json"],
            description: "output JSON",
            required: true,
            repeatable: false,
            value: "none",
            source_path: "asana-cli",
          },
        ]),
      },
      operation: "local",
      requirements: { authentication: "never", configuration: "never" },
      exit_codes: [0, 2, 6, 130],
    });
    expect(byPath.get("asana-cli tasks get")).toMatchObject({
      arguments: [
        {
          name: "id",
          description: "task GID or Asana task URL",
          required: true,
          repeatable: false,
        },
      ],
      operation: "read",
      requirements: { authentication: "required", configuration: "never" },
    });
    expect(byPath.get("asana-cli config set")).toMatchObject({
      operation: "write",
      requirements: { authentication: "never", configuration: "required" },
    });
    expect(byPath.get("asana-cli config resolve my-tasks")).toMatchObject({
      operation: "write",
      requirements: {
        authentication: "required",
        configuration: "required",
      },
      exit_codes: [0, 1, 2, 3, 4, 5, 6, 130],
    });
    expect(byPath.get("asana-cli tasks create")).toMatchObject({
      operation: "write",
      requirements: {
        authentication: "required",
        configuration: "conditional",
      },
    });
    expect(byPath.get("asana-cli tasks update")).toMatchObject({
      operation: "write",
      requirements: {
        authentication: "required",
        configuration: "conditional",
      },
    });

    for (const path of ["asana-cli tasks create", "asana-cli tasks update"]) {
      expect(byPath.get(path)?.options.local).toContainEqual(
        expect.objectContaining({
          flags: ["--custom-field"],
          repeatable: true,
          value: "required",
        }),
      );
    }
  });

  test.each([
    [["capabilities", "tasks", "--json"], "asana-cli tasks"],
    [["--json", "capabilities", "tasks", "get"], "asana-cli tasks get"],
    [["capabilities", "config resolve", "--json"], "asana-cli config resolve"],
  ])("scopes capabilities for %j", async (argv, scope) => {
    const dependencies = { environment: {}, identity };
    const full = await execute(["capabilities", "--json"], dependencies);
    const result = await execute(argv, dependencies);
    const { data, meta } = JSON.parse(full.stdout) as {
      data: CapabilityDocument;
      meta: Record<string, never>;
    };
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({
      data: {
        ...data,
        commands: data.commands.filter(
          ({ path }) => path === scope || path.startsWith(`${scope} `),
        ),
      },
      meta,
    });
  });

  test.each(["task", "tasks unknown", "tasks get unexpected"])(
    "rejects unknown capability path %s",
    async (path) => {
      const result = await execute(["capabilities", path, "--json"], {
        environment: {},
        identity,
      });
      expect(result).toMatchObject({ stdout: "", exitCode: 2 });
      expect(JSON.parse(result.stderr)).toEqual({
        error: {
          code: "invalid_usage",
          message: `Unknown command path: "${path}"`,
          retryable: false,
          usage: "asana-cli capabilities [path...] --json",
        },
      });
    },
  );

  test("requires JSON when reporting capabilities", async () => {
    const dependencies = { environment: {}, identity };
    const help = await execute(["capabilities", "--help"], dependencies);
    expect(await execute(["capabilities"], dependencies)).toEqual({
      stdout: "",
      stderr: `error: capabilities requires --json\n\n${help.stdout}`,
      exitCode: 2,
    });
  });

  test.each([
    [
      ["completion"],
      ["tcsh"],
      "Unsupported shell: tcsh; expected bash, zsh, fish",
    ],
    [
      ["tasks", "get"],
      ["not-an-id"],
      'Invalid task identifier "not-an-id". Use a task GID or Asana task URL.',
    ],
    [["tasks", "create"], [], "--name is required"],
    [
      ["tasks", "list"],
      ["--section", "100", "--project", "200"],
      "Exactly one of --my-section, --section, --project, or --parent is required",
    ],
    [["config", "init"], [], "config init requires either --shared or --local"],
    [
      ["whoami"],
      ["--fields", "gid"],
      "Option --fields is not supported for this command",
    ],
  ])(
    "formats usage errors for %j in both modes",
    async (command, args, message) => {
      const dependencies = {
        environment: {},
        identity,
        configuration: { cwd: ".", home: ".", environment: {} },
      };
      const help = await execute([...command, "--help"], dependencies);
      expect(help.exitCode).toBe(0);
      expect(await execute([...command, ...args], dependencies)).toEqual({
        stdout: "",
        stderr: `error: ${message}\n\n${help.stdout}`,
        exitCode: 2,
      });

      for (const argv of [
        ["--json", ...command, ...args],
        [...command, ...args, "--json"],
      ]) {
        const result = await execute(argv, dependencies);
        expect(result).toMatchObject({ stdout: "", exitCode: 2 });
        expect(JSON.parse(result.stderr)).toMatchObject({
          error: {
            code: "invalid_usage",
            message,
            retryable: false,
            usage: expect.stringContaining(`asana-cli ${command.join(" ")} `),
          },
        });
      }
    },
  );

  test("normalizes unknown commands as JSON usage errors", async () => {
    expect(
      await execute(["unknown", "--json"], { environment: {}, identity }),
    ).toEqual({
      stdout: "",
      stderr:
        '{"error":{"code":"invalid_usage","message":"unknown command \'unknown\'","retryable":false,"usage":"asana-cli [options] [command]"}}\n',
      exitCode: 2,
    });
  });

  test("hides unexpected dependency errors", async () => {
    const result = await execute(["whoami", "--json"], {
      environment: { ASANA_CLI_TOKEN: "secret-value" },
      identity: new ThrowingIdentity(),
    });
    expect(result).toEqual({
      stdout: "",
      stderr:
        '{"error":{"code":"internal_error","message":"An unexpected internal error occurred","retryable":false}}\n',
      exitCode: 6,
    });
    expect(result.stderr).not.toContain("secret-value");
  });
});

describe("projects custom-fields command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "123", name: "Ada" }));
  const readerFor = (
    pages: readonly Result<
      Readonly<{
        settings: readonly Record<string, unknown>[];
        nextOffset?: string;
      }>,
      ProjectReadError
    >[],
  ) => {
    const calls: Parameters<
      ProjectCustomFieldSettingGateway["listProjectCustomFieldSettings"]
    >[0][] = [];
    return {
      calls,
      reader: {
        async listProjectCustomFieldSettings(request) {
          calls.push(request);
          const page = pages[calls.length - 1];
          if (page === undefined) throw new Error("no setting page queued");
          return page;
        },
      } satisfies ProjectCustomFieldSettingGateway,
    };
  };

  test("uses exact defaults and renders both setting and field GIDs", async () => {
    const { calls, reader } = readerFor([
      ok({
        settings: [
          {
            gid: "10",
            is_important: false,
            custom_field: {
              gid: "20",
              name: "Priority",
              resource_subtype: "enum",
            },
          },
        ],
      }),
    ]);
    const result = await execute(["projects", "custom-fields", "100"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity,
      projectCustomFieldSettingReader: reader,
    });
    expect(result).toEqual({
      stdout:
        "gid  is_important  custom_field.gid  custom_field.name  custom_field.resource_subtype\n10   false         20                Priority           enum\n",
      stderr: "",
      exitCode: 0,
    });
    expect(calls).toEqual([
      {
        token: "token",
        projectGid: "100",
        limit: 20,
        fields: [
          "gid",
          "is_important",
          "custom_field.gid",
          "custom_field.name",
          "custom_field.resource_subtype",
        ],
      },
    ]);
  });

  test("renders exact nested JSON and accepts fields on either side", async () => {
    const before = readerFor([
      ok({
        settings: [
          {
            gid: "10",
            custom_field: {
              enum_options: [{ gid: "30", name: "High", enabled: true }],
            },
          },
        ],
      }),
    ]);
    const after = readerFor([
      ok({
        settings: [
          {
            gid: "11",
            custom_field: {
              enum_options: [{ gid: "31", name: "Low", enabled: false }],
            },
          },
        ],
      }),
    ]);
    const fields =
      "gid,custom_field.enum_options.gid,custom_field.enum_options.name,custom_field.enum_options.enabled";
    await expect(
      execute(
        ["--json", "--fields", fields, "projects", "custom-fields", "100"],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity,
          projectCustomFieldSettingReader: before.reader,
        },
      ),
    ).resolves.toEqual({
      stdout:
        '{"data":[{"gid":"10","custom_field":{"enum_options":[{"gid":"30","name":"High","enabled":true}]}}],"meta":{"scanned":1,"returned":1,"scan_truncated":false,"has_more":false}}\n',
      stderr: "",
      exitCode: 0,
    });
    await expect(
      execute(
        ["projects", "custom-fields", "100", "--fields", fields, "--json"],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity,
          projectCustomFieldSettingReader: after.reader,
        },
      ),
    ).resolves.toEqual({
      stdout:
        '{"data":[{"gid":"11","custom_field":{"enum_options":[{"gid":"31","name":"Low","enabled":false}]}}],"meta":{"scanned":1,"returned":1,"scan_truncated":false,"has_more":false}}\n',
      stderr: "",
      exitCode: 0,
    });
    expect(before.calls[0]?.fields).toEqual(fields.split(","));
    expect(after.calls[0]?.fields).toEqual(fields.split(","));
  });

  test("rejects invalid input before token lookup or reader use", async () => {
    for (const argv of [
      ["projects", "custom-fields", "bad"],
      ["projects", "custom-fields", "100", "--max", "0"],
      ["projects", "custom-fields", "100", "--all"],
      ["projects", "custom-fields", "100", "--fields", "gid,,custom_field.gid"],
    ]) {
      const { calls, reader } = readerFor([]);
      const result = await execute(argv, {
        environment: {},
        identity,
        projectCustomFieldSettingReader: reader,
      });
      expect(result).toMatchObject({ exitCode: 2, stdout: "" });
      expect(calls).toEqual([]);
    }
  });

  test.each([
    ["authentication", 3],
    ["api", 4],
    ["not_found", 4],
    ["rate_limit", 5],
    ["network", 4],
    ["invalid_response", 4],
  ] as const)("maps %s failures safely", async (kind, exitCode) => {
    const { reader } = readerFor([err({ kind, message: "secret" })]);
    const result = await execute(["projects", "custom-fields", "100"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity,
      projectCustomFieldSettingReader: reader,
    });
    expect(result.exitCode).toBe(exitCode);
    expect(result.stderr).not.toContain("secret");
  });

  test("requires a reader, exposes help, and warns only human output", async () => {
    await expect(
      execute(["projects", "custom-fields", "100"], {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity,
      }),
    ).resolves.toMatchObject({ exitCode: 6 });
    const human = readerFor([
      ok({ settings: [{ gid: "1" }], nextOffset: "next" }),
    ]);
    const json = readerFor([
      ok({ settings: [{ gid: "1" }], nextOffset: "next" }),
    ]);
    await expect(
      execute(["projects", "custom-fields", "100", "--max", "1", "--all"], {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity,
        projectCustomFieldSettingReader: human.reader,
      }),
    ).resolves.toMatchObject({
      stderr:
        "Scan limit reached. Run the following command for the next page.\nasana-cli projects custom-fields 100 --max 1 --all --offset=next\n",
    });
    await expect(
      execute(
        ["--json", "projects", "custom-fields", "100", "--max", "1", "--all"],
        {
          environment: { ASANA_CLI_TOKEN: "token" },
          identity,
          projectCustomFieldSettingReader: json.reader,
        },
      ),
    ).resolves.toMatchObject({ stderr: "" });
    const help = await execute(["projects", "custom-fields", "--help"], {
      environment: {},
      identity,
    });
    const projectsHelp = await execute(["projects", "--help"], {
      environment: {},
      identity,
    });
    expect(help.stdout).toContain("project GID");
    expect(help.stdout).toContain("--max");
    expect(help.stdout).toContain("--all");
    expect(help.stdout).toContain("--json");
    expect(help.stdout).toContain("--fields <fields>");
    expect(projectsHelp.stdout).toContain("custom-fields");
  });
});

describe("config commands", () => {
  const identity = new InMemoryIdentity(
    ok({ gid: "123", name: "Ada Lovelace" }),
  );
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  const setup = async () => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-execute-"));
    temporaryDirectories.push(root);
    const home = join(root, "home");
    await mkdir(join(root, ".git"));
    return {
      root,
      home,
      dependencies: {
        environment: {},
        identity,
        discovery: new InMemoryDiscovery(
          ok({ userTaskListGid: "1", sections: [], customFields: [] }),
        ),
        configuration: { cwd: root, home, environment: {} },
      },
    };
  };

  test("initializes and reads shared configuration", async () => {
    const { root, dependencies } = await setup();

    const initialized = await execute(
      ["config", "init", "--shared", "--workspace=100"],
      dependencies,
    );
    expect(initialized).toEqual({
      stdout: `initialized ${join(root, ".asana-cli.json")}\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(
      JSON.parse(await readFile(join(root, ".asana-cli.json"), "utf8")),
    ).toEqual({ workspace: { gid: "100" } });

    expect(
      await execute(
        ["config", "get", "workspace.gid", "--source"],
        dependencies,
      ),
    ).toEqual({
      stdout:
        `100\nsource layer: shared\n` +
        `source path: ${join(root, ".asana-cli.json")}\n`,
      stderr: "",
      exitCode: 0,
    });
  });

  test("shows deterministic human and JSON configuration with sources", async () => {
    const { root, dependencies } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"100"},"team":{"gid":"200"}}\n',
    );

    const human = await execute(["config", "show", "--sources"], dependencies);
    expect(await execute(["config", "show", "--source"], dependencies)).toEqual(
      human,
    );
    expect(
      await execute(
        ["config", "get", "workspace.gid", "--sources"],
        dependencies,
      ),
    ).toEqual(
      await execute(
        ["config", "get", "workspace.gid", "--source"],
        dependencies,
      ),
    );
    expect(human).toEqual({
      stdout:
        "network.concurrency: 4 [built-in]\n" +
        "network.maxRetries: 3 [built-in]\n" +
        "network.requestTimeoutMs: 30000 [built-in]\n" +
        `team.gid: 200 [shared (${join(root, ".asana-cli.json")})]\n` +
        `workspace.gid: 100 [shared (${join(root, ".asana-cli.json")})]\n`,
      stderr: "",
      exitCode: 0,
    });

    const jsonAfter = await execute(
      ["config", "show", "--sources", "--json"],
      dependencies,
    );
    const jsonBefore = await execute(
      ["--json", "config", "show", "--sources"],
      dependencies,
    );
    expect(jsonAfter).toEqual(jsonBefore);
    expect(jsonAfter.exitCode).toBe(0);
    expect(JSON.parse(jsonAfter.stdout)).toEqual({
      data: {
        network: {
          concurrency: 4,
          maxRetries: 3,
          requestTimeoutMs: 30000,
        },
        workspace: { gid: "100" },
        team: { gid: "200" },
      },
      meta: {
        sources: {
          "network.concurrency": { layer: "built-in" },
          "network.maxRetries": { layer: "built-in" },
          "network.requestTimeoutMs": { layer: "built-in" },
          "workspace.gid": {
            layer: "shared",
            path: join(root, ".asana-cli.json"),
          },
          "team.gid": {
            layer: "shared",
            path: join(root, ".asana-cli.json"),
          },
        },
      },
    });
  });

  test("sets selected layers and enforces local ignore safety", async () => {
    const { root, home, dependencies } = await setup();

    const shared = await execute(
      ["config", "set", "workspace.gid", "100"],
      dependencies,
    );
    const global = await execute(
      ["config", "set", "team.gid", "200", "--global", "--json"],
      dependencies,
    );
    const unsafeLocal = await execute(
      ["config", "set", "myTasks.sections.review", "300"],
      dependencies,
    );

    expect(shared.exitCode).toBe(0);
    expect(global.exitCode).toBe(0);
    expect(JSON.parse(global.stdout).data.layer).toBe("global");
    expect(
      JSON.parse(
        await readFile(
          join(home, ".config", "asana-cli", "config.json"),
          "utf8",
        ),
      ),
    ).toEqual({ team: { gid: "200" } });
    expect(unsafeLocal.exitCode).toBe(2);
    expect(unsafeLocal.stderr).toContain("not ignored");

    await writeFile(join(root, ".gitignore"), "/.asana-cli.local.json\n");
    const safeLocal = await execute(
      ["config", "set", "myTasks.sections.review", "300"],
      dependencies,
    );
    expect(safeLocal.exitCode).toBe(0);
  });

  test("routes an unflagged defaultAssignee to local and rejects it for shared/global", async () => {
    const { root, home, dependencies } = await setup();
    await writeFile(join(root, ".gitignore"), "/.asana-cli.local.json\n");

    const unflagged = await execute(
      ["--json", "config", "set", "defaultAssignee", "me"],
      dependencies,
    );
    expect(unflagged.exitCode).toBe(0);
    expect(JSON.parse(unflagged.stdout).data.layer).toBe("local");
    expect(
      JSON.parse(await readFile(join(root, ".asana-cli.local.json"), "utf8")),
    ).toEqual({ defaultAssignee: "me" });

    const shared = await execute(
      ["config", "set", "defaultAssignee", "me", "--shared"],
      dependencies,
    );
    expect(shared.exitCode).toBe(2);
    expect(await Bun.file(join(root, ".asana-cli.json")).exists()).toBe(false);

    const global = await execute(
      ["config", "set", "defaultAssignee", "me", "--global"],
      dependencies,
    );
    expect(global.exitCode).toBe(2);
    expect(
      await Bun.file(
        join(home, ".config", "asana-cli", "config.json"),
      ).exists(),
    ).toBe(false);
  });

  test("sets schema-typed network values and rejects malformed values", async () => {
    const { root, dependencies } = await setup();

    const valid = await execute(
      ["config", "set", "network.concurrency", "8"],
      dependencies,
    );
    expect(valid.exitCode).toBe(0);
    expect(
      JSON.parse(await readFile(join(root, ".asana-cli.json"), "utf8")),
    ).toEqual({ network: { concurrency: 8 } });

    const invalid = await execute(
      ["config", "set", "network.maxRetries", "NaN"],
      dependencies,
    );
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).toContain("network.maxRetries");
  });

  test("returns configuration and usage errors with exit code two", async () => {
    const { root, dependencies } = await setup();
    await writeFile(join(root, ".asana-cli.json"), '{"unknown":true}\n');

    const invalidConfig = await execute(["config", "show"], dependencies);
    expect(invalidConfig.exitCode).toBe(2);
    expect(invalidConfig.stdout).toBe("");
    expect(invalidConfig.stderr).toContain(".asana-cli.json");
    expect(invalidConfig.stderr).toContain("unknown");

    const conflicting = await execute(
      ["config", "set", "workspace.gid", "100", "--shared", "--global"],
      dependencies,
    );
    expect(conflicting.exitCode).toBe(2);
    expect(conflicting.stderr).toContain("mutually exclusive");
  });

  test("init --local works with write-gitignore and token", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );

    const discoveryResponse: DiscoveredMyTasks = {
      userTaskListGid: "1213894072990299",
      sections: [{ gid: "1213894072991394", name: "In Progress" }],
      customFields: [],
    };

    const result = await execute(
      ["config", "init", "--local", "--write-gitignore"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(
          ok({ gid: "123", name: "Ada Lovelace" }),
        ),
        discovery: new InMemoryDiscovery(ok(discoveryResponse)),
        configuration: { cwd: root, home, environment: {} },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      `initialized ${join(root, ".asana-cli.local.json")}\n`,
    );

    const gitignore = await readFile(join(root, ".gitignore"), "utf8");
    expect(gitignore).toBe("/.asana-cli.local.json\n");

    const localConfig = JSON.parse(
      await readFile(join(root, ".asana-cli.local.json"), "utf8"),
    );
    expect(localConfig.myTasks.userTaskListGid).toBe("1213894072990299");
  });

  test("init --local handles partial write where gitignore rename succeeds and local-config rename fails (human mode)", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );

    const discoveryResponse: DiscoveredMyTasks = {
      userTaskListGid: "1213894072990299",
      sections: [{ gid: "1213894072991394", name: "In Progress" }],
      customFields: [],
    };

    const result = await execute(
      ["config", "init", "--local", "--write-gitignore"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(
          ok({ gid: "123", name: "Ada Lovelace" }),
        ),
        discovery: new InMemoryDiscovery(ok(discoveryResponse)),
        configuration: {
          cwd: root,
          home,
          environment: {},
          fileOperations: {
            rename: async (oldPath: string, newPath: string) => {
              if (newPath.endsWith(".asana-cli.local.json")) {
                throw new Error("mock rename failure for local config");
              }
              const { rename } = await import("node:fs/promises");
              return rename(oldPath, newPath);
            },
          },
        },
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("partial write: local_config:");
    expect(result.stdout).toContain(
      `completed gitignore: ${JSON.stringify(join(root, ".gitignore"))}`,
    );
    expect(result.stdout).toContain("failed: local_config");

    const gitignoreContent = await readFile(join(root, ".gitignore"), "utf8");
    expect(gitignoreContent).toBe("/.asana-cli.local.json\n");

    const localConfigFileExists = await Bun.file(
      join(root, ".asana-cli.local.json"),
    ).exists();
    expect(localConfigFileExists).toBe(false);
  });

  test("init --local handles partial write where gitignore rename succeeds and local-config rename fails (json mode)", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );

    const discoveryResponse: DiscoveredMyTasks = {
      userTaskListGid: "1213894072990299",
      sections: [{ gid: "1213894072991394", name: "In Progress" }],
      customFields: [],
    };

    const checkpoints: unknown[] = [];
    const result = await execute(
      ["config", "init", "--local", "--write-gitignore", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        onWriteProgress: (...checkpoint) => checkpoints.push(checkpoint),
        identity: new InMemoryIdentity(
          ok({ gid: "123", name: "Ada Lovelace" }),
        ),
        discovery: new InMemoryDiscovery(ok(discoveryResponse)),
        configuration: {
          cwd: root,
          home,
          environment: {},
          fileOperations: {
            rename: async (oldPath: string, newPath: string) => {
              if (newPath.endsWith(".asana-cli.local.json")) {
                throw Object.assign(new Error("private filesystem detail"), {
                  code: "EACCES",
                });
              }
              const { rename } = await import("node:fs/promises");
              return rename(oldPath, newPath);
            },
          },
        },
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("partial write: local_config:");
    const completed = { gitignore: join(root, ".gitignore") };
    expect(checkpoints).toEqual([
      [
        completed,
        "local_config",
        true,
        expect.objectContaining({
          target: { path: join(root, ".asana-cli.local.json") },
        }),
      ],
    ]);

    const parsedOutput = JSON.parse(result.stdout);
    expect(result.stdout).toBe(JSON.stringify(parsedOutput) + "\n");
    expect(parsedOutput.data.completed).toEqual(completed);
    expect(parsedOutput.data.failed).toBe("local_config");
    expect(parsedOutput.data.message).toContain(
      "could not be renamed after writing",
    );
    expect(parsedOutput.meta).toMatchObject({
      partial: true,
      error: { code: "permission_denied", outcome: "failed", retryable: false },
      target: { path: join(root, ".asana-cli.local.json") },
    });
    expect(result.stdout + result.stderr).not.toContain(
      "private filesystem detail",
    );

    const gitignoreContent = await readFile(join(root, ".gitignore"), "utf8");
    expect(gitignoreContent).toBe("/.asana-cli.local.json\n");

    const localConfigFileExists = await Bun.file(
      join(root, ".asana-cli.local.json"),
    ).exists();
    expect(localConfigFileExists).toBe(false);
  });

  test("init --local fails if missing workspace GID", async () => {
    const { root, home } = await setup();

    const result = await execute(
      ["config", "init", "--local", "--write-gitignore"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(
          ok({ gid: "123", name: "Ada Lovelace" }),
        ),
        discovery: new InMemoryDiscovery(
          ok({ userTaskListGid: "1", sections: [], customFields: [] }),
        ),
        configuration: { cwd: root, home, environment: {} },
      },
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("workspace.gid is required");
  });

  test("resolve my-tasks fails if not ignored", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );

    const result = await execute(["config", "resolve", "my-tasks"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada Lovelace" })),
      discovery: new InMemoryDiscovery(
        ok({ userTaskListGid: "1", sections: [], customFields: [] }),
      ),
      configuration: { cwd: root, home, environment: {} },
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("not ignored by the repository .gitignore");
  });

  test("resolve my-tasks succeeds if already ignored", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );
    await writeFile(join(root, ".gitignore"), "/.asana-cli.local.json\n");

    const discoveryResponse: DiscoveredMyTasks = {
      userTaskListGid: "1213894072990299",
      sections: [{ gid: "1213894072991394", name: "In Progress" }],
      customFields: [],
    };

    const result = await execute(["config", "resolve", "my-tasks"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada Lovelace" })),
      discovery: new InMemoryDiscovery(ok(discoveryResponse)),
      configuration: { cwd: root, home, environment: {} },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "userTaskListGid: 1213894072990299\n" +
        "sections:\n" +
        "  in_progress: 1213894072991394\n" +
        "customFields:\n",
    );
  });

  test("config init rejects invalid flag combinations", async () => {
    const { dependencies } = await setup();

    const noFlags = await execute(["config", "init"], dependencies);
    expect(noFlags.exitCode).toBe(2);
    expect(noFlags.stderr).toContain("requires either --shared or --local");

    const writeGitignoreWithoutLocal = await execute(
      ["config", "init", "--shared", "--write-gitignore"],
      dependencies,
    );
    expect(writeGitignoreWithoutLocal.exitCode).toBe(2);
    expect(writeGitignoreWithoutLocal.stderr).toContain(
      "--write-gitignore requires --local",
    );

    const localWithWorkspace = await execute(
      ["config", "init", "--local", "--workspace=100"],
      dependencies,
    );
    expect(localWithWorkspace.exitCode).toBe(2);
    expect(localWithWorkspace.stderr).toContain(
      "--workspace is not supported with --local",
    );
  });

  test("config commands fail if discovery dependency is missing", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );
    await writeFile(join(root, ".gitignore"), "/.asana-cli.local.json\n");

    const initResult = await execute(
      ["config", "init", "--local", "--write-gitignore"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        configuration: { cwd: root, home, environment: {} },
      },
    );
    expect(initResult.exitCode).toBe(6);
    expect(initResult.stderr).toContain("Discovery gateway is required");

    const resolveResult = await execute(["config", "resolve", "my-tasks"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
      configuration: { cwd: root, home, environment: {} },
    });
    expect(resolveResult.exitCode).toBe(6);
    expect(resolveResult.stderr).toContain("Discovery gateway is required");
  });

  test("resolve my-tasks outputs stable JSON", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );
    await writeFile(join(root, ".gitignore"), "/.asana-cli.local.json\n");

    const discoveryResponse: DiscoveredMyTasks = {
      userTaskListGid: "1213894072990299",
      sections: [{ gid: "1213894072991394", name: "In Progress" }],
      customFields: [],
    };

    const result = await execute(["config", "resolve", "my-tasks", "--json"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada Lovelace" })),
      discovery: new InMemoryDiscovery(ok(discoveryResponse)),
      configuration: { cwd: root, home, environment: {} },
    });

    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.data).toEqual({
      userTaskListGid: "1213894072990299",
      sections: {
        in_progress: "1213894072991394",
      },
      customFields: {},
    });
  });

  test("init --local maps identity errors on failure", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );

    const result = await execute(
      ["config", "init", "--local", "--write-gitignore", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(
          ok({ gid: "123", name: "Ada Lovelace" }),
        ),
        discovery: new InMemoryDiscovery(
          err({ kind: "rate_limit", message: "retries exhausted" }),
        ),
        configuration: { cwd: root, home, environment: {} },
      },
    );

    expect(result.exitCode).toBe(5);
    expect(result.stderr).toContain("rate_limit");
  });

  test("config init rejects mutually exclusive flags --shared and --local", async () => {
    const { dependencies } = await setup();
    const result = await execute(
      ["config", "init", "--shared", "--local"],
      dependencies,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "--shared and --local are mutually exclusive",
    );
  });

  test("config init --shared fails when workspace GID is missing", async () => {
    const { dependencies } = await setup();
    const result = await execute(["config", "init", "--shared"], dependencies);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("requires --workspace or a workspace.gid");
  });

  test("config init --local fails if token is missing", async () => {
    const { dependencies } = await setup();
    dependencies.environment = {};
    const result = await execute(["config", "init", "--local"], dependencies);
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain("ASANA_CLI_TOKEN is required");
  });

  test("config resolve my-tasks fails if token is missing", async () => {
    const { dependencies } = await setup();
    dependencies.environment = {};
    const result = await execute(
      ["config", "resolve", "my-tasks"],
      dependencies,
    );
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain("ASANA_CLI_TOKEN is required");
  });

  test("config resolve my-tasks maps identity errors on failure", async () => {
    const { root, home } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"1201947864389005"}}\n',
    );
    await writeFile(join(root, ".gitignore"), "/.asana-cli.local.json\n");

    const result = await execute(["config", "resolve", "my-tasks", "--json"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada Lovelace" })),
      discovery: new InMemoryDiscovery(
        err({ kind: "rate_limit", message: "retries exhausted" }),
      ),
      configuration: { cwd: root, home, environment: {} },
    });

    expect(result.exitCode).toBe(5);
    expect(result.stderr).toContain("rate_limit");
  });

  test("config get fails when configuration is invalid", async () => {
    const { root, dependencies } = await setup();
    await writeFile(join(root, ".asana-cli.json"), "malformed-json");
    const result = await execute(
      ["config", "get", "workspace.gid"],
      dependencies,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("invalid JSON");
  });

  test("config get fails for non-existent key", async () => {
    const { root, dependencies } = await setup();
    await writeFile(
      join(root, ".asana-cli.json"),
      '{"workspace":{"gid":"100"}}\n',
    );
    const result = await execute(
      ["config", "get", "non.existent.key"],
      dependencies,
    );
    const message = "non.existent.key: configuration key is not set";
    expect(result).toEqual({
      stdout: "",
      stderr: `error: ${message}\n`,
      exitCode: 2,
    });
    expect(
      await execute(
        ["config", "get", "non.existent.key", "--json"],
        dependencies,
      ),
    ).toEqual({
      stdout: "",
      stderr: `${JSON.stringify({ error: { code: "configuration", message, retryable: false } })}\n`,
      exitCode: 2,
    });
  });
});

describe("tasks get command", () => {
  const dummyTask: Task = {
    gid: "1215978111726134",
    name: "Implement task reading",
    notes: "This is a notes section\nwith multiple lines",
    completed: false,
    due_on: "2026-12-31",
    assignee: {
      gid: "9876",
      name: "Ada Lovelace",
    },
  };

  test("reads task and outputs human-readable deterministic details", async () => {
    const result = await execute(["tasks", "get", "1215978111726134"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
      taskReader: new InMemoryTaskReader(ok(dummyTask)),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      [
        "gid: 1215978111726134",
        "name: Implement task reading",
        "notes:",
        "  This is a notes section",
        "  with multiple lines",
        "completed: false",
        "due_on: 2026-12-31",
        "assignee.gid: 9876",
        "assignee.name: Ada Lovelace",
      ].join("\n") + "\n",
    );
    expect(result.stderr).toBe("");
  });

  test("reads task and outputs JSON", async () => {
    const result = await execute(
      ["tasks", "get", "1215978111726134", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        taskReader: new InMemoryTaskReader(ok(dummyTask)),
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      JSON.stringify({ data: dummyTask, meta: {} }) + "\n",
    );
    expect(result.stderr).toBe("");
  });

  test("fails fast on invalid ID before checking authentication or making calls", async () => {
    const result = await execute(["tasks", "get", "invalid-id"], {
      environment: {},
      identity: new InMemoryIdentity(
        err({ kind: "authentication", message: "fail" }),
      ),
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Invalid task identifier");
    expect(result.stdout).toBe("");
  });

  test("rejects fields option on non-supporting commands", async () => {
    const result = await execute(["whoami", "--fields", "notes"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Option --fields is not supported");
    expect(result.stdout).toBe("");
  });

  test("maps task reader errors correctly to stderr and exit codes without token leak", async () => {
    const failingReader = new InMemoryTaskReader(
      err({ kind: "not_found", message: "Task not found", status: 404 }),
    );

    const result = await execute(["tasks", "get", "1215978111726134"], {
      environment: { ASANA_CLI_TOKEN: "top-secret-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
      taskReader: failingReader,
    });

    expect(result.exitCode).toBe(4);
    expect(result.stderr).toBe("error: Task not found\n");
    expect(result.stderr).not.toContain("top-secret-token");
  });

  test.each([
    "https://app.asana.com/0/1201947864389005/1215978111726134",
    "https://app.asana.com/1/111/project/1201947864389005/task/1215978111726134",
  ])("extracts task GID and retains defaults for URL %s", async (url) => {
    const reader = new InMemoryTaskReader(ok(dummyTask));
    const result = await execute(["tasks", "get", url], {
      environment: { ASANA_CLI_TOKEN: "custom-token-123" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
      taskReader: reader,
    });

    expect(result.exitCode).toBe(0);
    expect(reader.lastToken).toBe("custom-token-123");
    expect(reader.lastTaskId).toBe("1215978111726134");
    expect(reader.lastFields).toEqual([
      "gid",
      "name",
      "notes",
      "completed",
      "due_on",
      "assignee.gid",
      "assignee.name",
    ]);
  });

  test("allows fields flag before subcommand", async () => {
    const reader = new InMemoryTaskReader(ok(dummyTask));
    const result = await execute(
      ["--fields", "name,notes", "tasks", "get", "1215978111726134"],
      {
        environment: { ASANA_CLI_TOKEN: "token-abc" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        taskReader: reader,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(reader.lastFields).toEqual(["name", "notes"]);
  });

  test("allows fields flag after subcommand", async () => {
    const reader = new InMemoryTaskReader(ok(dummyTask));
    const result = await execute(
      ["tasks", "get", "1215978111726134", "--fields", "name,notes"],
      {
        environment: { ASANA_CLI_TOKEN: "token-abc" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        taskReader: reader,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(reader.lastFields).toEqual(["name", "notes"]);
  });

  test("invalid fields list fails before reader or auth calls", async () => {
    const reader = new InMemoryTaskReader(ok(dummyTask));
    const result = await execute(
      ["tasks", "get", "1215978111726134", "--fields", "name,,notes"],
      {
        environment: {},
        identity: new InMemoryIdentity(
          err({ kind: "authentication", message: "fail" }),
        ),
        taskReader: reader,
      },
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      "Fields list cannot contain empty segments",
    );
    expect(reader.callCount).toBe(0);
  });

  test("maps task reader errors correctly for other kinds", async () => {
    const errors = taskReadErrorCases([
      ["authentication", 3],
      ["permission_denied", 3],
      ["upstream_unavailable", 5],
      ["api", 4],
      ["not_found", 4],
      ["rate_limit", 5],
      ["network", 4],
      ["timeout", 4],
      ["invalid_response", 4],
    ]);

    for (const [kind, exitCode] of errors) {
      const failingReader = new InMemoryTaskReader(
        err({
          kind,
          message: `error for ${kind}`,
        }),
      );
      const result = await execute(
        ["tasks", "get", "1215978111726134", "--json"],
        {
          environment: { ASANA_CLI_TOKEN: "valid-token" },
          identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
          taskReader: failingReader,
        },
      );
      expect(result.exitCode).toBe(exitCode);
      expect(result.stderr).toContain(kind);
    }
  });

  test("handles thrown internal dependency error in task reader cleanly", async () => {
    const throwingReader = {
      getTask: async () => {
        throw new Error("unexpected db/connection crash!");
      },
    };

    const result = await execute(["tasks", "get", "1215978111726134"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
      taskReader: throwingReader,
    });

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("unexpected internal error");
    expect(result.stderr).not.toContain("unexpected db/connection crash!");
  });
});

describe("tasks update --parent", () => {
  const identity = new InMemoryIdentity(ok({ gid: "9001", name: "Ada" }));
  const movedTask: Task = { gid: "222", name: "Moved" };

  const isolatedDependencies = (): ExecuteDependencies => ({
    environment: new Proxy<Record<string, string | undefined>>(
      {},
      {
        get: () => {
          throw new Error("environment accessed");
        },
      },
    ),
    identity,
    get taskParentWriter(): never {
      throw new Error("task parent writer accessed");
    },
    get taskWriter(): never {
      throw new Error("task writer accessed");
    },
    get taskReader(): never {
      throw new Error("task reader accessed");
    },
    get discovery(): never {
      throw new Error("discovery accessed");
    },
    get configuration(): never {
      throw new Error("configuration accessed");
    },
    get readFile(): never {
      throw new Error("file reader accessed");
    },
    get readStdin(): never {
      throw new Error("stdin reader accessed");
    },
  });

  test.each([
    ["invalid task id", ["tasks", "update", "invalid", "--parent", "456"]],
    ["malformed parent", ["tasks", "update", "222", "--parent", "not-a-gid"]],
    ["self parent by GID", ["tasks", "update", "222", "--parent", "222"]],
    [
      "self parent by URL",
      ["tasks", "update", "222", "--parent", "https://app.asana.com/0/111/222"],
    ],
    [
      "combined name",
      ["tasks", "update", "222", "--parent", "456", "--name", "Updated"],
    ],
    [
      "combined notes",
      ["tasks", "update", "222", "--parent", "456", "--notes", "text"],
    ],
    [
      "combined notes file",
      ["tasks", "update", "222", "--parent", "456", "--notes-file", "n.md"],
    ],
    [
      "combined assignee",
      ["tasks", "update", "222", "--parent", "456", "--assignee", "me"],
    ],
    [
      "combined due date",
      ["tasks", "update", "222", "--parent", "456", "--due-on", "2028-02-29"],
    ],
    [
      "combined completed",
      ["tasks", "update", "222", "--parent", "456", "--completed", "true"],
    ],
    [
      "combined My Tasks section",
      ["tasks", "update", "222", "--parent", "456", "--my-section", "300"],
    ],
    [
      "combined project section",
      ["tasks", "update", "222", "--parent", "456", "--section", "300"],
    ],
    [
      "combined project",
      ["tasks", "update", "222", "--parent", "456", "--project", "300"],
    ],
    [
      "combined custom field",
      ["tasks", "update", "222", "--parent", "456", "--custom-field", "400:1"],
    ],
  ])("rejects %s before any dependency access", async (_, argv) => {
    const result = await execute(argv, isolatedDependencies());

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
  });

  test("reports a missing token before accessing the parent writer", async () => {
    const result = await execute(
      ["tasks", "update", "222", "--parent", "456"],
      {
        environment: {},
        identity,
        get taskParentWriter(): never {
          throw new Error("task parent writer accessed");
        },
      },
    );

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain("ASANA_CLI_TOKEN is required");
  });

  test("requires an injected parent writer", async () => {
    const result = await execute(
      ["tasks", "update", "222", "--parent", "456"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
      },
    );

    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain("Task parent writer is required");
  });

  test.each([
    ["a GID", "456", "456"],
    ["a task URL", "https://app.asana.com/0/111/456", "456"],
  ])(
    "reparents through %s with exactly one write",
    async (_, parent, expected) => {
      const writer = new InMemoryTaskParentWriter(ok(movedTask));
      const result = await execute(
        ["tasks", "update", "222", "--parent", parent],
        {
          environment: { ASANA_CLI_TOKEN: "secret" },
          identity,
          taskParentWriter: writer,
          get taskWriter(): never {
            throw new Error("task writer accessed");
          },
          get taskReader(): never {
            throw new Error("task reader accessed");
          },
          get configuration(): never {
            throw new Error("configuration accessed");
          },
        },
      );

      expect(result).toEqual({
        stdout: "gid: 222\nname: Moved\napplied:\n  parent: 456\n",
        stderr: "",
        exitCode: 0,
      });
      expect(writer.calls).toEqual([
        { token: "secret", taskId: "222", parentId: expected },
      ]);
    },
  );

  test("promotes a subtask with --parent=null", async () => {
    const writer = new InMemoryTaskParentWriter(ok(movedTask));
    const result = await execute(
      ["tasks", "update", "222", "--parent", "null"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskParentWriter: writer,
      },
    );

    expect(result).toEqual({
      stdout: "gid: 222\nname: Moved\napplied:\n  parent: —\n",
      stderr: "",
      exitCode: 0,
    });
    expect(writer.calls).toEqual([
      { token: "secret", taskId: "222", parentId: null },
    ]);
  });

  test("renders the reparented task as JSON", async () => {
    const writer = new InMemoryTaskParentWriter(ok(movedTask));
    const result = await execute(
      ["--json", "tasks", "update", "222", "--parent", "456"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskParentWriter: writer,
      },
    );

    expect(JSON.parse(result.stdout)).toEqual({
      data: movedTask,
      meta: { applied: { parent: "456" } },
    });
    expect(result.exitCode).toBe(0);
  });

  test.each(
    taskReadErrorCases([
      ["authentication", 3],
      ["permission_denied", 3],
      ["upstream_unavailable", 5],
      ["api", 4],
      ["not_found", 4],
      ["rate_limit", 5],
      ["network", 4],
      ["timeout", 4],
      ["invalid_response", 4],
    ]),
  )("maps %s parent failures to exit code %i", async (kind, exitCode) => {
    const writer = new InMemoryTaskParentWriter(
      err({ kind, message: "unsafe secret response" }),
    );
    const result = await execute(
      ["tasks", "update", "222", "--parent", "456"],
      {
        environment: { ASANA_CLI_TOKEN: "top-secret" },
        identity,
        taskParentWriter: writer,
      },
    );

    expect(result.exitCode).toBe(exitCode);
    expect(result.stderr).not.toContain("unsafe secret response");
    expect(result.stderr).not.toContain("top-secret");
    expect(writer.calls).toHaveLength(1);
  });
});

describe("tasks update command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "9001", name: "Ada" }));
  const updatedTask: Task = { gid: "123", name: "Updated" };

  test("validates invalid updates before accessing any dependency", async () => {
    const environment = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get: () => {
          throw new Error("environment accessed");
        },
      },
    );
    const dependencies: ExecuteDependencies = {
      environment,
      identity,
      get taskWriter(): never {
        throw new Error("task writer accessed");
      },
      get taskReader(): never {
        throw new Error("task reader accessed");
      },
      get discovery(): never {
        throw new Error("discovery accessed");
      },
      get configuration(): never {
        throw new Error("configuration accessed");
      },
      get readFile(): never {
        throw new Error("file reader accessed");
      },
      get readStdin(): never {
        throw new Error("stdin reader accessed");
      },
    };

    for (const argv of [
      ["tasks", "update", "invalid", "--name", "x"],
      ["tasks", "update", "123"],
      ["tasks", "update", "123", "--notes", "x", "--notes-file", "notes.md"],
      ["tasks", "update", "123", "--assignee", "email@example.com"],
      ["tasks", "update", "123", "--due-on", "2026-02-29"],
      ["tasks", "update", "123", "--completed", "yes"],
      ["tasks", "update", "123", "--my-section", "section"],
      ["tasks", "update", "123", "--section", "section"],
      ["tasks", "update", "123", "--section", "456", "--name", "Updated"],
      ["tasks", "update", "123", "--project", "project"],
      ["tasks", "update", "123", "--project", "456", "--name", "Updated"],
      [
        "tasks",
        "update",
        "123",
        "--custom-field",
        "400:1",
        "--custom-field",
        "400:2",
      ],
    ]) {
      const result = await execute(argv, dependencies);
      expect(result.exitCode).toBe(2);
    }
  });

  test("reports a missing token before accessing the task writer", async () => {
    const dependencies: ExecuteDependencies = {
      environment: {},
      identity,
      get taskWriter(): never {
        throw new Error("task writer accessed");
      },
    };

    const result = await execute(
      ["tasks", "update", "123", "--name", "Updated"],
      dependencies,
    );
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain("ASANA_CLI_TOKEN is required");
  });

  test("writes all task fields and renders the returned task", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const result = await execute(
      [
        "tasks",
        "update",
        "123",
        "--name",
        "Updated",
        "--notes",
        "Replacement",
        "--assignee",
        "me",
        "--due-on",
        "2028-02-29",
        "--completed",
        "false",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
      },
    );

    expect(result).toEqual({
      stdout:
        "gid: 123\n" +
        "name: Updated\n" +
        "applied:\n" +
        "  name: Updated\n" +
        "  notes: Replacement\n" +
        "  assignee: 9001\n" +
        "  due_on: 2028-02-29\n" +
        "  completed: false\n",
      stderr: "",
      exitCode: 0,
    });
    expect(writer.calls).toEqual([
      {
        token: "secret",
        taskId: "123",
        mutation: {
          name: "Updated",
          notes: "Replacement",
          assignee: "9001",
          due_on: "2028-02-29",
          completed: false,
        },
      },
    ]);
  });

  test("moves a task into an arbitrary section without My Tasks dependencies", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const sectionWriter = new InMemoryTaskSectionWriter(
      ok({ gid: "123", name: "Moved" }),
    );
    const result = await execute(
      ["--json", "tasks", "update", "123", "--section", "456"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
        taskSectionWriter: sectionWriter,
        get taskReader(): never {
          throw new Error("task reader accessed");
        },
        get discovery(): never {
          throw new Error("discovery accessed");
        },
        get configuration(): never {
          throw new Error("configuration accessed");
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(writer.calls).toHaveLength(0);
    expect(sectionWriter.calls).toEqual([
      { token: "secret", taskId: "123", sectionGid: "456" },
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      data: { gid: "123", name: "Moved" },
      meta: { applied: { section: "456" } },
    });
  });

  test("adds a task to a project without changing its parent", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const projectWriter = new InMemoryTaskProjectWriter(
      ok({ gid: "123", name: "Added" }),
    );
    const result = await execute(
      ["--json", "tasks", "update", "123", "--project", "456"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
        taskProjectWriter: projectWriter,
        get taskReader(): never {
          throw new Error("task reader accessed");
        },
        get discovery(): never {
          throw new Error("discovery accessed");
        },
        get configuration(): never {
          throw new Error("configuration accessed");
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(writer.calls).toHaveLength(0);
    expect(projectWriter.calls).toEqual([
      { token: "secret", taskId: "123", projectGid: "456" },
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      data: { gid: "123", name: "Added" },
      meta: { applied: { project: "456" } },
    });
  });

  test("reads file and stdin notes unchanged through injected seams", async () => {
    for (const [flagValue, expected] of [
      ["notes.md", "file contents\n\n"],
      ["-", "stdin contents\n"],
    ] as const) {
      const writer = new InMemoryTaskWriter(ok(updatedTask));
      let fileReads = 0;
      let stdinReads = 0;
      const result = await execute(
        ["tasks", "update", "123", "--notes-file", flagValue],
        {
          environment: { ASANA_CLI_TOKEN: "secret" },
          identity,
          taskWriter: writer,
          readFile: async (path) => {
            fileReads += 1;
            expect(path).toBe("notes.md");
            return "file contents\n\n";
          },
          readStdin: async () => {
            stdinReads += 1;
            return "stdin contents\n";
          },
        },
      );

      expect(result.exitCode).toBe(0);
      expect(writer.calls[0]?.mutation.notes).toBe(expected);
      expect(fileReads).toBe(flagValue === "-" ? 0 : 1);
      expect(stdinReads).toBe(flagValue === "-" ? 1 : 0);
    }
  });

  test("passes assignee and due date nulls to the writer", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const result = await execute(
      ["tasks", "update", "123", "--assignee", "null", "--due-on", "null"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(writer.calls[0]?.mutation).toEqual({
      assignee: null,
      due_on: null,
    });
  });

  test.each([
    ["authentication", 3],
    ["api", 4],
    ["not_found", 4],
    ["rate_limit", 5],
    ["network", 4],
    ["invalid_response", 4],
  ] as const)(
    "maps %s update errors to exit code %i",
    async (kind, exitCode) => {
      const writer = new InMemoryTaskWriter(
        err({ kind, message: "unsafe secret response" }),
      );
      const result = await execute(
        ["tasks", "update", "123", "--name", "Updated"],
        {
          environment: { ASANA_CLI_TOKEN: "top-secret" },
          identity,
          taskWriter: writer,
        },
      );

      expect(result.exitCode).toBe(exitCode);
      expect(result.stderr).not.toContain("unsafe secret response");
      expect(result.stderr).not.toContain("top-secret");
    },
  );

  test("returns JSON output and sends no fields by default", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const json = await execute(
      ["--json", "tasks", "update", "123", "--name", "Updated"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
      },
    );
    expect(JSON.parse(json.stdout)).toEqual({
      data: updatedTask,
      meta: { applied: { name: "Updated" } },
    });
    expect(writer.calls[0]?.fields).toBeUndefined();
  });

  test.each([
    [
      [
        "--fields",
        "due_on",
        "tasks",
        "update",
        "123",
        "--due-on",
        "2026-08-15",
      ],
    ],
    [
      [
        "tasks",
        "update",
        "123",
        "--due-on",
        "2026-08-15",
        "--fields",
        "due_on",
      ],
    ],
  ])("passes --fields to the writer for %o", async (argv) => {
    const narrowed = { gid: "123", due_on: "2026-08-15" };
    const writer = new InMemoryTaskWriter(ok(narrowed));
    const result = await execute(["--json", ...argv], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      taskWriter: writer,
    });

    expect(result.exitCode).toBe(0);
    expect(writer.calls[0]?.fields).toEqual(["due_on"]);
    expect(JSON.parse(result.stdout)).toEqual({
      data: narrowed,
      meta: { applied: { due_on: "2026-08-15" } },
    });
  });

  test("passes --fields to the parent writer", async () => {
    const narrowed = { gid: "123", name: "Child" };
    const writer = new InMemoryTaskParentWriter(ok(narrowed));
    const result = await execute(
      ["--json", "--fields", "name", "tasks", "update", "123", "--parent", "9"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskParentWriter: writer,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(writer.calls[0]?.fields).toEqual(["name"]);
    expect(JSON.parse(result.stdout)).toEqual({
      data: narrowed,
      meta: { applied: { parent: "9" } },
    });
  });

  test.each([",", " ", "name,,notes"])(
    "rejects malformed --fields %p before any write or token access",
    async (fields) => {
      const writer = new InMemoryTaskWriter(ok(updatedTask));
      const result = await execute(
        [
          "--fields",
          fields,
          "tasks",
          "update",
          "123",
          "--name",
          "Updated",
          "--json",
        ],
        { environment: {}, identity, taskWriter: writer },
      );

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("invalid_usage");
      expect(writer.calls).toHaveLength(0);
    },
  );

  test("renders human output for a narrowed update response", async () => {
    const writer = new InMemoryTaskWriter(
      ok({ gid: "123", due_on: "2026-08-15" }),
    );
    const result = await execute(
      [
        "--fields",
        "due_on",
        "tasks",
        "update",
        "123",
        "--due-on",
        "2026-08-15",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("due_on");
    expect(result.stdout).toContain("applied:");
    expect(result.stdout).not.toContain("undefined");
  });

  test("still rejects --fields on commands that do not support it", async () => {
    const result = await execute(["--fields", "name", "whoami"], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
    });
    expect(result.exitCode).toBe(2);
  });

  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  const myTasksDependencies = async (
    overrides: Partial<ExecuteDependencies> = {},
    localMyTasks: Record<string, unknown> = {
      userTaskListGid: "200",
      sections: { in_review: "300" },
      customFields: { estimate: "400", priority: "600" },
    },
  ): Promise<ExecuteDependencies> => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-update-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, ".git"));
    await writeFile(
      join(root, ".asana-cli.json"),
      JSON.stringify({ workspace: { gid: "100" } }),
    );
    await writeFile(
      join(root, ".asana-cli.local.json"),
      JSON.stringify({ myTasks: localMyTasks }),
    );
    return {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      taskReader: new InMemoryTaskReader(
        ok({ gid: "123", assignee: { gid: "9001", name: "Ada" } }),
      ),
      taskWriter: new InMemoryTaskWriter(ok(updatedTask)),
      discovery: new InMemoryDiscovery(
        ok({
          userTaskListGid: "200",
          sections: [{ gid: "300", name: "In Review" }],
          customFields: [
            {
              gid: "400",
              name: "Estimate",
              resourceSubtype: "number",
              isReadOnly: false,
            },
            {
              gid: "500",
              name: "Cost",
              resourceSubtype: "number",
              isReadOnly: false,
            },
            {
              gid: "600",
              name: "Priority",
              resourceSubtype: "enum",
              isReadOnly: false,
              enumOptions: [
                { gid: "601", name: "Low", enabled: true },
                { gid: "602", name: "High", enabled: true },
                { gid: "603", name: "Archived", enabled: false },
              ],
            },
          ],
        }),
      ),
      configuration: { cwd: root, home: join(root, "home"), environment: {} },
      ...overrides,
    };
  };

  test("applies aliased and raw My Tasks values with deterministic output", async () => {
    const dependencies = await myTasksDependencies();
    const writer = dependencies.taskWriter as InMemoryTaskWriter;
    const argv = [
      "tasks",
      "update",
      "123",
      "--name",
      "Updated",
      "--assignee",
      "me",
      "--my-section",
      "@in_review",
      "--custom-field",
      "500:2.5",
      "--custom-field",
      "@estimate:null",
    ];

    const human = await execute(argv, dependencies);
    expect(human).toEqual({
      stdout:
        "gid: 123\n" +
        "name: Updated\n" +
        "applied:\n" +
        "  name: Updated\n" +
        "  assignee: 9001\n" +
        "  assignee_section: 300\n" +
        "  custom_fields.400: —\n" +
        "  custom_fields.500: 2.5\n",
      stderr: "",
      exitCode: 0,
    });
    expect(writer.calls).toEqual([
      {
        token: "secret",
        taskId: "123",
        mutation: {
          name: "Updated",
          assignee: "9001",
          assignee_section: "300",
          custom_fields: { "400": null, "500": 2.5 },
        },
      },
    ]);

    const jsonDependencies = await myTasksDependencies();
    const json = await execute(["--json", ...argv], jsonDependencies);
    expect(JSON.parse(json.stdout)).toEqual({
      data: updatedTask,
      meta: {
        applied: {
          name: "Updated",
          assignee: "9001",
          assignee_section: "300",
          custom_fields: { "400": null, "500": 2.5 },
        },
      },
    });
  });

  test("maps a My Tasks configuration failure before writing", async () => {
    const dependencies = await myTasksDependencies();
    const writer = dependencies.taskWriter as InMemoryTaskWriter;
    const result = await execute(
      ["tasks", "update", "123", "--my-section", "@missing"],
      dependencies,
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("is not configured");
    expect(writer.calls).toHaveLength(0);
  });

  test("resolves enum custom fields by option GID and by exact name", async () => {
    const dependencies = await myTasksDependencies();
    const writer = dependencies.taskWriter as InMemoryTaskWriter;
    const result = await execute(
      [
        "tasks",
        "update",
        "123",
        "--custom-field",
        "600:601",
        "--custom-field",
        "@estimate:null",
      ],
      dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(writer.calls).toEqual([
      {
        token: "secret",
        taskId: "123",
        mutation: { custom_fields: { "400": null, "600": "601" } },
      },
    ]);

    const byName = await myTasksDependencies();
    const nameWriter = byName.taskWriter as InMemoryTaskWriter;
    const nameResult = await execute(
      ["tasks", "update", "123", "--custom-field", "@priority:High"],
      byName,
    );

    expect(nameResult.exitCode).toBe(0);
    expect(nameWriter.calls).toEqual([
      {
        token: "secret",
        taskId: "123",
        mutation: { custom_fields: { "600": "602" } },
      },
    ]);
  });

  test("updates a project enum field by GID without My Tasks configuration", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const taskReader = new InMemoryTaskReader(
      ok({ gid: "123", projects: [{ gid: "700" }] }),
    );
    const requestedPages: Array<string | undefined> = [];
    const settingsReader: ProjectCustomFieldSettingGateway = {
      listProjectCustomFieldSettings: async ({
        projectGid,
        offset,
        fields,
      }) => {
        expect(projectGid).toBe("700");
        expect(fields).toContain("custom_field.enum_options.enabled");
        requestedPages.push(offset);
        return ok({
          settings:
            offset === undefined
              ? [
                  {
                    custom_field: {
                      gid: "799",
                      name: "Other",
                      resource_subtype: "number",
                      is_value_read_only: false,
                    },
                  },
                ]
              : [
                  {
                    custom_field: {
                      gid: "800",
                      name: "Task Progress",
                      resource_subtype: "enum",
                      is_value_read_only: false,
                      enum_options: [
                        { gid: "801", name: "Testing Dev", enabled: true },
                        { gid: "802", name: "To release", enabled: true },
                        { gid: "803", name: "Archived", enabled: false },
                      ],
                    },
                  },
                ],
          ...(offset === undefined ? { nextOffset: "next" } : {}),
        });
      },
    };
    const dependencies: ExecuteDependencies = {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      taskReader,
      taskWriter: writer,
      projectCustomFieldSettingReader: settingsReader,
    };

    const result = await execute(
      ["--json", "tasks", "update", "123", "--custom-field", "800:To release"],
      dependencies,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).meta.applied).toEqual({
      custom_fields: { "800": "802" },
    });
    expect(taskReader.lastFields).toEqual(["projects.gid"]);
    expect(requestedPages).toEqual([undefined, "next"]);
    expect(writer.calls[0]?.mutation).toEqual({
      custom_fields: { "800": "802" },
    });

    const disabled = await execute(
      ["tasks", "update", "123", "--custom-field", "800:803"],
      dependencies,
    );
    expect(disabled.exitCode).toBe(2);
    expect(disabled.stderr).toContain("is disabled");
    expect(writer.calls).toHaveLength(1);
  });

  test("rejects malformed numeric, unknown, ambiguous, and disabled enum values without writing", async () => {
    for (const value of ["1e3", "1,5", "NaN"]) {
      const dependencies = await myTasksDependencies();
      const writer = dependencies.taskWriter as InMemoryTaskWriter;
      const result = await execute(
        ["tasks", "update", "123", "--custom-field", `500:${value}`],
        dependencies,
      );
      expect(result.exitCode).toBe(2);
      expect(writer.calls).toHaveLength(0);
    }

    const unknown = await myTasksDependencies();
    const unknownWriter = unknown.taskWriter as InMemoryTaskWriter;
    const unknownResult = await execute(
      ["tasks", "update", "123", "--custom-field", "600:Medium"],
      unknown,
    );
    expect(unknownResult.exitCode).toBe(2);
    expect(unknownResult.stderr).toContain("is unknown");
    expect(unknownResult.stderr).toContain("High");
    expect(unknownResult.stderr).toContain("Low");
    expect(unknownWriter.calls).toHaveLength(0);

    const disabled = await myTasksDependencies();
    const disabledWriter = disabled.taskWriter as InMemoryTaskWriter;
    const disabledResult = await execute(
      ["tasks", "update", "123", "--custom-field", "600:Archived"],
      disabled,
    );
    expect(disabledResult.exitCode).toBe(2);
    expect(disabledWriter.calls).toHaveLength(0);

    const ambiguous = await myTasksDependencies({
      discovery: new InMemoryDiscovery(
        ok({
          userTaskListGid: "200",
          sections: [{ gid: "300", name: "In Review" }],
          customFields: [
            {
              gid: "600",
              name: "Priority",
              resourceSubtype: "enum",
              isReadOnly: false,
              enumOptions: [
                { gid: "601", name: "Low", enabled: true },
                { gid: "604", name: "Low", enabled: true },
              ],
            },
          ],
        }),
      ),
    });
    const ambiguousWriter = ambiguous.taskWriter as InMemoryTaskWriter;
    const ambiguousResult = await execute(
      ["tasks", "update", "123", "--custom-field", "600:Low"],
      ambiguous,
    );
    expect(ambiguousResult.exitCode).toBe(2);
    expect(ambiguousResult.stderr).toContain("is ambiguous");
    expect(ambiguousWriter.calls).toHaveLength(0);
  });

  test("plain updates do not access My Tasks dependencies", async () => {
    const writer = new InMemoryTaskWriter(ok(updatedTask));
    const dependencies: ExecuteDependencies = {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      taskWriter: writer,
      get taskReader(): never {
        throw new Error("task reader accessed");
      },
      get discovery(): never {
        throw new Error("discovery accessed");
      },
      get configuration(): never {
        throw new Error("configuration accessed");
      },
    };

    const result = await execute(
      ["tasks", "update", "123", "--name", "Updated"],
      dependencies,
    );
    expect(result.exitCode).toBe(0);
    expect(writer.calls).toHaveLength(1);
  });

  test("never consults defaultAssignee, even with a malformed local config on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-update-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".asana-cli.local.json"), "not valid json");
    const writer = new InMemoryTaskWriter(ok(updatedTask));

    const result = await execute(
      ["tasks", "update", "123", "--name", "Updated"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskWriter: writer,
        configuration: { cwd: root, home: join(root, "home"), environment: {} },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(writer.calls).toEqual([
      { token: "secret", taskId: "123", mutation: { name: "Updated" } },
    ]);
  });
});

describe("tasks create command", () => {
  const temporaryDirectories: string[] = [];
  const identity = new InMemoryIdentity(ok({ gid: "9001", name: "Ada" }));

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  const localMyTasksConfiguration = {
    myTasks: {
      userTaskListGid: "200",
      sections: { in_progress: "300" },
      customFields: { estimate: "400", priority: "600" },
    },
  } as const;

  const dependenciesFor = async (
    writerResponses: readonly Result<Task, TaskReadError>[] = [
      ok({ gid: "456", name: "Child", assignee: { gid: "9001" } }),
      ok({ gid: "456", name: "Child", assignee: { gid: "9001" } }),
      ok({ gid: "456", name: "Child", assignee: { gid: "9001" } }),
    ],
    creatorResponse: Result<
      Task & Readonly<{ gid: string }>,
      TaskReadError
    > = ok({ gid: "456", name: "Child" }),
  ) => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-create-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, ".git"));
    await writeFile(
      join(root, ".asana-cli.json"),
      JSON.stringify({ workspace: { gid: "100" } }),
    );
    await writeFile(
      join(root, ".asana-cli.local.json"),
      JSON.stringify(localMyTasksConfiguration),
    );
    const creator = new InMemoryTaskCreator(creatorResponse);
    const writer = new StagedTaskWriter(writerResponses);
    const reader = new InMemoryTaskReader(
      err({ kind: "api", message: "create must not read a child task" }),
    );
    return {
      creator,
      writer,
      reader,
      dependencies: {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskCreator: creator,
        taskWriter: writer,
        taskReader: reader,
        discovery: new InMemoryDiscovery(
          ok({
            userTaskListGid: "200",
            sections: [{ gid: "300", name: "In Progress" }],
            customFields: [
              {
                gid: "400",
                name: "Estimate",
                resourceSubtype: "number",
                isReadOnly: false,
              },
              {
                gid: "600",
                name: "Priority",
                resourceSubtype: "enum",
                isReadOnly: false,
                enumOptions: [
                  { gid: "601", name: "Low", enabled: true },
                  { gid: "602", name: "High", enabled: true },
                ],
              },
            ],
          }),
        ),
        configuration: { cwd: root, home: join(root, "home"), environment: {} },
        readFile: async () => "Prepared notes\n",
      } satisfies ExecuteDependencies,
    };
  };

  const writeLocalConfig = async (
    dependencies: ExecuteDependencies,
    value: Readonly<Record<string, unknown>> | string,
  ): Promise<void> => {
    const configuration = dependencies.configuration;
    if (!configuration) throw new Error("configuration is required");
    await writeFile(
      join(configuration.cwd, ".asana-cli.local.json"),
      typeof value === "string"
        ? value
        : JSON.stringify({ ...localMyTasksConfiguration, ...value }),
    );
  };

  test("validates every syntactic input before accessing dependencies", async () => {
    const dependencies: ExecuteDependencies = {
      get environment(): never {
        throw new Error("environment accessed");
      },
      identity,
      get taskCreator(): never {
        throw new Error("creator accessed");
      },
      get taskWriter(): never {
        throw new Error("writer accessed");
      },
      get taskReader(): never {
        throw new Error("reader accessed");
      },
      get discovery(): never {
        throw new Error("discovery accessed");
      },
      get configuration(): never {
        throw new Error("configuration accessed");
      },
      get readFile(): never {
        throw new Error("file reader accessed");
      },
    };

    for (const argv of [
      ["tasks", "create", "--name", "Child"],
      ["tasks", "create", "--parent", "123"],
      ["tasks", "create", "--parent", "invalid", "--name", "Child"],
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--notes",
        "x",
        "--notes-file",
        "notes.md",
      ],
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "ada@example.com",
      ],
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--due-on",
        "2026-02-29",
      ],
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--completed",
        "yes",
      ],
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--my-section",
        "@in_progress",
        "--assignee",
        "ada@example.com",
      ],
    ]) {
      const result = await execute(argv, dependencies);
      expect(result.exitCode).toBe(2);
    }
  });

  test("fails My Tasks values without an assignable user when no configuration context exists", async () => {
    const dependencies: ExecuteDependencies = {
      environment: {},
      identity,
      get taskCreator(): never {
        throw new Error("creator accessed");
      },
    };

    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--my-section",
        "@in_progress",
      ],
      dependencies,
    );
    expect(result.exitCode).toBe(2);
  });

  test("lists every landing alternative for a bare create", async () => {
    const result = await execute(["tasks", "create", "--name", "Task"], {
      environment: {},
      identity,
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--parent");
    expect(result.stderr).toContain("--my-section");
    expect(result.stderr).toContain("--section");
    expect(result.stderr).toContain("--project");
  });

  test("creates standalone My Tasks and project tasks", async () => {
    const myTasksSetup = await dependenciesFor();
    const myTasksResult = await execute(
      [
        "tasks",
        "create",
        "--name",
        "My task",
        "--assignee",
        "me",
        "--my-section",
        "@in_progress",
      ],
      myTasksSetup.dependencies,
    );
    expect(myTasksResult.exitCode).toBe(0);
    expect(myTasksSetup.creator.calls[0]?.target).toEqual({
      kind: "workspace",
      workspaceGid: "100",
    });

    const projectSetup = await dependenciesFor();
    const projectResult = await execute(
      ["tasks", "create", "--name", "Project task", "--project", "800"],
      projectSetup.dependencies,
    );
    expect(projectResult.exitCode).toBe(0);
    expect(projectSetup.creator.calls[0]?.target).toEqual({
      kind: "project",
      projectGid: "800",
    });

    const sectionSetup = await dependenciesFor();
    const sectionResult = await execute(
      ["tasks", "create", "--name", "Section task", "--section", "850"],
      sectionSetup.dependencies,
    );
    expect(sectionResult.exitCode).toBe(0);
    expect(sectionSetup.creator.calls[0]?.target).toEqual({
      kind: "section",
      sectionGid: "850",
    });
  });

  test("prevalidates and applies every stage in dependency order", async () => {
    const setup = await dependenciesFor();
    const result = await execute(
      [
        "--json",
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--notes-file",
        "notes.md",
        "--assignee",
        "me",
        "--due-on",
        "2028-02-29",
        "--completed",
        "false",
        "--my-section",
        "@in_progress",
        "--custom-field",
        "@estimate:4",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(setup.reader.callCount).toBe(0);
    expect(setup.creator.calls).toEqual([
      {
        token: "secret",
        target: { kind: "subtask", parentId: "123" },
        mutation: {
          name: "Child",
          notes: "Prepared notes\n",
          due_on: "2028-02-29",
          completed: false,
        },
      },
    ]);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "9001" },
      { assignee_section: "300" },
      { custom_fields: { "400": 4 } },
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      data: { gid: "456", name: "Child", assignee: { gid: "9001" } },
      meta: {
        stages: [
          {
            stage: "create",
            status: "completed",
            applied: {
              name: "Child",
              notes: "Prepared notes\n",
              due_on: "2028-02-29",
              completed: false,
            },
          },
          {
            stage: "assignee",
            status: "completed",
            applied: { assignee: "9001" },
          },
          {
            stage: "my_section",
            status: "completed",
            applied: { assignee_section: "300" },
          },
          {
            stage: "custom_fields",
            status: "completed",
            applied: { custom_fields: { "400": 4 } },
          },
        ],
      },
    });
  });

  test("resolves an enum custom field by exact name on creation", async () => {
    const setup = await dependenciesFor();
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
        "--custom-field",
        "@priority:High",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "9001" },
      { custom_fields: { "600": "602" } },
    ]);
  });

  test("rejects an unknown enum option on creation without any writes", async () => {
    const setup = await dependenciesFor();
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
        "--custom-field",
        "600:Medium",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("is unknown");
    expect(setup.creator.calls).toHaveLength(0);
    expect(setup.writer.calls).toHaveLength(0);
  });

  test("renders a useful human result for a basic subtask", async () => {
    const setup = await dependenciesFor([]);
    const dependenciesWithoutWriter: ExecuteDependencies = {
      environment: setup.dependencies.environment,
      identity,
      taskCreator: setup.creator,
    };
    const result = await execute(
      ["tasks", "create", "--parent", "123", "--name", "Child"],
      dependenciesWithoutWriter,
    );

    expect(result).toEqual({
      stdout:
        "gid: 456\n" +
        "name: Child\n" +
        "stages:\n" +
        "  create: completed\n" +
        "  assignee: not_run\n" +
        "    reason: not_requested\n" +
        "  my_section: not_run\n" +
        "    reason: not_requested\n" +
        "  custom_fields: not_run\n" +
        "    reason: not_requested\n",
      stderr: "",
      exitCode: 0,
    });
    expect(setup.writer.calls).toHaveLength(0);
  });

  test("rejects a missing writer for a requested stage before POST", async () => {
    const setup = await dependenciesFor();
    const dependenciesWithoutWriter: ExecuteDependencies = {
      environment: setup.dependencies.environment,
      identity,
      taskCreator: setup.creator,
    };
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
      ],
      dependenciesWithoutWriter,
    );
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toContain(
      "Task writer is required for staged task mutations",
    );
    expect(setup.creator.calls).toHaveLength(0);
  });

  test("renders a representative partial result with exit code one", async () => {
    const setup = await dependenciesFor([
      ok({ name: "Child" }),
      err({ kind: "api", message: "unsafe detail" }),
    ]);
    const checkpoints: unknown[] = [];
    const result = await execute(
      [
        "--json",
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
      ],
      {
        ...setup.dependencies,
        onWriteProgress: (completed, pending, json) =>
          checkpoints.push({ completed, pending, json }),
      },
    );

    expect(checkpoints).toEqual([
      { completed: { stages: [] }, pending: "create", json: true },
      {
        completed: { task: { gid: "456", name: "Child" }, stages: ["create"] },
        pending: "assignee",
        json: true,
      },
      {
        completed: {
          task: { gid: "456", name: "Child" },
          stages: ["create", "assignee"],
        },
        pending: "my_section",
        json: true,
      },
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("my_section");
    expect(setup.writer.calls).toHaveLength(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        completed: {
          task: { gid: "456", name: "Child" },
          stages: ["create", "assignee"],
        },
        failed: "my_section",
        message: "Asana API request failed",
      },
      meta: {
        partial: true,
        error: {
          code: "api",
          outcome: "failed",
          retryable: false,
          hint: expect.stringContaining("tasks update 456"),
        },
        stages: [
          { stage: "create", status: "completed", applied: { name: "Child" } },
          {
            stage: "assignee",
            status: "completed",
            applied: { assignee: "9001" },
          },
          {
            stage: "my_section",
            status: "failed",
            mutation: { assignee_section: "300" },
            error: { kind: "api" },
          },
          {
            stage: "custom_fields",
            status: "not_run",
            reason: "stopped_after_failure",
            mutation: { custom_fields: { "400": 4 } },
          },
        ],
      },
    });
    expect(result.stdout + result.stderr).not.toContain("unsafe detail");
  });

  test("reports an unknown write outcome when a staged writer throws", async () => {
    const setup = await dependenciesFor();
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
        "--json",
      ],
      {
        ...setup.dependencies,
        taskWriter: {
          updateTask: async () => {
            throw new Error("private exception detail");
          },
        },
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("unexpected internal error");
    expect(result.stderr).not.toContain("private exception detail");
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        completed: { task: { gid: "456" }, stages: ["create"] },
        failed: "assignee",
      },
      meta: {
        error: { code: "internal_error", outcome: "unknown" },
        stages: [
          { stage: "create", status: "completed" },
          {
            stage: "assignee",
            status: "unknown",
            mutation: { assignee: "9001" },
          },
          { stage: "my_section", status: "not_run" },
          { stage: "custom_fields", status: "not_run" },
        ],
      },
    });
  });

  test("preserves confirmed stages when final output preparation throws", async () => {
    const setup = await dependenciesFor([ok({ name: "Child" })]);
    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
        "--json",
      ],
      {
        ...setup.dependencies,
        onWriteProgress: (_completed, pending) => {
          if (pending === "finalize")
            throw new Error("private exception detail");
        },
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("unexpected internal error");
    expect(result.stderr).not.toContain("private exception detail");
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        completed: { task: { gid: "456" }, stages: ["create", "assignee"] },
        failed: "finalize",
      },
      meta: {
        error: { code: "internal_error", outcome: "not_run", retryable: false },
        stages: [
          { stage: "create", status: "completed" },
          { stage: "assignee", status: "completed" },
          { stage: "my_section", status: "not_run" },
          { stage: "custom_fields", status: "not_run" },
        ],
      },
    });
  });

  test("applies a configured default assignee of me when --assignee is omitted", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, { defaultAssignee: "me" });

    const result = await execute(
      ["tasks", "create", "--parent", "123", "--name", "Child"],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "9001" },
    ]);
  });

  test("applies a configured default GID assignee without an identity lookup", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, { defaultAssignee: "8002" });
    const identityThatMustNotBeCalled: IdentityGateway = {
      getAuthenticatedUser: async () => {
        throw new Error("identity accessed for a GID default");
      },
    };

    const result = await execute(
      ["tasks", "create", "--parent", "123", "--name", "Child"],
      { ...setup.dependencies, identity: identityThatMustNotBeCalled },
    );

    expect(result.exitCode).toBe(0);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "8002" },
    ]);
  });

  test("a configured default assignee satisfies the My Tasks precondition", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, { defaultAssignee: "me" });

    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--my-section",
        "@in_progress",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "9001" },
      { assignee_section: "300" },
    ]);
  });

  test("explicit --assignee overrides a configured default and skips config lookup", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, "not valid json");

    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "9001",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "9001" },
    ]);
  });

  test("explicit --assignee=me overrides a configured GID default and skips config lookup", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, "not valid json");

    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "me",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: "9001" },
    ]);
  });

  test("explicit --assignee=null overrides a configured default", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, { defaultAssignee: "me" });

    const result = await execute(
      [
        "tasks",
        "create",
        "--parent",
        "123",
        "--name",
        "Child",
        "--assignee",
        "null",
      ],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.creator.calls).toHaveLength(1);
    expect(setup.writer.calls.map((call) => call.mutation)).toEqual([
      { assignee: null },
    ]);
  });

  test("without a configured default a normal create remains unassigned", async () => {
    const setup = await dependenciesFor();

    const result = await execute(
      ["tasks", "create", "--parent", "123", "--name", "Child"],
      setup.dependencies,
    );

    expect(result.exitCode).toBe(0);
    expect(setup.creator.calls).toHaveLength(1);
    expect(setup.writer.calls).toHaveLength(0);
  });

  test("fails before token, identity, or API access when local config is malformed", async () => {
    const setup = await dependenciesFor();
    await writeLocalConfig(setup.dependencies, "not valid json");
    const dependencies: ExecuteDependencies = {
      ...setup.dependencies,
      get environment(): never {
        throw new Error("environment accessed");
      },
      identity: {
        getAuthenticatedUser: async () => {
          throw new Error("identity accessed");
        },
      },
      get taskCreator(): never {
        throw new Error("creator accessed");
      },
    };

    const result = await execute(
      ["tasks", "create", "--parent", "123", "--name", "Child"],
      dependencies,
    );

    expect(result.exitCode).toBe(2);
  });
});

class InMemoryCommentReader {
  calls = 0;
  async getTaskStories() {
    this.calls += 1;
    return ok({
      stories: [
        {
          gid: "1",
          created_at: "2024-01-01T00:00:00.000Z",
          text: "hi",
          created_by: { gid: "1001", name: "Ada" },
          resource_subtype: "comment_added",
        },
      ],
    });
  }
}

class InMemoryCommentWriter {
  lastText?: string;
  lastFields?: readonly string[];
  async getCommentReplyTarget(): Promise<never> {
    throw new Error("unexpected comment lookup");
  }

  async createTaskComment(
    _token: string,
    _taskId: string,
    text: string,
    fields: readonly string[],
  ) {
    this.lastText = text;
    this.lastFields = fields;
    return ok({
      gid: "9",
      created_at: "2024-01-01T00:00:00.000Z",
      text,
      created_by: { gid: "1001", name: "Ada" },
    });
  }
}

describe("tasks comments command", () => {
  test("reads comments and outputs a human-readable table", async () => {
    const result = await execute(["tasks", "comments", "1215978111726134"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
      commentReader: new InMemoryCommentReader(),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("gid");
    expect(result.stdout).toContain("hi");
    expect(result.stderr).toBe("");
  });

  test("warns in human output when the story scan cap is reached", async () => {
    const reader: TaskStoryGateway = {
      getTaskStories: async () =>
        ok({
          stories: [
            {
              gid: "1",
              resource_subtype: "assigned",
            },
          ],
          nextOffset: "page-2",
        }),
    };
    const result = await execute(
      ["tasks", "comments", "1215978111726134", "--max", "1"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("Warning:");
    expect(result.stderr).toBe(
      "Scan limit reached. Run the following command for the next page.\nasana-cli tasks comments 1215978111726134 --max 1 --offset=page-2\n",
    );
  });

  test("outputs stable JSON data and pagination metadata", async () => {
    const result = await execute(
      ["--json", "tasks", "comments", "1215978111726134"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: new InMemoryCommentReader(),
      },
    );
    expect(JSON.parse(result.stdout)).toEqual({
      data: [
        {
          gid: "1",
          created_at: "2024-01-01T00:00:00.000Z",
          text: "hi",
          created_by: { gid: "1001", name: "Ada" },
        },
      ],
      meta: { scanned: 1, returned: 1, scan_truncated: false, has_more: false },
    });
  });

  test("rejects invalid --max before any reader call", async () => {
    const reader = new InMemoryCommentReader();
    const result = await execute(
      ["tasks", "comments", "1215978111726134", "--max", "0"],
      {
        environment: new Proxy(
          {},
          {
            get: () => {
              throw new Error("authentication must not be read");
            },
          },
        ),
        identity: new InMemoryIdentity(
          err({ kind: "authentication", message: "fail" }),
        ),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(2);
    expect(reader.calls).toBe(0);
  });

  test("maps a not_found comment reader error", async () => {
    const failingReader: TaskStoryGateway = {
      getTaskStories: async () =>
        err<TaskReadError>({
          kind: "not_found",
          status: 404,
          message: "Task not found",
        }),
    };
    const result = await execute(
      ["tasks", "comments", "1215978111726134", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: failingReader,
      },
    );
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("not_found");
  });

  test("--latest returns only the newest N comments, newest first, in JSON", async () => {
    const reader: TaskStoryGateway = {
      getTaskStories: async () =>
        ok({
          stories: [
            {
              gid: "1",
              created_at: "2024-01-01T00:00:00.000Z",
              text: "first",
              created_by: { gid: "1001", name: "Ada" },
              resource_subtype: "comment_added",
            },
            {
              gid: "2",
              created_at: "2024-01-02T00:00:00.000Z",
              text: "second",
              created_by: { gid: "1001", name: "Ada" },
              resource_subtype: "comment_added",
            },
          ],
        }),
    };
    const result = await execute(
      [
        "--json",
        "tasks",
        "comments",
        "1215978111726134",
        "--max",
        "10",
        "--latest",
        "1",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      data: [
        {
          gid: "2",
          created_at: "2024-01-02T00:00:00.000Z",
          text: "second",
          created_by: { gid: "1001", name: "Ada" },
        },
      ],
      meta: { scanned: 2, returned: 1, scan_truncated: false, has_more: false },
    });
  });

  test("--latest renders newest-first in the human table", async () => {
    const reader: TaskStoryGateway = {
      getTaskStories: async () =>
        ok({
          stories: [
            {
              gid: "1",
              created_at: "2024-01-01T00:00:00.000Z",
              text: "older",
              created_by: { gid: "1001", name: "Ada" },
              resource_subtype: "comment_added",
            },
            {
              gid: "2",
              created_at: "2024-01-02T00:00:00.000Z",
              text: "newer",
              created_by: { gid: "1001", name: "Ada" },
              resource_subtype: "comment_added",
            },
          ],
        }),
    };
    const result = await execute(
      ["tasks", "comments", "1215978111726134", "--max", "10", "--latest", "2"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.indexOf("newer")).toBeLessThan(
      result.stdout.indexOf("older"),
    );
  });

  test("rejects --latest without --max before any reader call", async () => {
    const reader = new InMemoryCommentReader();
    const result = await execute(
      ["tasks", "comments", "1215978111726134", "--latest", "1"],
      {
        environment: new Proxy(
          {},
          {
            get: () => {
              throw new Error("authentication must not be read");
            },
          },
        ),
        identity: new InMemoryIdentity(
          err({ kind: "authentication", message: "fail" }),
        ),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(2);
    expect(reader.calls).toBe(0);
  });

  test("rejects invalid --latest values before any reader call", async () => {
    for (const invalid of ["0", "-1", "1.5", "abc"]) {
      const reader = new InMemoryCommentReader();
      const result = await execute(
        [
          "tasks",
          "comments",
          "1215978111726134",
          "--max",
          "10",
          "--latest",
          invalid,
        ],
        {
          environment: { ASANA_CLI_TOKEN: "valid-token" },
          identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
          commentReader: reader,
        },
      );
      expect(result.exitCode).toBe(2);
      expect(reader.calls).toBe(0);
    }
  });

  test("rejects --latest with --all before any reader call", async () => {
    const reader = new InMemoryCommentReader();
    const result = await execute(
      [
        "tasks",
        "comments",
        "1215978111726134",
        "--max",
        "10",
        "--latest",
        "1",
        "--all",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(2);
    expect(reader.calls).toBe(0);
  });

  test("rejects --latest with --offset before any reader call", async () => {
    const reader = new InMemoryCommentReader();
    const result = await execute(
      [
        "tasks",
        "comments",
        "1215978111726134",
        "--max",
        "10",
        "--latest",
        "1",
        "--offset",
        "opaque-token",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(2);
    expect(reader.calls).toBe(0);
  });

  test("fails with scan_limit exit 5 and no data when more stories are known at the cap", async () => {
    const reader: TaskStoryGateway = {
      getTaskStories: async () =>
        ok({
          stories: [
            {
              gid: "1",
              created_at: "2024-01-01T00:00:00.000Z",
              text: "hi",
              created_by: { gid: "1001", name: "Ada" },
              resource_subtype: "comment_added",
            },
          ],
          nextOffset: "page-2",
        }),
    };
    const result = await execute(
      [
        "tasks",
        "comments",
        "1215978111726134",
        "--max",
        "1",
        "--latest",
        "1",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentReader: reader,
      },
    );
    expect(result.exitCode).toBe(5);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "scan_limit", retryable: false },
    });
  });
});

describe("tasks comment command", () => {
  test.each(["", "not-a-gid"])(
    "rejects invalid --reply-to=%s before authentication",
    async (gid) => {
      const result = await execute(
        ["tasks", "comment", "123", "Answer", `--reply-to=${gid}`],
        {
          environment: {},
          identity: new InMemoryIdentity(
            err({ kind: "authentication", message: "fail" }),
          ),
        },
      );

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(
        "--reply-to requires a story GID or Asana story URL",
      );
    },
  );

  test("creates a comment from positional text", async () => {
    const writer = new InMemoryCommentWriter();
    const result = await execute(
      ["tasks", "comment", "1215978111726134", "Ready for review"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentWriter: writer,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(writer.lastText).toBe("Ready for review");
    expect(result.stdout).toContain("Ready for review");
  });

  test("creates a comment from stdin via --file=-", async () => {
    const writer = new InMemoryCommentWriter();
    const result = await execute(
      ["tasks", "comment", "1215978111726134", "--file", "-"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity: new InMemoryIdentity(ok({ gid: "123", name: "Ada" })),
        commentWriter: writer,
        readStdin: async () => "from stdin",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(writer.lastText).toBe("from stdin");
  });

  test("rejects empty positional text before any writer call", async () => {
    const writer = new InMemoryCommentWriter();
    const result = await execute(["tasks", "comment", "1215978111726134", ""], {
      environment: new Proxy(
        {},
        {
          get: () => {
            throw new Error("authentication must not be read");
          },
        },
      ),
      identity: new InMemoryIdentity(
        err({ kind: "authentication", message: "fail" }),
      ),
      commentWriter: writer,
    });
    expect(result.exitCode).toBe(2);
    expect(writer.lastText).toBeUndefined();
  });
});

class InMemoryTaskListReader implements TaskListGateway {
  calls: Array<
    Readonly<{
      kind: "section" | "project" | "parent";
      gid: string;
      options: Readonly<{
        fields: readonly string[];
        limit: number;
        offset?: string;
        completedSince?: string;
      }>;
    }>
  > = [];

  constructor(
    private readonly response: Result<TaskListPage, TaskReadError> = ok({
      tasks: [],
    }),
  ) {}

  async getSectionTasks(
    _token: string,
    sectionGid: string,
    options: Readonly<{
      fields: readonly string[];
      limit: number;
      offset?: string;
      completedSince: string;
    }>,
  ) {
    this.calls.push({ kind: "section", gid: sectionGid, options });
    return this.response;
  }

  async getProjectTasks(
    _token: string,
    projectGid: string,
    options: Readonly<{
      fields: readonly string[];
      limit: number;
      offset?: string;
      completedSince: string;
    }>,
  ) {
    this.calls.push({ kind: "project", gid: projectGid, options });
    return this.response;
  }

  async getTaskSubtasks(
    _token: string,
    parentGid: string,
    options: Readonly<{
      fields: readonly string[];
      limit: number;
      offset?: string;
    }>,
  ) {
    this.calls.push({ kind: "parent", gid: parentGid, options });
    return this.response;
  }
}

describe("tasks list command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "9001", name: "Ada" }));

  test("reports a missing source with command help in human mode", async () => {
    const dependencies: ExecuteDependencies = {
      environment: new Proxy(
        {},
        {
          get: () => {
            throw new Error("authentication must not be read");
          },
        },
      ),
      identity,
    };
    const bare = await execute(["tasks", "list"], dependencies);
    const explicitHelp = await execute(
      ["tasks", "list", "--help"],
      dependencies,
    );

    expect(explicitHelp.exitCode).toBe(0);
    expect(explicitHelp.stderr).toBe("");
    expect(explicitHelp.stdout).toContain("Usage: asana-cli tasks list");
    expect(explicitHelp.stdout).toContain("--project <gid>");
    expect(bare).toEqual({
      stdout: "",
      stderr: `error: Exactly one of --my-section, --section, --project, or --parent is required\n\n${explicitHelp.stdout}`,
      exitCode: 2,
    });
  });

  test("lists tasks from a section and outputs a human-readable table", async () => {
    const reader = new InMemoryTaskListReader(
      ok({
        tasks: [
          {
            gid: "1",
            name: "Write docs",
            completed: false,
            assignee: { gid: "9001", name: "Ada" },
          },
        ],
      }),
    );
    const result = await execute(["tasks", "list", "--section", "500"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      taskListReader: reader,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Write docs");
    expect(result.stderr).toBe("");
    expect(reader.calls).toEqual([
      {
        kind: "section",
        gid: "500",
        options: expect.objectContaining({ limit: 20 }),
      },
    ]);
  });

  test("lists tasks from a project", async () => {
    const reader = new InMemoryTaskListReader(ok({ tasks: [] }));
    const result = await execute(["tasks", "list", "--project", "600"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      taskListReader: reader,
    });
    expect(result.exitCode).toBe(0);
    expect(reader.calls[0]?.kind).toBe("project");
    expect(reader.calls[0]?.gid).toBe("600");
  });

  test.each([
    ["700", "700"],
    ["https://app.asana.com/0/123/700", "700"],
  ])("lists direct subtasks from parent %s", async (parent, parentGid) => {
    const reader = new InMemoryTaskListReader(ok({ tasks: [] }));
    const result = await execute(["tasks", "list", "--parent", parent], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      taskListReader: reader,
    });
    expect(result.exitCode).toBe(0);
    expect(reader.calls).toEqual([
      {
        kind: "parent",
        gid: parentGid,
        options: {
          fields: DEFAULT_TASK_LIST_FIELDS,
          limit: 20,
        },
      },
    ]);
  });

  test("outputs stable JSON data and scan metadata", async () => {
    const reader = new InMemoryTaskListReader(
      ok({
        tasks: [
          {
            gid: "1",
            name: "Write docs",
            completed: false,
            assignee: { gid: "9001", name: "Ada" },
          },
        ],
      }),
    );
    const result = await execute(
      ["--json", "tasks", "list", "--section", "500"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        taskListReader: reader,
      },
    );
    expect(JSON.parse(result.stdout)).toEqual({
      data: [
        {
          gid: "1",
          name: "Write docs",
          completed: false,
          assignee: { gid: "9001", name: "Ada" },
        },
      ],
      meta: { scanned: 1, returned: 1, scan_truncated: false, has_more: false },
    });
  });

  test("filters by --completed and --assignee", async () => {
    const reader = new InMemoryTaskListReader(
      ok({
        tasks: [
          {
            gid: "1",
            completed: true,
            assignee: { gid: "9001" },
          },
          {
            gid: "2",
            completed: true,
            assignee: { gid: "9002" },
          },
        ],
      }),
    );
    const result = await execute(
      [
        "--json",
        "tasks",
        "list",
        "--section",
        "500",
        "--completed",
        "true",
        "--assignee",
        "me",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        taskListReader: reader,
      },
    );
    expect(JSON.parse(result.stdout).data).toEqual([
      { gid: "1", completed: true, assignee: { gid: "9001" } },
    ]);
  });

  test("warns in human output when the task scan cap is reached", async () => {
    const reader = new InMemoryTaskListReader(
      ok({
        tasks: [{ gid: "1", completed: false }],
        nextOffset: "page-2",
      }),
    );
    const result = await execute(
      ["tasks", "list", "--section", "500", "--max", "1"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        taskListReader: reader,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("Warning:");
    expect(result.stderr).toBe(
      "Scan limit reached. Run the following command for the next page.\nasana-cli tasks list --section 500 --max 1 --offset=page-2\n",
    );
  });

  test("rejects a missing source with options or multiple sources before any token read", async () => {
    const reader = new InMemoryTaskListReader();
    const noSource = await execute(["tasks", "list", "--json"], {
      environment: new Proxy(
        {},
        {
          get: () => {
            throw new Error("authentication must not be read");
          },
        },
      ),
      identity: new InMemoryIdentity(
        err({ kind: "authentication", message: "fail" }),
      ),
      taskListReader: reader,
    });
    expect(noSource).toEqual({
      stdout: "",
      stderr:
        '{"error":{"code":"invalid_usage","message":"Exactly one of --my-section, --section, --project, or --parent is required","retryable":false,"usage":"asana-cli tasks list (--my-section <section> | --section <gid> | --project <gid> | --parent <id>) [options]"}}\n',
      exitCode: 2,
    });

    const multipleSources = await execute(
      ["tasks", "list", "--section", "1", "--project", "2"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        taskListReader: reader,
      },
    );
    expect(multipleSources.exitCode).toBe(2);
    expect(reader.calls).toHaveLength(0);

    const parentAndProject = await execute(
      ["tasks", "list", "--parent", "3", "--project", "2"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        taskListReader: reader,
      },
    );
    expect(parentAndProject.exitCode).toBe(2);
    expect(reader.calls).toHaveLength(0);
  });

  test("requires a task list reader dependency", async () => {
    const result = await execute(["tasks", "list", "--section", "500"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
    });
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toBe("error: Task list reader is required\n");
  });

  test("maps a not_found task list reader error", async () => {
    const failingReader: TaskListGateway = {
      getSectionTasks: async () =>
        err<TaskReadError>({
          kind: "not_found",
          status: 404,
          message: "Resource not found",
        }),
      getProjectTasks: async () =>
        err<TaskReadError>({
          kind: "not_found",
          status: 404,
          message: "Resource not found",
        }),
      getTaskSubtasks: async () =>
        err<TaskReadError>({
          kind: "not_found",
          status: 404,
          message: "Resource not found",
        }),
    };
    const result = await execute(
      ["tasks", "list", "--section", "500", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        taskListReader: failingReader,
      },
    );
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("not_found");
  });

  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  test.each([
    "@in_review",
    "300",
    "https://app.asana.com/api/1.0/sections/300",
  ])("resolves My Tasks selector %s via live discovery", async (selector) => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-list-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, ".git"));
    await writeFile(
      join(root, ".asana-cli.json"),
      JSON.stringify({ workspace: { gid: "100" } }),
    );
    await writeFile(
      join(root, ".asana-cli.local.json"),
      JSON.stringify({
        myTasks: { userTaskListGid: "200", sections: { in_review: "300" } },
      }),
    );
    const reader = new InMemoryTaskListReader(ok({ tasks: [] }));
    const result = await execute(["tasks", "list", "--my-section", selector], {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity,
      taskListReader: reader,
      myTaskSectionsDiscovery: new InMemoryDiscovery(
        ok({
          userTaskListGid: "200",
          sections: [{ gid: "300", name: "In Review" }],
          customFields: [],
        }),
      ),
      configuration: { cwd: root, home: join(root, "home"), environment: {} },
    });
    expect(result.exitCode).toBe(0);
    expect(reader.calls[0]).toEqual({
      kind: "section",
      gid: "300",
      options: expect.objectContaining({ limit: 20 }),
    });
  });

  test("rejects an unresolvable My Tasks alias without listing", async () => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-list-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, ".git"));
    await writeFile(
      join(root, ".asana-cli.json"),
      JSON.stringify({ workspace: { gid: "100" } }),
    );
    await writeFile(
      join(root, ".asana-cli.local.json"),
      JSON.stringify({
        myTasks: { userTaskListGid: "200", sections: { in_review: "300" } },
      }),
    );
    const reader = new InMemoryTaskListReader(ok({ tasks: [] }));
    const result = await execute(
      ["tasks", "list", "--my-section", "@unknown"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity,
        taskListReader: reader,
        myTaskSectionsDiscovery: new InMemoryDiscovery(
          ok({
            userTaskListGid: "200",
            sections: [{ gid: "300", name: "In Review" }],
            customFields: [],
          }),
        ),
        configuration: { cwd: root, home: join(root, "home"), environment: {} },
      },
    );
    expect(result.exitCode).toBe(2);
    expect(reader.calls).toHaveLength(0);
  });
});

describe("projects get command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "123", name: "Ada" }));

  test.each(["100", "https://app.asana.com/1/11/project/100/list"])(
    "reads project %s with sensible defaults and renders details",
    async (id) => {
      const reader = new InMemoryProjectDetailReader(
        ok({ gid: "100", name: "Launch", archived: false }),
      );
      const result = await execute(["projects", "get", id], {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        projectDetailReader: reader,
      });

      expect(result).toEqual({
        stdout: "gid: 100\nname: Launch\narchived: false\n",
        stderr: "",
        exitCode: 0,
      });
      expect(reader.calls).toEqual([
        {
          token: "valid-token",
          projectGid: "100",
          fields: ["gid", "name", "archived"],
        },
      ]);
    },
  );

  test("passes custom fields and renders JSON", async () => {
    const reader = new InMemoryProjectDetailReader(
      ok({ name: "Launch", owner: { name: "Ada" } }),
    );
    const result = await execute(
      ["projects", "get", "100", "--fields", "name,owner.name", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        projectDetailReader: reader,
      },
    );

    expect(result).toEqual({
      stdout: '{"data":{"name":"Launch","owner":{"name":"Ada"}},"meta":{}}\n',
      stderr: "",
      exitCode: 0,
    });
    expect(reader.calls[0]?.fields).toEqual(["name", "owner.name"]);
  });

  test("rejects invalid identifiers and field lists before dependencies", async () => {
    const reader = new InMemoryProjectDetailReader(ok({ name: "unused" }));
    for (const argv of [
      ["projects", "get", "not-a-gid"],
      ["projects", "get", "100", "--fields", "name,,archived"],
    ]) {
      const result = await execute([...argv, "--json"], {
        environment: {},
        identity,
        projectDetailReader: reader,
      });
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe("invalid_usage");
    }
    expect(reader.calls).toHaveLength(0);
  });

  test("maps not-found and missing-reader failures", async () => {
    const notFound = await execute(["projects", "get", "100", "--json"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      projectDetailReader: new InMemoryProjectDetailReader(
        err({ kind: "not_found", message: "secret", status: 404 }),
      ),
    });
    expect(notFound).toEqual({
      stdout: "",
      stderr:
        '{"error":{"code":"not_found","message":"Project not found","retryable":false,"details":{"status":404}}}\n',
      exitCode: 4,
    });

    const missingReader = await execute(["projects", "get", "100"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
    });
    expect(missingReader.exitCode).toBe(6);
  });
});

describe("projects sections command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "123", name: "Ada" }));

  test("lists sections as a human table in selected field order", async () => {
    const reader = new InMemoryProjectSectionReader([
      ok({ sections: [{ name: "Planning", gid: "1" }] }),
    ]);
    const result = await execute(
      ["--fields", "name,gid", "projects", "sections", "100"],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity,
        projectSectionReader: reader,
      },
    );
    expect(result).toEqual({
      stdout: "name      gid\nPlanning  1\n",
      stderr: "",
      exitCode: 0,
    });
    expect(reader.calls).toEqual([
      {
        token: "token",
        projectGid: "100",
        limit: 20,
        fields: ["name", "gid"],
      },
    ]);
  });

  test("renders JSON metadata and accepts fields after the subcommand", async () => {
    const reader = new InMemoryProjectSectionReader([
      ok({
        sections: [{ gid: "1", name: "Planning" }],
        nextOffset: "next",
      }),
    ]);
    const result = await execute(
      [
        "projects",
        "sections",
        "100",
        "--fields",
        "gid,name",
        "--max",
        "1",
        "--all",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "token" },
        identity,
        projectSectionReader: reader,
      },
    );
    expect(result).toEqual({
      stdout:
        '{"data":[{"gid":"1","name":"Planning"}],"meta":{"scanned":1,"returned":1,"scan_truncated":true,"has_more":true,"next_offset":"next"}}\n',
      stderr: "",
      exitCode: 0,
    });
  });

  test("validates syntax before authentication and network", async () => {
    for (const argv of [
      ["projects", "sections", "abc"],
      ["projects", "sections", "100", "--max", "0"],
      ["projects", "sections", "100", "--all"],
      ["projects", "sections", "100", "--fields", "gid,,name"],
    ]) {
      const reader = new InMemoryProjectSectionReader([]);
      const result = await execute(argv, {
        environment: {},
        identity,
        projectSectionReader: reader,
      });
      expect(result.exitCode).toBe(2);
      expect(reader.calls).toHaveLength(0);
    }
  });

  test.each([
    ["authentication", 3],
    ["api", 4],
    ["not_found", 4],
    ["rate_limit", 5],
    ["network", 4],
    ["invalid_response", 4],
  ] as const)("maps %s failures safely", async (kind, exitCode) => {
    const result = await execute(["projects", "sections", "100"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity,
      projectSectionReader: new InMemoryProjectSectionReader([
        err({ kind, message: "secret" }),
      ]),
    });
    expect(result.exitCode).toBe(exitCode);
    expect(result.stderr).not.toContain("secret");
  });

  test("requires the reader and exposes help", async () => {
    const missing = await execute(["projects", "sections", "100"], {
      environment: { ASANA_CLI_TOKEN: "token" },
      identity,
    });
    expect(missing.exitCode).toBe(6);

    const help = await execute(["projects", "sections", "--help"], {
      environment: {},
      identity,
    });
    expect(help.stdout).toContain("project GID");
    expect(help.stdout).toContain("--max");
    expect(help.stdout).toContain("--all");
    const projectsHelp = await execute(["projects", "--help"], {
      environment: {},
      identity,
    });
    expect(projectsHelp.stdout).toContain("sections");
  });
});

describe("projects list command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "123", name: "Ada" }));
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map((path) =>
        rm(path, {
          recursive: true,
          force: true,
        }),
      ),
    );
  });

  const configured = async (workspaceGid?: string) => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-projects-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, ".git"));
    await writeFile(
      join(root, ".asana-cli.json"),
      JSON.stringify(
        workspaceGid === undefined ? {} : { workspace: { gid: workspaceGid } },
      ),
    );
    return { cwd: root, home: root, environment: {} };
  };

  test("lists projects and renders a human-readable table", async () => {
    const reader = new InMemoryProjectReader([
      ok({ projects: [{ gid: "1", name: "Launch" }] }),
    ]);
    const result = await execute(["projects", "list", "--workspace", "100"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      projectReader: reader,
    });
    expect(result).toEqual({
      stdout: "gid  name  \n1    Launch\n",
      stderr: "",
      exitCode: 0,
    });
    expect(reader.calls).toEqual([
      { token: "valid-token", workspaceGid: "100", limit: 20 },
    ]);
  });

  test("uses configured workspace.gid when --workspace is omitted", async () => {
    const reader = new InMemoryProjectReader([ok({ projects: [] })]);
    const result = await execute(["projects", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      projectReader: reader,
      configuration: await configured("200"),
    });
    expect(result.exitCode).toBe(0);
    expect(reader.calls[0]?.workspaceGid).toBe("200");
  });

  test("outputs compact JSON and follows pagination within --max", async () => {
    const reader = new InMemoryProjectReader([
      ok({
        projects: [{ gid: "1", name: "Launch" }],
        nextOffset: "page-2",
      }),
      ok({ projects: [{ gid: "2", name: "Operations" }] }),
    ]);
    const result = await execute(
      [
        "projects",
        "list",
        "--workspace",
        "100",
        "--max",
        "2",
        "--all",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        projectReader: reader,
      },
    );
    expect(result).toEqual({
      stdout:
        '{"data":[{"gid":"1","name":"Launch"},{"gid":"2","name":"Operations"}],"meta":{"scanned":2,"returned":2,"scan_truncated":false,"has_more":false}}\n',
      stderr: "",
      exitCode: 0,
    });
    expect(reader.calls).toEqual([
      { token: "valid-token", workspaceGid: "100", limit: 2 },
      {
        token: "valid-token",
        workspaceGid: "100",
        limit: 1,
        offset: "page-2",
      },
    ]);
  });

  test("warns when the explicit scan cap leaves another page", async () => {
    const reader = new InMemoryProjectReader([
      ok({
        projects: [{ gid: "1", name: "Launch" }],
        nextOffset: "page-2",
      }),
    ]);
    const result = await execute(
      ["projects", "list", "--workspace", "100", "--max", "1", "--all"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        projectReader: reader,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      "Scan limit reached. Run the following command for the next page.\nasana-cli projects list --workspace 100 --max 1 --all --offset=page-2\n",
    );
  });

  test("applies the default result cap and prints the next command in human mode", async () => {
    const page = ok({
      projects: Array.from({ length: 20 }, (_, index) => ({
        gid: String(index + 1),
        name: `Project ${index + 1}`,
      })),
      nextOffset: "page-2",
    });
    const argv = ["projects", "list", "--workspace", "100"];
    const dependencies = {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      projectReader: new InMemoryProjectReader([page, page]),
    };
    const result = await execute([...argv, "--json"], dependencies);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const output = JSON.parse(result.stdout);
    expect(output.data).toHaveLength(20);
    expect(output.meta).toEqual({
      scanned: 20,
      returned: 20,
      scan_truncated: false,
      has_more: true,
      next_offset: "page-2",
    });
    const human = await execute(argv, dependencies);
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe(
      "Result limit reached. Run the following command for the next page.\nasana-cli projects list --workspace 100 --offset=page-2\n",
    );
  });

  test("rejects invalid workspace and bounded-read options before reading", async () => {
    for (const argv of [
      ["projects", "list", "--workspace", "abc"],
      ["projects", "list", "--workspace", "100", "--max", "0"],
      ["projects", "list", "--workspace", "100", "--all"],
    ]) {
      const reader = new InMemoryProjectReader([]);
      const result = await execute([...argv, "--json"], {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        projectReader: reader,
      });
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe("invalid_usage");
      expect(reader.calls).toHaveLength(0);
    }
  });

  test("rejects missing workspace configuration", async () => {
    const reader = new InMemoryProjectReader([]);
    const dependencies = {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      projectReader: reader,
      configuration: await configured(undefined),
    };
    const help = await execute(["projects", "list", "--help"], dependencies);
    expect(await execute(["projects", "list"], dependencies)).toEqual({
      stdout: "",
      stderr: `error: projects list requires --workspace or a configured workspace.gid\n\n${help.stdout}`,
      exitCode: 2,
    });
    expect(reader.calls).toHaveLength(0);
  });

  test("rejects a missing token before reading", async () => {
    const reader = new InMemoryProjectReader([]);
    const result = await execute(["projects", "list", "--workspace", "100"], {
      environment: {},
      identity,
      projectReader: reader,
    });
    expect(result).toEqual({
      stdout: "",
      stderr: "error: ASANA_CLI_TOKEN is required\n",
      exitCode: 3,
    });
    expect(reader.calls).toHaveLength(0);
  });

  test("maps authentication and pagination failures safely", async () => {
    const authentication = await execute(
      ["projects", "list", "--workspace", "100", "--json"],
      {
        environment: { ASANA_CLI_TOKEN: "invalid-token" },
        identity,
        projectReader: new InMemoryProjectReader([
          err({ kind: "authentication", message: "secret", status: 401 }),
        ]),
      },
    );
    expect(authentication).toEqual({
      stdout: "",
      stderr:
        '{"error":{"code":"authentication","message":"Asana authentication failed","retryable":false,"details":{"status":401}}}\n',
      exitCode: 3,
    });

    const reader = new InMemoryProjectReader([
      ok({ projects: [{ gid: "1", name: "Launch" }], nextOffset: "same" }),
      ok({
        projects: [{ gid: "2", name: "Operations" }],
        nextOffset: "same",
      }),
    ]);
    const pagination = await execute(
      [
        "projects",
        "list",
        "--workspace",
        "100",
        "--max",
        "3",
        "--all",
        "--json",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
        projectReader: reader,
      },
    );
    expect(pagination.exitCode).toBe(4);
    expect(pagination.stderr).toContain('"code":"invalid_response"');
  });

  test("fails when dependencies are missing and exposes command help", async () => {
    const missingReader = await execute(
      ["projects", "list", "--workspace", "100"],
      {
        environment: { ASANA_CLI_TOKEN: "valid-token" },
        identity,
      },
    );
    expect(missingReader.exitCode).toBe(6);

    const rootHelp = await execute(["--help"], { environment: {}, identity });
    const listHelp = await execute(["projects", "list", "--help"], {
      environment: {},
      identity,
    });
    expect(rootHelp.stdout).toContain("projects");
    expect(listHelp.stdout).toContain("--workspace");
    expect(listHelp.stdout).toContain("--max");
    expect(listHelp.stdout).toContain("--all");
  });
});

describe("workspaces list command", () => {
  const identity = new InMemoryIdentity(ok({ gid: "123", name: "Ada" }));

  test("lists workspaces and renders a human-readable table", async () => {
    const reader = new InMemoryWorkspaceReader([
      ok({ workspaces: [{ gid: "1", name: "Acme" }] }),
    ]);
    const result = await execute(["workspaces", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: reader,
    });
    expect(result).toEqual({
      stdout: "gid  name\n1    Acme\n",
      stderr: "",
      exitCode: 0,
    });
  });

  test("outputs stable JSON", async () => {
    const reader = new InMemoryWorkspaceReader([
      ok({ workspaces: [{ gid: "1", name: "Acme" }] }),
    ]);
    const result = await execute(["workspaces", "list", "--json"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: reader,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      '{"data":[{"gid":"1","name":"Acme"}],"meta":{}}\n',
    );
  });

  test("fetches multiple pages exactly once and combines them in API order", async () => {
    const reader = new InMemoryWorkspaceReader([
      ok({ workspaces: [{ gid: "1", name: "Acme" }], nextOffset: "page-2" }),
      ok({ workspaces: [{ gid: "2", name: "Umbrella Corp" }] }),
    ]);
    const result = await execute(["workspaces", "list", "--json"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: reader,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      data: [
        { gid: "1", name: "Acme" },
        { gid: "2", name: "Umbrella Corp" },
      ],
      meta: {},
    });
    expect(reader.calls).toEqual([
      { limit: 100 },
      { limit: 100, offset: "page-2" },
    ]);
  });

  test("rejects a non-advancing pagination offset instead of looping", async () => {
    const reader = new InMemoryWorkspaceReader([
      ok({ workspaces: [{ gid: "1", name: "Acme" }], nextOffset: "page-2" }),
      ok({
        workspaces: [{ gid: "2", name: "Umbrella Corp" }],
        nextOffset: "page-2",
      }),
    ]);
    const result = await execute(["workspaces", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: reader,
    });
    expect(result.exitCode).toBe(4);
    expect(reader.calls).toHaveLength(2);
  });

  test("rejects a missing token before any reader call", async () => {
    const reader = new InMemoryWorkspaceReader([]);
    const result = await execute(["workspaces", "list"], {
      environment: {},
      identity,
      workspaceReader: reader,
    });
    expect(result.exitCode).toBe(3);
    expect(reader.calls).toHaveLength(0);
  });

  test("maps API and retry exhaustion failures to their exit codes", async () => {
    const api = await execute(["workspaces", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: new InMemoryWorkspaceReader([
        err({ kind: "api", message: "body with secret", status: 500 }),
      ]),
    });
    expect(api.exitCode).toBe(4);
    expect(api.stderr).not.toContain("secret");

    const exhausted = await execute(["workspaces", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: new InMemoryWorkspaceReader([
        err({ kind: "rate_limit", message: "secret", status: 429 }),
      ]),
    });
    expect(exhausted.exitCode).toBe(5);
  });

  test("fails with an internal error when the workspace reader dependency is missing", async () => {
    const result = await execute(["workspaces", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
    });
    expect(result.exitCode).toBe(6);
  });

  test("rejects the global --fields option, which this command does not support", async () => {
    const reader = new InMemoryWorkspaceReader([]);
    const result = await execute(["workspaces", "list", "--fields", "gid"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: reader,
    });
    expect(result.exitCode).toBe(2);
    expect(reader.calls).toHaveLength(0);
  });

  test("does not write configuration or use any writer dependency", async () => {
    const reader = new InMemoryWorkspaceReader([
      ok({ workspaces: [{ gid: "1", name: "Acme" }] }),
    ]);
    const result = await execute(["workspaces", "list"], {
      environment: { ASANA_CLI_TOKEN: "valid-token" },
      identity,
      workspaceReader: reader,
      get configuration(): never {
        throw new Error("configuration accessed");
      },
      taskWriter: {
        updateTask: async () => {
          throw new Error("task writer called");
        },
      },
      commentWriter: {
        getCommentReplyTarget: async () => {
          throw new Error("comment lookup called");
        },
        createTaskComment: async () => {
          throw new Error("comment writer called");
        },
      },
    });
    expect(result.exitCode).toBe(0);
  });

  test("root help lists the workspaces command and its list subcommand is discoverable", async () => {
    const rootHelp = await execute(["--help"], {
      environment: {},
      identity,
    });
    expect(rootHelp.stdout).toContain("workspaces");

    const workspacesHelp = await execute(["workspaces", "--help"], {
      environment: {},
      identity,
    });
    expect(workspacesHelp.exitCode).toBe(0);
    expect(workspacesHelp.stdout).toContain("list");
    expect(workspacesHelp.stdout).toContain(
      "list workspaces visible to the authenticated user",
    );
  });
});

describe("tasks comment --fields", () => {
  const commentIdentity = new InMemoryIdentity(
    ok({ gid: "1001", name: "Ada" }),
  );

  test.each([
    [["--fields", "gid,text", "tasks", "comment", "123", "hi"]],
    [["tasks", "comment", "123", "hi", "--fields", "gid,text"]],
  ])("forwards the selected comment fields for %o", async (argv) => {
    const writer = new InMemoryCommentWriter();
    const result = await execute(argv, {
      environment: { ASANA_CLI_TOKEN: "secret" },
      identity: commentIdentity,
      commentWriter: writer,
    });

    expect(result.exitCode).toBe(0);
    expect(writer.lastFields).toEqual(["gid", "text"]);
  });

  test("rejects malformed comment fields before writing", async () => {
    const writer = new InMemoryCommentWriter();
    const result = await execute(
      ["--fields", ",", "tasks", "comment", "123", "hi"],
      { environment: {}, identity: commentIdentity, commentWriter: writer },
    );

    expect(result.exitCode).toBe(2);
    expect(writer.lastFields).toBeUndefined();
  });
});

describe("tasks create --fields", () => {
  const creatorIdentity = new InMemoryIdentity(
    ok({ gid: "1001", name: "Ada" }),
  );

  test("passes selected fields to the creator for a subtask", async () => {
    const created = { gid: "77", name: "Child" };
    const creator = new InMemoryTaskCreator(ok(created));
    const result = await execute(
      [
        "--json",
        "--fields",
        "name",
        "tasks",
        "create",
        "--name",
        "Child",
        "--parent",
        "9",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity: creatorIdentity,
        taskCreator: creator,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(creator.calls[0]?.fields).toEqual(["name"]);
    expect(JSON.parse(result.stdout).data).toEqual(created);
  });

  test("passes selected fields to the creator for a project task", async () => {
    const creator = new InMemoryTaskCreator(
      ok({ gid: "77", due_on: "2026-08-15" }),
    );
    const result = await execute(
      [
        "tasks",
        "create",
        "--name",
        "Task",
        "--project",
        "5",
        "--fields",
        "due_on",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity: creatorIdentity,
        taskCreator: creator,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(creator.calls[0]?.fields).toEqual(["due_on"]);
  });

  test("passes selected fields to staged creation writes", async () => {
    const creator = new InMemoryTaskCreator(ok({ gid: "77", name: "Task" }));
    const writer = new StagedTaskWriter([ok({ gid: "77", name: "Task" })]);
    const result = await execute(
      [
        "--fields",
        "name",
        "tasks",
        "create",
        "--name",
        "Task",
        "--parent",
        "9",
        "--assignee",
        "4242",
      ],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity: creatorIdentity,
        taskCreator: creator,
        taskWriter: writer,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(writer.calls[0]?.fields).toEqual(["name"]);
  });

  test("sends no fields when --fields is omitted", async () => {
    const creator = new InMemoryTaskCreator(ok({ gid: "77", name: "Task" }));
    const result = await execute(
      ["tasks", "create", "--name", "Task", "--parent", "9"],
      {
        environment: { ASANA_CLI_TOKEN: "secret" },
        identity: creatorIdentity,
        taskCreator: creator,
      },
    );

    expect(result.exitCode).toBe(0);
    expect(creator.calls[0]?.fields).toBeUndefined();
  });

  test("rejects malformed --fields before creating anything", async () => {
    const creator = new InMemoryTaskCreator(ok({ gid: "77", name: "Task" }));
    const result = await execute(
      ["--fields", " ", "tasks", "create", "--name", "Task", "--parent", "9"],
      { environment: {}, identity: creatorIdentity, taskCreator: creator },
    );

    expect(result.exitCode).toBe(2);
    expect(creator.calls).toHaveLength(0);
  });
});

describe("skill commands", () => {
  const temporaryDirectories: string[] = [];
  const identity = new InMemoryIdentity(ok({ gid: "123", name: "Ada" }));

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  const dependencies = async (): Promise<ExecuteDependencies> => {
    const root = await mkdtemp(join(tmpdir(), "asana-cli-skill-command-"));
    temporaryDirectories.push(root);
    return {
      environment: {},
      identity,
      configuration: {
        cwd: join(root, "project"),
        home: join(root, "home"),
        environment: {},
      },
    };
  };

  test("keeps the complete diagnostic JSON payload unstyled", async () => {
    const commandDependencies = await dependencies();
    const result = await execute(["--json", "skill", "list"], {
      ...commandDependencies,
      stdoutIsTTY: true,
    });

    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    const envelope = JSON.parse(result.stdout) as {
      data: unknown;
      meta: Record<string, never>;
    };
    expect(envelope.meta).toEqual({});
    expect(envelope.data).toEqual(
      SKILL_AGENTS.map((agent) => ({
        agent: agent.name,
        global: {
          path: join(
            commandDependencies.configuration?.home ?? "",
            agent.globalDirectory,
            "asana-cli",
            "SKILL.md",
          ),
          status: "absent",
        },
        local: {
          path: join(
            commandDependencies.configuration?.cwd ?? "",
            agent.localDirectory,
            "asana-cli",
            "SKILL.md",
          ),
          status: "absent",
        },
      })),
    );
    expect(result.stdout).not.toContain("\u001B[");
  });

  test("renders the visual list with terminal colors and no diagnostics", async () => {
    const result = await execute(["skill", "list"], {
      ...(await dependencies()),
      stdoutIsTTY: true,
    });

    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toStartWith(
      "\u001B[1mAvailable agents:\u001B[22m\n\n",
    );
    expect(result.stdout).toContain(
      "  claude-code\n" +
        "    \u001B[2mClaude Code skill for Asana CLI\u001B[22m\n" +
        "    \u001B[2m[not installed]\u001B[22m",
    );
    expect(result.stdout).not.toMatch(/\/(home|project)\//);
    expect(result.stdout).not.toMatch(/\b(absent|current|outdated)\b/);
  });

  test("installs a stamped skill into the local project", async () => {
    const commandDependencies = await dependencies();
    const result = await execute(
      ["skill", "install", "universal", "--local", "--json"],
      commandDependencies,
    );

    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    const path = join(
      commandDependencies.configuration?.cwd ?? "",
      ".agents",
      "skills",
      "asana-cli",
      "SKILL.md",
    );
    expect(await readFile(path, "utf8")).toBe(bundledInstallationContents());
    expect(JSON.parse(result.stdout)).toMatchObject({
      data: {
        agent: "universal",
        scope: "local",
        path,
        action: "installed",
      },
      meta: {},
    });
  });

  test("updates and uninstalls one skill with human and JSON output", async () => {
    let updateChecks = 0;
    const commandDependencies = {
      ...(await dependencies()),
      checkForUpdate: async () => {
        updateChecks += 1;
        return undefined;
      },
    };
    const path = join(
      commandDependencies.configuration?.cwd ?? "",
      ".agents",
      "skills",
      "asana-cli",
      "SKILL.md",
    );
    const installed = await execute(
      ["skill", "install", "universal", "--local"],
      commandDependencies,
    );
    expect(installed).toEqual({
      stdout: `installed universal skill (local): ${path}\n`,
      stderr: "",
      exitCode: 0,
    });

    await writeFile(path, "legacy installation\n");
    for (const action of ["update", "uninstall"]) {
      const refused = await execute(
        ["skill", action, "universal", "--local", "--json"],
        commandDependencies,
      );
      expect(refused.exitCode).toBe(2);
      expect(JSON.parse(refused.stderr)).toMatchObject({
        error: {
          code: "invalid_state",
          message: expect.stringContaining("foreign"),
        },
      });
    }
    expect(await readFile(path, "utf8")).toBe("legacy installation\n");

    const updated = await execute(
      ["skill", "update", "universal", "--local", "--force", "--json"],
      commandDependencies,
    );
    expect(updated).toEqual({
      stdout: `${JSON.stringify({ data: { agent: "universal", scope: "local", path, action: "updated" }, meta: {} })}\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(await readFile(path, "utf8")).toBe(bundledInstallationContents());

    expect(
      await execute(
        ["skill", "update", "universal", "--local"],
        commandDependencies,
      ),
    ).toMatchObject({ exitCode: 0, stderr: "" });

    await writeFile(path, "customized skill\n");
    const removed = await execute(
      ["skill", "uninstall", "universal", "--local", "--force"],
      commandDependencies,
    );
    expect(removed).toEqual({
      stdout: `uninstalled universal skill (local): ${path}\n`,
      stderr: "",
      exitCode: 0,
    });
    expect(updateChecks).toBe(0);
  });

  test.each([false, true])(
    "reports prior updates on a bulk failure (JSON %s)",
    async (json) => {
      const commandDependencies = await dependencies();
      const root = commandDependencies.configuration?.cwd ?? "";
      const path = join(root, ".claude", "skills", "asana-cli", "SKILL.md");
      const failingPath = join(root, ".agents");
      await execute(
        ["skill", "install", "claude-code", "--local"],
        commandDependencies,
      );
      await writeFile(path, "legacy installation\n");
      await writeFile(failingPath, "blocks traversal\n");
      const checkpoints: unknown[] = [];
      const result = await execute(
        [
          "skill",
          "update",
          "all",
          "--local",
          "--force",
          ...(json ? ["--json"] : []),
        ],
        {
          ...commandDependencies,
          onWriteProgress: (...checkpoint) => checkpoints.push(checkpoint),
        },
      );
      expect(result.exitCode).toBe(1);
      expect(await readFile(path, "utf8")).toBe(bundledInstallationContents());
      const updated = [
        { agent: "claude-code", scope: "local", path, action: "updated" },
      ];
      expect(checkpoints).toEqual([
        [
          { updated: [] },
          "update_skill",
          json,
          expect.objectContaining({
            target: { path, agents: ["claude-code"], scope: "local" },
          }),
        ],
        [{ updated }, "finalize", json, undefined],
        [
          { updated },
          "update_skill",
          json,
          expect.objectContaining({ pendingWrite: false }),
        ],
      ]);
      expect(result.stderr).toContain("partial write: update_skill:");
      expect(result.stderr).toContain(failingPath);
      if (json) {
        expect(JSON.parse(result.stdout)).toMatchObject({
          data: {
            completed: { updated },
            failed: "update_skill",
            message: expect.stringContaining(failingPath),
          },
          meta: {
            partial: true,
            error: {
              code: "internal_error",
              outcome: "failed",
              retryable: false,
            },
            target: {
              path: join(failingPath, "skills", "asana-cli", "SKILL.md"),
              agents: ["codex", "universal"],
              scope: "local",
            },
          },
        });
      } else {
        expect(result.stdout).toBe(
          `completed updated: ${JSON.stringify(updated)}\nfailed: update_skill\n`,
        );
      }
    },
  );

  test("reports state and agent errors as JSON on stderr", async () => {
    const commandDependencies = await dependencies();
    const installed = await execute(
      ["skill", "install", "claude-code", "--local"],
      commandDependencies,
    );
    expect(installed.exitCode).toBe(0);

    expect(
      await execute(
        ["skill", "install", "claude-code", "--local"],
        commandDependencies,
      ),
    ).toEqual({
      stdout: "",
      stderr:
        "error: The asana-cli skill is already installed; use --force to replace it\n",
      exitCode: 2,
    });

    const duplicate = await execute(
      ["skill", "install", "claude-code", "--local", "--json"],
      commandDependencies,
    );
    expect(duplicate).toMatchObject({ stdout: "", exitCode: 2 });
    expect(JSON.parse(duplicate.stderr)).toMatchObject({
      error: { code: "invalid_state" },
    });

    const unknown = await execute(
      ["skill", "install", "other", "--local", "--json"],
      commandDependencies,
    );
    expect(unknown).toMatchObject({ stdout: "", exitCode: 2 });
    expect(JSON.parse(unknown.stderr)).toMatchObject({
      error: {
        code: "invalid_usage",
        retryable: false,
        allowed_values: SKILL_AGENTS.map(({ name }) => name),
      },
    });
  });
});

describe("bounded list continuation", () => {
  test.each([
    {
      argv: ["tasks", "list", "--section", "42", "--assignee", "17"],
      fields: ["--fields", "gid"],
      field: "tasks",
    },
    {
      argv: ["tasks", "comments", "42"],
      fields: ["--fields", "gid"],
      field: "stories",
    },
    {
      argv: ["tasks", "attachments", "42"],
      fields: ["--fields", "gid"],
      field: "attachments",
    },
    {
      argv: ["projects", "list", "--workspace", "42"],
      fields: [],
      field: "projects",
    },
    {
      argv: ["projects", "sections", "42"],
      fields: ["--fields", "gid"],
      field: "sections",
    },
    {
      argv: ["projects", "custom-fields", "42"],
      fields: ["--fields", "gid"],
      field: "settings",
    },
  ] as const)(
    "resumes $field from the printed command",
    async ({ argv, fields }) => {
      const nextOffset = "next/+='example";
      const calls: Array<{ limit: number; offset?: string }> = [];
      const read = <Key extends string>(
        key: Key,
        options: { limit: number; offset?: string },
      ) => {
        calls.push(options);
        const firstPage = options.offset === "previous";
        const item = {
          gid: firstPage ? "1" : "2",
          name: "Example",
          completed: false,
          assignee: { gid: "17" },
          resource_subtype: "comment_added",
        };
        return ok({
          ...({ [key]: [item] } as Record<Key, (typeof item)[]>),
          ...(firstPage ? { nextOffset } : {}),
        });
      };
      const readTasks: TaskListGateway["getSectionTasks"] = async (
        _token,
        _gid,
        options,
      ) => read("tasks", options);
      const dependencies: ExecuteDependencies = {
        environment: { ASANA_CLI_TOKEN: "test-token" },
        identity: new InMemoryIdentity(ok({ gid: "17", name: "Ada" })),
        taskListReader: {
          getSectionTasks: readTasks,
          getProjectTasks: readTasks,
          getTaskSubtasks: readTasks,
        },
        commentReader: {
          getTaskStories: async (_token, _id, options) =>
            read("stories", options),
        },
        attachmentReader: {
          listTaskAttachments: async (_token, _id, options) =>
            read("attachments", options),
          getAttachment: async () => {
            throw new Error("unexpected attachment lookup");
          },
        },
        projectReader: {
          listProjects: async (_token, _gid, options) =>
            read("projects", options),
        },
        projectSectionReader: {
          listProjectSections: async (request) => read("sections", request),
        },
        projectCustomFieldSettingReader: {
          listProjectCustomFieldSettings: async (request) =>
            read("settings", request),
        },
      };

      const first = await execute(
        [...argv, ...fields, "--max", "1", "--all", "--offset", "previous"],
        dependencies,
      );
      expect(first.exitCode).toBe(0);
      const continuationArgs = [
        ...argv,
        "--max",
        "1",
        "--all",
        ...fields,
        `--offset=${nextOffset}`,
      ];
      const command = `asana-cli ${continuationArgs.slice(0, -1).join(" ")} '--offset=next/+='${"\\'"}'example'`;
      expect(first.stderr).toBe(
        `Scan limit reached. Run the following command for the next page.\n${command}\n`,
      );
      const resumed = await execute(
        [...continuationArgs, "--json"],
        dependencies,
      );
      expect(resumed.exitCode).toBe(0);
      expect(resumed.stderr).toBe("");
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        data: [{ gid: "2" }],
        meta: {
          scanned: 1,
          returned: 1,
          scan_truncated: false,
          has_more: false,
        },
      });
      expect(calls.map(({ limit, offset }) => ({ limit, offset }))).toEqual([
        { limit: 1, offset: "previous" },
        { limit: 1, offset: nextOffset },
      ]);
    },
  );
});
