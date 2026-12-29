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
another. Only `scenario.financing` accepts a forecast. Each result lists in `basis` what it rests on.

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
- **Shares of a cap table** are exact before rounding. Only the count of new shares is rounded to whole ones.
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
