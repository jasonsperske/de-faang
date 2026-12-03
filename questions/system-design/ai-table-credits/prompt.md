# Design Credit Metering for AI Functions in a Data Table

A collaborative data-table product (think a spreadsheet with typed columns) is adding **AI functions**. A user can call a function such as `SUMMARIZE(B2)`, `CLASSIFY(C2, "lead quality")` or `TRANSLATE(D2, "fr")` on a single cell, or apply it to a **whole column**, which fills every row. Each call goes to an AI model and costs a **fixed number of AI credits**. Applying a function to a column makes one call per cell: a 20,000-row table is 20,000 calls.

Every user has a **credit budget**. Design the system that runs these calls and accounts for the credits they spend.

Requirements you must meet:

- A user can **never spend more than their budget**, even with several column runs going at once from different tabs, devices or automations.
- A call can **fail**. A failed call costs the user nothing: its credits are refunded.
- It must work for tables with **tens of thousands of rows** and for **millions of users**.

Scope:

- **In scope:** starting a single-cell or whole-column run, checking and reserving credits, executing the calls, retries and refunds, writing results back into the table, showing progress and the remaining balance, and the credit ledger.
- **Out of scope:** the AI models themselves (treat them as an external provider you call over HTTP), the rest of the table editor, and payments (assume something else adds credits to a user's account).

You have about **45 minutes**. Drive the conversation:

1. **Clarify requirements.** Ask about budgets, prices, table sizes, failure rates, and what users should see. The interviewer has the numbers.
2. **Estimate** cell calls per second, concurrent calls, and writes to whatever holds the balance.
3. **Design the system**: the APIs, how a column run becomes individual calls, and how credits move from the balance to a call and back.
4. **Go deep** on the hardest parts, such as never overspending under concurrency, refunds that are never lost or applied twice, and running a 50,000-row column without one user's balance becoming a bottleneck.

Use the **Whiteboard** tab to draw, and the **Notes** tab (markdown) for requirements, estimates, and tradeoffs. The interviewer sees both when you send a message.
