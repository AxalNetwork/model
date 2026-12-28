# What only people can finish

The code and its tests end here. Each row below needs a person, a real account or a decision. Until then the issue stays
open, whatever the tests say. No model, script or second session of the same account can stand in for a person.

**Status of every packet: not started.** Nobody has given an approval, a label or a real reading.

## Read the live state (#36, #66)

| | |
| --- | --- |
| Who | The owner of the Cloudflare account, and an operator |
| Needs | A written approval that names the account alias, the aliases to read, the operations, the budget and an end date. A read-only credential in the host of S04, never in Git or in a prompt |
| Start | Only what the approval names: the inventory of one development target. No bucket outside the allowlist is tried, not even to see whether it exists |
| Run | [operator-guide.md](operator-guide.md), "Qualify an operation", for each operation. Then two complete reads of the inventory, more than a minute apart |
| Give back | The receipts and digests, the gaps, and the number of requests. No raw answers, names or ids |
| Stop | On the first answer about something outside the approval, a spent budget, or a write permission in the token |

## Label security cases (#35)

| | |
| --- | --- |
| Who | A reviewer who wrote no rule, no case and no part of the connector |
| Needs | At least 100 cases that the author of the rules has never seen, with labels that were fixed before the first run |
| Run | [posture-qualification.md](posture-qualification.md). The first run counts, and its result stays as it is |
| Bar | Every critical case found, at least 95% of all, at most 5% false alarms |
| Give back | The digest of the sealed labels from before the run, the first result, and each miss |

## Decide on a live change (#34)

| | |
| --- | --- |
| Who | The owner of the account and of #34 |
| Needs | An issue of its own for a live executor, a review by somebody else, a development account that may break, and a rollback that a person has tried |
| Already here | Ten mock exercises in a row. They unlock nothing: a mock shows our logic and not what Cloudflare does |
| Give back | The decision in writing. Without it `MockExecutor` stays the only executor |

## Judge the shadow decisions (#40)

| | |
| --- | --- |
| Who | A person who wrote neither the rules nor the packets, and who does not see the answer of the machine first |
| Needs | 50 decisions for each kind of action on real evidence, 20 drills on a real development account, a review, a cost of zero, and a written activation |
| Practice | `node packages/cloudflare-connector/testing/automation-packets.ts export`. This set is written by the author of the rules and its classes are public, so it never counts |
| Give back | The answer sheet, the grade with every difference, and the entries of the shadow ledger |
| After all of it | The owner can discuss the action. `AUTONOMOUS_EXECUTION` is still a constant `false`, and changing it needs its own review |

## Rehearse with two operators (#67)

| | |
| --- | --- |
| Who | Two different people who did not write the connector, and a witness |
| Run | [two-operators.md](two-operators.md) |
| Give back | Two evidence files, two statements, the report of `pair`, two graded sheets, and the digest of the key from before the first run |
| Also needed | A third person who writes the key for the written cases, and a pass mark from the owner before the key is opened |
| Decides | The owner of #67 |

## Isolated test resources

The rehearsal needs none: everything in it is synthetic. The steps after it need these, and none of them exists yet as far as
this repository knows. The owner of the account makes them. Nothing here can or may.

| For | Needs | Must not |
| --- | --- | --- |
| First live reads (#36, #66) | One development account, or aliases in it, with one Worker, one queue with a dead letter queue, one D1 database, one KV namespace and two buckets of the same name in two jurisdictions | Hold customer data, or share a binding with production |
| Reading posture (#35) | One zone that nobody uses, with a DNS record, a TLS setting and a firewall rule that may be wrong on purpose | Be a zone with mail or visitors |
| Real drills (#40) | The same Worker with two harmless versions, and a queue that may lose its messages | Have a route that a customer uses |
| Every step | A token that can only read, an end date, a budget for requests, and a person who can switch it off | Be pasted into a prompt, a file in Git or an issue |
