import type { CommandReceipt } from "@arbor/domain";
import { decodeWorkspaceSandboxAuthorization } from "@arbor/domain";
import type { CommandStoreError, StoredCommandResolution } from "@arbor/ports";
import { Effect } from "effect";
import { recordOf } from "./command-result-codec/primitives.js";
import { isCommandRejection } from "./command-result-codec/rejection-decoders.js";
import {
  type ReceiptCommandType,
  type ReceiptSchemaVersion,
  resultDecoders,
} from "./command-result-codec/result-decoders.js";
import type { CommandRejection } from "./rejection.js";

export { isCommandRejection } from "./command-result-codec/rejection-decoders.js";

export interface CommandReceiptDecoderDescriptor {
  readonly commandType: ReceiptCommandType;
  readonly schemaVersion: ReceiptSchemaVersion;
  readonly source: "External" | "Internal";
  /** False only for ResolveControlApproval, whose handler is optional. */
  readonly required: boolean;
}

/** Trusted, closed inventory of decodable receipt pairs. It is deliberately
 * independent of persisted row contents: a row cannot select its own codec. */
export const COMMAND_RECEIPT_DECODER_DESCRIPTORS: ReadonlyArray<CommandReceiptDecoderDescriptor> =
  Object.freeze(
    Object.entries(resultDecoders).flatMap(([commandType, versions]) =>
      Object.keys(versions).map((schemaVersion) => ({
        commandType: commandType as ReceiptCommandType,
        schemaVersion: schemaVersion as ReceiptSchemaVersion,
        source:
          commandType === "UpdateResourceBoundary" ||
          commandType === "AuthorizeWorkspaceSandbox" ||
          commandType === "BindWorkspaceSandboxPolicy" ||
          commandType === "RevokeWorkspaceSandboxAuthorization" ||
          commandType === "StartWorkspaceVerification"
            ? ("Internal" as const)
            : ("External" as const),
        required: ![
          "ResolveControlApproval",
          "AuthorizeWorkspaceSandbox",
          "RevokeWorkspaceSandboxAuthorization",
          "BindWorkspaceSandboxPolicy",
          "StartWorkspaceVerification",
        ].includes(commandType),
      })),
    ),
  );

const corruption = (): CommandStoreError => ({
  _tag: "PersistenceCorruption",
  repository: "CommandStore",
  operation: "decodeReceipt",
  reason: "stored command receipt does not match its registered schema",
});

export const decodeRegisteredCommandReceipt = <R>(
  stored: StoredCommandResolution,
  commandType: string,
  schemaVersion: string,
): Effect.Effect<CommandReceipt<R, CommandRejection>, CommandStoreError> => {
  try {
    if (
      !Object.hasOwn(resultDecoders, commandType) ||
      stored.schemaVersion !== schemaVersion
    ) {
      return Effect.fail(corruption());
    }
    const byVersion = resultDecoders[commandType as ReceiptCommandType];
    if (schemaVersion !== "1" && schemaVersion !== "2") {
      return Effect.fail(corruption());
    }
    if (!Object.hasOwn(byVersion, schemaVersion)) {
      return Effect.fail(corruption());
    }
    const validateResult = byVersion[schemaVersion];
    if (validateResult === undefined) return Effect.fail(corruption());

    if (stored.resolution === "Committed") {
      if (
        typeof stored.resultJson !== "string" ||
        stored.terminalErrorJson !== null
      ) {
        return Effect.fail(corruption());
      }
      const parsed: unknown = JSON.parse(stored.resultJson);
      if (!validateResult(parsed)) return Effect.fail(corruption());
      if (
        commandType === "AuthorizeWorkspaceSandbox" ||
        commandType === "RevokeWorkspaceSandboxAuthorization"
      ) {
        const authorization = decodeWorkspaceSandboxAuthorization(
          recordOf(parsed)?.authorization,
        );
        if (
          authorization === undefined ||
          authorization.commandId !== stored.commandId ||
          authorization.projectId !== stored.projectId
        )
          return Effect.fail(corruption());
      }
      if (
        (commandType === "DecideSandboxPolicy" ||
          commandType === "BindWorkspaceSandboxPolicy") &&
        (recordOf(parsed)?.commandId !== stored.commandId ||
          recordOf(parsed)?.projectId !== stored.projectId)
      ) {
        return Effect.fail(corruption());
      }
      const result =
        commandType === "ConcludeVerification" &&
        recordOf(parsed) !== undefined &&
        !Object.hasOwn(recordOf(parsed) ?? {}, "conclusionReason")
          ? { ...recordOf(parsed), conclusionReason: undefined }
          : parsed;
      return Effect.succeed({
        commandId: stored.commandId,
        projectId: stored.projectId,
        semanticRequestFingerprint: stored.semanticRequestFingerprint,
        schemaVersion: stored.schemaVersion,
        fingerprintAlgorithmVersion: stored.fingerprintAlgorithmVersion,
        createdAt: stored.createdAt,
        settledAt: stored.settledAt,
        resolution: { _tag: "Committed", result: result as R },
      });
    }

    if (
      stored.resolution !== "TerminalRejected" ||
      stored.resultJson !== null
    ) {
      return Effect.fail(corruption());
    }
    if (typeof stored.terminalErrorJson !== "string") {
      return Effect.fail(corruption());
    }
    const error: unknown = JSON.parse(stored.terminalErrorJson);
    if (!isCommandRejection(error)) return Effect.fail(corruption());
    return Effect.succeed({
      commandId: stored.commandId,
      projectId: stored.projectId,
      semanticRequestFingerprint: stored.semanticRequestFingerprint,
      schemaVersion: stored.schemaVersion,
      fingerprintAlgorithmVersion: stored.fingerprintAlgorithmVersion,
      createdAt: stored.createdAt,
      settledAt: stored.settledAt,
      resolution: { _tag: "TerminalRejected", error },
    });
  } catch {
    return Effect.fail(corruption());
  }
};
