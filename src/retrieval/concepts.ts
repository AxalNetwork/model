import { terms, tokens } from './text.ts';

/**
 * What people say and what papers write for the same thing, one meaning per line. Phrases count as a whole, because "pull the plug" has nothing to do with
 * plugs. This is general business English. Names, values and phrases of one company do not belong here: they would fit its test questions and nothing else.
 */
const MEANINGS = `
raise money, raise, raising, fundraise, fundraising, bring in money, bring in, target size, fund size, target
first close, first closing, final close, final closing, close the fund, stop taking money
fund, vehicle, pool of money, investment vehicle
cheque, check size, ticket, ticket size, investment size, investment amount, put in, write a cheque, write a check, invest, investing, initial investment
smallest, minimum, at least, lowest, least, floor, starts at, starting at, from
largest, biggest, maximum, at most, highest, up to, cap, ceiling, upper limit, limit, hard cap, no more than, most
investor, backer, limited partner, lp, shareholder, family office, institution
general partner, gp, managing partner, manager of the fund, fund manager
carried interest, carry, share of profits, share of the profits, share of the profit, cut of the profits, profit share, performance fee
management fee, yearly charge, annual fee, annual charge, yearly fee
preferred return, hurdle, hurdle rate, before the managers get
dpi, paid back, paid out, distributed, distribution, distributions, cash returned, money back, returned to investors, give back, gave back
tvpi, total value, moic, multiple of money, times the money, gross multiple, net multiple
irr, internal rate of return, annual return, yearly return
commitment, committed, commit, pledge, pledged, signed up for, promised, soft circled, signalled, signaled, indicated
capital call, drawdown, call capital, call the money, notice to pay
pre money, premoney, worth before, valued before, valuation before, before the money
post money, postmoney, worth after, valued after, valuation after, after the money
valuation, valued at, worth, value, price tag
convertible, convertible note, convertible loan, note, safe, loan that turns into shares, convertible instrument
convert, converts, conversion, turn into shares, turns into shares, turned into shares, turned into stock, become shares, become equity
discount, cheaper, lower price, rebate, reduction, price cut, money off, knock off
seed round, seed, first round, seed money, seed financing
round, financing, financing round, funding round, investment round
lead, led, lead investor, leading, headed, took the lead
dilution, diluted, water down, give up ownership, lose ownership
option pool, stock options, share options, options, employee shares, esop
vesting, vest, vests, vested, earn back, earn their shares, earn their stock, earned over, unvested
cliff, nothing before, first year without
ownership, own, owns, stake, equity, shareholding, holds, hold, share of the company, slice of the company, shares
common stock, common shares, ordinary shares, ordinary stock, common, ordinary
cap table, who owns what, ownership table
board, board seat, seat on the board, board of directors, director, observer
founder, cofounder, co founder, founding team, started the company, people who started
spin out, spinout, spin off, incorporate, incorporated, incorporation, set up as a company, become a company, own company, register the company, registered, founded, legal entity
studio, venture builder, venture studio, foundry, us
idea, concept, opportunity, thesis, hypothesis
problem interview, discovery interview, customer interview, interview, interviews, interviewed, talked to, talk to, spoke to, spoke with, speak to, conversation, conversations
participant, interviewee, respondent, people we interviewed, people we talked to
validation, validate, validated, prove, proof, test the idea, find out whether, find out if, evidence that
stage gate, gate, milestone, checkpoint, stage, step, phase
kill criteria, kill criterion, kill, stop, stopped, pull the plug, call it off, give up, abandon, shut down, end it, walk away, pull out, close down, discontinue, halt, wind down, drop, scrap
continue, go on, keep going, carry on, proceed, go ahead, green light, greenlight, move forward
decide, decision, decided, chose, choose, chosen, picked, pick, make up its mind, opted, selected, select, agreed on, settled on, went with, go with
reason, reasons, because, why, rationale, due to, the grounds
decline, declined, pass on, passed, said no, say no, reject, rejected, turn down, turned down, refuse, refused, not interested, no thanks
approve, approved, approval, sign off, signs off, signed off, signoff, give the ok, okay, permission, authorise, authorize, agree to, clear, consent
approver, reviewer, who has to agree, second pair of eyes
vote, votes, voting, majority, unanimous, investment committee, committee
meeting, gathering, get together, event, conference, assembly, agm, annual meeting, summit, offsite, retreat
due diligence, diligence, dd, checks before investing, homework
data room, dataroom, documents for investors
term sheet, terms, conditions, deal terms
burn, burn rate, net burn, cash burn, losing, lose money, lose each month, spend each month, spending per month, go through each month, money going out
runway, months of cash, cash left, money left, how long the money lasts, last us, money lasts, run out, runs out, before the money runs out, cash lasts
cash, cash balance, money in the bank, in the bank, bank balance, cash at bank, cash on hand
revenue, sales, turnover, income, take in, money coming in, topline, earnings, brought in, made
recurring revenue, arr, mrr, annual recurring revenue, monthly recurring revenue, subscription revenue, subscriptions
gross margin, margin, left after costs, keep of each sale, profit margin, contribution margin
profit, profitable, break even, breakeven, in the black, make money, ebitda
cost, costs, expense, expenses, spend, spending, outlay, expenditure, pay for, paid for, set us back, bill, charge, charged, price
budget, budgeted, set aside, allocated, allocation, allowed to spend, can spend, earmarked, envelope
share, slice, portion, fraction, chunk, part, proportion, percentage, percent, how much of
receivables, receivable, owed, owe us, owes us, unpaid, outstanding invoices, outstanding, late payers, have not paid
overdue, late, past due, behind on, missed the deadline, delayed, delay, slipped, slip, behind schedule
invoice, invoices, bill, billing, billed
payment terms, days to pay, net 30, pay within, settle, time to pay
audit, auditor, auditors, external check, check the books
close the books, month end, month end close, books locked, books, ledger, accounts, bookkeeping, accounting
forecast, forecasts, projection, projected, prediction, predicted, expect, expected, plan, planned, outlook, estimate, estimated
actual, actually, in reality, really, turned out, came out
target, goal, aim, objective, plan, want to reach, hope to, quota, okr
compared with, versus, against, relative to, instead of, rather than
variance, difference, gap, short of, shortfall, missed by, off by, below plan, above plan
reimburse, reimbursed, reimbursement, expense claim, get back, paid back, claim back, claim, hand in, submit, file, receipts, receipt
per diem, daily allowance, daily food allowance, meal allowance, meals, food, subsistence, eat, lunch, dinner
travel, trip, trips, business trip, journey, flight, flights, fly, train, on the road
hotel, accommodation, overnight, lodging, room for the night, place to stay, stay
customer, customers, client, clients, buyer, buyers, account, accounts, paying users, user, users, subscriber, subscribers
churn, churned, cancelled, canceled, cancel, cancellation, attrition, left, leave us, leaving, lost customers, lose customers, stopped paying, quit, walked away
retention, retained, stay, stayed, stick around, renewal, renewals, renew, renewed, still using, keep using, came back, come back
net revenue retention, nrr, net retention, expansion
nps, net promoter score, promoter, would recommend, satisfaction, csat, happy, happiness, how satisfied
acquisition cost, cac, cost to win a customer, cost to acquire, win a customer, customer acquisition
lifetime value, ltv, clv, worth over time
payback, payback period, earn back, recoup, recover the cost, pays for itself, pay for itself
conversion, conversion rate, convert, converted, sign up, signed up, become paying, turned into customers, trial to paid
free trial, trial, try, try out, try it, for free, free, without paying, test for free, trial period
price, pricing, price list, list price, costs per, charge for, how much is, fee, fees, rate, rates, tariff
plan, tier, package, edition, bundle, subscription, licence, license
cheapest, lowest price, entry plan, entry level, basic plan, starter, lowest tier
per user, per seat, per head, per person, each user, for each worker, per employee, each employee, per worker
pilot, trial run, test run, test site, first customers, proof of concept, poc, try out, beta, early access
launch, launched, go live, went live, live, roll out, rollout, rolled out, release, released, ship, shipped, open to everyone, general availability, available to all, every customer, all customers
start, starts, began, begin, begins, kick off, kicks off, commence, starting, launch, first day, open
end, ends, finish, finished, finishes, wrap up, complete, completed, completion, over, done
market size, size of the market, how big is the market, market, addressable market, tam, sam, segment, total spend
growth, grow, growing, grows, grew, growth rate, cagr, increase, increased, went up, rise, rose, expand, expanding, climb, up by, faster
fall, fell, drop, dropped, decrease, decreased, went down, reduced, reduction, down by, shrink, shrank, cut, lower, saving, savings, saved
competitor, competitors, rival, rivals, alternative, alternatives, competition, other vendors, up against
supplier, vendor, provider, contractor, third party, partner, agency
region, territory, country, countries, where, location, based in, geography, area
tariff, tariffs, customs, customs duty, import duty, import duties, duties, import tax, border costs
acquisition, acquired, acquire, bought, buy, buys, buying, purchase, purchased, takeover, exit, exits, sold
purchase decision, buying decision, who decides, decision maker, decides, holds the budget, who buys, economic buyer, signs the contract
employee, employees, staff, worker, workers, people, team, team members, colleagues, headcount, workforce, fte, full timer, full time
manager, boss, head of, lead, runs, in charge, responsible, owner, owns, looks after, who handles, handles, handled by, accountable, takes care of, contact person
salary, salaries, pay, paid, earn, earns, compensation, wage, wages, make per month, take home, stipend, monthly pay, remuneration
pay band, salary band, band, pay range, range, level, grade
bonus, bonuses, extra pay, reward, incentive
raise, pay rise, pay raise, salary increase, more pay
leave, annual leave, holiday, holidays, vacation, days off, time off, paid leave, paid days, off work, pto
parental leave, maternity, maternity leave, paternity, paternity leave, new baby, baby, birth, when a child is born, new parent, non primary parent, secondary carer, secondary caregiver, other parent, partner leave
sick leave, sick, ill, illness, sickness, unwell, sick day, sick days
bereavement, bereavement leave, death in the family, funeral, family member dies, relative dies, compassionate leave
notice period, notice, resign, resignation, quit, hand in notice, leaving the company, terminate, termination, end the contract
probation, probation period, trial months, first months, new hire
hire, hired, hires, hiring, recruit, recruiting, recruitment, vacancy, open role, open position, job opening, candidate, candidates, applicant, search
offer, job offer, offer made, offered
referral, refer, referred, referral bonus, recommend a friend, recommending, recommend someone, know someone
onboarding, onboard, first week, settle in, new joiner, new joiners, new starter, get started
training, course, courses, learning, learning budget, conference budget, education, study
remote, work from home, home office, working from home, from home, hybrid, in the office, office days, on site
residency, resident, entrepreneur in residence, eir, entrepreneurs in residence
extension, extend, extended, longer, prolong, more time, renewed for
laptop, equipment, hardware, computer, device, devices, kit
incident, outage, down, major incident, broken, not working, cannot work, can't work, stops working, unavailable, sev1, severity 1, p1, crash, service is down
on call, oncall, rota, rotation, pager, duty, standby, who answers at night, out of hours
respond, response, response time, react, reply, answer, acknowledge, get back to, pick up
escalate, escalation, call, phone, ring, contact, notify, tell, reach, inform, alert, let know, report to
data breach, breach, leaked, leak, exposed, personal data, private details, personal information, privacy, private data, customer data got out, gdpr
data protection officer, dpo, privacy officer, privacy lead
postmortem, post mortem, incident review, review after an incident, lessons learned, write up
backup, backups, export, exports, copy, copies, snapshot, dump
restore, recover, recovery, back online, bring back, get back, rto, recovery time, up again, recovered
data loss, rpo, recovery point, how much data can we lose, lost data
keep, kept, retain, retained, retention, retention period, store, stored, hold on to, held, hold, storage period, save, saved for
delete, deleted, deletion, wipe, wiped, erase, erased, remove, removed, destroy, destroyed, purge, throw away, get rid of, expire, expires, cleaned up
recording, recordings, audio, tape, tapes, video, transcript, transcripts, recorded
upload, uploads, send us, attachment, attachments, file size, file, files
deploy, deployment, deployed, deploys, release, push to production, go to production, ship, rollout
traffic, share of traffic, requests, visitors, canary, exposure, gets first
roll back, rollback, undo, revert, reverted, go back, take back, previous version
test coverage, coverage, tests, tested, covered by tests
code review, review, reviews, reviewed, reviewer, reviewers, pull request, look at the code, check the code
shared library, shared libraries, shared packages, common packages, shared code, common code, shared
database, databases, d1, postgres, sql, data store
queue, queues, messages, message, dead letter, dlq
retry, retries, retried, try again, tries again, attempts, attempt, tries, how many times
job, jobs, cron, scheduled job, nightly job, overnight job, scheduled, schedule, runs at, batch
overnight, nightly, at night, during the night, every night, daily
log, logs, request logs, logging, records
latency, slow, speed, response time, how fast, p95, delay, seconds to
uptime, availability, sla, service level, guaranteed, reliability
migration, migrate, migrated, move over, moved to, switch, switched, switch over, change over, cutover, replace, replaced
architecture decision, adr, technical choice, design decision
security, secure, access, password, passwords, credentials, secrets, secret, keys, token, login, sign in, mfa, two factor
permission, permissions, rights, allowed, may, can, access rights, entitled, authorised, authorized
rights to the data, data rights, licence to use, license to use, usage rights, training rights, allowed to train, may be used, use for training
model, models, llm, language model, ai model, ai
agent, agents, assistant, bot, bots, copilot, automated worker
prompt, prompts, instructions to the model, prompt library, system prompt
evaluation, evaluate, evaluated, eval, evals, benchmark, test set, golden set, check quality, quality check, measure quality, score, scores, scoring, graded
accuracy, accurate, correct, right, correctness, precision, quality, hit rate, how often is it right, error rate, wrong, mistakes, mistake, errors, error, gets wrong
hallucination, hallucinate, made up, makes things up, invents, invented, unsupported claim, unsupported claims, no source, without a source
human review, human in the loop, person checks, person has to look, reviewed by a person, manual review, by hand, manually, manual check, a human, somebody checks
automation, automate, automated, automatic, automatically, without a person, on its own, by itself, hands off, unattended
inference cost, token cost, model cost, cost per run, cost per task, cost per call, model bill, ai spend, tokens
threshold, cut off, cutoff, limit, bar, pass mark, minimum score, required score, trigger
time saved, saves, save time, hours saved, faster, quicker, less time
draft, drafts, first version, first draft
summary, summarise, summarize, memo, digest, brief, report
pipeline, funnel, deal flow, dealflow, leads, prospects, deals in progress
source, sourcing, sourced, find deals, where deals come from, origin, came from
screen, screening, screened, filter, filtered, first look, triage
portfolio, portfolio companies, companies we own, our companies, ventures
follow on, reserve, reserves, reserved, keep back, set aside for later, later rounds
strategy, focus, priority, priorities, theme, themes, focus area
lawyer, lawyers, law firm, counsel, legal, attorney, solicitor
contract, agreement, deal, signed contract, paperwork
insurance, insurer, insured, cover, policy, insurance company
tax, taxes, vat, corporation tax, tax credit
grant, grants, subsidy, public money, subsidised
loan, debt, credit line, venture debt, borrow, borrowed, lender, facility
interest, interest rate, coupon
monthly, per month, each month, every month, a month, month
yearly, annual, annually, per year, each year, a year, every year, per annum
weekly, per week, each week, every week, a week, at least weekly, once a week
daily, per day, each day, a day, every day
quarterly, per quarter, each quarter, a quarter, every quarter, every three months
twice a year, half yearly, semi annual, every six months
hour, hours, how long, duration, takes, take, lasts, length, period, how much time
deadline, due, due date, by when, cut off date, latest, no later than, within
usually, typical, typically, normally, average, on average, mean, median, tend to
first, initial, at the beginning, at first, to begin with, starting, opening
new, latest, newest, current, now, these days, at present, updated, recent
next year, coming year, 2026
warehouse, depot, storage site, storage
restaurant, cafe, pub, bar, hospitality, catering
doctor, clinic, clinics, practice, medical, dentist, dental, hospital, health
electricity, power, energy, grid
temperature, cold, cooling, fridge, refrigeration, cold chain, chilled
pharma, pharmaceutical, pharmaceuticals, medicine, drugs, medicines
appointment, booking, bookings, calendar, slot, reservation
phone, mobile, smartphone, handset, app
website, web, site, page, pages, online
machine, machines, equipment, plant, factory, manufacturing
shipping, delivery, deliver, delivered, logistics, freight, transport
warning, warnings, alarm, alarms, alert, alerts, notification, notifications
ignore, ignored, skip, skipped, dismiss, dismissed, overlook, pay no attention
thank you, gift, voucher, gift card, incentive, compensation for time, honorarium
office, offices, workspace, desk, desks, headquarters
problem, problems, issue, issues, trouble, pain, pain point, complaint, complaints, complain, frustration, struggle, bothers
want, wants, need, needs, ask for, asked for, request, requested, demand, wish
risk, risks, danger, concern, concerns, worry, worries, worried
rule, rules, policy, policies, guideline, guidelines, must, requirement, requirements, required, standard, standards
change, changes, changed, update, updated, amend, amended, modify, revise, revised
`;
type Phrase = { words: string[]; meaning: number };
const byFirst = new Map<string, Phrase[]>();
/** Words with several meanings stand in several lines. */
const lines = MEANINGS.trim().split('\n').map((l) => l.split(',').map((p) => tokens(p)));
for (const [meaning, phrases] of lines.entries()) for (const words of phrases) if (words.length) { const l = byFirst.get(words[0]!) ?? []; l.push({ words, meaning }); byFirst.set(words[0]!, l); }

export type Spotted = { meaning: number; from: number; to: number };
/** The meanings in a text, with the words that carry them. A longer phrase hides the shorter ones inside it. */
export function meanings(words: readonly string[]): Spotted[] {
  const all: Spotted[] = [];
  for (const [i, w] of words.entries()) for (const p of byFirst.get(w) ?? []) if (p.words.every((x, k) => words[i + k] === x)) all.push({ meaning: p.meaning, from: i, to: i + p.words.length });
  return all.filter((a) => !all.some((b) => b.from <= a.from && b.to >= a.to && b.to - b.from > a.to - a.from));
}

/** One thing that a question speaks of: a word, or a phrase with one meaning. */
export type Unit = { words: string[]; meanings: number[]; weight: number };
/** The question cut into units. Words without content count only as a part of a phrase. */
export function unitsOf(question: string, weights: ReadonlyMap<string, number>): Unit[] {
  const words = tokens(question), content = new Set(terms(question)), found = meanings(words), out: Unit[] = [], used = new Set<number>();
  for (const f of [...found].sort((a, b) => b.to - b.from - (a.to - a.from) || a.from - b.from)) {
    if (f.to - f.from < 2 || [...Array(f.to - f.from).keys()].some((k) => used.has(f.from + k))) continue;
    const part = words.slice(f.from, f.to);
    for (let k = f.from; k < f.to; k++) used.add(k);
    const mine = part.filter((w) => content.has(w));
    out.push({ words: part, meanings: found.filter((x) => x.from === f.from && x.to === f.to).map((x) => x.meaning), weight: Math.max(1, ...mine.map((w) => weights.get(w) ?? 0)) });
  }
  const seen = new Set<string>();
  for (const [i, w] of words.entries()) if (!used.has(i) && content.has(w) && !seen.has(w)) { seen.add(w); out.push({ words: [w], meanings: found.filter((x) => x.from === i && x.to === i + 1).map((x) => x.meaning), weight: weights.get(w) ?? 1 }); }
  return out;
}
