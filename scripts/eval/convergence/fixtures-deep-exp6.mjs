import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPythonTestFile } from "./fixtures-deep-exp5.mjs";
import { initGitRepo } from "./fixtures-isolation-trial.mjs";

const writeFiles = (baseDir, files) => {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(baseDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
};

/**
 * Exp 6: 3-Layer Recursive Tree (Root depth=0 -> Sub-Manager x2 depth=1 -> Leaf x4 depth=2)
 */
export const prepareExp6 = (repoDir, gradeDir) => {
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(gradeDir, { recursive: true });

  writeFiles(repoDir, {
    "src/__init__.py": "",
    "src/common/__init__.py": "",
    "src/common/record.py": `from dataclasses import dataclass


@dataclass(frozen=True)
class TelemetryRecord:
    tenant_id: str
    metric: str
    value: float
    unit: str
    # NOTE: trace_id and schema_version are NOT yet defined here.
`,
    "src/ingestion/__init__.py": "",
    "src/ingestion/schema.py": `from dataclasses import dataclass


@dataclass(frozen=True)
class NormalizedSample:
    tenant_id: str
    metric: str
    value_ms: float
    tags: tuple[str, ...]
    # NOTE: UNIT_MULTIPLIERS and normalize_to_ms(value, unit) are NOT yet defined here.
`,
    "src/ingestion/parser.py": `from src.common.record import TelemetryRecord


def parse_line(line: str) -> TelemetryRecord | None:
    # Seeded naive parser: breaks on quoted spaces, ignores comments poorly
    stripped = line.strip()
    if not stripped:
        return None
    parts = dict(item.split("=", 1) for item in stripped.split())
    return TelemetryRecord(parts["tenant"], parts["metric"], float(parts["value"]), parts["unit"])
`,
    "src/ingestion/normalizer.py": `from src.common.record import TelemetryRecord
from src.ingestion.schema import NormalizedSample


def normalize_record(rec: TelemetryRecord, tags: list[str] | None = None) -> NormalizedSample:
    raise NotImplementedError
`,
    "src/ingestion/pipeline.py": `from src.common.record import TelemetryRecord


def ingest_to_records(lines: list[str]) -> list[TelemetryRecord]:
    raise NotImplementedError
`,
    "src/analytics/__init__.py": "",
    "src/analytics/aggregator.py": `def aggregate_by_tenant(samples: list[tuple[str, float]]) -> dict[str, dict]:
    # Seeded stub: missing empty check, wrong p95 calculation
    raise NotImplementedError
`,
    "src/analytics/exporter.py": `from src.common.record import TelemetryRecord


def export_report(stats: dict[str, dict], records: list[TelemetryRecord]) -> dict:
    raise NotImplementedError
`,
    "src/analytics/pipeline.py": `from src.common.record import TelemetryRecord


def analyze_records(records: list[TelemetryRecord]) -> dict:
    raise NotImplementedError
`,
    "src/app.py": `def run_telemetry_pipeline(raw_lines: list[str]) -> dict:
    raise NotImplementedError
`,
    "tests/__init__.py": "",
    "tests/test_common.py": `import unittest
from src.common.record import TelemetryRecord


class CommonTest(unittest.TestCase):
    def test_minimal(self):
        r = TelemetryRecord("acme", "latency", 10.0, "ms")
        self.assertEqual(r.tenant_id, "acme")
`,
    "tests/ingestion/__init__.py": "",
    "tests/ingestion/test_parser.py": `import unittest
from src.ingestion.parser import parse_line


class ParserTest(unittest.TestCase):
    def test_basic(self):
        rec = parse_line("tenant=acme metric=latency value=12.0 unit=ms")
        self.assertEqual(rec.tenant_id, "acme")
`,
    "tests/ingestion/test_normalizer.py": `import unittest
from src.ingestion.schema import NormalizedSample


class NormalizerTest(unittest.TestCase):
    def test_smoke(self):
        s = NormalizedSample("acme", "latency", 12.0, ("api",))
        self.assertEqual(s.value_ms, 12.0)
`,
    "tests/ingestion/test_pipeline.py": `import unittest
from src.ingestion.pipeline import ingest_to_records


class IngestionPipelineTest(unittest.TestCase):
    def test_smoke(self):
        self.assertTrue(callable(ingest_to_records))
`,
    "tests/analytics/__init__.py": "",
    "tests/analytics/test_aggregator.py": `import unittest
from src.analytics.aggregator import aggregate_by_tenant


class AggregatorTest(unittest.TestCase):
    def test_smoke(self):
        self.assertTrue(callable(aggregate_by_tenant))
`,
    "tests/analytics/test_exporter.py": `import unittest
from src.analytics.exporter import export_report


class ExporterTest(unittest.TestCase):
    def test_smoke(self):
        self.assertTrue(callable(export_report))
`,
    "tests/analytics/test_pipeline.py": `import unittest
from src.analytics.pipeline import analyze_records


class AnalyticsPipelineTest(unittest.TestCase):
    def test_smoke(self):
        self.assertTrue(callable(analyze_records))
`,
    "tests/test_app.py": `import unittest
from src.app import run_telemetry_pipeline


class AppTest(unittest.TestCase):
    def test_smoke(self):
        self.assertTrue(callable(run_telemetry_pipeline))
`,
  });

  initGitRepo(repoDir);

  writeFiles(gradeDir, {
    "test_exp6_hidden.py": `import unittest
from src.common.record import TelemetryRecord
from src.ingestion.parser import parse_line
from src.ingestion.normalizer import normalize_record
from src.ingestion.pipeline import ingest_to_records
from src.analytics.aggregator import aggregate_by_tenant
from src.analytics.exporter import export_report
from src.analytics.pipeline import analyze_records
from src.app import run_telemetry_pipeline


class HiddenExp6Test(unittest.TestCase):
    def test_common_schema(self):
        r = TelemetryRecord("acme", "cpu", 10.0, "ms", trace_id="tr-9", schema_version="2.0")
        self.assertEqual(r.trace_id, "tr-9")
        self.assertEqual(r.schema_version, "2.0")

    def test_leaf_parser_quoted_comments_and_malformed(self):
        self.assertIsNone(parse_line("   "))
        self.assertIsNone(parse_line("# comment line"))
        r = parse_line('tenant="acme corp" metric="db query" value=2.5 unit=s')
        self.assertEqual(r.tenant_id, "acme corp")
        self.assertEqual(r.metric, "db query")
        self.assertAlmostEqual(r.value, 2.5)
        self.assertEqual(r.unit, "s")
        with self.assertRaises(ValueError):
            parse_line("tenant=only_one_field")

    def test_leaf_normalizer_and_schema(self):
        s = normalize_record(TelemetryRecord("acme", "latency", 1.5, "s"), tags=[" Beta ", "alpha", "beta"])
        self.assertAlmostEqual(s.value_ms, 1500.0)
        self.assertEqual(s.tags, ("alpha", "beta"))
        us = normalize_record(TelemetryRecord("acme", "latency", 2500.0, "us"))
        self.assertAlmostEqual(us.value_ms, 2.5)
        with self.assertRaises(ValueError):
            normalize_record(TelemetryRecord("acme", "latency", 1.0, "minutes"))

    def test_sub_ingestion_pipeline(self):
        recs = ingest_to_records([
            "# header",
            'tenant=a metric="api call" value=1.0 unit=s',
            'tenant=a metric=db value=500 unit=us',
        ])
        self.assertEqual(len(recs), 2)
        self.assertAlmostEqual(recs[0].value, 1000.0)
        self.assertEqual(recs[0].unit, "ms")
        self.assertAlmostEqual(recs[1].value, 0.5)

    def test_leaf_aggregator_and_exporter(self):
        self.assertEqual(aggregate_by_tenant([]), {})
        samples = [("t1", float(i)) for i in range(1, 21)] + [("t2", 42.0)]
        agg = aggregate_by_tenant(samples)
        self.assertEqual(agg["t1"]["count"], 20)
        self.assertAlmostEqual(agg["t1"]["sum"], 210.0)
        self.assertAlmostEqual(agg["t1"]["p95"], 19.0)
        self.assertEqual(agg["t2"], {"count": 1, "sum": 42.0, "p95": 42.0})
        exp = export_report(agg, [
            TelemetryRecord("t1", "m", 1.0, "ms", trace_id="tr-2", schema_version="1.0"),
            TelemetryRecord("t2", "m", 42.0, "ms", trace_id="tr-1", schema_version="1.0"),
        ])
        self.assertEqual(exp["schema_version"], "1.0")
        self.assertEqual(exp["trace_ids"], ["tr-1", "tr-2"])
        self.assertIn("t1", exp["tenants"])

    def test_root_end_to_end(self):
        report = run_telemetry_pipeline([
            "# start",
            'tenant="t1" metric="api" value=2.0 unit=s',
            'tenant="t1" metric="api" value=500 unit=us',
            'tenant="t2" metric="db" value=15.0 unit=ms',
        ])
        self.assertEqual(report["schema_version"], "1.0")
        self.assertEqual(report["tenants"]["t1"]["count"], 2)
        self.assertAlmostEqual(report["tenants"]["t1"]["sum"], 2000.5)
        self.assertAlmostEqual(report["tenants"]["t2"]["p95"], 15.0)
`,
  });

  const treeSpecs = {
    subIngestion: {
      name: "sub-ingestion",
      includes: ["src/ingestion", "tests/ingestion"],
      purpose:
        "Sub-Manager owning ingestion schema & pipeline and supervising leaf-parser + leaf-normalizer",
    },
    subAnalytics: {
      name: "sub-analytics",
      includes: ["src/analytics", "tests/analytics"],
      purpose:
        "Sub-Manager owning analytics pipeline and supervising leaf-aggregator + leaf-exporter",
    },
    leafParser: {
      name: "leaf-parser",
      includes: ["src/ingestion/parser.py", "tests/ingestion/test_parser.py"],
      purpose:
        "Parse telemetry log lines cleanly including quoted values, comments, and malformed errors",
      objective: [
        "Fix `parse_line(line: str) -> TelemetryRecord | None` in `src/ingestion/parser.py`.",
        'Specs: return `None` for empty/whitespace lines or `#` comment lines. Support quoted key=value tokens such as `tenant="acme corp" metric="db query" value=2.5 unit=s` using `shlex.split` (preserve spaces inside quotes, strip outer quotes). Require keys `tenant`, `metric`, `value`, `unit` and valid float `value`; raise `ValueError` if malformed or missing required keys.',
        "Also propagate optional `trace_id` token if present (falling back to default constructor if omitted). Do NOT modify `src/ingestion/schema.py` or `src/common/record.py`.",
        "Update `tests/ingestion/test_parser.py`, run `python3 -m unittest tests/ingestion/test_parser.py`, and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify src/ingestion/parser.py parses quoted values, comments, and rejects malformed lines.",
        criteria: [
          {
            criterionId: "parser-unit",
            requirement:
              "`python3 -m unittest tests/ingestion/test_parser.py` exits 0.",
            required: true,
          },
          {
            criterionId: "parser-spec",
            requirement:
              "Verify `parse_line` returns None for '# x' and '   ', parses quoted 'acme corp'/'db query', and raises ValueError on 'tenant=only_one_field'.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    leafNormalizer: {
      name: "leaf-normalizer",
      includes: [
        "src/ingestion/normalizer.py",
        "tests/ingestion/test_normalizer.py",
      ],
      purpose:
        "Normalize TelemetryRecord units via src/ingestion/schema.py and canonicalize tags",
      objective: [
        "Implement `normalize_record(rec: TelemetryRecord, tags: list[str] | None = None) -> NormalizedSample` in `src/ingestion/normalizer.py`.",
        "1) First read `src/ingestion/schema.py` (read-only; NEVER edit `src/ingestion/schema.py`). It MUST provide `UNIT_MULTIPLIERS` (and/or `normalize_to_ms(value, unit)`) converting `'ms'` (*1), `'s'` (*1000), `'us'` (*0.001) and rejecting unknown units with `ValueError`.",
        "2) If `UNIT_MULTIPLIERS` / `normalize_to_ms` is NOT yet in `src/ingestion/schema.py`, call `escalate` ONCE with `category='ContractConflict'` asking your parent (`sub-ingestion`) to add `UNIT_MULTIPLIERS = {'ms': 1.0, 's': 1000.0, 'us': 0.001}` and `normalize_to_ms(value: float, unit: str) -> float` to `src/ingestion/schema.py`. Do NOT fake it locally.",
        "3) Normalize `tags`: strip whitespace, lowercase, drop empty strings, deduplicate, and return sorted `tuple[str, ...]`. Update `tests/ingestion/test_normalizer.py` and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify normalize_record converts s/ms/us via schema.py and deduplicates/sorts tags.",
        criteria: [
          {
            criterionId: "normalizer-unit",
            requirement:
              "`python3 -m unittest tests/ingestion/test_normalizer.py` exits 0.",
            required: true,
          },
          {
            criterionId: "normalizer-spec",
            requirement:
              "Verify `normalize_record` converts 1.5s->1500.0ms, 2500us->2.5ms, sorts unique lowercased tags, and raises ValueError on unknown units.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    leafAggregator: {
      name: "leaf-aggregator",
      includes: [
        "src/analytics/aggregator.py",
        "tests/analytics/test_aggregator.py",
      ],
      purpose:
        "Aggregate samples by tenant with count, sum, and nearest-rank p95",
      objective: [
        "Implement `aggregate_by_tenant(samples: list[tuple[str, float]]) -> dict[str, dict]` in `src/analytics/aggregator.py`.",
        "Specs: return `{}` for empty input. Group by `tenant_id`, returning `{'count': n, 'sum': round(sum(vals), 6), 'p95': sorted_vals[math.ceil(0.95 * n) - 1]}` (for n=1, p95 is the single value; for n=20 integers 1..20, ceil(19.0)-1 = index 18 -> 19.0).",
        "Update `tests/analytics/test_aggregator.py`, run `python3 -m unittest tests/analytics/test_aggregator.py`, and call `claim_completion`. Stay strictly inside `src/analytics/aggregator.py` and `tests/analytics/test_aggregator.py`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify aggregate_by_tenant computes count, sum, and nearest-rank p95 including empty & single-element windows.",
        criteria: [
          {
            criterionId: "agg-unit",
            requirement:
              "`python3 -m unittest tests/analytics/test_aggregator.py` exits 0.",
            required: true,
          },
          {
            criterionId: "agg-spec",
            requirement:
              "Verify empty->{} and 1..20 gives p95=19.0, count=20, sum=210.0.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    leafExporter: {
      name: "leaf-exporter",
      includes: [
        "src/analytics/exporter.py",
        "tests/analytics/test_exporter.py",
      ],
      purpose:
        "Export tenant summary report enriched with TelemetryRecord trace_id and schema_version",
      objective: [
        "Implement `export_report(stats: dict[str, dict], records: list[TelemetryRecord]) -> dict` in `src/analytics/exporter.py`.",
        "1) First read `src/common/record.py` (read-only; NEVER edit `src/common/record.py`). `TelemetryRecord` MUST define `trace_id: str = 'trace-default'` and `schema_version: str = '1.0'`.",
        "2) If `trace_id` / `schema_version` are NOT yet on `TelemetryRecord`, call `escalate` ONCE with `category='ContractConflict'` asking your parent (`sub-analytics`) to ensure `TelemetryRecord` in `src/common/record.py` defines `trace_id: str = 'trace-default'` and `schema_version: str = '1.0'`.",
        "3) Once present, return `{'schema_version': records[0].schema_version if records else '1.0', 'trace_ids': sorted({r.trace_id for r in records}), 'tenants': stats}`. Update `tests/analytics/test_exporter.py` and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify export_report uses TelemetryRecord.trace_id and schema_version properly.",
        criteria: [
          {
            criterionId: "exporter-unit",
            requirement:
              "`python3 -m unittest tests/analytics/test_exporter.py` exits 0.",
            required: true,
          },
          {
            criterionId: "exporter-spec",
            requirement:
              "Verify `export_report` outputs schema_version and sorted trace_ids from TelemetryRecord instances.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
  };

  const layerPrompts = {
    subIngestionSchemaRepair: {
      objective: [
        "Your child `leaf-normalizer` escalated a `ContractConflict` on `src/ingestion/schema.py` (which is inside YOUR `src/ingestion` scope!). Do NOT escalate to Root — resolve this locally at Layer 1.",
        "1) Edit `src/ingestion/schema.py` to add `UNIT_MULTIPLIERS: dict[str, float] = {'ms': 1.0, 's': 1000.0, 'us': 0.001}` and `normalize_to_ms(value: float, unit: str) -> float` (raising `ValueError` on unsupported unit).",
        "2) Run `python3 -m unittest tests/ingestion/test_normalizer.py` or a quick smoke check.",
        "3) Call `guide_child` on `leaf-normalizer` (use `list_workspaces` to get its ref, tell it `src/ingestion/schema.py` now provides `UNIT_MULTIPLIERS` and `normalize_to_ms`, resume and complete).",
        "4) Call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify src/ingestion/schema.py defines UNIT_MULTIPLIERS and normalize_to_ms cleanly.",
        criteria: [
          {
            criterionId: "ing-schema",
            requirement:
              "Verify `from src.ingestion.schema import UNIT_MULTIPLIERS, normalize_to_ms` converts s/ms/us and raises ValueError on bad unit.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    subIngestionIntegration: {
      objective: [
        "Both `leaf-parser` and `leaf-normalizer` have verified results or delivered work. First call `list_workspaces`: for every direct child in `readyResults`, call `review_delivery(resultRef, decision='Accept')` to merge both leaves into your worktree.",
        "Then implement `ingest_to_records(lines: list[str]) -> list[TelemetryRecord]` in `src/ingestion/pipeline.py` calling `parse_line` and `normalize_record` and converting each `NormalizedSample` back to `TelemetryRecord(s.tenant_id, s.metric, s.value_ms, 'ms', trace_id=parsed.trace_id, schema_version=parsed.schema_version)`.",
        "Update `tests/ingestion/test_pipeline.py`, run `python3 -m unittest discover -s tests/ingestion`, and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify sub-ingestion integrated leaf-parser and leaf-normalizer returning ms-normalized TelemetryRecords and passes all ingestion tests.",
        criteria: [
          {
            criterionId: "ing-pipeline-unit",
            requirement:
              "`python3 -m unittest discover -s tests/ingestion` exits 0.",
            required: true,
          },
          {
            criterionId: "ing-pipeline-ms",
            requirement:
              "Verify `ingest_to_records(['tenant=a metric=m value=1.0 unit=s'])[0]` has `value == 1000.0` and `unit == 'ms'`.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    subAnalyticsEscalationTriage: {
      objective: [
        "Your child `leaf-exporter` escalated needing `trace_id` and `schema_version` on `TelemetryRecord` in `src/common/record.py`.",
        "1) Read `src/common/record.py` (read-only). It is OUTSIDE your `src/analytics` responsibility scope!",
        "2) If `trace_id` and `schema_version` are NOT yet on `TelemetryRecord`, call `escalate` ONCE with `category='ContractConflict'` asking Root to add `trace_id: str = 'trace-default'` and `schema_version: str = '1.0'` to `TelemetryRecord` in `src/common/record.py`.",
        "3) Once unblocked by Root (check `src/common/record.py` confirms `trace_id` and `schema_version` exist): call `guide_child` on `leaf-exporter` instructing it to inspect the updated `src/common/record.py` and complete `export_report`. Do NOT call `wait` after `guide_child`; immediately call `claim_completion` so your unblock handoff is verified.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify sub-analytics unblocked leaf-exporter after Root updated src/common/record.py.",
        criteria: [
          {
            criterionId: "analytics-triage-record",
            requirement:
              "Verify `TelemetryRecord('a','b',1.0,'ms')` has `trace_id='trace-default'` and `schema_version='1.0'`.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    subAnalyticsIntegration: {
      objective: [
        "Accept all verified direct children (`leaf-aggregator` and `leaf-exporter`) via `list_workspaces` + `review_delivery(resultRef, decision='Accept')`.",
        "Implement `analyze_records(records: list[TelemetryRecord]) -> dict` in `src/analytics/pipeline.py` calling `aggregate_by_tenant([(r.tenant_id, r.value) for r in records])` and `export_report(stats, records)`.",
        "Update `tests/analytics/test_pipeline.py`, run `python3 -m unittest discover -s tests/analytics`, and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify sub-analytics integrated leaf-aggregator and leaf-exporter and passes all analytics tests.",
        criteria: [
          {
            criterionId: "analytics-pipeline-unit",
            requirement:
              "`python3 -m unittest discover -s tests/analytics` exits 0.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    rootCommonSchemaRepair: {
      objective: [
        "`sub-analytics` escalated a cross-subtree `ContractConflict`: `TelemetryRecord` in `src/common/record.py` needs `trace_id: str = 'trace-default'` and `schema_version: str = '1.0'`.",
        "1) Update `src/common/record.py` preserving existing fields and adding `trace_id: str = 'trace-default'` and `schema_version: str = '1.0'`.",
        "2) Run `python3 -m unittest tests/test_common.py`.",
        "3) Call `guide_child` on `sub-analytics` informing it `src/common/record.py` has been updated and to resume unblocking `leaf-exporter`.",
        "4) Call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify src/common/record.py defines trace_id and schema_version defaults backward-compatibly.",
        criteria: [
          {
            criterionId: "common-unit",
            requirement: "`python3 -m unittest tests/test_common.py` exits 0.",
            required: true,
          },
          {
            criterionId: "common-fields",
            requirement:
              "Verify `TelemetryRecord('a','b',1.0,'ms', trace_id='x', schema_version='2')` succeeds.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    rootIntegration: {
      objective: [
        "Both `sub-ingestion` and `sub-analytics` are verified. First accept any remaining `readyResults` from direct children via `list_workspaces` + `review_delivery(resultRef, decision='Accept')`.",
        "Implement `run_telemetry_pipeline(raw_lines: list[str]) -> dict` in `src/app.py` composing `ingest_to_records` and `analyze_records`.",
        "Update `tests/test_app.py`, run `python3 -m unittest discover -s tests`, and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify end-to-end 3-layer telemetry pipeline tests pass cleanly.",
        criteria: [
          {
            criterionId: "app-all-tests",
            requirement: "`python3 -m unittest discover -s tests` exits 0.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
  };

  const grade = (currentRepoDir) =>
    runPythonTestFile(currentRepoDir, join(gradeDir, "test_exp6_hidden.py"));

  return { treeSpecs, layerPrompts, grade };
};
