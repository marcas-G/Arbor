import { Layer } from "effect";
import {
  CpuBlobPinStoreLive,
  CpuIrqStoreLive,
  CpuRegisterStoreLive,
  CpuWorkingNotesStoreLive,
  WorkspaceDreamRunStoreLive,
} from "./register-notes-pin-irq-dream-stores.js";
import {
  CpuIntentStoreLive,
  CpuPacketStoreLive,
  CpuRunStoreLive,
} from "./run-packet-intent-stores.js";
import { CpuWarmSessionStoreLive } from "./warm-session-store.js";

export {
  CpuBlobPinStoreLive,
  CpuIntentStoreLive,
  CpuIrqStoreLive,
  CpuPacketStoreLive,
  CpuRegisterStoreLive,
  CpuRunStoreLive,
  CpuWarmSessionStoreLive,
  CpuWorkingNotesStoreLive,
  WorkspaceDreamRunStoreLive,
};

export const SemanticCpuStoresLive = Layer.mergeAll(
  CpuRunStoreLive,
  CpuPacketStoreLive,
  CpuIntentStoreLive,
  CpuRegisterStoreLive,
  CpuWorkingNotesStoreLive,
  CpuBlobPinStoreLive,
  CpuIrqStoreLive,
  CpuWarmSessionStoreLive,
  WorkspaceDreamRunStoreLive,
);
