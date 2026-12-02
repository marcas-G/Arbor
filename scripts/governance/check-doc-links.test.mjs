import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDocLinks, extractLinksFromMarkdown } from "./check-doc-links.mjs";

function withTempRepo(setup, run) {
  const dir = mkdtempSync(join(tmpdir(), "arbor-doc-links-"));
  try {
    setup(dir);
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("checked-in repository documentation has no broken relative links", () => {
  const result = checkDocLinks();
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.ok(result.checkedFiles >= 10);
  assert.ok(result.checkedLinks >= 50);
});

test("validates relative markdown links, anchors, queries, directories, <img src>, and <source srcset>", () => {
  const result = withTempRepo(
    (root) => {
      mkdirSync(join(root, "docs/assets"), { recursive: true });
      mkdirSync(join(root, "docs/engineering"), { recursive: true });
      mkdirSync(join(root, ".github"), { recursive: true });
      writeFileSync(join(root, "docs/assets/hero-dark.png"), "png");
      writeFileSync(join(root, "docs/assets/hero-light.png"), "png");
      writeFileSync(join(root, "docs/assets/hero-2x.png"), "png");
      writeFileSync(
        join(root, "README.md"),
        [
          "<picture>",
          '  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png 1x, docs/assets/hero-2x.png 2x">',
          '  <img src="docs/assets/hero-light.png?raw=1" alt="Hero">',
          "</picture>",
          "",
          'See <a href="docs/guide.md#install">guide</a> and [engineering](docs/engineering/).',
          'Also [![badge](docs/assets/hero-light.png)](docs/guide.md "Guide title").',
        ].join("\n"),
      );
      writeFileSync(
        join(root, "docs/guide.md"),
        "Back to [root](../README.md#top) and [eng](./engineering/notes.md).\n",
      );
      writeFileSync(
        join(root, "docs/engineering/notes.md"),
        "See [root](../../README.md).\n",
      );
      writeFileSync(
        join(root, ".github/pull_request_template.md"),
        "Read [README](../README.md).\n",
      );
    },
    (root) => checkDocLinks({ repoRoot: root }),
  );

  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.checkedFiles, 4);
  assert.equal(result.checkedLinks, 11);
});

test("detects broken markdown links, broken <img src>, broken <source srcset>, and root escapes", () => {
  const result = withTempRepo(
    (root) => {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(
        join(root, "README.md"),
        [
          "Broken [missing doc](docs/does-not-exist.md#section).",
          '<img src="docs/missing-image.png" alt="missing">',
          '<source srcset="docs/missing-dark.png 1x">',
          "Escape [outside](../../../../../../../etc/passwd).",
        ].join("\n"),
      );
    },
    (root) => checkDocLinks({ repoRoot: root }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 4);
  assert.ok(
    result.errors.some((e) => e.includes("docs/does-not-exist.md#section")),
  );
  assert.ok(result.errors.some((e) => e.includes("docs/missing-image.png")));
  assert.ok(result.errors.some((e) => e.includes("docs/missing-dark.png")));
  assert.ok(
    result.errors.some(
      (e) => e.includes("outside") || e.includes("etc/passwd"),
    ),
  );
});

test("ignores fenced code blocks, inline code, HTML comments, anchors, and external/non-file schemes", () => {
  const markdown = [
    "External links: [site](https://example.com/a), [http](http://example.org),",
    "[mail](mailto:dev@example.com), [local](file:///tmp/x.md), [proto](//cdn.example.com/a.js),",
    '[anchor](#section-1), and `inline [broken](missing.md) <img src="missing.png">`.',
    'HTML external: <a href="https://example.com">ok</a> <img src="https://example.com/a.png">.',
    "<!-- comment [ignored](missing-comment.md) -->",
    "```markdown",
    "[inside-backticks](nonexistent-1.md)",
    '<img src="nonexistent-1.png">',
    "```",
    "~~~html",
    '<source srcset="nonexistent-2.png">',
    "~~~",
    "Only real link: [valid](README.md).",
  ].join("\n");

  const extracted = extractLinksFromMarkdown(markdown);
  assert.deepEqual(
    extracted.map((item) => item.target),
    ["README.md"],
  );
});
