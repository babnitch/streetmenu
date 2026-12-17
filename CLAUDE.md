# Tchop & Ndjoka — rules for every change

## Soft deletion (business data is never hard-deleted)

- Never `DELETE` a business row (restaurants, menu items, events, orders,
  reservations, vouchers, team members, places, payments, ledger…).
  "Delete" = set `deleted_at` (+ `deleted_by`, and a reason where useful), or
  a status that says so (`event_status='rejected'`, `admin_users.status='removed'`).
- Every list, search, lookup and public read filters these rows out
  (`.is('deleted_at', null)` / the status), including RLS policies. A deleted
  row can't be edited or brought back by another route.
- Old records that point at a deleted row keep working (an order keeps its
  dish, a used voucher code stays taken).
- Write an audit row (`writeAudit`) for every soft delete.
- New tables for business data get `deleted_at timestamptz` + `deleted_by uuid`
  from the start (SQL in a new `supabase-*.sql` file).
- Exceptions, hard-deleted on purpose: temporary data (`verification_codes`,
  `signup_sessions`, login challenges) and test fixtures in teardown.
- Legal deletion requests keep **anonymising** personal data (lib/dataDeletion.ts),
  not deleting rows.

## Branches and deploys

- Work on branch `dev`; push it and give the user the Vercel preview link.
  Never push to `main` except: merging `dev` when the user says "merge", or a
  fix when the user says "hotfix" (then merge `main` back into `dev`).
- Preview = same Supabase. Previews run with TEST_ONLY_PHONE_PREFIX (sends only
  to the allowed numbers), no PawaPay (payments fail with a clear message), no
  crons. On a preview use only test cities and test accounts.
- Never write a real phone number in the repo (it is public). The Preview
  allow-list lives only in Vercel.
- SQL must keep the code on `main` working (add only, no rename/drop): it hits
  production the moment it runs.
- Before each push: affected suites + build; never a full run unless the user
  says "full run".
