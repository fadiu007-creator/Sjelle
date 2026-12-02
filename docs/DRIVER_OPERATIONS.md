# Driver operations and cash-control runbook

This runbook documents the current cash-first driver job flow. It is an operational checklist, not evidence that a production environment has been deployed or that a driver actually handed over cash.

## Job status API

Endpoint:

`POST /api/v1/driver/jobs/{ride|delivery}/{job_id}/status`

Authentication: Supabase access JWT. The API derives the driver identity from the validated token; never trust a driver ID supplied in the request body.

Allowed ride statuses from this endpoint: `driver_arriving`, `driver_arrived`, `in_progress`, `completed`.

Allowed delivery statuses: `arriving`, `arrived`, `picked_up`, `delivered`.

Terminal statuses require explicit `cash_collected: true`:
- Ride: `completed`
- Delivery: `delivered`

Cash confirmation is rejected on non-terminal statuses. This avoids recording a collection declaration while the job is still active. Invalid requests are rejected before the database RPC is called. The database function `sjelle_driver_update_job` remains responsible for assignment checks, valid state transitions, and transactional persistence.

Example completion request:

```json
{
  "status": "completed",
  "cash_collected": true
}
```

Relevant validation errors:
- `INVALID_JOB_TRANSITION`: unknown status or malformed cash flag.
- `CASH_COLLECTION_CONFIRMATION_REQUIRED`: terminal status submitted without `cash_collected: true`.
- `CASH_CONFIRMATION_ONLY_ON_COMPLETION`: cash confirmation submitted for a non-terminal status.
- `UNAUTHENTICATED`: missing or invalid access token.
- `DRIVER_NOT_APPROVED` / `JOB_NOT_FOUND`: database-owned eligibility and resource checks.


## Atomic driver availability and assignment

Driver availability now uses the service-role-only RPC `sjelle_set_driver_availability`. The RPC locks the driver's profile row, checks for an active ride/delivery before going offline or changing mode, and then updates availability in the same transaction.

Database triggers `sjelle_guard_ride_driver_assignment` and `sjelle_guard_delivery_driver_assignment` lock that same driver row before a job assignment. They reject assignment if the driver is offline, unapproved, in the wrong mode, or already assigned to another active job. This shared row lock serializes availability changes and assignment attempts.

The PostgreSQL 17 CI concurrency harness now applies the production availability, readiness-reconciliation, dispatch, and final-assignment migrations. It exercises both lock orderings for ride/offline and delivery/mode-switch races: if the state change commits first, final assignment is rejected; if assignment commits first, the later offline or mode-switch request is rejected with `DRIVER_HAS_ACTIVE_JOB`. The offline-first case also verifies that precise GPS is purged and the ride remains unassigned. These are isolated disposable-database tests, not a claim that a real production driver has completed a ride; the authenticated API and device/network path still require operational validation with a genuinely verified driver.

The dispatch database also enforces a single outstanding offer per driver across both ride and delivery modes. A partial unique index prevents parallel pending offers, expired offers are transitioned out before a driver is reused, and successful acceptance withdraws any other pending offers belonging to that driver. Changes to online state, selected mode or city immediately withdraw offers created under the previous availability snapshot. This prevents stale offer cards from surviving an offline action or mode/city switch. The API's service-role table grant is read-only; offer creation, response, expiry and withdrawal are performed through the database-owned RPCs.

- [ ] Run API tests and type-check after the latest commits.
- [ ] Verify both RPC execution grants remain limited to `service_role`.
- [ ] In staging, test simultaneous availability-off and offer acceptance; exactly one operation must win safely.
- [ ] Verify going offline or changing Ride/Delivery mode withdraws every pending offer for that driver.
- [ ] Verify a driver cannot receive two outstanding offers across ride and delivery jobs, including when an earlier offer has expired but has not yet been cleaned up.
- [ ] Test that an active ride blocks delivery assignment and an active delivery blocks ride assignment.
- [ ] Confirm the driver can go offline and switch modes after the active job reaches a terminal state.

## Driver mode switching and location consent

- While offline, the Ride/Delivery selector is a pending choice; the selected mode is sent when the driver next goes online. The city service switch is checked before availability is enabled.
- While online, changing the selector immediately calls the server-authoritative availability endpoint. The change is accepted only when there is no active ride or delivery, the target service is enabled in the driver's city, required documents and an approved vehicle remain valid, and the GPS location is fresh. A rejected switch restores the persisted mode.
- Availability controls are locked during an online/offline or mode-switch request to prevent duplicate or conflicting submissions.
- Manual GPS updates are available only while online. The initial GPS fix is sent only after the driver explicitly chooses to go online; periodic updates stop when the portal is offline or hidden.
- The database RPC and assignment triggers remain authoritative. The UI must never override an active-job, document, vehicle, city-service or location rejection.

## Database-enforced cash confirmation

The `sjelle_driver_update_job` RPC now independently rejects terminal ride/delivery transitions unless `p_cash_collected=true`, and rejects cash confirmation on non-terminal transitions. This duplicates the API's validation at the database boundary as defense in depth. The RPC remains executable only by `service_role`.

This is still a driver declaration, not proof that money changed hands. Reconciliation, receipts and commission accounting remain separate work.

## Cash-control limitation

A boolean sent by a driver is a declaration, not proof of payment. The current API guard prevents obvious premature/missing confirmations, but must not be treated as a cash ledger, commission calculation, or reconciliation system.

Before production launch, verify in the database transaction that:
1. The job is assigned to the authenticated, approved driver.
2. The requested status is a valid transition from the current persisted status.
3. A job can create at most one collection/settlement record, including under retries and concurrent requests.
4. Job status, cash declaration, driver payable, platform commission, and immutable audit/event records are committed atomically where applicable.
5. A failed transaction leaves none of those effects partially written.
6. Admin reconciliation can compare completed cash jobs against driver declarations, commissions, and any later reason-coded adjustments.
7. Corrections are append-only and audited; do not silently rewrite historical cash movements.

Do not add a second ledger write in the Worker until the SQL RPC and current schema have been inspected. Duplicating the same financial side effect in the API and database can cause double entries.

## Pre-launch verification

- [ ] Run `npm test` and `npm run typecheck` from `apps/api`.
- [ ] Review the SQL definition of `sjelle_driver_update_job` and prove duplicate terminal requests cannot double-book financial effects.
- [ ] Verify ride and delivery status transitions against the persisted state machine.
- [ ] Test cash confirmation with concurrent requests and network retries against a disposable staging database.
- [ ] Confirm driver earnings and admin reconciliation use the same authoritative ledger source.
- [ ] Deploy to Cloudflare staging and verify health/readiness and real ride/food/driver flows before considering production.
- [ ] Keep all changes additive under the existing `sjelle_*` schema; do not modify shared Dhuroje/Kafja data or create another Supabase project.

## Current verification boundary

The Worker regression tests cover request-level cash validation and the absence of an RPC call for rejected input. They do not prove the SQL transaction is idempotent, prove cash changed hands, or substitute for staging tests. CI and Cloudflare deployment must be checked independently.


## GPS privacy and online transitions

- The portal sends the first GPS fix together with the online request. The API persists the location and changes availability through one database transaction; if readiness or active-job checks fail, the location write rolls back.
- The standalone GPS endpoint accepts updates only while the driver profile is already online. A stale browser tab cannot keep writing precise coordinates after the driver goes offline.
- Going offline deletes the driver's latest precise location in the same database transaction as the availability change. The existing five-minute cleanup job remains a secondary retention safeguard.
- Ride tracking continues to expose a fresh driver location only for an assigned, active ride and only to an authorized participant. The customer endpoint does not become a general driver-location lookup.
- Live GPS refreshes re-check the online flag under a database row lock, so a refresh racing with the offline action cannot recreate a location row after offline cleanup.


## Eligibility revalidation at assignment

The ride and delivery assignment triggers now revalidate the full driver-readiness contract at the final database write, not only when the dispatch offer is created. This closes the interval in which a driver could be suspended, moved offline, change mode, lose an approved document/vehicle, let GPS go stale, or have the city service disabled while an offer was pending.

For every new assignment, the database locks the driver profile first and verifies:
- the profile remains approved and online in the correct ride/delivery mode and city;
- the relevant city and service switch remain active;
- the latest identity, driving licence, vehicle registration and insurance records are all approved and unexpired;
- an approved, unexpired vehicle exists and, for rides, matches the requested vehicle class;
- a location with acceptable accuracy was recorded within the previous two minutes;
- no other active ride or delivery is already assigned to the driver.

Both the ride and delivery assignment triggers call the same guard. A failed check aborts the assignment transaction; the offer cannot bypass these checks. This does not approve any driver or create test supply. The driver must still complete the normal identity, licence, registration and insurance review before going online or receiving a job.


## Readiness evidence writes and assignment locking

Driver document uploads/reviews and vehicle registration/reviews now acquire the same driver-profile row lock used by ride and delivery assignment before the evidence mutation is committed. This serializes pending/rejected/expired document changes and vehicle revocations against the final assignment check. If a review or upload wins the lock first, the assignment sees the new readiness state; if assignment wins first, the evidence change waits until that assignment transaction commits. The database remains authoritative even when the admin and driver portals use separate HTTP requests.

## GPS refresh/offline race and recovery integration

The PostgreSQL 17 CI harness also runs the production atomic-availability and GPS-transition migrations and checks both lock orderings:

- If a live GPS refresh locks the driver profile first, it may commit; the following offline transaction then removes that precise fix before the offline state commits.
- If the offline transaction locks the profile first, the later GPS refresh must return `DRIVER_OFFLINE` and must not recreate a location row.
- After offline cleanup, a driver cannot go online without a new fresh GPS fix.
- The atomic first-fix availability RPC rejects missing, out-of-Kosovo and inaccurate coordinates without leaving the profile online or persisting an invalid fix.
- A valid Kosovo GPS fix and the online transition commit together; a subsequent offline action deletes the stored precise location.

These tests apply the repository's production SQL migrations to a disposable PostgreSQL 17 CI database. They do not create production driver supply, and they do not replace device/browser permission, background-throttling, network-reconnection or real-driver field testing.

The separate operational cash limitation remains: a successful database cash declaration and balanced ledger posting do not prove physical cash changed hands. Production cash reconciliation still requires genuine completed jobs and administrator handovers.
