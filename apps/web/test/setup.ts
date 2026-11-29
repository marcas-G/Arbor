import { cleanup, configure } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";

configure({ asyncUtilTimeout: 3000 });

beforeEach(() => {
  Object.defineProperty(window.navigator, "language", {
    configurable: true,
    get: () => "zh-CN",
  });
});

afterEach(() => {
  cleanup();
});
