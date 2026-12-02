import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatCliMessage,
  resolveCliCommand,
  resolveCliLocale,
} from "./i18n-cli.mjs";

const COMMANDS = new Set([
  "open",
  "start",
  "status",
  "stop",
  "doctor",
  "upgrade",
  "check-environment",
  "install-environment",
  "reinstall-environment",
  "backup",
  "verify-backup",
  "restore",
]);

describe("CLI command and locale resolution", () => {
  it("resolves subcommands placed after global flags like --lang en doctor", () => {
    assert.equal(
      resolveCliCommand(["--lang", "en", "doctor"], COMMANDS),
      "doctor",
    );
    assert.equal(
      resolveCliCommand(["--lang=en", "doctor"], COMMANDS),
      "doctor",
    );
    assert.equal(
      resolveCliCommand(["doctor", "--lang", "en"], COMMANDS),
      "doctor",
    );
    assert.equal(
      resolveCliCommand(["--data-dir", "/tmp/doctor", "status"], COMMANDS),
      "status",
    );
    assert.equal(
      resolveCliCommand(["--port", "9000", "--no-open", "start"], COMMANDS),
      "start",
    );
    assert.equal(
      resolveCliCommand(["--lang", "en", "upgrade", "--check"], COMMANDS),
      "upgrade",
    );
  });

  it("does not treat a flag value as a subcommand and defaults to open", () => {
    assert.equal(resolveCliCommand(["--data-dir", "doctor"], COMMANDS), "open");
    assert.equal(resolveCliCommand(["--port", "8787"], COMMANDS), "open");
    assert.equal(resolveCliCommand([], COMMANDS), "open");
    assert.equal(resolveCliCommand(["--", "doctor"], COMMANDS), "open");
  });

  it("resolves locale from --lang flag or environment", () => {
    assert.equal(
      resolveCliLocale(["--lang", "en", "doctor"], { LANG: "zh_CN.UTF-8" }),
      "en",
    );
    assert.equal(
      resolveCliLocale(["--lang=zh-CN", "doctor"], { LANG: "en_US.UTF-8" }),
      "zh-CN",
    );
    assert.equal(
      resolveCliLocale(["doctor"], { LANG: "zh_CN.UTF-8" }),
      "zh-CN",
    );
    assert.equal(resolveCliLocale(["doctor"], { LANG: "en_US.UTF-8" }), "en");
    assert.match(
      formatCliMessage("cli.doctor.buildReady", "en"),
      /Application artifacts are ready/,
    );
  });
});
