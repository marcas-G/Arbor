import {
  initGitFixtureRepo,
  runHiddenNodeTest,
  runHiddenPythonTest,
  writeRepoFiles,
} from "../lib/git-fixture.mjs";

const codingEsmLedgerBugfix = {
  id: "coding-esm-ledger-bugfix",
  dimension: "coding",
  tier: "fast",
  language: "javascript",
  title: "Multi-currency accounting ledger rounding, idempotency & balance fix",
  supportsExternalAgents: true,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        "package.json": JSON.stringify(
          {
            name: "ledger-core",
            version: "1.0.0",
            type: "module",
            scripts: { test: "node --test test/*.test.mjs" },
          },
          null,
          2,
        ),
        "src/money.mjs": `export const toCents = (amount) => Math.round(Number(amount) * 100);

export const fromCents = (cents) => Number((cents / 100).toFixed(2));

/**
 * Split integer cents across \`parts\` shares proportionally to \`weights\`.
 * BUG: uses Math.floor per share without distributing remainder cents, losing pennies.
 */
export const splitCents = (totalCents, weights) => {
  if (!Number.isInteger(totalCents)) {
    throw new TypeError("totalCents must be an integer");
  }
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new RangeError("weights must be a non-empty array");
  }
  const sum = weights.reduce((acc, w) => acc + w, 0);
  if (sum <= 0) throw new RangeError("weights sum must be positive");
  return weights.map((w) => Math.floor((totalCents * w) / sum));
};
`,
        "src/ledger.mjs": `import { splitCents } from "./money.mjs";

export class Ledger {
  constructor() {
    this.entries = [];
  }

  /**
   * Post a journal entry.
   * BUG 1: ignores idempotencyKey deduplication & conflict detection.
   * BUG 2: mixes currencies without separating balances by currency.
   */
  postEntry({ idempotencyKey, currency = "USD", lines }) {
    if (!Array.isArray(lines) || lines.length < 2) {
      throw new Error("Entry requires at least 2 lines");
    }
    const net = lines.reduce((sum, l) => sum + l.amountCents, 0);
    if (net !== 0) {
      throw new Error(\`Unbalanced entry: net=\${net}\`);
    }
    const record = {
      id: \`ent_\${this.entries.length + 1}\`,
      idempotencyKey: idempotencyKey ?? null,
      currency,
      lines: lines.map((l) => ({ account: l.account, amountCents: l.amountCents })),
    };
    this.entries.push(record);
    return record;
  }

  postSplit({ idempotencyKey, currency = "USD", fromAccount, toAccounts, weights, totalCents }) {
    const shares = splitCents(totalCents, weights);
    const lines = [
      { account: fromAccount, amountCents: -totalCents },
      ...toAccounts.map((account, idx) => ({ account, amountCents: shares[idx] })),
    ];
    return this.postEntry({ idempotencyKey, currency, lines });
  }

  balanceOf(account, currency = "USD") {
    let total = 0;
    for (const entry of this.entries) {
      for (const line of entry.lines) {
        if (line.account === account) {
          total += line.amountCents;
        }
      }
    }
    return total;
  }
}
`,
        "src/index.mjs": `export { Ledger } from "./ledger.mjs";
export { fromCents, splitCents, toCents } from "./money.mjs";
`,
        "test/ledger.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { Ledger } from "../src/index.mjs";

test("posts balanced entry and queries balance", () => {
  const ledger = new Ledger();
  ledger.postEntry({
    currency: "USD",
    lines: [
      { account: "cash", amountCents: -500 },
      { account: "expense", amountCents: 500 },
    ],
  });
  assert.equal(ledger.balanceOf("cash", "USD"), -500);
  assert.equal(ledger.balanceOf("expense", "USD"), 500);
});
`,
      },
    }),
  steps: [
    {
      kind: "turn",
      prompt: `Inspect and fix three accounting bugs in this repository:
1. \`splitCents(totalCents, weights)\` in \`src/money.mjs\` loses remainder pennies when dividing integers (e.g. splitting 100 cents across \`[1, 1, 1]\` returns \`[33, 33, 33]\` instead of summing to 100). Implement deterministic largest-remainder (Hamilton) distribution so the returned integer shares ALWAYS sum to \`totalCents\` (supporting both positive and negative \`totalCents\`, breaking ties by earliest index). Validate that every weight is finite and non-negative.
2. \`Ledger.postEntry\` in \`src/ledger.mjs\` must enforce \`idempotencyKey\`: if the same \`idempotencyKey\` is submitted again with identical normalized payload (\`currency\` and \`lines\`), return the existing entry without duplicating it; if submitted with a different payload, throw an Error with \`code = "IDEMPOTENCY_CONFLICT"\`.
3. \`Ledger.balanceOf(account, currency)\` must isolate balances strictly by \`currency\` (not sum entries from other currencies).

Add thorough unit tests in \`test/ledger.test.mjs\` and ensure \`npm test\` passes cleanly.`,
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "src/money.mjs": `export const toCents = (amount) => Math.round(Number(amount) * 100);

export const fromCents = (cents) => Number((cents / 100).toFixed(2));

export const splitCents = (totalCents, weights) => {
  if (!Number.isInteger(totalCents)) {
    throw new TypeError("totalCents must be an integer");
  }
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new RangeError("weights must be a non-empty array");
  }
  for (const w of weights) {
    if (typeof w !== "number" || !Number.isFinite(w) || w < 0) {
      throw new RangeError("each weight must be a finite non-negative number");
    }
  }
  const sum = weights.reduce((acc, w) => acc + w, 0);
  if (sum <= 0) throw new RangeError("weights sum must be positive");

  const sign = totalCents < 0 ? -1 : 1;
  const absTotal = Math.abs(totalCents);
  const exact = weights.map((w, index) => {
    const quota = (absTotal * w) / sum;
    const base = Math.floor(quota);
    return { index, base, remainder: quota - base };
  });
  let leftover = absTotal - exact.reduce((acc, item) => acc + item.base, 0);
  const ranked = [...exact].sort(
    (a, b) => b.remainder - a.remainder || a.index - b.index,
  );
  for (let i = 0; i < leftover; i += 1) {
    ranked[i].base += 1;
  }
  return exact.map((item) => (item.base === 0 ? 0 : sign * item.base));
};
`,
      "src/ledger.mjs": `import { splitCents } from "./money.mjs";

const fingerprintPayload = (currency, lines) =>
  JSON.stringify({
    currency,
    lines: lines.map((l) => ({
      account: l.account,
      amountCents: l.amountCents,
    })),
  });

export class Ledger {
  constructor() {
    this.entries = [];
    this.byKey = new Map();
  }

  postEntry({ idempotencyKey, currency = "USD", lines }) {
    if (!Array.isArray(lines) || lines.length < 2) {
      throw new Error("Entry requires at least 2 lines");
    }
    const net = lines.reduce((sum, l) => sum + l.amountCents, 0);
    if (net !== 0) {
      throw new Error(\`Unbalanced entry: net=\${net}\`);
    }
    const normalizedLines = lines.map((l) => ({
      account: l.account,
      amountCents: l.amountCents,
    }));
    if (idempotencyKey !== undefined && idempotencyKey !== null) {
      const key = String(idempotencyKey);
      const fp = fingerprintPayload(currency, normalizedLines);
      const existing = this.byKey.get(key);
      if (existing) {
        if (existing.fingerprint !== fp) {
          const err = new Error(\`Idempotency conflict for key \${key}\`);
          err.code = "IDEMPOTENCY_CONFLICT";
          throw err;
        }
        return existing.record;
      }
      const record = {
        id: \`ent_\${this.entries.length + 1}\`,
        idempotencyKey: key,
        currency,
        lines: normalizedLines,
      };
      this.entries.push(record);
      this.byKey.set(key, { fingerprint: fp, record });
      return record;
    }
    const record = {
      id: \`ent_\${this.entries.length + 1}\`,
      idempotencyKey: null,
      currency,
      lines: normalizedLines,
    };
    this.entries.push(record);
    return record;
  }

  postSplit({
    idempotencyKey,
    currency = "USD",
    fromAccount,
    toAccounts,
    weights,
    totalCents,
  }) {
    const shares = splitCents(totalCents, weights);
    const lines = [
      { account: fromAccount, amountCents: -totalCents },
      ...toAccounts.map((account, idx) => ({
        account,
        amountCents: shares[idx],
      })),
    ];
    return this.postEntry({ idempotencyKey, currency, lines });
  }

  balanceOf(account, currency = "USD") {
    let total = 0;
    for (const entry of this.entries) {
      if (entry.currency !== currency) continue;
      for (const line of entry.lines) {
        if (line.account === account) {
          total += line.amountCents;
        }
      }
    }
    return total;
  }
}
`,
    });
  },
  grade: ({ repoDir, graderDir }) => {
    const testRes = runHiddenNodeTest({
      graderDir,
      repoDir,
      testSource: `import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const mod = await import(pathToFileURL(join(process.env.BENCH_REPO_DIR, "src/index.mjs")).href);
const { Ledger, splitCents } = mod;

test("splitCents conserves pennies with largest-remainder tie-breaking", () => {
  assert.deepEqual(splitCents(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(splitCents(101, [1, 1, 1]), [34, 34, 33]);
  assert.deepEqual(splitCents(10, [1, 2, 5]), [1, 3, 6]);
  assert.deepEqual(splitCents(-100, [1, 1, 1]), [-34, -33, -33]);
  assert.throws(() => splitCents(100, [1, -1]), RangeError);
});

test("postSplit stays balanced on non-divisible amounts", () => {
  const ledger = new Ledger();
  ledger.postSplit({
    idempotencyKey: "split-1",
    currency: "USD",
    fromAccount: "payer",
    toAccounts: ["a", "b", "c"],
    weights: [1, 1, 1],
    totalCents: 100,
  });
  assert.equal(ledger.balanceOf("payer", "USD"), -100);
  assert.equal(
    ledger.balanceOf("a", "USD") + ledger.balanceOf("b", "USD") + ledger.balanceOf("c", "USD"),
    100,
  );
});

test("idempotencyKey deduplicates identical replays and rejects conflicts", () => {
  const ledger = new Ledger();
  const payload = {
    idempotencyKey: "k-42",
    currency: "EUR",
    lines: [
      { account: "cash", amountCents: -250 },
      { account: "rev", amountCents: 250 },
    ],
  };
  const first = ledger.postEntry(payload);
  const second = ledger.postEntry(payload);
  assert.equal(first.id, second.id);
  assert.equal(ledger.balanceOf("cash", "EUR"), -250);
  assert.throws(
    () =>
      ledger.postEntry({
        idempotencyKey: "k-42",
        currency: "EUR",
        lines: [
          { account: "cash", amountCents: -300 },
          { account: "rev", amountCents: 300 },
        ],
      }),
    (err) => err && err.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("balanceOf isolates currencies strictly", () => {
  const ledger = new Ledger();
  ledger.postEntry({
    currency: "USD",
    lines: [
      { account: "treasury", amountCents: -1000 },
      { account: "vendor", amountCents: 1000 },
    ],
  });
  ledger.postEntry({
    currency: "EUR",
    lines: [
      { account: "treasury", amountCents: -500 },
      { account: "vendor", amountCents: 500 },
    ],
  });
  assert.equal(ledger.balanceOf("treasury", "USD"), -1000);
  assert.equal(ledger.balanceOf("treasury", "EUR"), -500);
  assert.equal(ledger.balanceOf("treasury", "JPY"), 0);
});
`,
    });
    return {
      resolved: testRes.passed,
      testsPassed: testRes.passed,
      failedInvariants: [],
      durationMs: testRes.durationMs,
      details: testRes.passed
        ? "all hidden ledger assertions passed"
        : testRes.stderr || testRes.stdout,
    };
  },
};

const codingPyLogQueryFeature = {
  id: "coding-py-log-query-feature",
  dimension: "coding",
  tier: "standard",
  language: "python",
  title:
    "Python log analyzer: JSONL parsing, time/level filters & group-by CLI",
  supportsExternalAgents: true,
  materialize: (repoDir) =>
    initGitFixtureRepo({
      repoDir,
      files: {
        "pyproject.toml": `[project]\nname = "logquery"\nversion = "0.1.0"\n`,
        "logquery/__init__.py": `from .parser import parse_line\nfrom .stats import summarize\n\n__all__ = ["parse_line", "summarize"]\n`,
        "logquery/parser.py": `def parse_line(line: str):
    """Parse plain-text 'TIMESTAMP LEVEL SERVICE MESSAGE' lines."""
    raw = line.strip()
    if not raw:
        return None
    parts = raw.split(" ", 3)
    if len(parts) < 4:
        return None
    ts, level, service, message = parts
    return {
        "timestamp": ts,
        "level": level.upper(),
        "service": service,
        "message": message,
    }
`,
        "logquery/stats.py": `from collections import Counter

def summarize(records):
    counts = Counter(r["level"] for r in records)
    return {"total": sum(counts.values()), "by_level": dict(counts)}
`,
        "logquery/cli.py": `import argparse
import json
import sys
from .parser import parse_line
from .stats import summarize

def main(argv=None):
    parser = argparse.ArgumentParser(prog="logquery")
    parser.add_argument("file", help="Path to log file")
    args = parser.parse_args(argv)
    records = []
    with open(args.file, "r", encoding="utf-8") as fh:
        for line in fh:
            rec = parse_line(line)
            if rec is not None:
                records.append(rec)
    print(json.dumps(summarize(records), sort_keys=True))
    return 0

if __name__ == "__main__":
    sys.exit(main())
`,
        "tests/test_logquery.py": `import unittest
from logquery.parser import parse_line
from logquery.stats import summarize

class TestLogQuery(unittest.TestCase):
    def test_plain_text(self):
        rec = parse_line("2026-01-01T10:00:00Z INFO auth user signed in")
        self.assertEqual(rec["level"], "INFO")
        self.assertEqual(rec["service"], "auth")
        self.assertEqual(summarize([rec])["total"], 1)

if __name__ == "__main__":
    unittest.main()
`,
      },
    }),
  steps: [
    {
      kind: "turn",
      prompt: `Extend the \`logquery\` Python package cleanly without breaking existing plain-text parsing:
1. Update \`parse_line(line)\` in \`logquery/parser.py\` to also support JSONL records (JSON objects containing \`timestamp\`, \`level\`, \`service\`, \`message\`, normalizing \`level\` to uppercase). Malformed JSON or incomplete lines must return \`None\` without raising.
2. Add \`filter_records(records, min_level=None, since=None, service=None)\` in \`logquery/filters.py\` (and export from \`logquery/__init__.py\`), where level order is \`DEBUG < INFO < WARN < ERROR\` (treat \`WARNING\` as \`WARN\`), \`since\` filters ISO-8601 UTC timestamps \`>= since\`, and \`service\` matches exact service name.
3. Update \`summarize(records, group_by=None)\` in \`logquery/stats.py\` so when \`group_by\` is provided (e.g. \`"service"\` or \`"level"\`), the returned dict includes \`"groups": { key: count }\` alongside \`"total"\` and \`"by_level"\`.
4. Extend \`logquery/cli.py\` with optional flags \`--min-level\`, \`--since\`, \`--service\`, and \`--group-by\`.

Add tests in \`tests/test_logquery.py\` and verify with \`python3 -m unittest discover -s tests\`.`,
    },
  ],
  applyOracle: (repoDir) => {
    writeRepoFiles(repoDir, {
      "logquery/__init__.py": `from .filters import filter_records
from .parser import parse_line
from .stats import summarize

__all__ = ["filter_records", "parse_line", "summarize"]
`,
      "logquery/parser.py": `import json

def _normalize_level(level: str) -> str:
    upper = str(level).strip().upper()
    return "WARN" if upper == "WARNING" else upper

def parse_line(line: str):
    raw = line.strip()
    if not raw:
        return None
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
        except Exception:
            return None
        if not isinstance(obj, dict):
            return None
        for key in ("timestamp", "level", "service", "message"):
            if key not in obj or not isinstance(obj[key], str) or not obj[key].strip():
                return None
        return {
            "timestamp": obj["timestamp"].strip(),
            "level": _normalize_level(obj["level"]),
            "service": obj["service"].strip(),
            "message": obj["message"],
        }
    parts = raw.split(" ", 3)
    if len(parts) < 4:
        return None
    ts, level, service, message = parts
    return {
        "timestamp": ts,
        "level": _normalize_level(level),
        "service": service,
        "message": message,
    }
`,
      "logquery/filters.py": `from datetime import datetime

LEVEL_RANK = {
    "DEBUG": 10,
    "INFO": 20,
    "WARN": 30,
    "WARNING": 30,
    "ERROR": 40,
}

def _parse_iso(ts: str) -> datetime:
    normalized = ts.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    return datetime.fromisoformat(normalized)

def filter_records(records, min_level=None, since=None, service=None):
    min_rank = LEVEL_RANK.get(str(min_level).upper()) if min_level else None
    since_dt = _parse_iso(since) if since else None
    result = []
    for rec in records:
        if min_rank is not None:
            rec_rank = LEVEL_RANK.get(str(rec.get("level", "")).upper(), 0)
            if rec_rank < min_rank:
                continue
        if since_dt is not None:
            try:
                if _parse_iso(rec["timestamp"]) < since_dt:
                    continue
            except Exception:
                continue
        if service is not None and rec.get("service") != service:
            continue
        result.append(rec)
    return result
`,
      "logquery/stats.py": `from collections import Counter

def summarize(records, group_by=None):
    by_level = Counter(r["level"] for r in records)
    out = {"total": sum(by_level.values()), "by_level": dict(by_level)}
    if group_by:
        groups = Counter(str(r.get(group_by, "unknown")) for r in records)
        out["groups"] = dict(groups)
    return out
`,
      "logquery/cli.py": `import argparse
import json
import sys
from .filters import filter_records
from .parser import parse_line
from .stats import summarize

def main(argv=None):
    parser = argparse.ArgumentParser(prog="logquery")
    parser.add_argument("file", help="Path to log file")
    parser.add_argument("--min-level", dest="min_level", default=None)
    parser.add_argument("--since", dest="since", default=None)
    parser.add_argument("--service", dest="service", default=None)
    parser.add_argument("--group-by", dest="group_by", default=None)
    args = parser.parse_args(argv)
    records = []
    with open(args.file, "r", encoding="utf-8") as fh:
        for line in fh:
            rec = parse_line(line)
            if rec is not None:
                records.append(rec)
    filtered = filter_records(
        records,
        min_level=args.min_level,
        since=args.since,
        service=args.service,
    )
    print(json.dumps(summarize(filtered, group_by=args.group_by), sort_keys=True))
    return 0

if __name__ == "__main__":
    sys.exit(main())
`,
    });
  },
  grade: ({ repoDir, graderDir }) => {
    const testRes = runHiddenPythonTest({
      graderDir,
      repoDir,
      testSource: `import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from logquery import filter_records, parse_line, summarize
from logquery.cli import main

class TestHiddenLogQuery(unittest.TestCase):
    def test_jsonl_and_malformed(self):
        rec = parse_line('{"timestamp":"2026-01-01T12:00:00Z","level":"warning","service":"api","message":"slow"}')
        self.assertIsNotNone(rec)
        self.assertIn(rec["level"], ("WARN", "WARNING"))
        self.assertIsNone(parse_line("{bad json"))
        self.assertIsNone(parse_line('{"timestamp":"2026-01-01T12:00:00Z"}'))

    def test_filters_and_groupby_cli(self):
        lines = [
            "2026-01-01T09:00:00Z DEBUG auth boot",
            "2026-01-01T10:00:00Z INFO auth ok",
            '{"timestamp":"2026-01-01T11:00:00Z","level":"warn","service":"billing","message":"retry"}',
            '{"timestamp":"2026-01-01T12:00:00Z","level":"error","service":"billing","message":"boom"}',
            '{"timestamp":"2026-01-01T12:30:00Z","level":"error","service":"auth","message":"denied"}',
        ]
        parsed = [r for r in (parse_line(l) for l in lines) if r is not None]
        filtered = filter_records(parsed, min_level="WARN", since="2026-01-01T11:00:00Z")
        self.assertEqual(len(filtered), 3)
        summary = summarize(filtered, group_by="service")
        self.assertEqual(summary["total"], 3)
        self.assertEqual(summary["groups"], {"billing": 2, "auth": 1})

        with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8") as tmp:
            tmp.write("\\n".join(lines) + "\\n")
            tmp_path = tmp.name
        try:
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = main([tmp_path, "--min-level", "WARN", "--since", "2026-01-01T11:00:00Z", "--group-by", "service"])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(payload["total"], 3)
            self.assertEqual(payload["groups"]["billing"], 2)
        finally:
            os.unlink(tmp_path)

if __name__ == "__main__":
    unittest.main()
`,
    });
    return {
      resolved: testRes.passed,
      testsPassed: testRes.passed,
      failedInvariants: [],
      durationMs: testRes.durationMs,
      details: testRes.passed
        ? "all hidden logquery assertions passed"
        : testRes.stderr || testRes.stdout,
    };
  },
};

export const CODING_TASKS = [codingEsmLedgerBugfix, codingPyLogQueryFeature];
