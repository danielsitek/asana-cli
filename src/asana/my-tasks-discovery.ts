import { z } from "zod";
import type {
  DiscoveredMyTaskSections,
  DiscoveredMyTasks,
  DiscoveryError,
  MyTaskSectionsDiscoveryGateway,
} from "../config/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { type AsanaHttpTransport } from "./http-transport.ts";
import { isDigitOnlyGid } from "./response-validation.ts";

const userTaskListDiscoverySchema = z
  .object({
    data: z
      .object({
        gid: z.string(),
        workspace: z.object({ gid: z.string() }).passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const sectionsDiscoverySchema = z
  .object({
    data: z.array(
      z.object({ gid: z.string(), name: z.string() }).passthrough(),
    ),
    next_page: z.nullable(z.unknown()).optional(),
  })
  .passthrough();

const enumOptionDiscoverySchema = z
  .object({
    gid: z.custom<string>(isDigitOnlyGid),
    name: z.string(),
    enabled: z.boolean(),
  })
  .passthrough();

const customFieldsDiscoverySchema = z
  .object({
    data: z.array(
      z
        .object({
          custom_field: z
            .object({
              gid: z.string(),
              name: z.string(),
              resource_subtype: z.string(),
              is_value_read_only: z.boolean(),
              enum_options: z.array(enumOptionDiscoverySchema).optional(),
            })
            .passthrough(),
        })
        .passthrough(),
    ),
    next_page: z.nullable(z.unknown()).optional(),
  })
  .passthrough();

const discoveredUserTaskListGid = (
  data: z.infer<typeof userTaskListDiscoverySchema>["data"],
  workspaceGid: string,
): Result<string, DiscoveryError> =>
  data.workspace.gid === workspaceGid
    ? ok(data.gid)
    : err({
        kind: "invalid_response",
        message: `Returned user task list workspace GID ${data.workspace.gid} does not match requested workspace GID ${workspaceGid}`,
      });

const discoveredSections = (
  data: z.infer<typeof sectionsDiscoverySchema>["data"],
): DiscoveredMyTaskSections["sections"] =>
  data.map(({ gid, name }) => ({ gid, name }));

const discoveredCustomFields = (
  data: z.infer<typeof customFieldsDiscoverySchema>["data"],
): Result<DiscoveredMyTasks["customFields"], DiscoveryError> => {
  const customFields: DiscoveredMyTasks["customFields"][number][] = [];
  for (const setting of data) {
    const field = setting.custom_field;
    const base = {
      gid: field.gid,
      name: field.name,
      isReadOnly: field.is_value_read_only,
    };
    if (field.resource_subtype === "number") {
      customFields.push({ ...base, resourceSubtype: "number" });
      continue;
    }
    if (field.resource_subtype === "enum") {
      if (field.enum_options === undefined) {
        return err({
          kind: "invalid_response",
          message: `Asana returned enum custom field ${field.gid} without enum_options`,
        });
      }
      customFields.push({
        ...base,
        resourceSubtype: "enum",
        enumOptions: field.enum_options.map(({ gid, name, enabled }) => ({
          gid,
          name,
          enabled,
        })),
      });
      continue;
    }
    customFields.push({
      ...base,
      resourceSubtype: "unsupported",
      originalResourceSubtype: field.resource_subtype,
    });
  }
  return ok(customFields);
};

export async function discoverMyTaskSections(
  transport: AsanaHttpTransport,
  token: string,
  workspaceGid: string,
): Promise<Result<DiscoveredMyTaskSections, DiscoveryError>> {
  const utlResult = await transport.request(
    token,
    "users/me/user_task_list",
    {
      method: "GET",
      searchParams: {
        workspace: workspaceGid,
        opt_fields: "gid,workspace.gid",
      },
    },
    userTaskListDiscoverySchema,
  );
  if (!utlResult.ok) return utlResult;
  const utlGid = discoveredUserTaskListGid(utlResult.value.data, workspaceGid);
  if (!utlGid.ok) return utlGid;

  const sectionsResult = await transport.request(
    token,
    `projects/${utlGid.value}/sections`,
    {
      method: "GET",
      searchParams: { limit: "100", opt_fields: "gid,name" },
    },
    sectionsDiscoverySchema,
  );
  if (!sectionsResult.ok) return sectionsResult;
  if (
    sectionsResult.value.next_page !== null &&
    sectionsResult.value.next_page !== undefined
  ) {
    return err({
      kind: "invalid_response",
      message: "Asana returned more than 100 sections; next_page is present",
    });
  }

  return ok({
    userTaskListGid: utlGid.value,
    sections: discoveredSections(sectionsResult.value.data),
  });
}

export async function discoverMyTasks(
  transport: AsanaHttpTransport,
  reader: MyTaskSectionsDiscoveryGateway,
  token: string,
  workspaceGid: string,
): Promise<Result<DiscoveredMyTasks, DiscoveryError>> {
  const sections = await reader.discoverMyTaskSections(token, workspaceGid);
  if (!sections.ok) return sections;
  const utlGid = sections.value.userTaskListGid;

  const customFieldsResult = await transport.request(
    token,
    `projects/${utlGid}/custom_field_settings`,
    {
      method: "GET",
      searchParams: {
        limit: "100",
        opt_fields:
          "custom_field.gid,custom_field.name,custom_field.resource_subtype,custom_field.is_value_read_only,custom_field.enum_options.gid,custom_field.enum_options.name,custom_field.enum_options.enabled",
      },
    },
    customFieldsDiscoverySchema,
  );
  if (!customFieldsResult.ok) return customFieldsResult;
  if (
    customFieldsResult.value.next_page !== null &&
    customFieldsResult.value.next_page !== undefined
  ) {
    return err({
      kind: "invalid_response",
      message:
        "Asana returned more than 100 custom field settings; next_page is present",
    });
  }
  const customFields = discoveredCustomFields(customFieldsResult.value.data);
  if (!customFields.ok) return customFields;

  return ok({
    userTaskListGid: utlGid,
    sections: sections.value.sections,
    customFields: customFields.value,
  });
}
