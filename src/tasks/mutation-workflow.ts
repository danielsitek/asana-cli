import {
  ASANA_FAILURE_MESSAGES,
  writeFailureOutcome,
} from "../identity/index.ts";
import { err, ok, type Result } from "../shared/result.ts";
import { appendTaskNotesText, readTaskHtmlNotes } from "./task-html-notes.ts";
import type {
  PreparedCustomField,
  PreparedTaskCreate,
  PreparedTaskUpdate,
  PreparedTaskParentUpdate,
  TaskGateway,
  TaskTargetReader,
  ResourceSelector,
  Task,
  TaskCreationDependencies,
  TaskCreationResult,
  TaskCreationStage,
  TaskCreationStageName,
  TaskMutation,
  TaskMutationGateway,
  TaskProjectMutationGateway,
  TaskSectionMutationGateway,
  TaskUpdateDependencies,
  TaskUpdateError,
  TaskUpdateResult,
  TaskWriteError,
  MyTasksMutationResult,
} from "./index.ts";

type TaskMaterializationDependencies = Pick<
  TaskUpdateDependencies,
  | "myTasksMutationResolver"
  | "projectCustomFieldResolver"
  | "resolveAuthenticatedUserGid"
  | "readFile"
  | "readStdin"
>;

type PreparedTaskMaterialization = Readonly<{
  taskId?: string;
  mutation: TaskMutation;
  notesFile?: string;
  resolveAssigneeMe: boolean;
  mySection?: ResourceSelector;
  customFields: readonly PreparedCustomField[];
  workflow: "update" | "creation";
}>;

type MaterializedAssignee = Readonly<{
  assignee: TaskMutation["assignee"];
  authenticatedUserGid?: string;
}>;

const materializeNotes = async (
  prepared: Pick<PreparedTaskMaterialization, "mutation" | "notesFile">,
  dependencies: TaskMaterializationDependencies,
): Promise<Result<string | undefined, TaskUpdateError>> => {
  if (prepared.notesFile === undefined) return ok(prepared.mutation.notes);
  try {
    return ok(
      prepared.notesFile === "-"
        ? await dependencies.readStdin()
        : await dependencies.readFile(prepared.notesFile),
    );
  } catch {
    return err({
      kind: "invalid_usage",
      message:
        prepared.notesFile === "-"
          ? "Unable to read notes from stdin"
          : "Unable to read notes file",
    });
  }
};

const materializeAssignee = async (
  token: string,
  prepared: PreparedTaskMaterialization,
  dependencies: TaskMaterializationDependencies,
): Promise<Result<MaterializedAssignee, TaskUpdateError>> => {
  if (!prepared.resolveAssigneeMe) {
    return ok({ assignee: prepared.mutation.assignee });
  }
  const identity = await dependencies.resolveAuthenticatedUserGid(token);
  return identity.ok
    ? ok({ assignee: identity.value, authenticatedUserGid: identity.value })
    : identity;
};

const resolveProjectFields = async (
  token: string,
  prepared: PreparedTaskMaterialization,
  dependencies: TaskMaterializationDependencies,
): Promise<
  Result<
    Readonly<{
      resolved: Readonly<Record<string, number | string | null>>;
      remaining: readonly PreparedCustomField[];
    }>,
    TaskUpdateError
  >
> =>
  prepared.workflow === "update" &&
  prepared.taskId !== undefined &&
  dependencies.projectCustomFieldResolver !== undefined &&
  prepared.customFields.some((field) => field.field.kind === "gid")
    ? await dependencies.projectCustomFieldResolver.resolve(
        token,
        prepared.taskId,
        prepared.customFields,
      )
    : ok({ resolved: {}, remaining: prepared.customFields });

const mergeResolvedCustomFields = (
  project: Readonly<Record<string, number | string | null>>,
  myTasks: MyTasksMutationResult,
): Result<MyTasksMutationResult, TaskUpdateError> => {
  const duplicate = Object.keys(project).find((gid) =>
    Object.hasOwn(myTasks.custom_fields ?? {}, gid),
  );
  if (duplicate) {
    return err({
      kind: "invalid_usage",
      message: "--custom-field cannot update the same field more than once",
    });
  }
  return ok(
    Object.keys(project).length > 0
      ? { ...myTasks, custom_fields: { ...myTasks.custom_fields, ...project } }
      : myTasks,
  );
};

const resolveCustomFields = async (
  token: string,
  prepared: PreparedTaskMaterialization,
  dependencies: TaskMaterializationDependencies,
  mutation: TaskMutation,
  authenticatedUserGid: string | undefined,
): Promise<Result<MyTasksMutationResult, TaskUpdateError>> => {
  const projectFields = await resolveProjectFields(
    token,
    prepared,
    dependencies,
  );
  if (!projectFields.ok) return projectFields;

  const hasMyTasksMutation =
    prepared.mySection !== undefined ||
    projectFields.value.remaining.length > 0;
  if (!hasMyTasksMutation) {
    return ok(
      Object.keys(projectFields.value.resolved).length > 0
        ? { custom_fields: projectFields.value.resolved }
        : {},
    );
  }
  const resolver = dependencies.myTasksMutationResolver;
  if (!resolver) {
    return err({
      kind: "internal_error",
      message: `My Tasks ${prepared.workflow} dependencies are unavailable`,
    });
  }

  const resolved = await resolver.resolve({
    token,
    ...(prepared.taskId === undefined ? {} : { taskId: prepared.taskId }),
    ...(mutation.assignee === undefined
      ? {}
      : { finalAssignee: mutation.assignee }),
    ...(authenticatedUserGid === undefined ? {} : { authenticatedUserGid }),
    ...(prepared.mySection === undefined
      ? {}
      : { mySection: prepared.mySection }),
    customFields: projectFields.value.remaining,
  });
  if (!resolved.ok) return resolved;
  return mergeResolvedCustomFields(
    projectFields.value.resolved,
    resolved.value,
  );
};

const materializeTaskMutation = async (
  token: string,
  prepared: PreparedTaskMaterialization,
  dependencies: TaskMaterializationDependencies,
  notes: string | undefined,
): Promise<Result<TaskMutation, TaskUpdateError>> => {
  const assignee = await materializeAssignee(token, prepared, dependencies);
  if (!assignee.ok) return assignee;
  const mutation: TaskMutation = {
    ...prepared.mutation,
    ...(notes === undefined ? {} : { notes }),
    ...(assignee.value.assignee === undefined
      ? {}
      : { assignee: assignee.value.assignee }),
  };
  const fields = await resolveCustomFields(
    token,
    prepared,
    dependencies,
    mutation,
    assignee.value.authenticatedUserGid,
  );
  return fields.ok ? ok({ ...mutation, ...fields.value }) : fields;
};

const orderMutation = (mutation: TaskMutation): TaskMutation => ({
  ...(mutation.name === undefined ? {} : { name: mutation.name }),
  ...(mutation.notes === undefined ? {} : { notes: mutation.notes }),
  ...(mutation.html_notes === undefined
    ? {}
    : { html_notes: mutation.html_notes }),
  ...(mutation.assignee === undefined ? {} : { assignee: mutation.assignee }),
  ...(mutation.due_on === undefined ? {} : { due_on: mutation.due_on }),
  ...(mutation.completed === undefined
    ? {}
    : { completed: mutation.completed }),
  ...(mutation.assignee_section === undefined
    ? {}
    : { assignee_section: mutation.assignee_section }),
  ...(mutation.custom_fields === undefined
    ? {}
    : { custom_fields: mutation.custom_fields }),
});

type RequestedCreationStage = readonly [
  TaskCreationStageName,
  TaskMutation | undefined,
];

const buildCreationMutation = (
  name: string,
  mutation: TaskMutation,
): TaskMutation =>
  orderMutation({
    name,
    ...(mutation.notes === undefined ? {} : { notes: mutation.notes }),
    ...(mutation.due_on === undefined ? {} : { due_on: mutation.due_on }),
    ...(mutation.completed === undefined
      ? {}
      : { completed: mutation.completed }),
  });

const buildRequestedCreationStages = (
  mutation: TaskMutation,
): readonly RequestedCreationStage[] => [
  [
    "assignee",
    mutation.assignee === undefined
      ? undefined
      : { assignee: mutation.assignee },
  ],
  [
    "my_section",
    mutation.assignee_section === undefined
      ? undefined
      : { assignee_section: mutation.assignee_section },
  ],
  [
    "custom_fields",
    mutation.custom_fields === undefined
      ? undefined
      : { custom_fields: mutation.custom_fields },
  ],
];

const validateCreationWriter = (
  requestedStages: readonly RequestedCreationStage[],
  writer: TaskMutationGateway | undefined,
): Result<void, TaskUpdateError> =>
  writer === undefined &&
  requestedStages.some(([, applied]) => applied !== undefined)
    ? err({
        kind: "internal_error",
        message: "Task writer is required for staged task mutations",
      })
    : ok(undefined);

const publicTaskError = (
  error: TaskWriteError,
): Extract<TaskCreationStage, { error: unknown }>["error"] => {
  return {
    kind: error.kind,
    message:
      error.kind === "not_found"
        ? "Task not found"
        : error.kind === "outcome_unknown"
          ? "Asana may have applied the write"
          : ASANA_FAILURE_MESSAGES[error.kind],
    ...(error.hint === undefined ? {} : { hint: error.hint }),
    ...(error.status === undefined ? {} : { status: error.status }),
  };
};

const remainingCreationStages = (
  requested: readonly RequestedCreationStage[],
  reason: "stopped_after_failure" | "stopped_before_stage",
): TaskCreationStage[] =>
  requested.map(([stage, mutation]) => ({
    stage,
    status: "not_run",
    ...(mutation === undefined
      ? { reason: "not_requested" }
      : { reason, mutation }),
  }));

const applyCreationStages = async (
  token: string,
  initialTask: Task & Readonly<{ gid: string }>,
  createStage: TaskCreationStage,
  requestedStages: readonly RequestedCreationStage[],
  writer: TaskMutationGateway,
  fields: readonly string[] | undefined,
  onProgress: TaskCreationDependencies["onProgress"],
): Promise<TaskCreationResult> => {
  let task: Task = initialTask;
  const stages: TaskCreationStage[] = [createStage];
  for (const [index, [stage, mutation]] of requestedStages.entries()) {
    if (mutation === undefined) {
      stages.push({ stage, status: "not_run", reason: "not_requested" });
      continue;
    }
    const remaining = requestedStages.slice(index + 1);
    onProgress?.(
      { ...task, gid: initialTask.gid },
      [
        ...stages,
        { stage, status: "interrupted", mutation },
        ...remainingCreationStages(remaining, "stopped_before_stage"),
      ],
      stage,
    );
    const updated = await writer.updateTask(
      token,
      initialTask.gid,
      mutation,
      fields,
    );
    if (!updated.ok) {
      return {
        task: { ...task, gid: initialTask.gid },
        stages: [
          ...stages,
          {
            stage,
            status: writeFailureOutcome(updated.error),
            mutation,
            error: publicTaskError(updated.error),
          },
          ...remainingCreationStages(remaining, "stopped_after_failure"),
        ],
        complete: false,
      };
    }
    task = updated.value;
    stages.push({ stage, status: "completed", applied: mutation });
  }
  onProgress?.({ ...task, gid: initialTask.gid }, stages, "finalize");
  return { task, stages, complete: true };
};

const planTaskCreation = async (
  token: string,
  prepared: PreparedTaskCreate,
  dependencies: TaskMaterializationDependencies,
): Promise<
  Result<
    {
      createMutation: TaskMutation;
      requestedStages: readonly RequestedCreationStage[];
    },
    TaskUpdateError
  >
> => {
  const notes = await materializeNotes(prepared, dependencies);
  if (!notes.ok) return notes;
  const materialized = await materializeTaskMutation(
    token,
    { ...prepared, workflow: "creation" },
    dependencies,
    notes.value,
  );
  if (!materialized.ok) return materialized;
  const createMutation = buildCreationMutation(
    prepared.mutation.name,
    materialized.value,
  );
  const requestedStages = buildRequestedCreationStages(materialized.value);
  return ok({ createMutation, requestedStages });
};

export const previewTaskCreation = async (
  token: string,
  prepared: PreparedTaskCreate,
  dependencies: TaskMaterializationDependencies,
  reader: TaskTargetReader,
) => {
  const plan = await planTaskCreation(token, prepared, dependencies);
  if (!plan.ok) return plan;
  const target = await reader.inspectTaskTarget(token, prepared.target);
  if (!target.ok) return target;
  const { createMutation, requestedStages } = plan.value;
  return ok({
    target: target.value,
    stages: [
      { stage: "create", mutation: createMutation },
      ...requestedStages.flatMap(([stage, mutation]) =>
        mutation === undefined ? [] : [{ stage, mutation }],
      ),
    ],
  });
};

export const executeTaskCreation = async (
  token: string,
  prepared: PreparedTaskCreate,
  dependencies: TaskCreationDependencies,
): Promise<Result<TaskCreationResult, TaskUpdateError>> => {
  const plan = await planTaskCreation(token, prepared, dependencies);
  if (!plan.ok) return plan;
  const { createMutation, requestedStages } = plan.value;
  const validWriter = validateCreationWriter(
    requestedStages,
    dependencies.writer,
  );
  if (!validWriter.ok) return validWriter;

  dependencies.onProgress?.(
    undefined,
    [
      { stage: "create", status: "interrupted", mutation: createMutation },
      ...remainingCreationStages(requestedStages, "stopped_before_stage"),
    ],
    "create",
  );
  const created = await dependencies.creator.createTask(
    token,
    prepared.target,
    createMutation,
    prepared.fields,
  );
  if (!created.ok) return created;
  const createStage: TaskCreationStage = {
    stage: "create",
    status: "completed",
    applied: createMutation,
  };
  if (!dependencies.writer) {
    const stages = [
      createStage,
      ...remainingCreationStages(requestedStages, "stopped_before_stage"),
    ];
    dependencies.onProgress?.(created.value, stages, "finalize");
    return ok({ task: created.value, stages, complete: true });
  }
  const applied = await applyCreationStages(
    token,
    created.value,
    createStage,
    requestedStages,
    dependencies.writer,
    prepared.fields,
    dependencies.onProgress,
  );
  return ok(applied);
};

type TaskUpdatePlacement =
  | Readonly<{
      kind: "section";
      gid: string;
      writer: TaskSectionMutationGateway;
    }>
  | Readonly<{
      kind: "project";
      gid: string;
      writer: TaskProjectMutationGateway;
    }>
  | Readonly<{ kind: "mutation"; writer: TaskMutationGateway }>;

const resolveTaskUpdatePlacement = (
  prepared: PreparedTaskUpdate,
  dependencies: TaskUpdateDependencies,
): Result<TaskUpdatePlacement, TaskUpdateError> => {
  if (prepared.sectionGid !== undefined) {
    return dependencies.sectionWriter
      ? ok({
          kind: "section",
          gid: prepared.sectionGid,
          writer: dependencies.sectionWriter,
        })
      : err({
          kind: "internal_error",
          message: "Task section writer is required",
        });
  }
  if (prepared.projectGid !== undefined) {
    return dependencies.projectWriter
      ? ok({
          kind: "project",
          gid: prepared.projectGid,
          writer: dependencies.projectWriter,
        })
      : err({
          kind: "internal_error",
          message: "Task project writer is required",
        });
  }
  return ok({ kind: "mutation", writer: dependencies.writer });
};

const applyTaskUpdate = async (
  token: string,
  prepared: PreparedTaskUpdate,
  applied: TaskMutation,
  placement: TaskUpdatePlacement,
): Promise<Result<TaskUpdateResult, TaskUpdateError>> => {
  if (placement.kind === "section") {
    const moved = await placement.writer.moveTaskToSection(
      token,
      prepared.taskId,
      placement.gid,
      prepared.fields,
    );
    return moved.ok
      ? ok({ task: moved.value, applied: { section: placement.gid } })
      : moved;
  }
  if (placement.kind === "project") {
    const added = await placement.writer.addTaskToProject(
      token,
      prepared.taskId,
      placement.gid,
      prepared.fields,
    );
    return added.ok
      ? ok({ task: added.value, applied: { project: placement.gid } })
      : added;
  }
  const updated = await placement.writer.updateTask(
    token,
    prepared.taskId,
    applied,
    prepared.fields,
  );
  return updated.ok ? ok({ task: updated.value, applied }) : updated;
};

export const previewTaskParentUpdate = async (
  token: string,
  prepared: PreparedTaskParentUpdate,
  reader: TaskGateway,
) => {
  const task = await reader.getTask(token, prepared.taskId, ["gid"]);
  if (!task.ok) return task;
  if (prepared.parentId !== null) {
    const parent = await reader.getTask(token, prepared.parentId, ["gid"]);
    if (!parent.ok) return parent;
  }
  return ok({
    task_gid: prepared.taskId,
    mutation: { parent: prepared.parentId },
  });
};

const materializeTaskUpdate = async (
  token: string,
  prepared: PreparedTaskUpdate,
  dependencies: TaskMaterializationDependencies,
  reader: TaskGateway | undefined,
): Promise<Result<TaskMutation, TaskUpdateError>> => {
  const input = await materializeNotes(prepared, dependencies);
  if (!input.ok) return input;
  const text = input.value;
  if (prepared.appendNotes && !text) {
    return err({
      kind: "invalid_usage",
      message: "--append-notes requires non-empty text",
    });
  }
  const materialized = await materializeTaskMutation(
    token,
    { ...prepared, workflow: "update" },
    dependencies,
    text,
  );
  if (!materialized.ok || !prepared.appendNotes) return materialized;
  const { notes, ...mutation } = materialized.value;
  if (notes === undefined) return materialized;
  if (!reader) {
    return err({ kind: "internal_error", message: "Task reader is required" });
  }
  const existing = await readTaskHtmlNotes(reader, token, prepared.taskId);
  if (!existing.ok) return existing;
  const appended = appendTaskNotesText(existing.value, notes);
  return appended.ok
    ? ok({ ...mutation, html_notes: appended.value })
    : appended;
};

export const previewTaskUpdate = async (
  token: string,
  prepared: PreparedTaskUpdate,
  dependencies: TaskMaterializationDependencies,
  reader: TaskGateway,
  targetReader: TaskTargetReader | undefined,
) => {
  const materialized = await materializeTaskUpdate(
    token,
    prepared,
    dependencies,
    reader,
  );
  if (!materialized.ok) return materialized;
  if (!prepared.appendNotes) {
    const task = await reader.getTask(token, prepared.taskId, ["gid"]);
    if (!task.ok) return task;
  }

  const { projectGid, sectionGid } = prepared;
  if (projectGid !== undefined || sectionGid !== undefined) {
    if (!targetReader) {
      return err({
        kind: "internal_error" as const,
        message: "Task target reader is required",
      });
    }
    const target = await targetReader.inspectTaskTarget(
      token,
      sectionGid !== undefined
        ? { kind: "section", sectionGid }
        : { kind: "project", projectGid: projectGid! },
    );
    if (!target.ok) return target;
    return ok({ task_gid: prepared.taskId, target: target.value });
  }
  return ok({
    task_gid: prepared.taskId,
    mutation: orderMutation(materialized.value),
  });
};

export const executeTaskUpdate = async (
  token: string,
  prepared: PreparedTaskUpdate,
  dependencies: TaskUpdateDependencies,
): Promise<Result<TaskUpdateResult, TaskUpdateError>> => {
  const placement = resolveTaskUpdatePlacement(prepared, dependencies);
  if (!placement.ok) return placement;
  const materialized = await materializeTaskUpdate(
    token,
    prepared,
    dependencies,
    dependencies.reader,
  );
  if (!materialized.ok) return materialized;
  return applyTaskUpdate(
    token,
    prepared,
    orderMutation(materialized.value),
    placement.value,
  );
};
