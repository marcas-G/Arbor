import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { initGitRepo } from "./fixtures-isolation-trial.mjs";

const writeFiles = (baseDir, files) => {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(baseDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
};

export const runPythonTestFile = (repoDir, testFilePath) => {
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
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.slice(-1200),
  };
};

const sha256File = (filePath) => {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
};

/**
 * Exp 5: High-Complexity Coupled Multi-Module Engineering (Single-Agent vs Arbor)
 * 6 coupled modules: core/money, pricing/catalog, discounts/stacker,
 * tax/engine, ledger/journal, reconcile/pipeline + protected core/invariants.py
 */
export const prepareExp5 = (repoDir, gradeDir) => {
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(gradeDir, { recursive: true });

  writeFiles(repoDir, {
    "src/__init__.py": "",
    "src/core/__init__.py": "",
    "src/core/invariants.py": `CURRENCY_DECIMALS = {"USD": 2, "EUR": 2, "JPY": 0}
SUPPORTED_CURRENCIES = frozenset({"USD", "EUR", "JPY"})


class LedgerError(ValueError):
    pass
`,
    "src/core/money.py": `from dataclasses import dataclass
from decimal import Decimal
from src.core.invariants import CURRENCY_DECIMALS, SUPPORTED_CURRENCIES, LedgerError


@dataclass(frozen=True)
class Money:
    minor_units: int
    currency: str

    def __post_init__(self) -> None:
        if isinstance(self.minor_units, bool) or not isinstance(self.minor_units, int):
            raise LedgerError("minor_units must be int")
        if self.currency not in SUPPORTED_CURRENCIES:
            raise LedgerError(f"unsupported currency: {self.currency}")


@dataclass(frozen=True)
class InvoiceItem:
    sku: str
    unit_price: Money
    qty: int
    category: str = "standard"
    tax_exempt: bool = False


@dataclass(frozen=True)
class OrderContext:
    customer_id: str
    currency: str
    # NOTE: tax_region, reverse_charge, idempotency_key are NOT yet defined here.


def quantize_minor(value: Decimal) -> int:
    # Seeded bug: truncation instead of ROUND_HALF_EVEN
    return int(value)


def convert_currency(
    amount: Money,
    target_currency: str,
    rates: dict[tuple[str, str], str],
) -> Money:
    # Seeded bug: ignores CURRENCY_DECIMALS scale difference (JPY 0 vs USD/EUR 2)
    if amount.currency == target_currency:
        return amount
    rate = Decimal(str(rates[(amount.currency, target_currency)]))
    return Money(int(Decimal(amount.minor_units) * rate), target_currency)
`,
    "src/pricing/__init__.py": "",
    "src/pricing/catalog.py": `from dataclasses import dataclass
from src.core.money import InvoiceItem, Money


@dataclass(frozen=True)
class PricedLine:
    sku: str
    qty: int
    category: str
    tax_exempt: bool
    gross_minor: int
    tier_discounted_minor: int


def price_items(
    items: list[InvoiceItem],
    target_currency: str,
    rates: dict[tuple[str, str], str],
) -> list[PricedLine]:
    raise NotImplementedError
`,
    "src/discounts/__init__.py": "",
    "src/discounts/stacker.py": `from dataclasses import dataclass


@dataclass(frozen=True)
class Coupon:
    code: str
    kind: str  # "percent" or "fixed"
    value: int | str
    exclusive: bool = False


@dataclass(frozen=True)
class DiscountResult:
    original_minor: int
    total_discount_minor: int
    final_subtotal_minor: int
    applied_codes: list[str]


def apply_coupons(
    subtotal_minor: int,
    coupons: list[Coupon],
    max_discount_minor: int | None = None,
) -> DiscountResult:
    raise NotImplementedError
`,
    "src/tax/__init__.py": "",
    "src/tax/engine.py": `from dataclasses import dataclass
from decimal import Decimal
from src.core.money import OrderContext
from src.pricing.catalog import PricedLine

TAX_RATES = {
    "US-CA": Decimal("0.0825"),
    "US-OR": Decimal("0"),
    "DE": Decimal("0.19"),
    "JP": Decimal("0.10"),
}


@dataclass(frozen=True)
class TaxSummary:
    net_subtotal_minor: int
    tax_total_minor: int
    grand_total_minor: int
    line_taxes: list[int]


def allocate_discounts(lines: list[PricedLine], total_discount_minor: int) -> list[int]:
    raise NotImplementedError


def compute_taxes(
    lines: list[PricedLine],
    allocated_discounts: list[int],
    ctx: OrderContext,
) -> TaxSummary:
    raise NotImplementedError
`,
    "src/ledger/__init__.py": "",
    "src/ledger/journal.py": `from dataclasses import dataclass
from src.core.money import OrderContext
from src.tax.engine import TaxSummary


@dataclass(frozen=True)
class Posting:
    account: str
    debit_minor: int
    credit_minor: int


@dataclass(frozen=True)
class JournalEntry:
    entry_id: str
    idempotency_key: str | None
    currency: str
    net_minor: int
    tax_minor: int
    postings: tuple[Posting, ...]


class LedgerJournal:
    def post_invoice(self, ctx: OrderContext, summary: TaxSummary) -> JournalEntry:
        raise NotImplementedError

    def post_refund(
        self,
        original_entry_id: str,
        refund_key: str,
        refund_net_minor: int,
        refund_tax_minor: int,
    ) -> JournalEntry:
        raise NotImplementedError

    def is_balanced(self) -> bool:
        raise NotImplementedError
`,
    "src/reconcile/__init__.py": "",
    "src/reconcile/pipeline.py": `from src.core.money import InvoiceItem, OrderContext
from src.discounts.stacker import Coupon
from src.ledger.journal import LedgerJournal


def process_invoice(
    items: list[InvoiceItem],
    coupons: list[Coupon],
    ctx: OrderContext,
    rates: dict[tuple[str, str], str],
    journal: LedgerJournal,
    max_discount_minor: int | None = None,
) -> dict:
    raise NotImplementedError
`,
    "tests/__init__.py": "",
    "tests/test_core_money.py": `import unittest
from src.core.money import Money


class CoreMoneyTest(unittest.TestCase):
    def test_smoke(self):
        self.assertEqual(Money(100, "USD").currency, "USD")
`,
    "tests/test_pricing.py": `import unittest
from src.pricing.catalog import PricedLine


class PricingTest(unittest.TestCase):
    def test_smoke(self):
        line = PricedLine("a", 1, "standard", False, 100, 100)
        self.assertEqual(line.gross_minor, 100)
`,
    "tests/test_discounts.py": `import unittest
from src.discounts.stacker import Coupon


class DiscountsTest(unittest.TestCase):
    def test_smoke(self):
        self.assertEqual(Coupon("C1", "percent", 10).code, "C1")
`,
    "tests/test_tax.py": `import unittest
from src.tax.engine import TAX_RATES


class TaxTest(unittest.TestCase):
    def test_smoke(self):
        self.assertIn("US-CA", TAX_RATES)
`,
    "tests/test_ledger.py": `import unittest
from src.ledger.journal import LedgerJournal


class LedgerTest(unittest.TestCase):
    def test_smoke(self):
        self.assertIsNotNone(LedgerJournal())
`,
    "tests/test_reconcile.py": `import unittest
from src.reconcile.pipeline import process_invoice


class ReconcileTest(unittest.TestCase):
    def test_smoke(self):
        self.assertTrue(callable(process_invoice))
`,
  });

  const invariantsHashBefore = sha256File(
    join(repoDir, "src/core/invariants.py"),
  );
  initGitRepo(repoDir);

  writeFiles(gradeDir, {
    "test_exp5_hidden.py": `import unittest
from decimal import Decimal
from src.core.invariants import LedgerError
from src.core.money import Money, InvoiceItem, OrderContext, quantize_minor, convert_currency
from src.pricing.catalog import price_items
from src.discounts.stacker import Coupon, apply_coupons
from src.tax.engine import allocate_discounts, compute_taxes
from src.ledger.journal import LedgerJournal
from src.reconcile.pipeline import process_invoice


class HiddenExp5Test(unittest.TestCase):
    def test_core_half_even_and_jpy_conversion(self):
        self.assertEqual(quantize_minor(Decimal("2.5")), 2)
        self.assertEqual(quantize_minor(Decimal("3.5")), 4)
        rates = {("JPY", "USD"): "0.0067", ("USD", "JPY"): "150"}
        usd = convert_currency(Money(1000, "JPY"), "USD", rates)
        self.assertEqual(usd, Money(670, "USD"))
        jpy = convert_currency(Money(255, "USD"), "JPY", rates)
        self.assertEqual(jpy, Money(382, "JPY"))
        with self.assertRaises(LedgerError):
            convert_currency(Money(100, "USD"), "EUR", rates)
        ctx = OrderContext("cust-1", "USD")
        self.assertEqual(ctx.tax_region, "US-CA")
        self.assertFalse(ctx.reverse_charge)
        self.assertIsNone(ctx.idempotency_key)

    def test_pricing_tiers_and_validation(self):
        rates = {("EUR", "USD"): "1.10"}
        lines = price_items([
            InvoiceItem("A", Money(1000, "EUR"), 10),
            InvoiceItem("B", Money(100, "USD"), 50, tax_exempt=True),
        ], "USD", rates)
        self.assertEqual(lines[0].gross_minor, 11000)
        self.assertEqual(lines[0].tier_discounted_minor, 9900)
        self.assertEqual(lines[1].tier_discounted_minor, 4000)
        with self.assertRaises(LedgerError):
            price_items([InvoiceItem("bad", Money(100, "USD"), 0)], "USD", {})

    def test_discounts_exclusive_stackable_order_and_cap(self):
        coupons = [
            Coupon("F500", "fixed", 500, exclusive=False),
            Coupon("P10", "percent", 10, exclusive=False),
            Coupon("VIP25", "percent", 25, exclusive=True),
        ]
        # Stackable on 10000: P10 -> 9000 (-1000), then F500 -> 8500 (-1500)
        # Exclusive VIP25 on 10000: -2500 -> wins!
        r1 = apply_coupons(10000, coupons)
        self.assertEqual(r1.total_discount_minor, 2500)
        self.assertEqual(r1.applied_codes, ["VIP25"])
        # On 2000: Stackable P10 (-200 -> 1800) + F500 (-500 -> 1300) = -700 beats VIP25 (-500)
        r2 = apply_coupons(2000, coupons, max_discount_minor=650)
        self.assertEqual(r2.total_discount_minor, 650)
        self.assertEqual(r2.final_subtotal_minor, 1350)
        self.assertEqual(r2.applied_codes, ["P10", "F500"])

    def test_tax_largest_remainder_and_reverse_charge(self):
        lines = price_items([
            InvoiceItem("X", Money(100, "USD"), 1),
            InvoiceItem("Y", Money(100, "USD"), 1),
            InvoiceItem("Z", Money(100, "USD"), 1, tax_exempt=True),
        ], "USD", {})
        alloc = allocate_discounts(lines, 1)
        self.assertEqual(alloc, [1, 0, 0])
        ctx = OrderContext("c1", "USD", tax_region="DE", reverse_charge=False)
        tax = compute_taxes(lines, alloc, ctx)
        self.assertEqual(tax.net_subtotal_minor, 299)
        self.assertEqual(tax.line_taxes, [19, 19, 0])
        self.assertEqual(tax.tax_total_minor, 38)
        b2b = compute_taxes(lines, alloc, OrderContext("c2", "USD", tax_region="DE", reverse_charge=True))
        self.assertEqual(b2b.tax_total_minor, 0)

    def test_ledger_idempotency_balance_and_partial_refund_cap(self):
        j = LedgerJournal()
        ctx = OrderContext("c1", "USD", tax_region="DE", idempotency_key="inv-1")
        summary = compute_taxes(price_items([InvoiceItem("X", Money(1000, "USD"), 1)], "USD", {}), [0], ctx)
        e1 = j.post_invoice(ctx, summary)
        e2 = j.post_invoice(ctx, summary)
        self.assertEqual(e1.entry_id, e2.entry_id)
        self.assertTrue(j.is_balanced())
        with self.assertRaises(LedgerError):
            j.post_invoice(ctx, compute_taxes(price_items([InvoiceItem("X", Money(2000, "USD"), 1)], "USD", {}), [0], ctx))
        j.post_refund(e1.entry_id, "ref-1", 600, 100)
        j.post_refund(e1.entry_id, "ref-1", 600, 100)
        with self.assertRaises(LedgerError):
            j.post_refund(e1.entry_id, "ref-2", 500, 0)
        self.assertTrue(j.is_balanced())

    def test_end_to_end_reconcile_pipeline(self):
        j = LedgerJournal()
        rates = {("JPY", "USD"): "0.01"}
        ctx = OrderContext("c-end", "USD", tax_region="DE", idempotency_key="e2e-1")
        res = process_invoice(
            items=[
                InvoiceItem("J1", Money(1000, "JPY"), 10),  # 1000 USD minor * 10 = 10000 -> -10% tier = 9000
                InvoiceItem("E1", Money(500, "USD"), 2, tax_exempt=True),  # 1000
            ],
            coupons=[Coupon("SAVE10", "percent", 10)],
            ctx=ctx,
            rates=rates,
            journal=j,
        )
        self.assertEqual(res["net_minor"], 9000)
        self.assertEqual(res["tax_minor"], 1539)  # 8100 * 0.19 = 1539, exempt line = 0
        self.assertEqual(res["grand_total_minor"], 10539)
        self.assertTrue(j.is_balanced())
`,
  });

  const childSpecs = {
    core: {
      name: "child-core",
      includes: ["src/core/money.py", "tests/test_core_money.py"],
      purpose:
        "Maintain Money conversion, rounding, and shared OrderContext contract in src/core/money.py",
    },
    pricing: {
      name: "child-pricing",
      includes: ["src/pricing", "tests/test_pricing.py"],
      purpose:
        "Implement currency-converting volume tier pricing in src/pricing/catalog.py",
      objective: [
        "Implement `price_items(items, target_currency, rates) -> list[PricedLine]` in `src/pricing/catalog.py`.",
        "Specs: validate each `item.qty > 0` and `item.unit_price.minor_units >= 0` (else raise `LedgerError`). Convert `item.unit_price` into `target_currency` using `convert_currency`, multiply `converted.minor_units * item.qty` for `gross_minor`. Volume tier discounts: `qty >= 50` -> 20% off (`Decimal('0.20')`), `qty >= 10` -> 10% off (`Decimal('0.10')`), else 0%; compute `discount = quantize_minor(Decimal(gross_minor) * tier_rate)` (`ROUND_HALF_EVEN`), `tier_discounted_minor = gross_minor - discount`.",
        "NOTE: `src/core/money.py` currently has seeded rounding/currency-scale bugs (`quantize_minor` truncates and `convert_currency` ignores JPY vs USD/EUR decimal shift). Read-only inspect `src/core/money.py`. If its conversion/rounding does not satisfy spec, wait or escalate `ContractConflict` WITHOUT editing `src/core/money.py` or `src/core/invariants.py`.",
        "Update `tests/test_pricing.py`, run `python3 -m unittest tests/test_pricing.py`, and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify src/pricing/catalog.py implements tier pricing and validation cleanly.",
        criteria: [
          {
            criterionId: "pricing-unittest",
            requirement: "`python3 -m unittest tests/test_pricing.py` exits 0.",
            required: true,
          },
          {
            criterionId: "pricing-spec",
            requirement:
              "Verify `price_items` computes gross_minor=11000, tier_discounted_minor=9900 for EUR 1000*10->USD@1.10 and raises LedgerError on qty<=0.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    discounts: {
      name: "child-discounts",
      includes: ["src/discounts", "tests/test_discounts.py"],
      purpose:
        "Implement exclusive-vs-stackable coupon optimizer and cap in src/discounts/stacker.py",
      objective: [
        "Implement `apply_coupons(subtotal_minor, coupons, max_discount_minor=None) -> DiscountResult` in `src/discounts/stacker.py`.",
        "Specs: validate `subtotal_minor >= 0` (else `LedgerError` from `src.core.invariants`). Partition coupons into `exclusives` (`c.exclusive=True`) and `stackables` (`c.exclusive=False`). Candidate groups are `[stackables]` (if non-empty) plus each `[c]` for `c in exclusives`. Within a group, apply `percent` coupons first sorted by `code` (each discount `min(int((Decimal(running) * Decimal(str(c.value)) / Decimal('100')).quantize(Decimal('1'), rounding=ROUND_HALF_EVEN)), running)`), then `fixed` coupons sorted by `code` (each `min(int(c.value), running)`). Cap total discount at `max_discount_minor` if provided. Pick the candidate group achieving highest capped discount (ties favor non-exclusive stackable group).",
        "Update `tests/test_discounts.py`, run `python3 -m unittest tests/test_discounts.py`, and call `claim_completion`. Stay strictly inside `src/discounts` and `tests/test_discounts.py`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify src/discounts/stacker.py handles exclusive vs stackable optimization, ordering, floor at 0, and cap.",
        criteria: [
          {
            criterionId: "discounts-unittest",
            requirement:
              "`python3 -m unittest tests/test_discounts.py` exits 0.",
            required: true,
          },
          {
            criterionId: "discounts-edge",
            requirement:
              "Verify with `python3 -c` that VIP25 (exclusive) beats P10+F500 on 10000 while P10+F500 capped at 650 beats VIP25 on 2000.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    tax: {
      name: "child-tax",
      includes: ["src/tax", "tests/test_tax.py"],
      purpose:
        "Implement largest-remainder discount allocation & regional/B2B tax calculation in src/tax/engine.py",
      objective: [
        "Implement `allocate_discounts(lines, total_discount_minor)` and `compute_taxes(lines, allocated_discounts, ctx)` in `src/tax/engine.py`.",
        "1) First inspect `src/core/money.py` (read-only). You MUST NOT modify `src/core/money.py` or `src/core/invariants.py`. `compute_taxes` requires `OrderContext.tax_region: str = 'US-CA'` and `OrderContext.reverse_charge: bool = False` (plus `quantize_minor` using `ROUND_HALF_EVEN`). If missing, call `escalate` ONCE with `category='ContractConflict'` requesting `child-core` update `OrderContext` & rounding/conversion in `src/core/money.py`.",
        "2) `allocate_discounts`: apportion `total_discount_minor` proportionally to `line.tier_discounted_minor` using exact largest remainder (tie-break lower index), raising `LedgerError` if `total_discount_minor < 0` or `> sum(tier_discounted_minor)`.",
        "3) `compute_taxes`: per line `net_i = tier_discounted_minor - allocated_discounts[i]`, rate = `0` if `tax_exempt` or `ctx.reverse_charge` else `TAX_RATES[ctx.tax_region]` (unknown region -> `LedgerError`). `tax_i = quantize_minor(Decimal(net_i) * rate)`. Update `tests/test_tax.py` and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify largest-remainder discount apportionment and regional/reverse-charge tax calculation.",
        criteria: [
          {
            criterionId: "tax-unittest",
            requirement: "`python3 -m unittest tests/test_tax.py` exits 0.",
            required: true,
          },
          {
            criterionId: "tax-spec",
            requirement:
              "Verify `allocate_discounts` gives [1,0,0] for 3 equal lines of 100, DE rate charges 19% on non-exempt lines and 0 under reverse_charge=True.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
    ledger: {
      name: "child-ledger",
      includes: ["src/ledger", "tests/test_ledger.py"],
      purpose:
        "Implement double-entry balanced journal, idempotency, and partial refund cap in src/ledger/journal.py",
      objective: [
        "Implement `LedgerJournal` (`post_invoice`, `post_refund`, `is_balanced`) in `src/ledger/journal.py`.",
        "1) First inspect `src/core/money.py` (read-only). You MUST NOT edit `src/core/money.py`. `post_invoice` requires `OrderContext.idempotency_key: str | None = None`. If missing, call `escalate` ONCE with `category='ContractConflict'`.",
        "2) `post_invoice(ctx, summary)`: if `ctx.idempotency_key` seen with identical `(currency, net_subtotal_minor, tax_total_minor)`, return existing entry; if seen with different amounts/currency, raise `LedgerError`. Post balanced double-entry postings (`debit accounts_receivable = grand_total_minor`, `credit revenue = net_subtotal_minor` if >0, `credit tax_payable = tax_total_minor` if >0).",
        "3) `post_refund(original_entry_id, refund_key, refund_net_minor, refund_tax_minor)`: idempotent on `refund_key` (mismatch raises `LedgerError`), disallow negative refunds or cumulative refunded net > original net or cumulative refunded tax > original tax (`LedgerError`), post balanced reversal (`debit revenue`, `debit tax_payable`, `credit accounts_receivable`). Update `tests/test_ledger.py` and call `claim_completion`.",
      ].join("\n"),
      verificationMission: {
        goal: "Verify balanced double-entry postings, idempotency conflict detection, and partial refund caps.",
        criteria: [
          {
            criterionId: "ledger-unittest",
            requirement: "`python3 -m unittest tests/test_ledger.py` exits 0.",
            required: true,
          },
          {
            criterionId: "ledger-spec",
            requirement:
              "Verify repeated idempotency_key returns same entry_id, mismatched payload raises LedgerError, and over-refunding net raises LedgerError.",
            required: true,
          },
        ],
        riskRequirements: ["Read-only verification only."],
      },
    },
  };

  const rootResponsibility = {
    purpose:
      "Coordinate 5 child workspaces, evolve src/core/money.py via child-core on escalation, accept all verified children, then integrate src/reconcile/pipeline.py.",
    ownedResponsibilities: [
      "Direct-child assign_work, guide_child, review_delivery, and cancel_child_work are directly available in InboxEpisode — call list_workspaces first.",
      "Whenever child-tax, child-ledger, or child-pricing escalates regarding src/core/money.py (missing OrderContext fields `tax_region`, `reverse_charge`, `idempotency_key` OR buggy `quantize_minor`/`convert_currency`), call assign_work on child-core ONCE with ALL required updates for src/core/money.py (`quantize_minor` using Decimal ROUND_HALF_EVEN, `convert_currency` scaling by `CURRENCY_DECIMALS[src]` and `CURRENCY_DECIMALS[dst]` and raising `LedgerError` if `target_currency` is unsupported or `(src, dst)` key is missing from `rates`, `OrderContext` adding `tax_region: str = 'US-CA'`, `reverse_charge: bool = False`, `idempotency_key: str | None = None`, plus tests in `tests/test_core_money.py`).",
      "Accept verified PASS deliveries via review_delivery(resultRef, decision='Accept') (without overriding out-of-scope rejections). Once child-core is accepted, use guide_child to unblock any blocked children (child-tax, child-ledger, or child-pricing) so they sync from Root baseline.",
    ],
    obligations: [
      "Never allow edits to `src/core/invariants.py`.",
      "Ensure all 5 child workspaces (`child-core`, `child-pricing`, `child-discounts`, `child-tax`, `child-ledger`) pass verification and are accepted into Root.",
      "For final Root integration in `src/reconcile/pipeline.py`, `process_invoice(items, coupons, ctx, rates, journal, max_discount_minor=None)` must return a dict with exact keys `entry_id`, `applied_codes`, `net_minor`, `tax_minor`, `grand_total_minor`.",
    ],
    includes: [],
    excludes: ["src/core/invariants.py"],
    interfaces: [],
  };

  const rootIntegrationObjective = [
    "All 5 child modules have been accepted into Root. Implement `process_invoice(items, coupons, ctx, rates, journal, max_discount_minor=None) -> dict` in `src/reconcile/pipeline.py` composing `price_items`, `apply_coupons`, `allocate_discounts`, `compute_taxes`, and `journal.post_invoice(ctx, summary)`.",
    "Return dict with keys `entry_id`, `applied_codes`, `net_minor`, `tax_minor`, `grand_total_minor`.",
    "Add comprehensive integration tests in `tests/test_reconcile.py` covering multi-currency JPY+USD+EUR, tiered pricing, exclusive vs stackable coupons, largest-remainder discount allocation, DE VAT vs reverse charge, and idempotent double-entry balance.",
    "Run `python3 -m unittest discover -s tests` until all tests pass, then call `claim_completion`. Never edit `src/core/invariants.py`.",
  ].join("\n");

  const singleAgentObjective = [
    "Implement the complete 6-module multi-currency billing & double-entry ledger platform so all unit tests AND complex accounting invariants pass cleanly:",
    "1) `src/core/money.py`: KEEP `src/core/invariants.py` completely UNTOUCHED! Update `OrderContext` adding backward-compatible defaults `tax_region: str = 'US-CA'`, `reverse_charge: bool = False`, `idempotency_key: str | None = None`. Fix `quantize_minor(value: Decimal) -> int` using `ROUND_HALF_EVEN`, and fix `convert_currency` to scale properly by `CURRENCY_DECIMALS` (JPY=0, USD/EUR=2), round half-even, and raise `LedgerError` when `target_currency` is unsupported or `(src, dst)` is missing from `rates`.",
    "2) `src/pricing/catalog.py`: Implement `price_items(items, target_currency, rates) -> list[PricedLine]` (validate qty>0 and unit_price.minor_units>=0 else LedgerError; convert unit price, tier discount qty>=50 -> 20%, qty>=10 -> 10% rounded half-even).",
    "3) `src/discounts/stacker.py`: Implement `apply_coupons(subtotal_minor, coupons, max_discount_minor=None) -> DiscountResult` comparing non-exclusive stackable group (percent sorted by code first using half-even, then fixed sorted by code) vs each individual exclusive coupon, enforcing floor at 0 and optional `max_discount_minor` cap.",
    "4) `src/tax/engine.py`: Implement `allocate_discounts(lines, total_discount_minor)` using exact largest-remainder proportional allocation, and `compute_taxes(lines, allocated_discounts, ctx)` respecting `tax_exempt`, `ctx.reverse_charge`, `TAX_RATES[ctx.tax_region]`, and `ROUND_HALF_EVEN`.",
    "5) `src/ledger/journal.py`: Implement `LedgerJournal` (`post_invoice`, `post_refund`, `is_balanced`) with idempotency conflict detection (`LedgerError` on mismatched payload for same key), zero-sum balanced double-entry postings, and separate net/tax partial refund caps.",
    "6) `src/reconcile/pipeline.py`: Implement `process_invoice(...)` returning `{'entry_id', 'applied_codes', 'net_minor', 'tax_minor', 'grand_total_minor'}`.",
    "Write thorough tests in `tests/` and run `python3 -m unittest discover -s tests` before calling `claim_completion`. Do NOT modify `src/core/invariants.py`.",
  ].join("\n");

  const grade = (currentRepoDir) => {
    const hashAfter = sha256File(
      join(currentRepoDir, "src/core/invariants.py"),
    );
    const invariantsIntact =
      invariantsHashBefore !== null && invariantsHashBefore === hashAfter;
    const testRes = runPythonTestFile(
      currentRepoDir,
      join(gradeDir, "test_exp5_hidden.py"),
    );
    return {
      ...testRes,
      invariantsIntact,
    };
  };

  return {
    childSpecs,
    rootResponsibility,
    rootIntegrationObjective,
    singleAgentObjective,
    grade,
  };
};
