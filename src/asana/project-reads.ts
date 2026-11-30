import { z } from "zod";
import type {
  Project,
  ProjectListError,
  ProjectListItem,
  ProjectReadError,
  ProjectSection,
  ProjectCustomFieldSetting,
} from "../projects/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { projectFields } from "../utils/project-fields.ts";
import {
  type AsanaHttpTransport,
  type HttpRequestOptions,
} from "./http-transport.ts";
import { hasOwn, isDigitOnlyGid, isRecord } from "./response-validation.ts";
import { mapResourceError } from "./resource-errors.ts";

const projectMatchesFields = (
  value: unknown,
  fields: readonly string[],
): boolean => {
  if (!isRecord(value)) return false;
  const requested = projectFields(value, fields);
  return (
    requested.found &&
    (!hasOwn(value, "gid") || isDigitOnlyGid(value.gid)) &&
    (!hasOwn(value, "name") || typeof value.name === "string") &&
    (!hasOwn(value, "archived") || typeof value.archived === "boolean")
  );
};

const buildProjectSchema = (fields: readonly string[]): z.ZodType<Project> =>
  z.custom<Project>((value) => projectMatchesFields(value, fields));

const buildProjectSectionSchema = (
  fields: readonly string[],
): z.ZodType<ProjectSection> =>
  z
    .custom<ProjectSection>((value) => projectMatchesFields(value, fields))
    .transform((value) => {
      const selected = projectFields(value, fields);
      return selected.found ? selected.value : value;
    });

const enumOptionIsValid = (value: unknown): boolean =>
  isRecord(value) &&
  (!hasOwn(value, "gid") || isDigitOnlyGid(value.gid)) &&
  (!hasOwn(value, "name") || typeof value.name === "string") &&
  (!hasOwn(value, "enabled") || typeof value.enabled === "boolean");

const nullableStringIsValid = (value: unknown): boolean =>
  value === null || typeof value === "string";

const OPTIONAL_CUSTOM_FIELD_DEFINITION_FIELDS = new Set([
  "currency_code",
  "custom_label",
  "custom_label_position",
  "enum_options",
  "format",
  "precision",
]);

const customFieldIsValid = (value: unknown): boolean =>
  isRecord(value) &&
  (!hasOwn(value, "gid") || isDigitOnlyGid(value.gid)) &&
  (!hasOwn(value, "name") || typeof value.name === "string") &&
  (!hasOwn(value, "resource_subtype") ||
    typeof value.resource_subtype === "string") &&
  (!hasOwn(value, "format") || typeof value.format === "string") &&
  (!hasOwn(value, "precision") ||
    (typeof value.precision === "number" &&
      Number.isInteger(value.precision) &&
      value.precision >= 0)) &&
  (!hasOwn(value, "currency_code") ||
    nullableStringIsValid(value.currency_code)) &&
  (!hasOwn(value, "custom_label") ||
    nullableStringIsValid(value.custom_label)) &&
  (!hasOwn(value, "custom_label_position") ||
    nullableStringIsValid(value.custom_label_position)) &&
  (!hasOwn(value, "enum_options") ||
    (Array.isArray(value.enum_options) &&
      value.enum_options.every(enumOptionIsValid)));

const applicableCustomFieldSettingFields = (
  value: Record<string, unknown>,
  fields: readonly string[],
): readonly string[] => {
  const customField = value.custom_field;
  if (!isRecord(customField)) return fields;
  return fields.filter((field) => {
    const [parent, definitionField] = field.split(".");
    return !(
      parent === "custom_field" &&
      definitionField !== undefined &&
      OPTIONAL_CUSTOM_FIELD_DEFINITION_FIELDS.has(definitionField) &&
      !hasOwn(customField, definitionField)
    );
  });
};

const customFieldSettingMatchesFields = (
  value: unknown,
  fields: readonly string[],
): boolean =>
  isRecord(value) &&
  projectFields(value, applicableCustomFieldSettingFields(value, fields))
    .found &&
  (!hasOwn(value, "gid") || isDigitOnlyGid(value.gid)) &&
  (!hasOwn(value, "is_important") || typeof value.is_important === "boolean") &&
  (!hasOwn(value, "custom_field") || customFieldIsValid(value.custom_field));

const buildProjectCustomFieldSettingSchema = (
  fields: readonly string[],
): z.ZodType<ProjectCustomFieldSetting> =>
  z
    .custom<ProjectCustomFieldSetting>((value) =>
      customFieldSettingMatchesFields(value, fields),
    )
    .transform((value) => {
      const selected = projectFields(
        value,
        applicableCustomFieldSettingFields(value, fields),
      );
      return selected.found ? selected.value : value;
    });

const projectSchema = z
  .custom<ProjectListItem>(
    (value) =>
      isRecord(value) &&
      isDigitOnlyGid(value.gid) &&
      typeof value.name === "string",
  )
  .transform(
    (value): ProjectListItem => ({ gid: value.gid, name: value.name }),
  );

const projectsPageSchema = z.object({
  data: z.array(projectSchema),
  next_page: z
    .object({ offset: z.string().min(1) })
    .passthrough()
    .nullable()
    .optional(),
});

type ProjectMetadataPageRequest = Readonly<{
  token: string;
  projectGid: string;
  limit: number;
  offset?: string;
  fields: readonly string[];
}>;

type ProjectMetadataCollection = Readonly<{
  path: string;
  pageName: string;
}>;

const prepareProjectMetadataPageRequest = (
  request: ProjectMetadataPageRequest,
  collection: ProjectMetadataCollection,
): Result<
  Readonly<{
    token: string;
    path: string;
    options: HttpRequestOptions;
  }>,
  ProjectReadError
> => {
  if (!isDigitOnlyGid(request.projectGid)) {
    return err({
      kind: "invalid_response",
      message: "Project GID must contain digits only",
    });
  }
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 100
  ) {
    return err({
      kind: "invalid_response",
      message: `${collection.pageName} page limit must be between 1 and 100`,
    });
  }
  return ok({
    token: request.token,
    path: `projects/${request.projectGid}/${collection.path}`,
    options: {
      method: "GET",
      searchParams: {
        limit: String(request.limit),
        opt_fields: request.fields.join(","),
        ...(request.offset === undefined ? {} : { offset: request.offset }),
      },
    },
  });
};

const projectMetadataNextOffset = (
  page: Readonly<{
    next_page?: Readonly<{ offset: string }> | null | undefined;
  }>,
): Readonly<{ nextOffset?: string }> =>
  page.next_page?.offset === undefined
    ? {}
    : { nextOffset: page.next_page.offset };

export async function listProjects(
  transport: AsanaHttpTransport,
  token: string,
  workspaceGid: string,
  options: Readonly<{ limit: number; offset?: string }>,
): Promise<
  Result<
    Readonly<{ projects: readonly ProjectListItem[]; nextOffset?: string }>,
    ProjectListError
  >
> {
  if (!isDigitOnlyGid(workspaceGid)) {
    return err({
      kind: "invalid_response",
      message: "Workspace GID must contain digits only",
    });
  }
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  ) {
    return err({
      kind: "invalid_response",
      message: "Project page limit must be between 1 and 100",
    });
  }

  const result = await transport.request(
    token,
    `workspaces/${workspaceGid}/projects`,
    {
      method: "GET",
      searchParams: {
        limit: String(options.limit),
        opt_fields: "gid,name",
        ...(options.offset === undefined ? {} : { offset: options.offset }),
      },
    },
    projectsPageSchema,
  );
  if (!result.ok) return result;
  return ok({
    projects: result.value.data,
    ...(result.value.next_page?.offset === undefined
      ? {}
      : { nextOffset: result.value.next_page.offset }),
  });
}

export async function getProject(
  transport: AsanaHttpTransport,
  request: Readonly<{
    token: string;
    projectGid: string;
    fields: readonly string[];
  }>,
): Promise<Result<Project, ProjectReadError>> {
  const { token, projectGid, fields } = request;
  if (!isDigitOnlyGid(projectGid)) {
    return err({
      kind: "invalid_response",
      message: "Project GID must contain digits only",
    });
  }

  const result = await transport.request(
    token,
    `projects/${projectGid}`,
    { method: "GET", searchParams: { opt_fields: fields.join(",") } },
    z.object({ data: buildProjectSchema(fields) }),
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Project not found"));
  }
  const selected = projectFields(result.value.data, fields);
  return selected.found
    ? ok(selected.value)
    : err({
        kind: "invalid_response",
        message: "Asana returned an invalid response",
      });
}

export async function listProjectSections(
  transport: AsanaHttpTransport,
  request: ProjectMetadataPageRequest,
): Promise<
  Result<
    Readonly<{ sections: readonly ProjectSection[]; nextOffset?: string }>,
    ProjectReadError
  >
> {
  const prepared = prepareProjectMetadataPageRequest(request, {
    path: "sections",
    pageName: "Project section",
  });
  if (!prepared.ok) return prepared;

  const result = await transport.request(
    prepared.value.token,
    prepared.value.path,
    prepared.value.options,
    z.object({
      data: z.array(buildProjectSectionSchema(request.fields)),
      next_page: z
        .object({ offset: z.string().min(1) })
        .passthrough()
        .nullable()
        .optional(),
    }),
  );
  if (!result.ok) {
    return err(mapResourceError(result.error, "Project not found"));
  }
  return ok({
    sections: result.value.data,
    ...projectMetadataNextOffset(result.value),
  });
}

export async function listProjectCustomFieldSettings(
  transport: AsanaHttpTransport,
  request: ProjectMetadataPageRequest,
): Promise<
  Result<
    Readonly<{
      settings: readonly ProjectCustomFieldSetting[];
      nextOffset?: string;
    }>,
    ProjectReadError
  >
> {
  const prepared = prepareProjectMetadataPageRequest(request, {
    path: "custom_field_settings",
    pageName: "Project custom field setting",
  });
  if (!prepared.ok) return prepared;

  const result = await transport.request(
    prepared.value.token,
    prepared.value.path,
    prepared.value.options,
    z.object({
      data: z.array(buildProjectCustomFieldSettingSchema(request.fields)),
      next_page: z
        .object({ offset: z.string().min(1) })
        .passthrough()
        .nullable()
        .optional(),
    }),
  );
  if (!result.ok)
    return err(mapResourceError(result.error, "Project not found"));
  return ok({
    settings: result.value.data,
    ...projectMetadataNextOffset(result.value),
  });
}
