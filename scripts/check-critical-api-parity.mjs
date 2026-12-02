import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const apiPath = "apps/api/src/index.ts";
const edgePath = "supabase/functions/sjelle-api/index.ts";
const api = readFileSync(apiPath, "utf8");
const edge = readFileSync(edgePath, "utf8");
const adminJs = readFileSync("apps/customer/admin/admin.js", "utf8");
const adminHtml = readFileSync("apps/customer/admin/index.html", "utf8");
const driverJs = readFileSync("apps/customer/driver/driver.js", "utf8");
const driverHtml = readFileSync("apps/customer/driver/index.html", "utf8");
const portalCss = readFileSync("apps/customer/portal.css", "utf8");
const customerApp = readFileSync("apps/customer/app.js", "utf8");
const customerHtml = readFileSync("apps/customer/index.html", "utf8");

const expectedConflictCodes = [
  "DRIVER_NOT_APPROVED",
  "DRIVER_VERIFICATION_REQUIRED",
  "DRIVER_HAS_ACTIVE_JOB",
  "ORDER_NOT_READY_FOR_PICKUP",
  "INVALID_JOB_TRANSITION",
  "DRIVER_CANCELLATION_NOT_ALLOWED",
  "CASH_COLLECTION_CONFIRMATION_REQUIRED",
  "CASH_CONFIRMATION_ONLY_ON_COMPLETION",
  "CASH_CONFIRMATION_NOT_APPLICABLE",
  "ONLINE_PAYMENT_NOT_CONFIGURED",
  "INVALID_JOB_KIND",
  "IDEMPOTENCY_KEY_REUSED",
];

function readConflictCodes(source, file) {
  const match = source.match(/const status = code === "JOB_NOT_FOUND" \? 404 : (\[[^\]]+\])\.includes\(code\) \? 409 : 503;/);
  assert.ok(match, `${file}: driver job conflict mapping is missing or changed unexpectedly`);
  return JSON.parse(match[1].replace(/\s+/g, ""));
}

for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("rpc/sjelle_set_driver_availability_with_location"), `${file}: online GPS and availability must be committed through the atomic database RPC`);
  assert.ok(source.includes("rpc/sjelle_update_driver_location_if_online"), `${file}: live GPS refresh must lock and recheck online state in the database`);
  assert.ok(source.includes("DRIVER_OFFLINE"), `${file}: offline drivers must not be allowed to update precise GPS location`);
  assert.ok(source.includes("&and=(recorded_at.lte.") && source.includes("accuracy_m.lte.1500") && source.includes("latitude.gte.41.7"), `${file}: online readiness preflight must reject stale, out-of-area or inaccurate stored GPS fixes`);
  assert.ok(source.includes("&and=(recorded_at.gte."), `${file}: customer tracking must require a fresh recorded GPS fix`);
  assert.ok(source.includes("&accuracy_m=lte.1500"), `${file}: customer tracking must reject inaccurate GPS fixes`);
  assert.ok(source.includes("recordedAt >= now - 120000") && source.includes("recordedAt <= now + 15000"), `${file}: customer tracking must fail closed on stale or future-dated GPS timestamps`);
  assert.ok(source.includes('"ACTIVE_RIDE_EXISTS"'), `${file}: active customer rides must map to an HTTP conflict`);
  assert.ok(source.includes('["ACTIVE_RIDE_EXISTS","CITY_UNAVAILABLE"'), `${file}: active-ride conflict must be returned as HTTP 409`);
  assert.ok(source.includes("rpc/sjelle_apply_for_driver"), `${file}: driver application must use the atomic database RPC`);
  assert.ok(source.includes("rpc/sjelle_driver_update_job"), `${file}: driver job transitions must use the authoritative database RPC`);
  assert.ok(source.includes("CASH_COLLECTION_CONFIRMATION_REQUIRED"), `${file}: cash completion guard is missing`);
  assert.ok(source.includes("CASH_CONFIRMATION_NOT_APPLICABLE"), `${file}: online jobs must not be marked as cash-collected`);
  assert.ok(source.includes("ONLINE_PAYMENT_NOT_CONFIGURED"), `${file}: online jobs must fail closed until a payment provider is configured`);
  assert.ok(source.includes("(body.active && body.confirm_ready !== true)"), `${file}: activation must require readiness confirmation while deactivation stays available`);
  assert.deepEqual(readConflictCodes(source, file), expectedConflictCodes, `${file}: expected consistent job conflict codes`);
}

assert.ok(adminJs.includes("cityConfirmInput.required=cityActiveInput.checked"), "admin portal must require readiness confirmation only when activating a city");
assert.ok(adminJs.includes("if(!cityActiveInput.checked)cityConfirmInput.checked=false"), "deactivating a city must clear readiness confirmation");
assert.ok(!adminHtml.includes('name="confirm_ready" type="checkbox" required'), "readiness confirmation must not block safe deactivation in HTML");
assert.ok(adminHtml.includes('id="city-readiness"'), "admin portal must expose a city readiness summary");
assert.ok(adminJs.includes("function renderCityReadiness()"), "admin portal must render the city readiness summary");
assert.ok(adminJs.includes("currentCity.pricing?.active"), "readiness summary must check active city pricing");
assert.ok(adminJs.includes("function isUsableServiceAreaGeometry(value)"), "readiness summary must validate service-area geometry");
assert.ok(adminJs.includes("Math.abs(first[0]-last[0])>1e-6"), "readiness summary must reject unclosed GeoJSON rings");
assert.ok(adminJs.includes("point[0]<19.7||point[0]>22||point[1]<41.7||point[1]>43.4"), "readiness summary must reject coordinates outside the configured Kosovo bounds");

assert.ok(customerApp.includes("ACTIVE_RIDE_EXISTS") && customerApp.includes("Ke tashmë një udhëtim aktiv"), "customer booking must explain the active-ride conflict and link to the existing ride");
const activeRideMigration = readFileSync("supabase/migrations/20261122081801_sjelle_one_active_ride_per_customer.sql", "utf8");
assert.ok(activeRideMigration.includes("create unique index if not exists sjelle_rides_one_active_per_customer_idx"), "active rides must be protected by a customer-scoped unique partial index");
assert.ok(activeRideMigration.includes("status in ('searching','driver_assigned','driver_arriving','driver_arrived','in_progress')"), "active ride index and booking guard must cover every non-terminal ride state");
for (const functionName of ["sjelle_book_ride_quote", "sjelle_book_fixed_route_ride"]) {
  const start = activeRideMigration.indexOf(`create or replace function public.${functionName}(`);
  const end = activeRideMigration.indexOf("$function$;", start);
  assert.ok(start >= 0 && end > start, `${functionName}: active-ride migration must replace the booking transaction`);
  const body = activeRideMigration.slice(start, end);
  const lockPosition = body.indexOf("pg_advisory_xact_lock(hashtextextended(p_customer_id::text, 0))");
  const idempotencyPosition = body.indexOf("idempotency_key=p_idempotency_key");
  const activeGuardPosition = body.indexOf("message='ACTIVE_RIDE_EXISTS'");
  assert.ok(lockPosition >= 0 && idempotencyPosition > lockPosition && activeGuardPosition > idempotencyPosition, `${functionName}: customer lock, idempotency replay and active-ride guard must run in that order`);
}
assert.ok((activeRideMigration.match(/message='ACTIVE_RIDE_EXISTS'/g) || []).length === 2, "quote and fixed-route booking must both reject a second active ride");
assert.ok(readFileSync("apps/customer/tests/pages-smoke.mjs", "utf8").includes("ACTIVE_RIDE_EXISTS"), "browser smoke must exercise the active-ride conflict path");

const dispatchGpsMigration = readFileSync("supabase/migrations/20261123085748_sjelle_dispatch_usable_gps.sql", "utf8");
const dispatchStart = dispatchGpsMigration.indexOf("create or replace function public.sjelle_offer_next_driver(");
const dispatchEnd = dispatchGpsMigration.indexOf("$function$;", dispatchStart);
assert.ok(dispatchStart >= 0 && dispatchEnd > dispatchStart, "dispatch GPS migration must replace the authoritative offer selection function");
const dispatchBody = dispatchGpsMigration.slice(dispatchStart, dispatchEnd);
for (const predicate of [
  "l.recorded_at >= now()-interval '2 minutes'",
  "l.recorded_at <= now()+interval '15 seconds'",
  "l.latitude between 41.7 and 43.4",
  "l.longitude between 19.7 and 22.0",
  "l.accuracy_m between 0 and 1500",
]) {
  assert.ok(dispatchBody.includes(predicate), `dispatch candidate selection must reject unusable GPS: ${predicate}`);
}
assert.ok(dispatchBody.includes("order by doc.document_type,doc.created_at desc,doc.id desc"), "dispatch must use deterministic latest-document ordering");
assert.ok(dispatchBody.includes("pending.status='offered'") && dispatchBody.includes("limit 1 for update of d skip locked"), "dispatch must preserve exclusive offer selection");
assert.ok(dispatchGpsMigration.includes("revoke all on function public.sjelle_offer_next_driver(text,uuid) from public, anon, authenticated") && dispatchGpsMigration.includes("grant execute on function public.sjelle_offer_next_driver(text,uuid) to service_role"), "dispatch RPC must remain service-role-only");

const dispatchSerializationMigration = readFileSync("supabase/migrations/20261129093707_sjelle_single_flight_driver_offers.sql", "utf8");
const driverOfferPrivilegeMigration = readFileSync("supabase/migrations/20261129094223_sjelle_read_only_driver_offer_table.sql", "utf8");
const normalizedDriverOfferPrivilegeMigration = driverOfferPrivilegeMigration.replace(/\s+/g, " ");
assert.ok(normalizedDriverOfferPrivilegeMigration.includes("revoke all on table public.sjelle_driver_offers from service_role") && normalizedDriverOfferPrivilegeMigration.includes("grant select on table public.sjelle_driver_offers to service_role"), "service_role must have read-only direct access to offers; all mutations must use locked RPCs");
const normalizedDispatchMigration = dispatchSerializationMigration.replace(/\s+/g, " ");
assert.ok(dispatchSerializationMigration.includes("sjelle_driver_offers_one_pending_per_ride_idx") && dispatchSerializationMigration.includes("sjelle_driver_offers_one_pending_per_delivery_idx"), "the database must enforce at most one outstanding offer per ride or delivery");
assert.ok(dispatchSerializationMigration.includes("sjelle_driver_offers_one_pending_per_driver_idx"), "the database must enforce at most one outstanding offer per driver across rides and deliveries");
assert.ok(normalizedDispatchMigration.includes("on public.sjelle_driver_offers (driver_id) where status = 'offered'"), "driver-wide pending-offer uniqueness must cover every offered row");
const expiredOffersBeforeDriverIndex = normalizedDispatchMigration.indexOf("update public.sjelle_driver_offers set status = 'expired' where status = 'offered' and expires_at <= now()");
const driverOfferIndexPosition = normalizedDispatchMigration.indexOf("create unique index if not exists sjelle_driver_offers_one_pending_per_driver_idx");
assert.ok(expiredOffersBeforeDriverIndex >= 0 && expiredOffersBeforeDriverIndex < driverOfferIndexPosition, "expired offered rows must be released before the driver-wide unique index is created");
assert.ok(normalizedDispatchMigration.includes("where job_kind = 'ride' and ride_id is not null and status = 'offered'") && normalizedDispatchMigration.includes("where job_kind = 'delivery' and delivery_job_id is not null and status = 'offered'"), "pending-offer uniqueness must be scoped to the correct job kind and active offer state");
const serializedDispatchStart = dispatchSerializationMigration.indexOf("create or replace function public.sjelle_offer_next_driver(");
const serializedDispatchEnd = dispatchSerializationMigration.indexOf("$function$;", serializedDispatchStart);
assert.ok(serializedDispatchStart >= 0 && serializedDispatchEnd > serializedDispatchStart, "dispatch serialization migration must replace the authoritative offer-selection function");
const serializedDispatchBody = dispatchSerializationMigration.slice(serializedDispatchStart, serializedDispatchEnd);
const normalizedDispatchBody = serializedDispatchBody.replace(/\s+/g, " ");
const dispatchLockCall = normalizedDispatchBody.indexOf("pg_advisory_xact_lock(");
const dispatchJobLock = normalizedDispatchBody.indexOf("'sjelle_dispatch_job:'", dispatchLockCall);
const dispatchPendingCheck = normalizedDispatchBody.indexOf("where o.job_kind = p_job_kind");
const dispatchCandidateLock = normalizedDispatchBody.indexOf("select d.user_id into v_driver_id");
const dispatchExpireStale = normalizedDispatchBody.indexOf("update public.sjelle_driver_offers", dispatchCandidateLock);
const dispatchInsertOffer = normalizedDispatchBody.indexOf("insert into public.sjelle_driver_offers", dispatchExpireStale);
assert.ok(dispatchLockCall >= 0 && dispatchJobLock > dispatchLockCall && dispatchPendingCheck > dispatchJobLock && dispatchCandidateLock > dispatchPendingCheck && dispatchExpireStale > dispatchCandidateLock && dispatchInsertOffer > dispatchExpireStale, "dispatch must serialize by job, return an existing pending offer, lock an eligible driver, expire stale offers, then insert");
assert.ok(normalizedDispatchBody.includes("limit 1 for update of d skip locked"), "concurrent dispatches for different jobs must continue to skip locked driver profiles");
const selectedDriverExpiryPosition = normalizedDispatchBody.indexOf("update public.sjelle_driver_offers set status = 'expired' where driver_id = v_driver_id and status = 'offered' and expires_at <= now()");
assert.ok(selectedDriverExpiryPosition > dispatchCandidateLock && selectedDriverExpiryPosition < dispatchInsertOffer, "dispatch must expire the selected driver's stale offer before inserting a new offer");
for (const predicate of [
  "l.recorded_at >= now() - interval '2 minutes'",
  "l.recorded_at <= now() + interval '15 seconds'",
  "l.latitude between 41.7 and 43.4",
  "l.longitude between 19.7 and 22.0",
  "l.accuracy_m between 0 and 1500",
  "order by doc.document_type, doc.created_at desc, doc.id desc",
]) assert.ok(normalizedDispatchBody.includes(predicate), "serialized dispatch must preserve the existing GPS and latest-document eligibility guard: " + predicate);

const serializedResponseStart = dispatchSerializationMigration.indexOf("create or replace function public.sjelle_respond_driver_offer(");
const serializedResponseEnd = dispatchSerializationMigration.indexOf("$function$;", serializedResponseStart);
assert.ok(serializedResponseStart >= 0 && serializedResponseEnd > serializedResponseStart, "offer acceptance migration must replace the authoritative response function");
const serializedResponseBody = dispatchSerializationMigration.slice(serializedResponseStart, serializedResponseEnd);
const normalizedResponseBody = serializedResponseBody.replace(/\s+/g, " ");
const responseLockCall = normalizedResponseBody.indexOf("pg_advisory_xact_lock(");
const responseJobLock = normalizedResponseBody.indexOf("'sjelle_dispatch_job:'", responseLockCall);
const responseJobRowLock = normalizedResponseBody.indexOf("for update;", responseJobLock);
const responseProfileLock = normalizedResponseBody.indexOf("from public.sjelle_driver_profiles", responseJobRowLock);
const responseOfferLock = normalizedResponseBody.indexOf("from public.sjelle_driver_offers", responseProfileLock);
assert.ok(responseLockCall >= 0 && responseJobLock > responseLockCall && responseJobRowLock > responseJobLock && responseProfileLock > responseJobRowLock && responseOfferLock > responseProfileLock, "offer response must lock the job, then driver profile, then offer to avoid deadlocks with evidence reconciliation");
assert.ok(normalizedResponseBody.includes("return jsonb_build_object('status', 'job_not_available')") && normalizedResponseBody.includes("status = 'withdrawn'"), "stale offers must be withdrawn and returned as a non-success business result");
const acceptedDriverOfferWithdrawals = normalizedResponseBody.match(/where driver_id = p_driver_id and id <> v_offer.id and status = 'offered'/g) || [];
assert.equal(acceptedDriverOfferWithdrawals.length, 2, "accepting either a ride or delivery must withdraw every other pending offer owned by that driver");
const availabilityReconcileStart = dispatchSerializationMigration.indexOf("create or replace function public.sjelle_reconcile_dispatch_after_profile_availability()");
const availabilityReconcileEnd = dispatchSerializationMigration.indexOf("$function$;", availabilityReconcileStart);
assert.ok(availabilityReconcileStart >= 0 && availabilityReconcileEnd > availabilityReconcileStart, "driver availability changes must reconcile outstanding offers");
const availabilityReconcileBody = dispatchSerializationMigration.slice(availabilityReconcileStart, availabilityReconcileEnd);
assert.ok(availabilityReconcileBody.includes("old.online is distinct from new.online") && availabilityReconcileBody.includes("old.selected_mode is distinct from new.selected_mode") && availabilityReconcileBody.includes("old.city_id is distinct from new.city_id"), "offline, mode and city changes must invalidate pending offers");
assert.ok(availabilityReconcileBody.includes("sjelle_reconcile_driver_dispatch_after_readiness_change(new.user_id, true)"), "availability reconciliation must use the existing serialized driver-profile helper");
assert.ok(normalizedDispatchMigration.includes("after update of online, selected_mode, city_id on public.sjelle_driver_profiles"), "availability reconciliation trigger must cover all dispatch-relevant profile changes");
assert.ok(normalizedDispatchMigration.includes("revoke all on function public.sjelle_reconcile_dispatch_after_profile_availability() from public, anon, authenticated, service_role"), "availability trigger helper must not be exposed as an RPC");
assert.ok(normalizedDispatchMigration.includes("grant execute on function public.sjelle_respond_driver_offer(uuid, uuid, text) to service_role"), "offer response RPC must remain service-role-only");
assert.ok(normalizedDispatchMigration.includes("grant execute on function public.sjelle_offer_next_driver(text, uuid) to service_role"), "dispatch RPC must remain service-role-only");
assert.ok(driverJs.includes('result.data?.status==="job_not_available"') && driverJs.includes('result.data?.status==="expired"'), "driver portal must not falsely confirm stale or expired offers");
assert.ok(driverHtml.includes("driver-dispatch-serialization-20261129"), "driver portal must invalidate cached dispatch-response logic");
assert.ok(readFileSync("apps/customer/tests/pages-smoke.mjs", "utf8").includes('status: "job_not_available"') && readFileSync("apps/customer/tests/pages-smoke.mjs", "utf8").includes("Puna nuk është më e disponueshme. Oferta u hoq nga lista."), "browser smoke must cover a stale offer response without false acceptance");

console.log("Critical API/Edge Function and admin activation parity checks passed.");

const cashMigration = readFileSync("supabase/migrations/20261108082418_sjelle_payment_method_cash_guard.sql", "utf8");
assert.ok(cashMigration.includes("v_ride.payment_method='cash'"), "cash migration must guard ride completion by payment method");
assert.ok(cashMigration.includes("v_order.payment_method='cash'"), "cash migration must guard delivery completion by payment method");
assert.ok(cashMigration.includes("'not_due'::public.sjelle_cash_status"), "online jobs must not remain in the cash-due ledger state");

const driverLocationMigration = readFileSync("supabase/migrations/20261114091207_sjelle_atomic_driver_location_availability.sql", "utf8");
assert.ok(driverLocationMigration.includes("delete from public.sjelle_driver_locations"), "going offline must delete the driver's precise GPS row");
assert.ok(driverLocationMigration.includes("sjelle_set_driver_availability_with_location"), "online availability must persist GPS and status atomically");
assert.ok(driverLocationMigration.includes("grant execute on function public.sjelle_set_driver_availability_with_location"), "only the service role may execute the atomic availability RPC");
assert.ok(driverLocationMigration.includes("sjelle_update_driver_location_if_online"), "live GPS refresh must serialize with offline transitions");
assert.ok(driverLocationMigration.includes("grant execute on function public.sjelle_update_driver_location_if_online"), "only the service role may execute the live GPS RPC");

const serializedLocationMigration = readFileSync("supabase/migrations/20261114093553_sjelle_serialize_driver_gps_transitions.sql", "utf8");
const availabilityWrapperStart = serializedLocationMigration.indexOf("create or replace function public.sjelle_set_driver_availability_with_location");
const availabilityWrapperEnd = serializedLocationMigration.indexOf("$function$;", availabilityWrapperStart);
assert.ok(availabilityWrapperStart >= 0 && availabilityWrapperEnd > availabilityWrapperStart, "serialized availability migration must define the atomic location RPC");
const availabilityWrapper = serializedLocationMigration.slice(availabilityWrapperStart, availabilityWrapperEnd);
const profileLockPosition = availabilityWrapper.indexOf("for update");
const locationWritePosition = availabilityWrapper.indexOf("insert into public.sjelle_driver_locations");
assert.ok(profileLockPosition >= 0 && locationWritePosition > profileLockPosition, "availability must lock the driver profile before writing precise GPS to avoid lock-order deadlocks");
assert.ok(availabilityWrapper.includes("DRIVER_APPLICATION_REQUIRED"), "availability must reject users without a driver profile before writing GPS");
assert.ok(availabilityWrapper.includes("return public.sjelle_set_driver_availability(p_driver_id, p_online, p_mode)"), "availability must preserve the authoritative readiness and active-job checks");

const availabilityReadinessMigration = readFileSync("supabase/migrations/20261120091134_sjelle_driver_availability_readiness_consistency.sql", "utf8");
assert.ok(availabilityReadinessMigration.includes("order by document_type, created_at desc, id desc"), "online readiness must select the same deterministic latest document as dispatch");
assert.ok(availabilityReadinessMigration.includes("and accuracy_m between 0 and 1500"), "online readiness must reject GPS fixes outside the dispatch accuracy limit");
assert.ok(availabilityReadinessMigration.includes("and recorded_at <= now() + interval '15 seconds'"), "online readiness must reject future-dated GPS fixes");
assert.ok(availabilityReadinessMigration.includes("and latitude between 41.7 and 43.4") && availabilityReadinessMigration.includes("and longitude between 19.7 and 22.0"), "online readiness must enforce Kosovo coordinate bounds");
assert.ok(availabilityReadinessMigration.includes("sjelle_driver_documents_latest_evidence_idx"), "latest driver evidence lookup must have a matching composite index");
assert.ok(availabilityReadinessMigration.includes("new.review_status is distinct from 'approved'"), "unapproved driver profiles must be forced offline");
assert.ok(availabilityReadinessMigration.includes("delete from public.sjelle_driver_locations"), "offline or unapproved profile updates must purge precise GPS");
assert.ok(availabilityReadinessMigration.includes("create trigger sjelle_enforce_driver_location_privacy"), "driver location privacy must be enforced for direct administrative profile updates");

const onlinePaymentMigration = readFileSync("supabase/migrations/20261108083041_sjelle_block_unconfigured_online_payments.sql", "utf8");
assert.ok(onlinePaymentMigration.includes("v_ride.payment_method='online'"), "online rides must fail closed until payment is configured");
assert.ok(onlinePaymentMigration.includes("v_order.payment_method='online'"), "online deliveries must fail closed until payment is configured");


const assignmentGateMigration = readFileSync("supabase/migrations/20261115081948_sjelle_revalidate_driver_assignment_eligibility.sql", "utf8");
assert.ok(assignmentGateMigration.includes("create or replace function public.sjelle_guard_driver_assignment()"), "assignment gate migration must replace the shared ride/delivery assignment guard");
assert.ok(assignmentGateMigration.includes("for update"), "assignment guard must lock the driver profile while validating eligibility");
assert.ok(assignmentGateMigration.includes("v_profile.city_id is distinct from v_city_id"), "assignment must keep driver and job in the same city");
assert.ok(assignmentGateMigration.includes("c.active"), "assignment must reject inactive cities");
assert.ok(assignmentGateMigration.includes("c.rides_enabled"), "ride assignment must re-check the city ride switch");
assert.ok(assignmentGateMigration.includes("c.food_enabled"), "delivery assignment must re-check the city food switch");
assert.ok(assignmentGateMigration.includes("document_type in ('identity', 'driving_licence', 'vehicle_registration', 'insurance')"), "assignment must require all four mandatory driver document types");
assert.ok(assignmentGateMigration.includes("order by document_type, created_at desc, id desc"), "assignment must evaluate the latest document for each type deterministically");
assert.ok(assignmentGateMigration.includes("v_approved_document_count <> 4"), "assignment must fail closed when any required document is missing, pending, rejected or expired");
assert.ok(assignmentGateMigration.includes("v.vehicle_type = v_vehicle_type"), "ride assignment must match an approved vehicle to the requested class");
assert.ok(assignmentGateMigration.includes("v.document_expires_at >= current_date"), "assignment must reject expired vehicle documents");
assert.ok(assignmentGateMigration.includes("l.recorded_at >= now() - interval '2 minutes'"), "assignment must require a fresh GPS fix");
assert.ok(assignmentGateMigration.includes("l.accuracy_m <= 1500"), "assignment must reject inaccurate GPS fixes");
assert.ok(assignmentGateMigration.includes("DRIVER_HAS_ACTIVE_JOB"), "assignment must preserve cross-service exclusive driver assignment");
assert.ok(assignmentGateMigration.includes("revoke all on function public.sjelle_guard_driver_assignment() from public, anon, authenticated"), "assignment guard must not be executable by untrusted client roles");
assert.ok(assignmentGateMigration.includes("grant execute on function public.sjelle_guard_driver_assignment() to service_role"), "assignment guard must remain service-role only");

console.log("Driver assignment eligibility migration assertions passed.");


const readinessSerializationMigration = readFileSync("supabase/migrations/20261115082354_sjelle_serialize_readiness_evidence_changes.sql", "utf8");
assert.ok(readinessSerializationMigration.includes("create or replace function public.sjelle_lock_driver_readiness_profile()"), "readiness evidence writes must use a shared profile-lock trigger");
assert.ok(readinessSerializationMigration.includes("before insert or update or delete on public.sjelle_driver_documents"), "document uploads, reviews and removals must serialize with assignment");
assert.ok(readinessSerializationMigration.includes("before insert or update or delete on public.sjelle_vehicles"), "vehicle registration and review changes must serialize with assignment");
assert.ok(readinessSerializationMigration.includes("from public.sjelle_driver_profiles") && readinessSerializationMigration.includes("for update"), "readiness changes must acquire the driver profile row lock");
assert.ok(readinessSerializationMigration.includes("order by driver_id"), "ownership corrections must lock old/new driver profiles in stable order");
assert.ok(readinessSerializationMigration.includes("revoke all on function public.sjelle_lock_driver_readiness_profile() from public, anon, authenticated"), "readiness lock helper must not be directly executable by client roles");

console.log("Driver readiness evidence serialization assertions passed.");


const reconciliationMigration = readFileSync("supabase/migrations/20261117082811_sjelle_admin_reconciliation_keyset_pagination.sql", "utf8");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("rpc/sjelle_admin_reconciliation_page"), `${file}: admin reconciliation must use the bounded database keyset RPC`);
  assert.ok(!source.includes("sjelle_ledger_entries?select=id,related_ride_id"), `${file}: admin reconciliation must not read a fixed 1,000-row table window`);
}
assert.ok(reconciliationMigration.includes("create or replace function public.sjelle_admin_reconciliation_page"), "reconciliation migration must provide the paginated summary RPC");
assert.ok(reconciliationMigration.includes("order by created_at desc, id desc"), "reconciliation pages must use a deterministic keyset order");
assert.ok(reconciliationMigration.includes("revoke all on function public.sjelle_admin_reconciliation_page"), "reconciliation RPC must revoke public/client execution");
assert.ok(reconciliationMigration.includes("grant execute on function public.sjelle_admin_reconciliation_page"), "reconciliation RPC must be callable by the trusted service role only");
assert.ok(adminJs.includes("reconciliationPageCursors") && adminJs.includes("Më të vjetra") && adminJs.includes("Më të reja"), "admin reconciliation UI must support cursor-based next/previous pages");
assert.ok(adminHtml.includes('id="reconciliation-pagination"'), "admin reconciliation UI must provide a pagination control region");

console.log("Admin reconciliation keyset pagination assertions passed.");

assert.ok(driverJs.includes('const required=[["identity","Dokument identiteti"]'), "driver portal must list all mandatory document types");
assert.ok(driverJs.includes('status="missing"') && driverJs.includes('status=expired?"expired"'), "driver portal must distinguish missing and expired evidence");
assert.ok(driverHtml.includes('id="document-requirements"'), "driver portal must render a visible document readiness checklist");
assert.ok(driverHtml.includes('driver-document-readiness-20261117'), "driver portal must invalidate cached assets for the readiness workflow");
assert.ok(portalCss.includes(".portal-status.expired") && portalCss.includes(".portal-status.missing"), "driver portal must visually distinguish expired and missing documents");

console.log("Driver document readiness API, Edge Function and portal assertions passed.");

for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("function buildDriverReadiness("), `${file}: admin driver readiness aggregation is missing`);
  assert.ok(source.includes("sjelle_driver_profiles?select=user_id,city_id,selected_mode,review_status,online,created_at,updated_at&order=updated_at.desc,user_id.desc"), `${file}: admin readiness must inspect all driver profile states`);
  assert.ok(source.includes("sjelle_driver_documents?select=id,driver_id,document_type,review_status,expires_at,created_at,rejection_reason&order=created_at.desc,id.desc"), `${file}: admin readiness must use latest document evidence without exposing storage paths`);
  assert.ok(source.includes("sjelle_vehicles?select=id,driver_id,vehicle_type,make,model,color,review_status,document_expires_at,created_at&order=created_at.desc,id.desc"), `${file}: admin readiness must include approved, pending and rejected vehicle states`);
  assert.ok(source.includes("possiblyTruncated"), `${file}: admin readiness must disclose when its bounded evidence reads may be incomplete`);
}
assert.ok(adminJs.includes("function renderDriverReadiness(rows,meta)"), "admin portal must render readiness for every driver profile state");
assert.ok(adminJs.includes('driver.evidence_ready?"e plotë":"e paplotë"'), "admin portal must distinguish evidence completeness from profile approval");
assert.ok(adminHtml.includes('id="driver-readiness"'), "admin portal must expose the all-driver readiness panel");
console.log("All-driver admin readiness API, Edge Function and portal parity checks passed.");

for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("readReadinessPages"), `${file}: admin driver readiness must paginate beyond the first page`);
  assert.ok(source.includes("const maximumRows = 10000"), `${file}: admin driver readiness must enforce a bounded maximum`);
  assert.ok(source.includes("ADMIN_READINESS_OVERFLOW_CHECK_FAILED"), `${file}: admin readiness must detect rows beyond its bounded maximum`);
}


const driverQueueStart = '    if (url.pathname === "/api/v1/admin/driver-documents" && request.method === "GET") {';
const driverQueueEnd = "    const signedDocumentMatch = url.pathname.match";
const restaurantQueueStart = '    if(url.pathname==="/api/v1/admin/restaurants"&&request.method==="GET"){';
const restaurantQueueEnd = "    const restaurantReviewMatch=";
function routeSection(source, startMarker, endMarker, file) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `${file}: admin review queue route is missing or malformed`);
  return source.slice(start, end);
}
const availabilityRouteStart = '    if (url.pathname === "/api/v1/driver/availability" && request.method === "PATCH") {';
const availabilityRouteEnd = '    if (url.pathname === "/api/v1/driver/location" && request.method === "POST") {';
assert.equal(routeSection(api, availabilityRouteStart, availabilityRouteEnd, apiPath), routeSection(edge, availabilityRouteStart, availabilityRouteEnd, edgePath), "API and deployed Edge Function driver availability readiness checks must remain identical");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("ADMIN_DRIVER_QUEUE_PAGE_FAILED"), `${file}: driver review queue must use bounded keyset pages`);
  assert.ok(source.includes("INVALID_QUEUE_CURSOR"), `${file}: driver review queue must validate untrusted cursors`);
  assert.ok(source.includes("ADMIN_RESTAURANTS_CURSOR_INVALID"), `${file}: restaurant review queue must validate generated cursors`);
  assert.ok(source.includes("queue_meta"), `${file}: driver review queue must return per-group pagination metadata`);
}
assert.equal(routeSection(api, driverQueueStart, driverQueueEnd, apiPath), routeSection(edge, driverQueueStart, driverQueueEnd, edgePath), "API and deployed Edge Function driver review queue routes must remain identical");
assert.equal(routeSection(api, restaurantQueueStart, restaurantQueueEnd, apiPath), routeSection(edge, restaurantQueueStart, restaurantQueueEnd, edgePath), "API and deployed Edge Function restaurant review queue routes must remain identical");
assert.ok(adminJs.includes("loadDriverQueuePage") && adminJs.includes("loadRestaurantQueuePage"), "admin portal must expose next/previous controls for every review queue");
assert.ok(adminJs.includes("queue_type:kind") && adminJs.includes("cursor_created_at"), "driver queue UI must request isolated cursor pages");
console.log("Admin driver/restaurant verification queue API, Edge Function and portal parity checks passed.");

const reviewQueueIndexMigration = readFileSync("supabase/migrations/20261119091250_sjelle_admin_review_queue_keyset_indexes.sql", "utf8");
for (const [indexName, tableName, columns, predicate] of [
  ["sjelle_driver_documents_pending_queue_idx", "sjelle_driver_documents", "created_at asc, id asc", "review_status = 'pending'"],
  ["sjelle_vehicles_pending_queue_idx", "sjelle_vehicles", "created_at asc, id asc", "review_status = 'pending'"],
  ["sjelle_driver_profiles_pending_queue_idx", "sjelle_driver_profiles", "created_at asc, user_id asc", "review_status = 'pending'"],
  ["sjelle_restaurants_pending_queue_idx", "sjelle_restaurants", "created_at asc, id asc", "approval_status = 'pending'"],
]) {
  assert.ok(reviewQueueIndexMigration.includes(`create index if not exists ${indexName}`), `migration must create ${indexName}`);
  assert.ok(reviewQueueIndexMigration.includes(`on public.${tableName} (${columns})`), `migration must index the stable keyset order for ${tableName}`);
  assert.ok(reviewQueueIndexMigration.includes(`where ${predicate}`), `migration must keep ${indexName} limited to pending rows`);
}
console.log("Admin verification queue index migration assertions passed.");


const assignmentGpsReadinessMigration = readFileSync("supabase/migrations/20261120091145_sjelle_assignment_gps_readiness_consistency.sql", "utf8");
assert.ok(assignmentGpsReadinessMigration.toLowerCase().includes("create or replace function public.sjelle_guard_driver_assignment()"), "assignment GPS migration must replace the final ride/delivery eligibility guard");
assert.ok(assignmentGpsReadinessMigration.includes("and l.recorded_at >= now() - interval '2 minutes'"), "assignment must reject stale driver GPS fixes");
assert.ok(assignmentGpsReadinessMigration.includes("and l.recorded_at <= now() + interval '15 seconds'"), "assignment must reject future-dated driver GPS fixes");
assert.ok(assignmentGpsReadinessMigration.includes("and l.latitude between 41.7 and 43.4") && assignmentGpsReadinessMigration.includes("and l.longitude between 19.7 and 22.0"), "assignment must reject GPS coordinates outside Kosovo bounds");
assert.ok(assignmentGpsReadinessMigration.includes("and l.accuracy_m between 0 and 1500"), "assignment must enforce the same non-negative GPS accuracy limit as online readiness");
assert.ok(assignmentGpsReadinessMigration.includes("DRIVER_HAS_ACTIVE_JOB"), "assignment GPS hardening must preserve cross-service exclusive driver assignment");
assert.ok(assignmentGpsReadinessMigration.includes("revoke all on function public.sjelle_guard_driver_assignment() from public, anon, authenticated") && assignmentGpsReadinessMigration.includes("grant execute on function public.sjelle_guard_driver_assignment() to service_role"), "assignment guard must remain service-role only");
console.log("Driver assignment GPS readiness consistency assertions passed.");


const cashHandoverMigration = readFileSync("supabase/migrations/20261124083441_sjelle_driver_cash_handover_workflow.sql", "utf8");
const cashHandoverIndexMigration = readFileSync("supabase/migrations/20261124090122_sjelle_cash_handover_received_by_index.sql", "utf8");
assert.ok(/create index if not exists sjelle_cash_handovers_received_by_idx\s+on public\.sjelle_cash_handovers\s*\(received_by\)/i.test(cashHandoverIndexMigration), "cash handover administrator foreign key must have a covering index");
assert.ok(cashHandoverMigration.includes("create table if not exists public.sjelle_cash_handovers"), "cash handover migration must add an isolated Sjelle handover table");
assert.ok(cashHandoverMigration.includes("alter table public.sjelle_cash_handovers enable row level security"), "cash handover records must have RLS enabled");
assert.ok(cashHandoverMigration.includes("platform_cash_on_hand"), "cash handovers must transfer the signed balance to the platform cash-on-hand account");
assert.ok(cashHandoverMigration.includes("CASH_HANDOVER_EXCEEDS_BALANCE"), "cash handovers must reject amounts above the current driver-held balance");
assert.ok(cashHandoverMigration.includes("sjelle_cash_driver:") && (cashHandoverMigration.match(/pg_advisory_xact_lock\(hashtextextended\('sjelle_cash_driver:'/g) || []).length >= 2, "cash collection and handover must serialize on the same driver lock");
assert.ok(cashHandoverMigration.includes("related_cash_handover_id") && cashHandoverMigration.includes("sjelle_admin_reconciliation_page"), "admin reconciliation must identify handover ledger rows");
assert.ok(cashHandoverMigration.includes("grant execute on function public.sjelle_record_driver_cash_handover(uuid, uuid, bigint, text, text) to service_role"), "cash handover writes must remain service-role-only");
assert.ok(cashHandoverMigration.includes("grant execute on function public.sjelle_admin_driver_cash_balances(uuid) to service_role"), "cash balance reads must remain service-role-only");

const cashBalancesStart = '    if (url.pathname === "/api/v1/admin/cash-balances" && request.method === "GET") {';
const cashHandoversStart = '    if (url.pathname === "/api/v1/admin/cash-handovers" && request.method === "POST") {';
const reconciliationStart = '    if (url.pathname === "/api/v1/admin/reconciliation" && request.method === "GET") {';
assert.equal(routeSection(api, cashBalancesStart, cashHandoversStart, apiPath), routeSection(edge, cashBalancesStart, cashHandoversStart, edgePath), "API and Edge Function cash-balance routes must remain identical");
assert.equal(routeSection(api, cashHandoversStart, reconciliationStart, apiPath), routeSection(edge, cashHandoversStart, reconciliationStart, edgePath), "API and Edge Function cash-handover routes must remain identical");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("rpc/sjelle_admin_driver_cash_balances"), `${file}: cash balances must use the restricted database RPC`);
  assert.ok(source.includes("rpc/sjelle_record_driver_cash_handover"), `${file}: handovers must use the restricted database RPC`);
  assert.ok(source.includes("row.related_cash_handover_id"), `${file}: reconciliation must validate handover ledger references`);
}
assert.ok(adminJs.includes('api("/admin/cash-balances")') && adminJs.includes('api("/admin/cash-handovers",'), "admin portal must load driver cash balances and record physical handovers");
assert.ok(adminJs.includes("window.crypto?.randomUUID") && adminJs.includes("CASH_HANDOVER_EXCEEDS_BALANCE"), "cash handover UI must use secure idempotency keys and handle stale balances");
assert.ok(adminHtml.includes('id="cash-balances"') && adminHtml.includes('id="cash-balances-refresh"'), "admin portal must expose the driver cash handover panel");
assert.ok(adminHtml.includes("admin.js?v=cash-handover-20261124"), "admin cash handover UI must have a cache-busted asset version");
assert.ok(cashHandoverMigration.includes("related_cash_handover_id"), "cash handover migration must return handover references");
const cashHandoverTests = readFileSync("apps/api/tests/cash-handovers.test.ts", "utf8");
assert.ok(cashHandoverTests.includes("cash balances require an authenticated admin") && cashHandoverTests.includes("cash handover rejects an amount above the driver's ledger balance"), "cash handover API regression tests must cover admin access and over-balance rejection");
console.log("Sjelle cash handover API, ledger, admin UI and reconciliation parity assertions passed.");

const atomicAdminReviewMigration = readFileSync("supabase/migrations/20261127090735_sjelle_atomic_admin_driver_reviews.sql", "utf8");
for (const [name, signature] of [
  ["sjelle_admin_review_driver", "uuid, uuid, text"],
  ["sjelle_admin_review_driver_document", "uuid, uuid, text, text"],
  ["sjelle_admin_review_vehicle", "uuid, uuid, text, date"],
]) {
  assert.ok(atomicAdminReviewMigration.includes("create or replace function public." + name), name + " must be defined in the additive Sjelle admin-review migration");
  assert.ok(atomicAdminReviewMigration.includes("grant execute on function public." + name + "(" + signature + ") to service_role"), name + " must remain service-role-only");
  assert.ok(atomicAdminReviewMigration.includes("revoke all on function public." + name + "(" + signature + ")"), name + " must revoke public/client execution");
}
assert.ok(atomicAdminReviewMigration.includes("insert into public.sjelle_audit_logs"), "admin review changes and audit records must commit in the same database transaction");
assert.ok(atomicAdminReviewMigration.includes("for update"), "admin review must serialize against concurrent driver evidence changes");
assert.ok(atomicAdminReviewMigration.includes("DRIVER_DOCUMENTS_NOT_APPROVED") && atomicAdminReviewMigration.includes("DRIVER_VEHICLE_NOT_APPROVED"), "driver approval must revalidate current mandatory evidence and an approved vehicle in the database");
const reviewStart = "    const driverReviewMatch = url.pathname.match(";
const reviewEnd = '    if (url.pathname === "/api/v1/driver/offers"';
assert.equal(routeSection(api, reviewStart, reviewEnd, apiPath), routeSection(edge, reviewStart, reviewEnd, edgePath), "API and Edge Function admin review routes must remain identical");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  for (const rpc of ["sjelle_admin_review_driver", "sjelle_admin_review_driver_document", "sjelle_admin_review_vehicle"]) {
    assert.ok(source.includes("rpc/" + rpc), file + ": admin review must use the atomic audit-writing database RPC " + rpc);
  }
}
console.log("Sjelle atomic administrator driver/document/vehicle review and audit parity assertions passed.");


const jobActionMigration = readFileSync("supabase/migrations/20261125090159_sjelle_idempotent_driver_job_transitions.sql", "utf8");
assert.ok(jobActionMigration.includes("create table if not exists public.sjelle_job_action_idempotency"), "driver transition idempotency must use a Sjelle-scoped receipt table");
assert.ok(jobActionMigration.includes("unique (driver_id, idempotency_key)"), "driver action keys must be unique per driver across rides and deliveries");
assert.ok(jobActionMigration.includes("alter table public.sjelle_job_action_idempotency enable row level security"), "driver action receipts must have RLS enabled");
assert.ok(jobActionMigration.includes("pg_advisory_xact_lock("), "concurrent retries with the same driver key must serialize");
assert.ok(jobActionMigration.includes("v_existing.response || jsonb_build_object('replayed', true)"), "an identical retry must replay the original committed response");
assert.ok(jobActionMigration.includes("IDEMPOTENCY_KEY_REUSED"), "reusing a driver key for a different job or action must fail");
assert.ok(jobActionMigration.includes("public.sjelle_driver_update_job("), "the idempotent wrapper must preserve the existing authoritative transition function");
assert.ok(jobActionMigration.replace(/\s+/g, " ").includes("grant execute on function public.sjelle_driver_update_job_idempotent(uuid, text, uuid, text, boolean, text) to service_role"), "the idempotent transition RPC must remain service-role-only");

const jobStatusStart = '    const driverJobMatch = url.pathname.match(/^\\/api\\/v1\\/driver\\/jobs\\/(ride|delivery)\\/([0-9a-f-]{36})\\/status$/i);';
const jobStatusEnd = '    const adminDispatchMatch = url.pathname.match(/^\\/api\\/v1\\/admin\\/dispatch\\/(ride|delivery)\\/([0-9a-f-]{36})$/i);';
assert.equal(routeSection(api, jobStatusStart, jobStatusEnd, apiPath), routeSection(edge, jobStatusStart, jobStatusEnd, edgePath), "API and Edge Function driver status routes must remain identical");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("rpc/sjelle_driver_update_job_idempotent"), `${file}: driver status changes must use the idempotent database wrapper`);
  assert.ok(source.includes('request.headers.get("idempotency-key")'), `${file}: driver status changes must require the stable idempotency header`);
  assert.ok(source.includes("p_idempotency_key: idempotencyKey"), `${file}: the server must forward the key to PostgreSQL`);
  assert.ok(source.includes("IDEMPOTENCY_KEY_REUSED"), `${file}: mismatched key reuse must return a conflict`);
}
assert.ok(driverJs.includes("const statusIdempotencyKey=crypto.randomUUID()"), "driver status actions must create one secure key per rendered action");
assert.ok(driverJs.includes('headers:{"idempotency-key":statusIdempotencyKey}'), "driver status retries must reuse their action key");
assert.ok(driverJs.includes("const cancellationIdempotencyKey=crypto.randomUUID()"), "driver cancellation must create a stable action key");
assert.ok(driverJs.includes('headers:{"idempotency-key":cancellationIdempotencyKey}'), "driver cancellation must send its stable action key");
assert.ok(driverHtml.includes("driver-dispatch-serialization-20261129"), "driver action idempotency changes must invalidate cached portal JavaScript");
const driverBrowserSmoke = readFileSync("apps/customer/tests/pages-smoke.mjs", "utf8");
assert.ok(driverBrowserSmoke.includes("driverJobRequests") && driverBrowserSmoke.includes("retry must reuse the exact same key"), "browser smoke must prove ambiguous driver transition retries reuse the same key");
console.log("Sjelle driver ride/delivery transition idempotency parity assertions passed.");


const offerActionMigration = readFileSync("supabase/migrations/20261125092436_sjelle_idempotent_driver_offer_responses.sql", "utf8");
assert.ok(offerActionMigration.includes("create table if not exists public.sjelle_offer_action_idempotency"), "driver offer response idempotency must use a Sjelle-scoped receipt table");
assert.ok(offerActionMigration.includes("unique (driver_id, idempotency_key)"), "offer action keys must be unique per driver across offers");
assert.ok(offerActionMigration.includes("alter table public.sjelle_offer_action_idempotency enable row level security"), "offer action receipts must have RLS enabled");
assert.ok(offerActionMigration.includes("pg_advisory_xact_lock("), "concurrent offer retries with the same key must serialize");
assert.ok(offerActionMigration.includes("v_existing.response || jsonb_build_object('replayed', true)"), "an identical offer retry must replay the original response");
assert.ok(offerActionMigration.includes("IDEMPOTENCY_KEY_REUSED"), "reusing an offer key for another offer or response must fail");
assert.ok(offerActionMigration.includes("public.sjelle_respond_driver_offer("), "the idempotent wrapper must preserve the authoritative offer acceptance function");
assert.ok(offerActionMigration.replace(/\s+/g, " ").includes("grant execute on function public.sjelle_respond_driver_offer_idempotent(uuid, uuid, text, text) to service_role"), "the offer idempotency RPC must remain service-role-only");

const offerResponseStart = '    const driverOfferResponseMatch = url.pathname.match(/^\\/api\\/v1\\/driver\\/offers\\/([0-9a-f-]{36})\\/respond$/i);';
const offerResponseEnd = '    const driverJobMatch = url.pathname.match(/^\\/api\\/v1\\/driver\\/jobs\\/(ride|delivery)\\/([0-9a-f-]{36})\\/status$/i);';
assert.equal(routeSection(api, offerResponseStart, offerResponseEnd, apiPath), routeSection(edge, offerResponseStart, offerResponseEnd, edgePath), "API and Edge Function offer-response routes must remain identical");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("rpc/sjelle_respond_driver_offer_idempotent"), file + ": driver offer responses must use the idempotent database wrapper");
  assert.ok(source.includes('request.headers.get("idempotency-key")'), file + ": driver offer responses must require the stable idempotency header");
  assert.ok(source.includes("p_idempotency_key: idempotencyKey"), file + ": the server must forward the offer idempotency key to PostgreSQL");
  assert.ok(source.includes("IDEMPOTENCY_KEY_REUSED"), file + ": mismatched offer key reuse must return a conflict");
}
assert.ok(driverJs.includes('headers:{"idempotency-key":offerActionIdempotencyKey}'), "driver offer actions must send a stable per-action idempotency key");
assert.ok(driverHtml.includes("driver-dispatch-serialization-20261129"), "driver offer idempotency changes must invalidate cached portal JavaScript");
assert.ok(driverBrowserSmoke.includes("driverOfferRequests") && driverBrowserSmoke.includes("offer retry must reuse the exact same key"), "browser smoke must prove ambiguous offer retries reuse the exact same key");
console.log("Sjelle driver offer acceptance/rejection idempotency API, Edge Function, portal and migration parity checks passed.");


const customerCancelMigration = readFileSync("supabase/migrations/20261125093219_sjelle_idempotent_customer_ride_cancellation.sql", "utf8");
assert.ok(customerCancelMigration.includes("create table if not exists public.sjelle_ride_cancellation_idempotency"), "customer cancellation idempotency must use a Sjelle-scoped receipt table");
assert.ok(customerCancelMigration.includes("unique (customer_id, idempotency_key)"), "customer cancellation keys must be unique per customer");
assert.ok(customerCancelMigration.includes("alter table public.sjelle_ride_cancellation_idempotency enable row level security"), "customer cancellation receipts must have RLS enabled");
assert.ok(customerCancelMigration.includes("pg_advisory_xact_lock("), "concurrent customer cancellation retries must serialize");
assert.ok(customerCancelMigration.includes("v_existing.response || jsonb_build_object('replayed', true)"), "matching customer cancellation retries must replay the original response");
assert.ok(customerCancelMigration.includes("IDEMPOTENCY_KEY_REUSED"), "reusing a customer cancellation key for another ride must fail");
assert.ok(customerCancelMigration.includes("public.sjelle_cancel_ride("), "the wrapper must preserve the authoritative customer-scoped cancellation RPC");
assert.ok(customerCancelMigration.replace(/\s+/g, " ").includes("grant execute on function public.sjelle_cancel_ride_idempotent(uuid, uuid, text) to service_role"), "customer cancellation RPC must remain service-role-only");

const customerCancelStart = '    const cancelRideMatch = url.pathname.match(/^\\/api\\/v1\\/rides\\/([0-9a-f-]{36})\\/cancel$/i);';
const customerCancelEnd = '    const rideDriverLocationMatch = url.pathname.match(/^\\/api\\/v1\\/rides\\/([0-9a-f-]{36})\\/driver-location$/i);';
assert.equal(routeSection(api, customerCancelStart, customerCancelEnd, apiPath), routeSection(edge, customerCancelStart, customerCancelEnd, edgePath), "API and Edge Function customer cancellation routes must remain identical");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("rpc/sjelle_cancel_ride_idempotent"), file + ": customer cancellation must use the idempotent database wrapper");
  assert.ok(source.includes('request.headers.get("idempotency-key")'), file + ": customer cancellation must require the stable idempotency header");
  assert.ok(source.includes("p_idempotency_key: idempotencyKey"), file + ": customer cancellation must forward the key to PostgreSQL");
  assert.ok(source.includes("IDEMPOTENCY_KEY_REUSED"), file + ": mismatched customer cancellation key reuse must return a conflict");
}
assert.ok(customerApp.includes("const cancellationIdempotencyKey=crypto.randomUUID()"), "customer cancellation must create one secure key per rendered action");
assert.ok(customerApp.includes('headers:{"idempotency-key":cancellationIdempotencyKey}'), "customer cancellation retries must reuse their action key");
assert.ok(customerHtml.includes("customer-cancel-idempotency-20261125"), "customer cancellation changes must invalidate cached app JavaScript");
assert.ok(driverBrowserSmoke.includes("customerCancelRequests") && driverBrowserSmoke.includes("customer cancellation retry must reuse the same key"), "browser smoke must prove ambiguous customer cancellation retries reuse the same key");
console.log("Sjelle customer ride cancellation idempotency API, Edge Function, customer app and migration parity checks passed.");


const idempotencyIndexesMigration = readFileSync("supabase/migrations/20261125093608_sjelle_idempotency_foreign_key_indexes.sql", "utf8");
assert.ok(idempotencyIndexesMigration.includes("sjelle_offer_action_idempotency_offer_id_idx"), "driver offer idempotency offer foreign key must be indexed");
assert.ok(idempotencyIndexesMigration.includes("sjelle_ride_cancellation_idempotency_ride_id_idx"), "customer ride cancellation ride foreign key must be indexed");
console.log("Sjelle idempotency foreign-key indexes are present.");


const tripStartReadinessMigration = readFileSync("supabase/migrations/20261126082402_sjelle_revalidate_driver_evidence_before_trip_start.sql", "utf8");
assert.ok(tripStartReadinessMigration.includes("create or replace function public.sjelle_assert_driver_job_readiness"), "trip start must use a database-owned driver evidence guard");
assert.ok(tripStartReadinessMigration.includes("from public.sjelle_driver_profiles") && tripStartReadinessMigration.includes("for update"), "trip start evidence checks must serialize with profile and evidence review changes");
assert.ok(tripStartReadinessMigration.includes("order by document_type, created_at desc, id desc"), "trip start must inspect the deterministic latest document for each required category");
assert.ok(tripStartReadinessMigration.includes("v_valid_document_count <> 4"), "trip start must require all four latest mandatory documents to be approved and unexpired");
assert.ok(tripStartReadinessMigration.includes("v.review_status = 'approved'") && tripStartReadinessMigration.includes("v.document_expires_at >= current_date"), "trip start must require a currently approved, non-expired vehicle");
assert.ok(tripStartReadinessMigration.includes("v.vehicle_type = p_vehicle_type"), "ride commencement must require the verified vehicle type quoted for the ride");
assert.ok(tripStartReadinessMigration.includes("sjelle_guard_verified_driver_before_ride_start") && tripStartReadinessMigration.includes("sjelle_guard_verified_driver_before_delivery_pickup"), "both ride start and delivery pickup must be guarded at the database boundary");
assert.ok(tripStartReadinessMigration.includes("new.status::text is distinct from 'in_progress'"), "verification must only gate commencement, not interrupt an already-started trip");
for (const [file, source] of [[apiPath, api], [edgePath, edge]]) {
  assert.ok(source.includes("DRIVER_VERIFICATION_REQUIRED"), file + ": trip-start verification failures must map to a client conflict");
}
assert.ok(driverJs.includes("Dokumentet ose automjeti nuk janë më të verifikuara"), "driver portal must explain why trip commencement was blocked");
assert.ok(driverHtml.includes("driver-dispatch-serialization-20261129"), "driver portal must invalidate cached JavaScript for the verification guard");
assert.ok(driverBrowserSmoke.includes("DRIVER_VERIFICATION_REQUIRED") && driverBrowserSmoke.includes("Dokumentet ose automjeti nuk janë më të verifikuara"), "browser smoke must exercise the driver trip-start verification rejection");
console.log("Sjelle ride and delivery commencement evidence guards are covered by API, portal and migration parity checks.");


const readinessDispatchReconciliation = readFileSync("supabase/migrations/20261128085307_sjelle_reconcile_dispatch_after_evidence_change.sql", "utf8");
assert.ok(readinessDispatchReconciliation.includes("create or replace function public.sjelle_reconcile_driver_dispatch_after_readiness_change"), "driver evidence changes must reconcile dispatch eligibility in the database");
assert.ok(readinessDispatchReconciliation.includes("for update"), "dispatch readiness reconciliation must serialize against profile and evidence changes");
assert.ok(readinessDispatchReconciliation.includes("order by document_type, created_at desc, id desc"), "dispatch reconciliation must evaluate the deterministic latest mandatory documents");
assert.ok(readinessDispatchReconciliation.includes("v_valid_document_count = 4") && readinessDispatchReconciliation.includes("v_has_approved_vehicle"), "dispatch reconciliation must require all four current documents and an approved non-expired vehicle");
assert.ok(readinessDispatchReconciliation.includes("set status = 'withdrawn'") && readinessDispatchReconciliation.includes("status = 'offered'"), "readiness loss must withdraw outstanding driver offers");
assert.ok(readinessDispatchReconciliation.includes("if not v_ready and not v_has_active_job then"), "a driver must only be forced offline after readiness loss when no active ride or delivery needs tracking");
assert.ok(readinessDispatchReconciliation.includes("status::text in ('driver_assigned', 'driver_arriving', 'driver_arrived', 'in_progress')") && readinessDispatchReconciliation.includes("status::text in ('assigned', 'arriving', 'arrived', 'in_progress')"), "active rides and deliveries must preserve driver location until their terminal transition");
assert.ok(readinessDispatchReconciliation.includes("after insert or update or delete on public.sjelle_driver_documents") && readinessDispatchReconciliation.includes("after insert or update or delete on public.sjelle_vehicles"), "new, changed or deleted evidence must immediately reconcile driver dispatch");
assert.ok(readinessDispatchReconciliation.includes("after update of review_status on public.sjelle_driver_profiles"), "driver approval, rejection and suspension must withdraw outstanding offers");
assert.ok(readinessDispatchReconciliation.includes("after update of status, driver_id on public.sjelle_rides") && readinessDispatchReconciliation.includes("after update of status, driver_id on public.sjelle_delivery_jobs"), "completion, cancellation and reassignment must re-evaluate a driver's readiness");
assert.ok(readinessDispatchReconciliation.includes("revoke all on function public.sjelle_reconcile_driver_dispatch_after_readiness_change(uuid, boolean) from public, anon, authenticated, service_role"), "readiness reconciliation must not be exposed as a callable RPC");
assert.ok(!readinessDispatchReconciliation.includes("update public.sjelle_rides") && !readinessDispatchReconciliation.includes("update public.sjelle_delivery_jobs"), "readiness reconciliation must not rewrite or interrupt active jobs");
console.log("Sjelle driver evidence changes withdraw stale offers and safely reconcile online state after active jobs.");

const dispatchConcurrencyTest = readFileSync("scripts/test-sjelle-dispatch-concurrency.sh", "utf8");
assert.ok(dispatchConcurrencyTest.includes('ASSIGNMENT_GUARD_MIGRATION="$ROOT/supabase/migrations/20261120091145_sjelle_assignment_gps_readiness_consistency.sql"'), "dispatch integration must load the exact production final-assignment guard migration");
assert.ok(dispatchConcurrencyTest.includes("CREATE TRIGGER sjelle_guard_ride_driver_assignment") && dispatchConcurrencyTest.includes("CREATE TRIGGER sjelle_guard_delivery_driver_assignment"), "dispatch integration must attach the production assignment guard to both job tables");
assert.ok(dispatchConcurrencyTest.includes("concurrent ride assignment") && dispatchConcurrencyTest.includes("concurrent delivery assignment"), "dispatch integration must race distinct jobs against the same driver in both services");
assert.ok(dispatchConcurrencyTest.includes("DRIVER_HAS_ACTIVE_JOB"), "a losing final assignment must be rejected by the production active-job guard, not by a test-only constraint");
assert.ok(dispatchConcurrencyTest.includes("one active ride per driver after assignment race") && dispatchConcurrencyTest.includes("one active delivery per driver after assignment race"), "dispatch integration must assert the persisted single-active-job invariant for rides and deliveries");
assert.ok(dispatchConcurrencyTest.includes("now() - interval '10 minutes'") && dispatchConcurrencyTest.includes("set recorded_at = now() where driver_id in"), "assignment-only drivers must be excluded from earlier dispatch fixtures, then refreshed for final-assignment testing");
console.log("Sjelle concurrent final ride and delivery assignment guards are exercised against the production database function.");



const driverAvailabilityMigration = readFileSync("supabase/migrations/20261120091134_sjelle_driver_availability_readiness_consistency.sql", "utf8");
assert.ok(driverAvailabilityMigration.includes("create or replace function public.sjelle_set_driver_availability") && driverAvailabilityMigration.includes("for update"), "driver availability must serialize through the profile row lock");
assert.ok(driverAvailabilityMigration.includes("DRIVER_HAS_ACTIVE_JOB") && driverAvailabilityMigration.includes("delete from public.sjelle_driver_locations"), "offline and mode changes must protect active jobs and purge precise GPS atomically");
const assignmentGuardMigration = readFileSync("supabase/migrations/20261120091145_sjelle_assignment_gps_readiness_consistency.sql", "utf8");
assert.ok(assignmentGuardMigration.includes("from public.sjelle_driver_profiles") && assignmentGuardMigration.includes("for update"), "final assignment must acquire the same driver-profile row lock as availability changes");
assert.ok(assignmentGuardMigration.includes("DRIVER_NOT_AVAILABLE") && assignmentGuardMigration.includes("DRIVER_HAS_ACTIVE_JOB"), "final assignment must reject stale availability and active-job conflicts");
assert.ok(dispatchConcurrencyTest.includes('AVAILABILITY_MIGRATION="$ROOT/supabase/migrations/20261120091134_sjelle_driver_availability_readiness_consistency.sql"'), "dispatch concurrency harness must apply the production availability migration");
assert.ok(dispatchConcurrencyTest.includes('READINESS_RECONCILIATION_MIGRATION="$ROOT/supabase/migrations/20261128085307_sjelle_reconcile_dispatch_after_evidence_change.sql"'), "dispatch concurrency harness must apply production readiness reconciliation before dispatch triggers");
assert.ok(dispatchConcurrencyTest.includes("driver offline transition wins before ride assignment") && dispatchConcurrencyTest.includes("ride assignment wins before driver offline transition"), "concurrency integration must exercise both lock orderings for ride/offline races");
assert.ok(dispatchConcurrencyTest.includes("driver mode switch wins before delivery assignment") && dispatchConcurrencyTest.includes("delivery assignment wins before driver mode switch"), "concurrency integration must exercise both lock orderings for delivery/mode races");
assert.ok(dispatchConcurrencyTest.includes("offline-first precise location purge") && dispatchConcurrencyTest.includes("active ride retains driver location"), "concurrency integration must verify location privacy and active-trip tracking retention");
console.log("Sjelle availability/offline/mode transitions serialize with final ride and delivery assignment in both lock orderings.");

const gpsAvailabilityMigration = readFileSync("supabase/migrations/20261114091207_sjelle_atomic_driver_location_availability.sql", "utf8");
assert.ok(gpsAvailabilityMigration.includes("sjelle_update_driver_location_if_online") && gpsAvailabilityMigration.includes("for update"), "live GPS refresh must lock and recheck the driver profile");
assert.ok(gpsAvailabilityMigration.includes("if not v_profile.online") && gpsAvailabilityMigration.includes("DRIVER_OFFLINE"), "live GPS refresh must fail after offline commits");
const gpsTransitionsMigration = readFileSync("supabase/migrations/20261114093553_sjelle_serialize_driver_gps_transitions.sql", "utf8");
assert.ok(gpsTransitionsMigration.includes("sjelle_set_driver_availability_with_location") && gpsTransitionsMigration.includes("for update") && gpsTransitionsMigration.includes("return public.sjelle_set_driver_availability"), "the first GPS fix and online transition must share the driver-profile lock and one transaction");
assert.ok(dispatchConcurrencyTest.includes('GPS_AVAILABILITY_MIGRATION="$ROOT/supabase/migrations/20261114091207_sjelle_atomic_driver_location_availability.sql"') && dispatchConcurrencyTest.includes('GPS_TRANSITIONS_MIGRATION="$ROOT/supabase/migrations/20261114093553_sjelle_serialize_driver_gps_transitions.sql"'), "dispatch integration must apply both production GPS migrations");
assert.ok(dispatchConcurrencyTest.includes("GPS refresh wins before offline") && dispatchConcurrencyTest.includes("offline transition wins before GPS refresh"), "GPS integration must test both profile-lock orderings");
assert.ok(dispatchConcurrencyTest.includes("DRIVER_LOCATION_REQUIRED") && dispatchConcurrencyTest.includes("GPS_ACCURACY_TOO_LOW") && dispatchConcurrencyTest.includes("INVALID_LOCATION"), "GPS recovery must reject missing, inaccurate and out-of-area fixes");
assert.ok(dispatchConcurrencyTest.includes("sjelle_set_driver_availability_with_location") && dispatchConcurrencyTest.includes("valid first GPS fix must be fresh and persisted"), "GPS recovery must prove an atomic fresh first fix restores online availability");
console.log("Sjelle GPS refresh/offline races and atomic first-fix recovery are covered by production SQL integration.");

const jobTransitionIdempotency = readFileSync("supabase/migrations/20261125090159_sjelle_idempotent_driver_job_transitions.sql", "utf8");
assert.ok(jobTransitionIdempotency.includes("pg_advisory_xact_lock") && jobTransitionIdempotency.includes("IDEMPOTENCY_KEY_REUSED"), "driver job transitions must serialize idempotency keys and reject mismatched reuse");
assert.ok(jobTransitionIdempotency.includes("return v_existing.response || jsonb_build_object('replayed', true)"), "driver job retries must replay the original persisted response");
const cashCollectionLedger = readFileSync("supabase/migrations/20261108082416_sjelle_cash_collection_ledger.sql", "utf8");
assert.ok(cashCollectionLedger.includes("cash_collection_customer_due_cleared") && cashCollectionLedger.includes("cash_collection_driver_received"), "cash collection must post both customer due and driver cash accounts");
assert.ok(cashCollectionLedger.includes("on conflict (idempotency_key) do nothing"), "cash collection ledger writes must be idempotent");
console.log("Sjelle trip-transition idempotency and balanced cash-ledger invariants remain guarded.");
