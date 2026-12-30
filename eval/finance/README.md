# Venture finance

Questions about funds, startups and rounds, answered from registered tables (#143, #220). A candidate finds rows. Code decides whether
they are the right ones, and code does the arithmetic.

**Shadow evaluation only.** No route uses this folder. All cases are invented and public, and one author wrote code, cases and labels.
No model has been run. Nothing here is advice about an investment.

## What it covers

| Area | Template | Result |
| --- | --- | --- |
| Fund analysis | `fund.capital` | uncalled capital, called share, invested capital |
| Fund performance | `fund.multiples`, `fund.yearly_return`, `deal.multiple` | DPI, RVPI, TVPI, IRR, realized and total multiple |
| Portfolio concentration and risk | `portfolio.concentration` | largest share, index, companies above the limit |
| Runway and burn rate | `company.runway` | net burn, months |
| Unit economics | `company.unit_economics` | acquisition cost, contribution, payback, lifetime value |
| Startup financial assessment | `company.assessment` | growth, gross margin |
| Valuation | `round.valuation` | post-money, price, new shares, share of the investor |
| Capitalization tables and dilution | `round.cap_table` | share of each holder and of the pool |
| Financing scenarios | `scenario.financing` | runway without and with the planned round |
| Investment screening | `screen.mandate` | does the ticket fit, does the share fit |
| Due diligence | `diligence.revenue` | stated against booked revenue |
| Investment memorandum evidence | `checkMemo` | every number is a result of the present tables |

## How a number comes about

1. `register.ts`: the owner of a source says what each row means: measure, state, entity, period, unit. The table has a revision,
   a digest, rights and a precedence. A wrong register is an error.
2. `resolve.ts`: finds the rows for a question in all tables, or stops with a code. It needs no model. If the register is this
   complete, use it alone.
3. `answer.ts`: asks a candidate the same question without the register's reading of the rows, and compares.
4. `formulas.ts`: exact fractions. The last step rounds down, also below zero.
5. `report.ts`: three ways side by side. The candidate calculates, code calculates with whatever was cited, or code calculates with
   checked rows only. Citations, inputs, arithmetic, stops and critical errors are counted apart.

## States and measures are two things

| State | Meaning | Kind of source |
| --- | --- | --- |
| `actual` | booked | ledger |
| `committed` | signed | contract |
| `estimate` | a valuation without a sale | ledger |
| `forecast` | a plan | plan |
| `claim` | said and not shown | statement |

Committed, paid-in and invested capital, realized proceeds and unrealized value are different measures. One never stands in for
another. Forecast inputs are accepted by `scenario.financing` and `cash.bridge.forecast`. Each result lists in `basis` what it rests on.

## What stops a calculation

`CONFLICT`, `SOURCE_GAP` (a withdrawn, expired or changed table holds a needed number), `CURRENCY_DIFFERS`, `PERIOD_TOO_OLD`,
`PERIOD_WRONG`, `STATE_WRONG`, `DAYS_DIFFER`, `TOTAL_DIFFERS`,
`HISTORY_LEFT_OUT` (a return that starts after the first flows of the fund), `INPUT_MISSING` and `FIGURE_INVALID`. No exchange rate and no missing
number is assumed. An empty quarter needs a row with 0.

## Which rows belong together

- **Contracts:** each signed term of a round or a SAFE names its contract. Terms of two rounds never mix, and each SAFE of a holder counts.
- **Parts and sums:** a row with an `item` is a part. Where a question needs the whole, a part alone stops it with `INPUT_MISSING`.
- **Days:** cash counts on the last day of the period, or on the day before a plan starts. Holders and pool are of the same day. Books from
  after today are an error.
- **Precedence:** a weaker source neither overrides nor blocks a stronger one, also when its currency or its sum differs.

## Conventions and limits

- **IRR:** whole quarters or years, each flow at the end of its step. Flows that change direction more than once are refused, because more
  than one rate may fit. Some of them have only one, and are refused too.
- **SAFEs:** post-money, with a cap only. A round below a cap is refused. The register has no field for a discount, interest or a
  liquidation preference, so code cannot notice one. Do not register such a contract as a plain SAFE. The pool increase comes before the round and does not dilute the new investor.
- **Shares of a cap table:** `parts` and displayed ownership use whole issued shares. `idealParts` retains the pre-rounding interest for comparison. Every rounding remainder is explicit in the hypothetical settlement receipt.
- **Planned round:** its money counts from the start of the plan. A round dated inside the plan is refused.
- **Lifetime value:** contribution divided by churn, with constant churn.
- **Capital account:** a fund that calls more than was promised, for example after recycling, is refused.
- **Numbers below zero** are refused in tables. A form such as `1.250` is refused as well, because it can mean two numbers.
- **Tables only.** Sentences are read by `eval/specialty/statements.ts`.
- **`state` in an answer** repeats what the question asks for. It is a check on the citation and no measure of understanding.
- `checkMemo` does not judge words, and it does not find a number that is written in words.
- The register is trusted. If its owner labels a row wrongly, the result is wrong.

## Run it

`node --import ./test/support/offline.ts --test eval/finance/test/finance.test.ts`


## Whole-share reconciliation (#270)

Formula version `axal.finance-figures/3` uses the proposed
`axal.whole-share-hypothetical/1` convention. Whole shares still floor for each
SAFE, pool increase and new-money allocation. Issued ownership is now the exact
whole count divided by total whole shares. Zero issued shares have zero issued
ownership. `idealParts` separately preserves theoretical pre-rounding interests.

Every priced round carries `settlement`, with exact requested consideration,
price, issued shares, represented consideration and residual for the investor
and each SAFE. Requested = represented + residual. Ideal total shares = issued
total + unissued fractional shares. Pool remainder is recorded separately.
Requested post-money and represented-consideration post-money are distinct.
Fractions serialize as numerator/denominator strings in `SettlementReceipt`.
Sub-cent residuals retain their exact fractions. Cash received stays
`not_verified`. An issued-share proposal supplies no bank receipt.

The convention's status is always `hypothetical_unapproved`, including exact
multiples. Independent finance/legal review must decide whether any remainder
is refunded, retained, escrowed or handled under another agreement-specific
rule. Code chooses none of those treatments. `FinanceResult` and checked-answer
receipts are version 2. Memorandum checks require explicit structured
`framing: "hypothetical"` for round figures and withhold missing settlement
metadata. Numeric support applies to that framing. Human approval remains open.
Unsupported note/discount/interest fields at the public priced-round boundary
raise `FIGURE_INVALID`. Direct runway periods must be positive safe integers,
including at the public helper boundary, and invalid periods receive the same
stable domain error.

### Preserved comparison and changed labels

`legacyFinanceCases()` preserves all 199 original #251 fixtures/labels exactly.
Its canonical digest is
`sha256:444313ed7d21d0c2d43a4115e0425328f5519620b9e28b95fe3e7da2fa35eb78`.
`financeCases()` uses explicit `axal.finance-labels/2` updates from
`settlement-labels.json`. The 12 changed cases are the valuation and cap-table
bases and their other-entity, lower-precedence, equal-second-source,
superseded-register and withdrawn-other controls. The ledger records every old
and new result, whole allocation, denominator and reason. Percentage labels
now floor issued ownership, for example 19.99 instead of the ideal 20 and 7.99
instead of the ideal 8. The original theoretical percentages remain available
in the archived comparison and receipt. The several-SAFEs regression similarly
uses 11.99 instead of ideal 12 when floor allocation leaves a fraction.

These are semantic convention changes, pending independent review. Tests retain
all labels through the archive digest and check the new ownership against whole
counts. Reports bind the actual labels digest and formula version. The legacy
comparison can still be replayed explicitly. Synthetic results remain ineligible
for qualification.

### Independent financial review requirements

A reviewer independent of the author and account must verify the proposed
round type, pre/post-money SAFE basis, pool dilution order, per-contract rounding,
reserved consideration treatment, requested versus represented valuation and
legal settlement terminology. Recompute the six price-100 examples, fractional
prices, tiny/multiple SAFEs, zero allocation and pool boundaries. Confirm exact
conservation and distinguish signed terms from cash receipts. Review all 12
label changes and the memo framing requirement. Keep #270/#143/#220 open until
their independent conventions and labels are accepted.

### Recorded #270 validation

Node 22.24.0 with existing locked `npm ci` dependencies. Finance plus extraction
and semantic-validation suites passed 62/62 with zero skips. Type checking and
validation passed. The full `npm run check` recorded 3,695 tests, 3,641 passed,
two failed, 52 skipped and zero cancelled, exiting 1. Both failures reproduce
on unchanged main: intake private-place and mirror artifact-sync checks. Mirror
requires Linux `/proc`; this run used macOS. Four isolated-copy defects were
caught by targeted assertions: lost investor residual, ideal interest presented
as issued ownership, fractional runway periods, and absent memo framing.
The implementation worktree stayed intact during those defect controls.


## Monthly cash and financial scenarios (#322, #220)

Formula version 4 adds `cash.bridge.actual` and `cash.bridge.forecast`, explicit
`fundingInflow` rows and monthly steps. Actual bridges require booked opening
cash, complete monthly income/cost/funding rows and a matching closing balance.
Forecast bridges combine actual opening cash with explicitly forecast flows.
Every month requires each flow role, including an explicit zero when none is
recorded. Signed terms cannot fill a received-funding role. Period-specific
category totals reconcile separately, with gaps and contradictions withheld.
Years/quarters remain the only supported IRR annualization steps.

Source selection now applies owner-registered authority before observation
recency within the admissible entity/period/state group. A weaker newer number
cannot override a stronger source. An authoritative source in another currency
stops the calculation. The two existing cross-date currency controls now assert
that policy explicitly. Equal-authority contradictions and explicit source
supersession retain their checks. Real authority/currentness metadata still
requires the approved source adapter and independent review.

The 199-case archive remains immutable. Current label version 3 adds two small
hand-calculated bridge controls, for 201 finance cases. Budget and bridge
arithmetic live in `scenario-math.ts`; the new venture module reuses the register,
resolver and checked-answer path. Budget allocation uses explicit weights and
the proposed largest-remainder minor-unit convention, with a stable id tie-break.
Exact allocation plus residual equals the owner budget. The settlement receipt
also discloses the residual between rounded ownership percentages and 100.
See `eval/venture/scenario/README.md` for scenario semantics and review gates.
