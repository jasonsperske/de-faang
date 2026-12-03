# Reference answer: Credit Metering for AI Functions in a Data Table

One strong answer, used to generate coach-mode hints and to compare against when scoring. Other designs that meet the same guarantees deserve equal credit. What matters is that the candidate can say what makes overspending impossible, what makes every charge and refund happen exactly once, and why the hot paths scale.

## 1. Requirements and estimates

**Functional:** run an AI function on one cell or a whole column; show the cost before the run; a partial run (first N rows) when the budget is short; live progress and balance; cancel; results written into cells; a full history of credit movements.

**Correctness (non-negotiable):**
- Spend never exceeds the budget, across concurrent runs from tabs, devices, the API and automations.
- A failed, cancelled or never-started cell is never charged.
- No cell is charged twice, even with retries, redelivery and crashes.
- Credits are never stuck: a dead run eventually releases its hold.

**Estimates (from the interviewer's facts):**
- 200M cell calls/day ≈ 2.3k/s on average, 25k/s at peak.
- At a median of 3 s and a long tail to 20 s, about 75k–250k calls are in flight at peak. The provider caps us at 150k concurrent, so we need a queue, a worker pool, and admission control. A column run cannot be a synchronous request.
- A 50k-row run at 200 concurrent cells for one user is about 40–60 completions/s *for one user*. Charging the balance per cell would put 40–60 writes/s on one row, and several runs on the same account multiply that. This is the hot-key problem the design has to avoid.
- Run starts: if a run averages ~1k cells, that's ~200k runs/day, which is tiny.

## 2. Core idea: authorize, then capture

Treat credits like a card payment:

1. **Authorize (hold):** when a run starts, one atomic, conditional transaction reserves `rows × price` from the user's available credits.
2. **Execute:** cells run against the run's hold. They never touch the account row.
3. **Capture in batches:** every few seconds, charge `price × newly succeeded cells`, moving that amount from held to spent.
4. **Release:** when the run ends (done, cancelled or expired), return `hold − captured` to available.

The "refund" for a failed cell is simply *not capturing it*. No separate credit write exists that could be lost or applied twice.

## 3. API

```
POST /v1/tables/{table}/columns/{col}/runs:estimate   {function, args, rows: "all" | {first: N}}
     → {unit_price, rows, cost, available, max_affordable_rows}
POST /v1/tables/{table}/columns/{col}/runs            {run_id (client-generated, idempotency key), function, args, rows}
     → 202 {run_id, cost_held, rows_covered}  |  402 {available, max_affordable_rows}
POST /v1/runs/{run_id}:cancel                         → 202
GET  /v1/runs/{run_id}                                → {status, done, failed, pending, captured, held}
GET  /v1/runs/{run_id}/events  (SSE / websocket)      → progress, cell results, balance updates
GET  /v1/credits                                      → {plan_balance, purchased_balance, held, available}
```

A single-cell call goes through the same endpoint as a run of one row, on a priority lane.

## 4. Architecture

- **API / run service.** Validates the request, places the hold through the credit service, and creates the run.
- **Credit service.** Sharded by `user_id`. Owns accounts, holds and the ledger. Every money movement is a single-shard ACID transaction.
- **Task fan-out.** A run's cells are written as `cell_tasks` rows in idempotent batches (`ON CONFLICT DO NOTHING`), then dispatched to a queue (Kafka, SQS, or the DB with `SKIP LOCKED`). The queue carries `(user, run, row, attempt)` only; it holds no money state.
- **Scheduler / dispatcher.** Weighted fair queuing across users, a per-user and per-plan concurrency cap, a priority lane for single-cell calls, and a global token bucket / concurrency semaphore sized to the provider's limit (150k concurrent).
- **Workers.** Lease a task, call the provider with retries, write the result value to the table store, then record the outcome on `cell_tasks` with a fencing token.
- **Settler.** Per run, every few seconds or every ~500 completions, and on completion: captures newly succeeded cells, and releases the rest when the run ends.
- **Sweeper.** Runs whose heartbeat stopped and whose hold expired get their pending cells cancelled, then are settled and closed.
- **Reconciler.** Checks the ledger invariants per shard on a replica or the change stream, and alerts on drift.
- **Progress.** Changes to runs and accounts (CDC / pub-sub) are pushed to clients over SSE/websocket.

## 5. Schema

All tables live on the user's shard (`user_id` is the shard key), so no money operation spans shards.

```sql
CREATE TABLE credit_accounts (
  user_id           bigint PRIMARY KEY,
  plan_balance      bigint NOT NULL,          -- monthly allowance, spent first
  purchased_balance bigint NOT NULL,          -- never expires
  held              bigint NOT NULL DEFAULT 0,-- reserved by open runs
  plan_resets_at    timestamptz NOT NULL,
  CHECK (plan_balance >= 0 AND purchased_balance >= 0 AND held >= 0),
  CHECK (held <= plan_balance + purchased_balance)   -- no overspend, enforced by the database
);
-- available = plan_balance + purchased_balance - held

CREATE TABLE credit_holds (
  user_id    bigint NOT NULL,
  run_id     uuid   NOT NULL,
  amount     bigint NOT NULL,                 -- rows_covered * unit_price
  captured   bigint NOT NULL DEFAULT 0,
  released   bigint NOT NULL DEFAULT 0,
  status     text   NOT NULL,                 -- open | closed
  expires_at timestamptz NOT NULL,            -- extended by the run's heartbeat
  PRIMARY KEY (user_id, run_id),
  CHECK (captured >= 0 AND released >= 0 AND captured + released <= amount)
);

CREATE TABLE runs (
  user_id      bigint NOT NULL,
  run_id       uuid   NOT NULL,
  created_at   timestamptz NOT NULL,
  table_id     bigint NOT NULL,
  column_id    bigint NOT NULL,
  function_id  text   NOT NULL,
  unit_price   int    NOT NULL,               -- snapshotted at start
  rows_covered int    NOT NULL,
  status       text   NOT NULL,               -- running | cancelling | done | expired
  settle_seq   int    NOT NULL DEFAULT 0,
  heartbeat_at timestamptz,
  PRIMARY KEY (user_id, run_id)
);

CREATE TABLE cell_tasks (
  user_id        bigint NOT NULL,
  run_id         uuid   NOT NULL,
  run_created_at timestamptz NOT NULL,        -- partition key; constant within a run
  row_id         bigint NOT NULL,
  status         text   NOT NULL,             -- pending | leased | succeeded | failed | cancelled
  attempt        int    NOT NULL DEFAULT 0,   -- fencing token, bumped on every lease
  lease_until    timestamptz,
  settled        boolean NOT NULL DEFAULT false,
  error          text,
  PRIMARY KEY (user_id, run_id, row_id, run_created_at)
) PARTITION BY RANGE (run_created_at);       -- archive to object storage, then drop old partitions

CREATE TABLE ledger_entries (                 -- append-only; kept 2 years
  user_id         bigint NOT NULL,
  entry_id        bigint GENERATED ALWAYS AS IDENTITY,
  idempotency_key text   NOT NULL,            -- 'hold:<run>', 'capture:<run>:<seq>', 'release:<run>', 'grant:<period>', 'purchase:<payment>'
  kind            text   NOT NULL,            -- grant | purchase | hold | capture | release | plan_reset | adjustment
  run_id          uuid,
  d_plan          bigint NOT NULL DEFAULT 0,
  d_purchased     bigint NOT NULL DEFAULT 0,
  d_held          bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entry_id),
  UNIQUE (user_id, idempotency_key)
) PARTITION BY HASH (user_id);               -- not by time: the unique key must hold across all of a user's history
```

`cell_tasks` holds the per-cell state but not the result values; those go to the table store. The ledger gets one row per settlement batch, not one per cell, so it grows by millions of rows a day, not hundreds of millions.

## 6. The four transactions

**Start a run (hold).**
```sql
BEGIN;
UPDATE credit_accounts SET held = held + :cost
 WHERE user_id = :u AND plan_balance + purchased_balance - held >= :cost;
-- 0 rows → 402 with max_affordable_rows = available / unit_price
INSERT INTO credit_holds (user_id, run_id, amount, status, expires_at) VALUES (...);
INSERT INTO runs (...);
INSERT INTO ledger_entries (user_id, idempotency_key, kind, run_id, d_held) VALUES (:u, 'hold:' || :run, 'hold', :run, :cost);
COMMIT;  -- a unique violation means this run already exists: roll back and return it
```
The check and the reservation are one conditional update on one row, so concurrent starts serialize on the row lock and the second sees the first's hold. If a code path forgets the `WHERE`, the `CHECK` constraint still aborts the transaction.

**Record a cell outcome (worker).** This touches only the cell's own row:
```sql
UPDATE cell_tasks SET status = :succeeded_or_failed, error = :err
 WHERE user_id = :u AND run_id = :run AND row_id = :row
   AND status = 'leased' AND attempt = :my_attempt;
```
A worker whose lease expired and whose task was handed to another worker (higher `attempt`), or whose run was cancelled or swept, updates 0 rows and changes nothing.

**Settle a batch.**
```sql
BEGIN;
SELECT * FROM credit_holds WHERE user_id = :u AND run_id = :run FOR UPDATE;
WITH s AS (
  UPDATE cell_tasks SET settled = true
   WHERE user_id = :u AND run_id = :run AND status = 'succeeded' AND NOT settled
  RETURNING 1)
SELECT count(*) FROM s;                       -- n; charge = n * unit_price
UPDATE credit_holds SET captured = captured + :charge WHERE ...;
UPDATE credit_accounts
   SET held = held - :charge,
       plan_balance = plan_balance - :from_plan,              -- allowance first
       purchased_balance = purchased_balance - :from_purchased -- then purchased credits
 WHERE user_id = :u;
UPDATE runs SET settle_seq = settle_seq + 1 WHERE ...;
INSERT INTO ledger_entries (..., idempotency_key = 'capture:' || :run || ':' || :seq, d_held = -:charge, d_plan = -:from_plan, d_purchased = -:from_purchased);
COMMIT;
```
Setting `settled = true` in the same transaction as the charge makes settlement safe to repeat: a retried or concurrent settle (serialized by `FOR UPDATE`) finds nothing new.

**Close (release).** When every cell is terminal (or the run is cancelled or expired): release `amount − captured − released` back to available, write a `'release:' || run_id` ledger entry, and set `status = closed`.

## 7. Failures

- **Transient provider errors** (429, 5xx, timeouts): retry with exponential backoff and jitter, up to ~3 attempts, re-enqueued rather than retried in place. A 429 also reduces global admission.
- **Permanent errors** (content filter, input too long): fail immediately. The cell shows the error and is not charged.
- **Ambiguous timeout:** the provider may have done the work. Policy: not charged. The company absorbs the provider cost (the facts allow this). Idempotency on `(run, row)` means that even if the call runs twice, the user is charged at most once.
- **Worker crashes after the provider succeeds:** the lease expires and the task is redelivered with `attempt + 1`, so the call runs again. The provider cost is paid twice, but the user is charged once. Optionally cache provider responses by `(run, row)` to avoid paying twice.
- **Run dies (service crash, deploy):** the heartbeat stops and the hold expires. The sweeper cancels pending cells, settles succeeded ones, and releases the rest.
- **Provider outage:** a circuit breaker stops dispatch, cells stay pending, and holds stay held, so the user sees "waiting". Heartbeats continue, so runs are not swept. When the provider recovers, the scheduler ramps up gradually. Runs past a maximum age expire and release.
- **Cancel:** set the run to `cancelling` and pending cells to `cancelled`. In-flight cells may finish and are charged. Then settle and close.

## 8. Invariants

| Invariant | Enforced by |
|---|---|
| `0 ≤ held ≤ plan_balance + purchased_balance` (never overspend) | The conditional `UPDATE` plus the `CHECK` constraint, on every write |
| A cell is charged at most once | Its status changes only with a matching `attempt` (fencing token), and `settled` flips inside the charge transaction |
| Failed, cancelled and unstarted cells are never charged | Only `succeeded AND NOT settled` cells are counted; refunds are releases of the hold |
| Every balance change happens exactly once | `UNIQUE (user_id, idempotency_key)` on the ledger, written in the same transaction as the balance change |
| `captured + released ≤ amount` per hold | `CHECK` on `credit_holds` |
| No credits stranded | Hold expiry, heartbeat and sweeper |
| `held = Σ (amount − captured − released)` over open holds; balances = Σ ledger deltas; `captured = unit_price × settled successes` | Asynchronous reconciliation per shard, alerting on any drift |

The synchronous checks make the system correct. Reconciliation exists to catch bugs, not to keep it correct.

## 9. Scale

- **No distributed transactions.** Everything for a user is co-located on one shard. Millions of users means more shards (e.g. 32–64 Postgres shards, or Spanner/CockroachDB, or DynamoDB `TransactWriteItems` with condition expressions).
- **The account row stays cool.** It is written at run start, once per settlement batch, and at close, independent of row count. A 50k-row run costs on the order of a hundred account writes, not 50k.
- **Cell writes are spread out.** 25k/s at peak over 32 shards is ~800/s per shard, each to a different row.
- **The queue is not the source of truth,** so at-least-once delivery is fine.
- **Fairness:** one user's 50k-row run is capped (e.g. 200 concurrent cells, per plan), so it cannot take over the provider's capacity. Single-cell calls skip the queue behind column runs to meet the 1 s start target.
- **Displayed balance** is `available = total − held`, pushed from CDC, so it never shows credits that are already reserved.
- **Monthly reset never undercuts open holds:** the reset sets `plan_balance` to the allowance, and the unused allowance before a reset is never more than that, so the total never shrinks under a hold. On a downgrade to a smaller allowance, set `plan_balance = max(new_allowance, held − purchased_balance)` until open holds close, or apply the downgrade at the next reset.

## 10. Tradeoffs worth discussing

- **Hold the whole column vs. chunked leases.** Holding everything up front guarantees the run can finish, but locks budget for a long time. Leasing ~1,000 cells at a time locks less but can stall halfway if other spending drains the balance. A strong candidate names both and picks per run size.
- **Settlement interval.** Shorter means a fresher "spent" figure and more account writes. Available credits are always exact either way, because holds already count against them.
- **Charging ambiguous timeouts.** Never charging (chosen here) is friendlier and costs the company a little. Charging needs a way to query the provider for the outcome.
- **One DB vs. Redis for balances.** Redis counters are fast but lack the durability and transactions a money ledger needs. If used, they serve only as a cache for the displayed balance.

## 11. Team pools (follow-up)

A shared pool for 500 members puts contention back on one account row. Two fixes:
- Give each member a sub-account that leases chunks from the pool (e.g. 1,000 credits at a time) and returns unused credits. Member caps become checks on the sub-account.
- Shard the pool's balance into N slots that holds draw from.

Both trade a little unused, stranded credit for less contention.
