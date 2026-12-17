/** Structural form of the standard Web AbortSignal contract. Keeping the
 * provider port independent of DOM/Node types still lets adapters pass the
 * signal unchanged to fetch and stream readers. */
export interface ProviderCancellationSignal {
  readonly aborted: boolean;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { readonly once?: boolean },
  ): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
