import { createContext } from "react";

/** One unsent message, handed to the root composer only after an explicit project choice. */
export const SelectedProjectDraft = createContext<{
  readonly projectId: string;
  readonly text: string;
  readonly consumed: () => void;
} | null>(null);
