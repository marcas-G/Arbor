import type { DomainEvent, ProjectId } from "@arbor/domain";

export const collectResolvedOutcomeUnknownExecutionIds = (
  events: ReadonlyArray<DomainEvent<unknown>>,
  projectId: ProjectId,
): ReadonlySet<string> => {
  const resolved = new Set<string>();
  for (const event of events) {
    if (
      event.eventType !== "OutcomeUnknownResolved" ||
      event.projectId !== projectId ||
      event.eventVersion !== 1
    ) {
      continue;
    }
    const payload =
      typeof event.payload === "object" &&
      event.payload !== null &&
      !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : null;
    const executionId = payload?.executionId;
    if (typeof executionId === "string" && executionId.length > 0) {
      resolved.add(executionId);
    }
  }
  return resolved;
};
