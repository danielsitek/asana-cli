import { z } from "zod";
import { type Task } from "../tasks/index.ts";
import { projectFields } from "../utils/project-fields.ts";
import {
  hasOwn,
  isDigitOnlyGid,
  isRecord,
  knownTaskFieldsAreValid,
} from "./response-validation.ts";

const assigneeFieldsOf = (fields: readonly string[]): ReadonlySet<string> =>
  new Set(
    fields
      .filter((field) => field === "assignee.gid" || field === "assignee.name")
      .map((field) => field.slice("assignee.".length)),
  );

const taskMatchesFields = (
  value: unknown,
  fields: readonly string[],
): boolean => {
  const requestedTopLevelFields = new Set(
    fields.map((field) => field.split(".", 1)[0] ?? field),
  );
  return (
    isRecord(value) &&
    [...requestedTopLevelFields].every((field) => hasOwn(value, field)) &&
    knownTaskFieldsAreValid(value, assigneeFieldsOf(fields))
  );
};

export const buildTaskSchema = (fields: readonly string[]): z.ZodType<Task> =>
  z.custom<Task>((value) => taskMatchesFields(value, fields));

const projectTaskFields = (
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> | undefined => {
  // Asana omits number_value from custom fields of other types.
  const projected = projectFields(value, fields, [
    "custom_fields.number_value",
  ]);
  return projected.found ? projected.value : undefined;
};

// Mutations narrow the response to the selected paths, so unrequested Asana
// fields never leak into the output; reads keep their passthrough object.
const mutatedTaskMatches = (
  value: unknown,
  fields: readonly string[],
): boolean =>
  isRecord(value) &&
  knownTaskFieldsAreValid(value, assigneeFieldsOf(fields)) &&
  projectTaskFields(value, fields) !== undefined;

export const buildMutatedTaskSchema = (
  fields: readonly string[] | undefined,
): z.ZodType<Task> =>
  fields === undefined
    ? buildTaskSchema([])
    : z
        .custom<Task>((value) => mutatedTaskMatches(value, fields))
        .transform((value) => projectTaskFields(value, fields) as Task);

const createdTaskMatches = (
  value: unknown,
  fields: readonly string[] | undefined,
): boolean =>
  isRecord(value) &&
  isDigitOnlyGid(value.gid) &&
  (fields === undefined
    ? knownTaskFieldsAreValid(value, new Set())
    : mutatedTaskMatches(value, fields));

export const buildCreatedTaskSchema = (
  fields: readonly string[] | undefined,
): z.ZodType<Task & Readonly<{ gid: string }>> => {
  const schema = z.custom<Task & Readonly<{ gid: string }>>((value) =>
    createdTaskMatches(value, fields),
  );
  return fields === undefined
    ? schema
    : schema.transform(
        (value) =>
          projectTaskFields(value, fields) as Task & Readonly<{ gid: string }>,
      );
};

// Asana omits gid unless it is requested, but gid is the stable task identity
// and the handle staged creation writes need, so it is always selected.
const withGidField = (fields: readonly string[]): readonly string[] =>
  fields.includes("gid") ? fields : ["gid", ...fields];

export const mutationFieldSelection = (
  fields: readonly string[] | undefined,
): Readonly<{
  searchParams?: Readonly<Record<string, string>>;
  fields?: readonly string[];
}> => {
  if (fields === undefined) return {};
  const selected = withGidField(fields);
  return {
    searchParams: { opt_fields: selected.join(",") },
    fields: selected,
  };
};
