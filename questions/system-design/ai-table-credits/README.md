# Design Credit Metering for AI Functions in a Data Table

**Type:** System design · **Difficulty:** Hard · **Time:** 45 min · **Tags:** `system-design` `metering` `ledger` `concurrency` `job-queues` `llm`

A collaborative data-table product (think a spreadsheet with typed columns) is adding **AI functions**. A user can call a function such as `SUMMARIZE(B2)`, `CLASSIFY(C2, "lead quality")` or `TRANSLATE(D2, "fr")` on a single cell, or apply it to a **whole column**, which fills every row. Each call goes to an AI model and costs a **fixed number of AI credits**. Applying a function to a column makes one call per cell: a 20,000-row table is 20,000 calls.

Full prompt: [prompt.md](prompt.md).

## How it's graded

Rubric: [`system-design`](../../../rubrics/README.md#system-design) (System design interview rubric). Each dimension is scored 1–4 with quoted evidence; see the [rubric guide](../../../rubrics/README.md) for the level descriptors and how the hire signal is computed.

| Dimension | Weight | Learn more |
|---|---|---|
| Requirements & scoping | 20% | [The System Design Primer](https://github.com/donnemartin/system-design-primer)<br>[Latency numbers every programmer should know](https://gist.github.com/jboner/2841832)<br>[Hello Interview — System design learning](https://www.hellointerview.com/learn/system-design/in-a-hurry/introduction) |
| High-level design | 25% | [The System Design Primer](https://github.com/donnemartin/system-design-primer)<br>[ByteByteGo — System design](https://bytebytego.com/) |
| Deep dive & technical depth | 25% | [Designing Data-Intensive Applications (Kleppmann)](https://dataintensive.net/)<br>[The System Design Primer](https://github.com/donnemartin/system-design-primer)<br>[Wikipedia — Consistent hashing](https://en.wikipedia.org/wiki/Consistent_hashing) |
| Scalability, reliability & tradeoffs | 20% | [Designing Data-Intensive Applications (Kleppmann)](https://dataintensive.net/)<br>[Google SRE Book](https://sre.google/sre-book/table-of-contents/)<br>[ByteByteGo — System design](https://bytebytego.com/) |
| Communication & leadership | 10% | [Hello Interview — System design learning](https://www.hellointerview.com/learn/system-design/in-a-hurry/introduction) |

## Approach

> **Spoiler.** This is what the interviewer is privately told to look for. Try the round first.

<details>
<summary>Show the approach</summary>

Strong answers treat credits as money: an append-only ledger with idempotent entries, and a reserve-then-settle (authorization/capture) flow, rather than a counter that is decremented per cell. Requirements: single-cell and whole-column runs; price known up front (fixed per function); a pre-run estimate; hard guarantee that spend never exceeds budget under concurrent runs; failed calls refunded; cancel a run and release unspent credits; live progress and balance; results written into cells. Estimates: ~200M cell calls/day is ~2.3k/s average, ~25k/s peak; provider latency 1-20 s means ~100k-250k calls in flight at peak, so execution is a queue plus a worker pool bounded by the provider's limits, not a synchronous request. A single 50k-row run at 200 concurrent cells finishing every ~5 s is ~40 completions/s for ONE user, which is exactly why per-cell debits on a single balance row create a hot key. Core accounting: per-user account row with balance and reserved (or available = balance - holds), sharded by user id; every change is a ledger entry with a unique idempotency key in the same transaction as the balance update (conditional update: UPDATE ... SET reserved = reserved + :n WHERE available >= :n). Column run: compute cost = rows x price; atomically place a hold for the full amount (or for as many rows as the budget covers, after the user confirms a partial run) in one transaction keyed by run id; then fan out cell tasks. Cells draw against the run's hold, not the user's balance, so per-cell work never touches the hot row: the worker records the cell outcome (succeeded/failed) idempotently keyed by (run_id, row_id) on the run's own state, and settlement is batched: periodically and at run completion, capture = succeeded x price and release = remaining hold, as one ledger transaction per batch. For very long runs, a chunked/lease variant (reserve 1,000 cells at a time) avoids locking the whole budget for hours; candidate should name the tradeoff (less budget locked vs. the run stalling mid-way if other spending drains the balance). Single-cell calls use the same flow with a run of one. Failures: retry transient errors (429, 5xx, timeouts) with backoff and a cap; content-filter / bad-input errors fail immediately; a cell that ends failed simply is not captured, so the refund is the release of its share of the hold, never a separate credit write that can be lost or doubled. Ambiguous outcomes (timeout after the provider may have done the work): policy is the user is not charged, and the platform eats provider cost; idempotency on (run_id, row_id) guarantees at most one charge even if the call is executed twice. Crashes: tasks are leased from the queue with a visibility timeout and redelivered; results write is a conditional upsert on (run_id, row_id, attempt) so redelivery cannot double-capture. Holds have an expiry; a sweeper releases holds of runs that are dead (no heartbeat), so credits are never stranded. Reconciliation: a periodic job checks ledger sums against account balances and captured cells against stored results, and alerts on drift. Scheduling: per-run task queues with weighted fair scheduling across users, per-user and per-plan concurrency caps, and a global token bucket matching the provider's rate limit so one 50k-row run cannot starve everyone; priority lane for interactive single-cell calls. Results: workers write cell values in batches to the table store; progress (done/failed/remaining, credits spent) pushed to clients over websocket/SSE from the run record. Cancel: mark run cancelled, workers skip un-started tasks, in-flight cells finish, settle releases the rest. Budget changes mid-run: existing holds are honored; new holds use the new budget. Multiple tabs/devices/API all go through the same reservation path, so there is no client-side budget check to race. Scale: millions of users is a sharded key-value or SQL store keyed by user id; the ledger is append-only and partitioned by user and time; hot paths per second are bounded by run starts and batch settlements, not by cell completions.

**Common pitfalls**

- Checking the balance and then debiting in two separate steps (or checking on the client), so concurrent runs from two tabs both pass the check and overspend.
- Decrementing the user's balance once per cell, which makes one user's balance row the hot key during a large run and bottlenecks on it.
- Charging up front and issuing refunds as separate, non-idempotent writes, so a crash loses refunds or a retry applies them twice.
- No idempotency key per cell, so a redelivered task or a retried provider call charges the user twice.
- Reserving credits with no expiry or sweeper, so a crashed run strands the user's budget forever.
- Running a whole column synchronously in the request handler, or with unbounded parallelism that blows through the provider's rate limit.
- A single global FIFO queue, so one 50,000-row run starves every other user's interactive calls.
- Storing only a mutable balance with no ledger, leaving nothing to reconcile or to explain a disputed balance.
- Ignoring what happens when the budget covers only part of a column.

**Likely deep dives**

- Never overspending: atomic conditional reservations, holds, and authorization/capture applied to credits
- Avoiding the hot balance row: per-run holds, batched settlement, and chunked leases for very long runs
- Failures and refunds: retry policy, ambiguous timeouts, idempotency per cell, and why 'not captured' beats 'refunded'
- Crash safety: leased tasks, redelivery, hold expiry and sweepers, and ledger reconciliation
- Fair scheduling: per-user concurrency caps, a priority lane for single cells, and staying under the provider's rate limit

**Reference answer:** [reference.md](reference.md), a worked design (schema, transactions, invariants). The interviewer coaches from it in coach mode, and the evaluator compares your design with it.

</details>

## Follow-up questions

Asked in writing after you submit.

- A user with 1,000 credits starts a 5,000-row column run at 1 credit per cell, and at the same moment starts a single-cell call from another tab. Walk through exactly what each request does to the balance, and show that the balance can never go below zero.
- A worker gets a successful response from the AI provider for a cell, then crashes before it records the result or the charge. What happens to that cell, to the user's credits, and to what you pay the provider? Where does each guarantee come from?
- Your nightly reconciliation finds a user whose ledger shows 120 credits more spent than the number of cells that have results. List the bugs or failures that could cause this, and how your design detects and repairs each one.
- The AI provider has an outage for 20 minutes in the middle of thousands of column runs. What do users see, what happens to their reserved credits, and what happens when the provider recovers?
- Product now wants team workspaces where 500 members share one credit pool, with optional per-member caps. What changes in your design, and where does contention appear?

## Study resources

- [Stripe — Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency)
- [Brandur Leach — Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys)
- [microservices.io — Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)
- [Wikipedia — Token bucket](https://en.wikipedia.org/wiki/Token_bucket)
- [Apache Kafka — Documentation](https://kafka.apache.org/documentation/)
- [Stripe docs — Usage-based billing](https://docs.stripe.com/billing/subscriptions/usage-based)
- [Designing Data-Intensive Applications (Kleppmann)](https://dataintensive.net/)
- [The System Design Primer](https://github.com/donnemartin/system-design-primer)
- [Hello Interview — System design learning](https://www.hellointerview.com/learn/system-design/in-a-hurry/introduction)
