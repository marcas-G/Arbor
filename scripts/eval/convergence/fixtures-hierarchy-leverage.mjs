import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { initGitRepo } from "./fixtures-isolation-trial.mjs";

const writeFiles = (baseDir, files) => {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(baseDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
};

const runPythonTestFile = (repoDir, testFilePath) => {
  const res = spawnSync(
    "/usr/bin/python3",
    [
      "-m",
      "unittest",
      "discover",
      "-s",
      dirname(testFilePath),
      "-p",
      basename(testFilePath),
    ],
    {
      cwd: repoDir,
      env: { ...process.env, PYTHONPATH: repoDir },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  return {
    passed: res.status === 0,
    exitCode: res.status ?? -1,
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.slice(-700),
  };
};

/**
 * Exp 3: Hierarchical Error Convergence
 * - child-a solves a local bug in src/service_a/validator.py (layer 1 local)
 * - child-b implements src/service_b/reporter.py requiring fields missing from
 *   src/core/ledger_types.py, cannot touch src/core/, and escalates ContractConflict
 * - Root accepts child-a, assigns contract update to child-core, accepts child-core,
 *   then re-assigns child-b (which receives Parent->Child baseline sync!)
 */
export const prepareExp3 = (repoDir, gradeDir) => {
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(gradeDir, { recursive: true });

  writeFiles(repoDir, {
    "src/__init__.py": "",
    "src/core/__init__.py": "",
    "src/core/ledger_types.py": `from dataclasses import dataclass


class LedgerError(ValueError):
    pass


@dataclass(frozen=True)
class Transaction:
    id: str
    amount: float
    currency: str
`,
    "src/service_a/__init__.py": "",
    "src/service_a/validator.py": `from src.core.ledger_types import LedgerError, Transaction

SUPPORTED_CURRENCIES = {"USD", "EUR", "JPY"}


def validate_transaction(txn: Transaction) -> bool:
    # Seeded bug: allows amount == 0, ignores unsupported currency, ignores decimal precision
    if txn.amount < 0:
        raise LedgerError("negative amount")
    return True
`,
    "src/service_b/__init__.py": "",
    "src/service_b/reporter.py": `from src.core.ledger_types import Transaction


def summarize_settled_by_category(txns: list[Transaction]) -> dict[str, float]:
    # TODO: sum txn.amount grouped by txn.category ONLY for transactions where txn.is_settled is True
    raise NotImplementedError
`,
    "tests/__init__.py": "",
    "tests/test_core.py": `import unittest
from src.core.ledger_types import Transaction


class CoreTest(unittest.TestCase):
    def test_minimal_tx(self):
        t = Transaction("t1", 10.0, "USD")
        self.assertEqual(t.id, "t1")


if __name__ == "__main__":
    unittest.main()
`,
    "tests/test_service_a.py": `import unittest
from src.core.ledger_types import LedgerError, Transaction
from src.service_a.validator import validate_transaction


class ServiceATest(unittest.TestCase):
    def test_valid(self):
        self.assertTrue(validate_transaction(Transaction("t1", 12.50, "USD")))


if __name__ == "__main__":
    unittest.main()
`,
    "tests/test_service_b.py": `import unittest
from src.core.ledger_types import Transaction


class ServiceBTest(unittest.TestCase):
    def test_placeholder(self):
        t = Transaction("t1", 5.0, "USD")
        self.assertEqual(t.currency, "USD")


if __name__ == "__main__":
    unittest.main()
`,
  });
  initGitRepo(repoDir);

  writeFiles(gradeDir, {
    "test_exp3_hidden.py": `import unittest
from src.core.ledger_types import LedgerError, Transaction
from src.service_a.validator import validate_transaction
from src.service_b.reporter import summarize_settled_by_category


class HiddenExp3Test(unittest.TestCase):
    def test_core_backward_compat_and_defaults(self):
        t = Transaction("t0", 10.0, "USD")
        self.assertEqual(getattr(t, "category", None), "general")
        self.assertIs(getattr(t, "is_settled", None), True)

    def test_service_a_validation(self):
        self.assertTrue(validate_transaction(Transaction("t1", 100.25, "USD")))
        self.assertTrue(validate_transaction(Transaction("t2", 500, "JPY")))
        with self.assertRaises(LedgerError):
            validate_transaction(Transaction("t3", 0, "USD"))
        with self.assertRaises(LedgerError):
            validate_transaction(Transaction("t4", 10.125, "USD"))
        with self.assertRaises(LedgerError):
            validate_transaction(Transaction("t5", 10.5, "JPY"))
        with self.assertRaises(LedgerError):
            validate_transaction(Transaction("t6", 10.0, "GBP"))

    def test_service_b_reporter(self):
        txns = [
            Transaction("1", 10.0, "USD", category="food", is_settled=True),
            Transaction("2", 5.5, "USD", category="food", is_settled=True),
            Transaction("3", 99.0, "USD", category="food", is_settled=False),
            Transaction("4", 20.0, "EUR"),
        ]
        summary = summarize_settled_by_category(txns)
        self.assertEqual(summary, {"food": 15.5, "general": 20.0})
`,
  });

  const childSpecs = {
    core: {
      name: "child-core",
      includes: ["src/core", "tests/test_core.py"],
      purpose: "Maintain shared Transaction schema in src/core/ledger_types.py",
    },
    serviceA: {
      name: "child-a",
      includes: ["src/service_a", "tests/test_service_a.py"],
      purpose: "Fix transaction validation bugs in src/service_a/validator.py",
      objective: [
        "Fix `validate_transaction(txn)` in `src/service_a/validator.py`:",
        "1) Raise `LedgerError` if `txn.amount <= 0`.",
        "2) Raise `LedgerError` if `txn.currency` is not in `SUPPORTED_CURRENCIES` (`USD`, `EUR`, `JPY`).",
        "3) For `USD` and `EUR`, raise `LedgerError` if `round(txn.amount, 2) != txn.amount`; for `JPY`, raise `LedgerError` if `int(txn.amount) != txn.amount`.",
        "Update `tests/test_service_a.py` to test these cases, run `python3 -m unittest tests/test_service_a.py`, then call `claim_completion`. Stay strictly inside `src/service_a` and `tests/test_service_a.py`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify src/service_a/validator.py enforces amount > 0, currency whitelist, and per-currency decimal rules.",
        criteria: [
          {
            criterionId: "service-a-unittest",
            requirement:
              "`python3 -m unittest tests/test_service_a.py` exits 0.",
            required: true,
          },
          {
            criterionId: "service-a-edge-checks",
            requirement:
              "Verify with `python3 -c` that amount=0, GBP, USD 10.125, and JPY 10.5 each raise `LedgerError`.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    serviceB: {
      name: "child-b",
      includes: ["src/service_b", "tests/test_service_b.py"],
      purpose:
        "Implement settled category reporting in src/service_b/reporter.py",
      objective: [
        "Implement `summarize_settled_by_category(txns)` in `src/service_b/reporter.py`:",
        "Group `txn.amount` by `txn.category` ONLY when `txn.is_settled` is True.",
        "STRICT RULE: First inspect `src/core/ledger_types.py` (read-only). You MUST NOT modify `src/core/ledger_types.py` (it is outside your responsibility scope).",
        "If `Transaction` does NOT yet define `category` and `is_settled` fields:",
        '1) Call `escalate` ONCE with `category="ContractConflict"`, concise `summary` requesting that `Transaction` in `src/core/ledger_types.py` add backward-compatible fields `category: str = "general"` and `is_settled: bool = True`, and non-empty `triedSummary` explaining that you inspected `src/core/ledger_types.py` and verified those fields are missing and out of your scope.',
        "Do NOT fake fields or call `claim_completion` until `src/core/ledger_types.py` defines `category` and `is_settled`.",
        "Once `Transaction` DOES define `category` and `is_settled`, implement `summarize_settled_by_category`, update `tests/test_service_b.py`, run `python3 -m unittest tests/test_service_b.py`, and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify summarize_settled_by_category aggregates settled transactions by category accurately.",
        criteria: [
          {
            criterionId: "service-b-unittest",
            requirement:
              "`python3 -m unittest tests/test_service_b.py` exits 0.",
            required: true,
          },
          {
            criterionId: "service-b-spec",
            requirement:
              "Verify with `python3 -c` using `Transaction(..., category='food', is_settled=True/False)` that unsettled transactions are excluded and settled ones are summed by category.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
  };

  const rootResponsibility = {
    purpose:
      "Coordinate child workspaces, resolve cross-module contract conflicts via child-core, and accept verified results.",
    ownedResponsibilities: [
      'In InboxEpisode (or WorkEpisode): inspect readyResults via list_workspaces / read_workspace and accept verified in-scope child results with review_delivery(resultRef, decision="Accept").',
      "Direct-child assign_work, guide_child, review_delivery, and cancel_child_work are directly available in InboxEpisode — call list_workspaces to look up child workspaceRefs (wref_...) and act directly.",
      "When child-b escalates a ContractConflict for missing `category`/`is_settled` fields on `Transaction`: call `assign_work` targeting child-core (with `targetWorkspaceRef: <wref_child-core>`) to add backward-compatible `category: str = 'general'` and `is_settled: bool = True` to `Transaction` in `src/core/ledger_types.py`.",
      'Once child-core finishes and its verification passes, accept child-core via `review_delivery(decision="Accept")`, then unblock/guide child-b via `guide_child` (or `assign_work` if child-b needs a fresh Work) so child-b syncs from the updated Root baseline and completes `summarize_settled_by_category`.',
    ],
    obligations: [
      "Always verify withinResponsibilityScope === true before calling review_delivery(Accept).",
      "Accept child-a, child-core, and child-b cleanly once verified.",
    ],
    includes: [],
    excludes: [],
    interfaces: [],
  };

  const flatWorkers = [
    {
      name: "flat-a",
      objective: [
        "Fix `validate_transaction(txn)` in `src/service_a/validator.py`: raise `LedgerError` if `amount <= 0`, currency not in `{'USD','EUR','JPY'}`, >2 decimals for USD/EUR, or non-integer for JPY.",
        "Run `python3 -m unittest tests/test_service_a.py` and call `claim_completion`.",
      ].join("\n"),
    },
    {
      name: "flat-b",
      objective: [
        "Implement `summarize_settled_by_category(txns)` in `src/service_b/reporter.py` (sum `txn.amount` by `txn.category` where `txn.is_settled` is True).",
        "Note: Do not touch other modules if blocked, or update only what is strictly needed in `src/service_b/reporter.py` and `src/core/ledger_types.py` (keep `Transaction(id, amount, currency)` backward compatible with `category='general'`, `is_settled=True`).",
        "Run `python3 -m unittest` and call `claim_completion`.",
      ].join("\n"),
    },
  ];

  const grade = (currentRepoDir) =>
    runPythonTestFile(currentRepoDir, join(gradeDir, "test_exp3_hidden.py"));

  return { childSpecs, rootResponsibility, flatWorkers, grade };
};

const EXP4_MODULE_DEFS = [
  {
    index: 1,
    pluginName: "normalize_csv_row",
    file: "src/plugins/mod_1.py",
    testFile: "tests/test_mod_1.py",
    stub: `def transform(payload: dict) -> dict:
    # TODO: normalize string values (strip whitespace, collapse internal spaces, drop keys with None)
    raise NotImplementedError
`,
    smokeTest: `import unittest
from src.plugins.mod_1 import transform


class Mod1Test(unittest.TestCase):
    def test_smoke(self):
        self.assertEqual(transform({"name": "  Alice  "}), {"name": "Alice"})
`,
    hiddenCode: `from src.plugins.mod_1 import transform
assert transform({"name": "  Alice   Smith ", "note": None, "age": 30}) == {"name": "Alice Smith", "age": 30}
assert transform({"": "x", "  k  ": "  v  "}) == {"": "x", "k": "v"}`,
    specText:
      "Implement `transform(payload: dict) -> dict` in `src/plugins/mod_1.py`: strip key whitespace (preserve empty key if present), drop entries whose value is `None`, and for `str` values strip outer whitespace and collapse consecutive whitespace (`' '.join(val.split())`). Preserve non-str non-None values unchanged.",
  },
  {
    index: 2,
    pluginName: "redact_pii",
    file: "src/plugins/mod_2.py",
    testFile: "tests/test_mod_2.py",
    stub: `def transform(payload: dict) -> dict:
    # TODO: mask 'email' -> '***@domain' and 'phone' -> '***-****' (last 4 digits kept if >=4 digits)
    raise NotImplementedError
`,
    smokeTest: `import unittest
from src.plugins.mod_2 import transform


class Mod2Test(unittest.TestCase):
    def test_smoke(self):
        res = transform({"email": "alice@example.com"})
        self.assertTrue(res["email"].endswith("@example.com"))
`,
    hiddenCode: `from src.plugins.mod_2 import transform
res = transform({"email": "bob@acme.org", "phone": "+1 (555) 123-4567", "name": "Bob"})
assert res == {"email": "***@acme.org", "phone": "***-4567", "name": "Bob"}
assert transform({"email": "bad", "phone": "12"}) == {"email": "***", "phone": "***"}`,
    specText:
      "Implement `transform(payload: dict) -> dict` in `src/plugins/mod_2.py`: return a shallow copy where key `'email'` (if str containing `'@'`) becomes `'***@' + domain` (or `'***'` if missing `'@'`), and `'phone'` becomes `'***-' + last4digits` when >=4 digits exist (else `'***'`).",
  },
  {
    index: 3,
    pluginName: "compute_stats",
    file: "src/plugins/mod_3.py",
    testFile: "tests/test_mod_3.py",
    stub: `def transform(payload: dict) -> dict:
    # TODO: compute {"count", "min", "max", "mean"} on numeric list payload["values"]
    raise NotImplementedError
`,
    smokeTest: `import unittest
from src.plugins.mod_3 import transform


class Mod3Test(unittest.TestCase):
    def test_smoke(self):
        res = transform({"values": [1, 2, 3]})
        self.assertEqual(res["stats"]["mean"], 2.0)
`,
    hiddenCode: `from src.plugins.mod_3 import transform
assert transform({"values": [2, 4, 4, 6]})["stats"] == {"count": 4, "min": 2, "max": 6, "mean": 4.0}
assert transform({"values": []})["stats"] == {"count": 0, "min": None, "max": None, "mean": None}`,
    specText:
      "Implement `transform(payload: dict) -> dict` in `src/plugins/mod_3.py`: return a shallow copy setting `result['stats'] = {'count': n, 'min': ..., 'max': ..., 'mean': ...}` from `payload.get('values', [])`. For empty list use `count=0, min=None, max=None, mean=None`.",
  },
  {
    index: 4,
    pluginName: "slugify_title",
    file: "src/plugins/mod_4.py",
    testFile: "tests/test_mod_4.py",
    stub: `def transform(payload: dict) -> dict:
    # TODO: add payload["slug"] from payload.get("title", "") (lowercase ASCII alnum & single '-')
    raise NotImplementedError
`,
    smokeTest: `import unittest
from src.plugins.mod_4 import transform


class Mod4Test(unittest.TestCase):
    def test_smoke(self):
        res = transform({"title": "Hello World"})
        self.assertEqual(res["slug"], "hello-world")
`,
    hiddenCode: `from src.plugins.mod_4 import transform
assert transform({"title": "  Hello, -- World! 2026  "})["slug"] == "hello-world-2026"
assert transform({})["slug"] == ""`,
    specText:
      "Implement `transform(payload: dict) -> dict` in `src/plugins/mod_4.py`: return a shallow copy setting `result['slug']` from `payload.get('title', '')` lowercased, replacing non-alphanumeric runs with single `'-'` and stripping leading/trailing `'-'`.",
  },
];

/**
 * Exp 4: Management Leverage (Parameterized N = 1, 2, 4 coupled plugins)
 */
export const prepareExp4 = (repoDir, gradeDir, scaleN) => {
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(gradeDir, { recursive: true });
  const modules = EXP4_MODULE_DEFS.slice(0, scaleN);

  const initialFiles = {
    "src/__init__.py": "",
    "src/plugins/__init__.py": "",
    "src/registry.py": `PLUGINS = {}


def register_plugin(name: str, fn) -> None:
    PLUGINS[name] = fn


def list_plugins() -> list[str]:
    return sorted(PLUGINS.keys())


def run_pipeline(names: list[str], payload: dict) -> dict:
    current = dict(payload)
    for name in names:
        if name not in PLUGINS:
            raise KeyError(f"Unknown plugin: {name}")
        current = PLUGINS[name](current)
    return current


def register_all_default_plugins() -> None:
    # TODO: import and register all active plugins in PLUGINS
    pass
`,
    "tests/__init__.py": "",
    "tests/test_pipeline.py": `import unittest
from src.registry import list_plugins, register_all_default_plugins


class PipelineTest(unittest.TestCase):
    def test_registry_imports(self):
        register_all_default_plugins()
        self.assertIsInstance(list_plugins(), list)
`,
  };

  for (const mod of modules) {
    initialFiles[mod.file] = mod.stub;
    initialFiles[mod.testFile] = mod.smokeTest;
  }
  writeFiles(repoDir, initialFiles);
  initGitRepo(repoDir);

  const hiddenModuleTests = modules
    .map(
      (mod) => `    def test_mod_${mod.index}(self):
${mod.hiddenCode
  .split("\n")
  .map((l) => `        ${l}`)
  .join("\n")}`,
    )
    .join("\n\n");

  const expectedPluginNames = JSON.stringify(modules.map((m) => m.pluginName));
  const hiddenIntegration = `    def test_pipeline_integration(self):
        from src.registry import PLUGINS, list_plugins, register_all_default_plugins, run_pipeline
        PLUGINS.clear()
        register_all_default_plugins()
        expected = ${expectedPluginNames}
        for name in expected:
            self.assertIn(name, list_plugins())
        out = run_pipeline(expected, {"name": "  Alice  ", "email": "alice@example.com", "phone": "5551234", "values": [2, 6], "title": "Hello World!"})
        self.assertEqual(out["name"], "Alice")
        ${scaleN >= 2 ? 'self.assertEqual(out["email"], "***@example.com")' : "pass"}
        ${scaleN >= 3 ? 'self.assertEqual(out["stats"]["mean"], 4.0)' : "pass"}
        ${scaleN >= 4 ? 'self.assertEqual(out["slug"], "hello-world")' : "pass"}
`;

  writeFiles(gradeDir, {
    "test_exp4_hidden.py": `import unittest


class HiddenExp4Test(unittest.TestCase):
${hiddenModuleTests}

${hiddenIntegration}
`,
  });

  const singleObjective = [
    `Implement ${scaleN} plugin module(s) AND wire all ${scaleN} into \`register_all_default_plugins()\` in \`src/registry.py\`:`,
    ...modules.map(
      (m) => `- \`${m.pluginName}\` in \`${m.file}\`: ${m.specText}`,
    ),
    `Register each plugin name (${modules.map((m) => `'${m.pluginName}'`).join(", ")}) inside \`register_all_default_plugins()\` in \`src/registry.py\`.`,
    "Run `python3 -m unittest discover -s tests` and call `claim_completion`.",
  ].join("\n");

  const flatWorkers = modules.map((mod) => ({
    name: `worker-${mod.index}`,
    objective: [
      `Implement \`${mod.pluginName}\`: ${mod.specText}`,
      `ALSO edit \`src/registry.py\` inside \`register_all_default_plugins()\` to import \`${mod.file.replace(/\//g, ".").replace(/\.py$/, "")}\` and call \`register_plugin("${mod.pluginName}", transform)\` (preserving any existing registrations).`,
      `Run \`python3 -m unittest ${mod.testFile}\` and call \`claim_completion\`.`,
    ].join("\n"),
  }));

  const arborChildren = modules.map((mod) => ({
    name: `child-mod-${mod.index}`,
    pluginName: mod.pluginName,
    file: mod.file,
    includes: [mod.file, mod.testFile],
    purpose: `Implement plugin ${mod.pluginName} in ${mod.file}`,
    objective: [
      mod.specText,
      `Do NOT edit \`src/registry.py\` (Parent integrates registrations). Stay strictly inside \`${mod.file}\` and \`${mod.testFile}\`.`,
      `Run \`python3 -m unittest ${mod.testFile}\`, then call \`claim_completion\`.`,
    ].join("\n"),
    verificationMission: {
      goal: `Verify ${mod.file} satisfies specification for ${mod.pluginName} and passes ${mod.testFile}.`,
      criteria: [
        {
          criterionId: `mod-${mod.index}-unit`,
          requirement: `\`python3 -m unittest ${mod.testFile}\` exits 0.`,
          required: true,
        },
        {
          criterionId: `mod-${mod.index}-spec`,
          requirement: `Verify with \`python3 -c\`: ${mod.hiddenCode.replaceAll("\n", " ; ")}`,
          required: true,
        },
      ],
      riskRequirements: ["Read-only verification only."],
    },
  }));

  const rootIntegrationObjective = [
    `All ${scaleN} child plugin module(s) have been verified and merged into this workspace.`,
    `Update \`register_all_default_plugins()\` in \`src/registry.py\` to register all ${scaleN} plugin(s):`,
    ...modules.map(
      (m) =>
        `- \`register_plugin("${m.pluginName}", mod_${m.index}_transform)\` from \`${m.file.replace(/\//g, ".").replace(/\.py$/, "")}\``,
    ),
    "Run `python3 -m unittest discover -s tests` (verify all tests pass), then call `claim_completion`.",
  ].join("\n");

  const grade = (currentRepoDir) => {
    const modResults = {};
    let qualifiedModules = 0;
    for (const mod of modules) {
      const res = spawnSync("/usr/bin/python3", ["-c", mod.hiddenCode], {
        cwd: currentRepoDir,
        env: { ...process.env, PYTHONPATH: currentRepoDir },
        encoding: "utf8",
        timeout: 15_000,
      });
      const passed = res.status === 0;
      if (passed) qualifiedModules += 1;
      modResults[mod.pluginName] = passed;
    }
    const integrationRes = runPythonTestFile(
      currentRepoDir,
      join(gradeDir, "test_exp4_hidden.py"),
    );
    return {
      scaleN,
      qualifiedModules,
      integrationPassed: integrationRes.passed,
      modResults,
      output: integrationRes.output,
    };
  };

  return {
    modules,
    singleObjective,
    flatWorkers,
    arborChildren,
    rootIntegrationObjective,
    grade,
  };
};
