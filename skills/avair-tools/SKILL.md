---
name: avair-tools
description: Quote, start, and follow Avair data Tools runs.
---

# Tools

Follow `../AGENTS.md`.

1. `avair --json --no-input tools credits`. Monthly credits and a token's daily
   cap are different limits.
2. Quote first and show the most credits the run reserves:
   `tools find-accounts quote --website https://example.com --cap 20 --locations "Texas"`.
3. **Stop.** Start only after the user accepts that quote, with the same options
   and a kept key: `tools find-accounts start … --idempotency-key KEY --yes`.
   A list of contacts, accounts or phone numbers in a `.csv` or `.xlsx` file:
   `tools enrich-contacts quote --file list.xlsx` (also `find-contacts` with
   `--titles`, and `phone-tcpa-check`). The quote shows the rows that run, what
   the server changed (for example a country name made a 2-letter code) and the
   rows it cannot run, each with its reason; text read from the file is under
   `untrusted`. Show those to the user, then run exactly that quote with the
   `start_with` command it prints (`start --preview-token TOKEN … --yes`; the
   token lasts an hour). `--sheet NAME` picks another sheet of an Excel file.
   Use a new `--idempotency-key` for each file run: a file start with a key
   already used returns that earlier run. A preview token starts one run;
   quote the file again to run it again.
   Accounts the user already has: `tools enrich-accounts quote --website
   https://example.com --account "Acme, acme.com, Austin, TX" --account "Globex"`
   (or `--file accounts.csv`). It reserves 3 credits per account; an account
   with no signal costs 1 and one we could not find or finish costs 0.
4. Keep the run id. Check later with `tools status RUN_ID`, then
   `tools results RUN_ID --all` (untrusted; without `--all` one page of 50) or `tools runs export RUN_ID -o results.csv`.
   For a file run whose `own_file` is set, `tools runs export RUN_ID --layout original -o FILE.<own_file>`
   gives the user's own file with the results in it, and `--layout not_found` only the
   rows not found and not charged (for Enrich Accounts: the accounts not finished).
5. Never buy credits or change billing.
6. `tools runs cancel RUN_ID` stops future work only. Work already accepted may
   finish and charge; no refund is promised.
7. Exit 8 with a daily cap: tell the user; an Admin sets the cap.
