import { cleanup, configure } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";

configure({ asyncUtilTimeout: 3000 });

if (typeof globalThis.ResizeObserver === "undefined") {
  class MinimalResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver =
    MinimalResizeObserver as unknown as typeof ResizeObserver;
}

if (typeof Element !== "undefined") {
  const proto = Element.prototype as { scrollIntoView?: () => void };
  if (typeof proto.scrollIntoView !== "function") {
    proto.scrollIntoView = () => undefined;
  }
}

beforeEach(() => {
  Object.defineProperty(window.navigator, "language", {
    configurable: true,
    get: () => "zh-CN",
  });
});

afterEach(() => {
  cleanup();
});
