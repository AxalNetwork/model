# Plan for measuring the second look

Written and committed before the two unseen sets were opened. Issue #215.

**What is measured.** `STRATEGIES.reranked` with `RERANK` (`rerank/1`, digest `sha256:55ccf268ab749efb…`) against the default `linked`, on
the same index, rights and questions, with `node src/retrieval/test/benchmark.ts <set 1> <set 2>`. Nothing is changed after the sets are opened.

**The sets.** Two invented archives of 55 documents and 126 questions each (96 with an answer, 30 without), written by two separate
model sessions that saw neither the program nor any other set. They are grouped by company and domain. They stay outside Git until they are spent. SHA-256:

| File | Digest |
| --- | --- |
| set 1, documents | `726e75753b8845a39ac028dbd1b68318077890a8a9f5b95cde881724acae56cb` |
| set 1, questions | `330c482702566c5ee0f9c49b21461d6a993ec5797778fa386b64a71f2c7c901c` |
| set 2, documents | `c5adeaed795638c3f6212f96c77215eb4e8307db76588016fd582dc0153a24bc` |
| set 2, questions | `dfa141a81fe33c0fc58c49c5320880760943a6a8c764b90d6fd59ad288ff2eb7` |

**The target.** All four must hold on both sets together. Otherwise the default stays and the result is reported as it is.

1. The first passage answers at least 10 percentage points more often (of 192 questions with an answer). Outdated documents and drafts are left out for both
   orders, because `ask` leaves them out in any case. The figure with them in is reported beside it and does not count.
2. Claims that hold the fact, as a share of all claims, fall by no more than 2 points.
3. No more wrong statements than the default in the fields where they cost most: legal, fundraising and financial research.
4. At most 20 passages are looked at again, with no model call.

**What it cannot show.** The writers are models run by the same account as the author of the code. That makes the sets unseen, and not
independent. Even if the target is met, the arm stays off until somebody else has measured it.

**Not measured.** A local model that reranks: `NOT_RUN`, because none is approved.

**Outcome.** Measured once at commit `88a4b7f`: condition 1 failed, 2 to 4 held. See [RETRIEVAL](RETRIEVAL.md#a-second-look-at-the-first-passages). The sets are now in `fixtures/intake/venture` as E and F. The digests above are
of the files as they were written. Published, the question files also carry a name and a note, with the same questions.
