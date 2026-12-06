import { homedir } from "node:os";
import { join } from "node:path";

import { AsanaHttpClient } from "./asana/index.ts";
import { AsanaAttachmentWriter } from "./asana/attachment-writes.ts";
import { execute } from "./cli/index.ts";
import { checkForUpdate } from "./update/index.ts";

import { checkoutVersion } from "./version.ts";

declare const __APP_VERSION__: string | undefined;

const version =
  typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : checkoutVersion();
const client = new AsanaHttpClient();
const attachmentWriter = new AsanaAttachmentWriter();
const updateChecksEnabled =
  process.stderr.isTTY === true &&
  process.env.ASANA_CLI_DISABLE_UPDATE_CHECK !== "1";
const result = await execute(Bun.argv.slice(2), {
  environment: process.env,
  stdoutIsTTY: process.stdout.isTTY === true,
  identity: client,
  taskReader: client,
  taskTargetReader: client,
  taskCreator: client,
  taskWriter: client,
  taskParentWriter: client,
  taskProjectWriter: client,
  taskSectionWriter: client,
  taskListReader: client,
  attachmentReader: client,
  attachmentWriter,
  commentReader: client,
  commentWriter: client,
  workspaceReader: client,
  projectReader: client,
  projectDetailReader: client,
  projectSectionReader: client,
  projectCustomFieldSettingReader: client,
  discovery: client,
  myTaskSectionsDiscovery: client,
  configuration: {
    cwd: process.cwd(),
    home: homedir(),
    environment: process.env,
  },
  version,
  ...(updateChecksEnabled
    ? {
        checkForUpdate: () =>
          checkForUpdate({
            currentVersion: version,
            cacheDirectory: join(
              process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
              "asana-cli",
            ),
          }),
      }
    : {}),
});

process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
