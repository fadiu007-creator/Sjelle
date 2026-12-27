#!/usr/bin/env bash
set -Eeuo pipefail

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

# This harness must only run against its disposable local PostgreSQL service.
if [[ "${PGHOST:-}" != "127.0.0.1" || "${PGDATABASE:-}" != "sjelle_ci" ]]; then
  fail "refusing to run outside PGHOST=127.0.0.1 / PGDATABASE=sjelle_ci"
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATION="$ROOT/supabase/migrations/20261129093707_sjelle_single_flight_driver_offers.sql"
AVAILABILITY_MIGRATION="$ROOT/supabase/migrations/20261120091134_sjelle_driver_availability_readiness_consistency.sql"
GPS_AVAILABILITY_MIGRATION="$ROOT/supabase/migrations/20261114091207_sjelle_atomic_driver_location_availability.sql"
GPS_TRANSITIONS_MIGRATION="$ROOT/supabase/migrations/20261114093553_sjelle_serialize_driver_gps_transitions.sql"
ASSIGNMENT_GUARD_MIGRATION="$ROOT/supabase/migrations/20261120091145_sjelle_assignment_gps_readiness_consistency.sql"
READINESS_RECONCILIATION_MIGRATION="$ROOT/supabase/migrations/20261128085307_sjelle_reconcile_dispatch_after_evidence_change.sql"
CANCELLATION_MIGRATION="$ROOT/supabase/migrations/20261224092000_sjelle_serialize_customer_cancellation.sql"
[[ -f "$MIGRATION" ]] || fail "missing production dispatch migration: $MIGRATION"
[[ -f "$AVAILABILITY_MIGRATION" ]] || fail "missing production availability migration: $AVAILABILITY_MIGRATION"
[[ -f "$GPS_AVAILABILITY_MIGRATION" ]] || fail "missing production atomic GPS availability migration: $GPS_AVAILABILITY_MIGRATION"
[[ -f "$GPS_TRANSITIONS_MIGRATION" ]] || fail "missing production GPS transition migration: $GPS_TRANSITIONS_MIGRATION"
[[ -f "$ASSIGNMENT_GUARD_MIGRATION" ]] || fail "missing production assignment guard migration: $ASSIGNMENT_GUARD_MIGRATION"
[[ -f "$READINESS_RECONCILIATION_MIGRATION" ]] || fail "missing production readiness reconciliation migration: $READINESS_RECONCILIATION_MIGRATION"
[[ -f "$CANCELLATION_MIGRATION" ]] || fail "missing production cancellation migration: $CANCELLATION_MIGRATION"
command -v psql >/dev/null 2>&1 || fail "psql is required"

PSQL=(psql -X -v ON_ERROR_STOP=1)
SERVER_MAJOR="$("${PSQL[@]}" -Atq -c "select current_setting('server_version_num')::integer / 10000")"
[[ "$SERVER_MAJOR" == "17" ]] || fail "expected PostgreSQL 17, found major version $SERVER_MAJOR"

# Minimal isolated schema required to execute the actual production dispatch
# and offer-response functions. All fixtures exist only in the CI service DB.
"${PSQL[@]}" <<'SQL'
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'CREATE ROLE anon NOLOGIN';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'CREATE ROLE authenticated NOLOGIN';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'CREATE ROLE service_role NOLOGIN';
  END IF;
END
$roles$;

CREATE TYPE public.sjelle_driver_mode AS ENUM ('ride', 'delivery');
CREATE TYPE public.sjelle_food_order_status AS ENUM (
  'submitted', 'rejected', 'cancelled', 'delivered', 'delivery_failed',
  'accepted', 'preparing', 'ready_for_pickup', 'courier_assigned'
);

CREATE TABLE public.sjelle_cities (
  id uuid PRIMARY KEY,
  active boolean NOT NULL,
  rides_enabled boolean NOT NULL,
  food_enabled boolean NOT NULL
);

CREATE TABLE public.sjelle_driver_profiles (
  user_id uuid PRIMARY KEY,
  review_status text NOT NULL,
  online boolean NOT NULL,
  city_id uuid NOT NULL,
  selected_mode public.sjelle_driver_mode NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sjelle_driver_locations (
  driver_id uuid PRIMARY KEY,
  recorded_at timestamptz NOT NULL,
  latitude double precision NOT NULL,
  longitude double precision NOT NULL,
  accuracy_m double precision NOT NULL,
  heading_degrees double precision,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sjelle_vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL,
  review_status text NOT NULL,
  document_expires_at date,
  vehicle_type text NOT NULL
);

CREATE TABLE public.sjelle_driver_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL,
  document_type text NOT NULL,
  review_status text NOT NULL,
  expires_at date,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sjelle_rides (
  id uuid PRIMARY KEY,
  city_id uuid NOT NULL,
  pickup_lat double precision NOT NULL,
  pickup_lon double precision NOT NULL,
  vehicle_type text NOT NULL,
  status text NOT NULL,
  driver_id uuid,
  accepted_at timestamptz,
  customer_id uuid,
  cancelled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sjelle_food_orders (
  id uuid PRIMARY KEY,
  city_id uuid NOT NULL,
  status public.sjelle_food_order_status NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sjelle_delivery_jobs (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL,
  pickup_lat double precision NOT NULL,
  pickup_lon double precision NOT NULL,
  status text NOT NULL,
  driver_id uuid,
  assigned_at timestamptz
);

CREATE TABLE public.sjelle_driver_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL,
  job_kind text NOT NULL,
  ride_id uuid,
  delivery_job_id uuid,
  status text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sjelle_ride_events (
  ride_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event_type text NOT NULL,
  event_data jsonb NOT NULL
);

CREATE TABLE public.sjelle_audit_logs (
  actor_id uuid NOT NULL,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  metadata jsonb NOT NULL
);
SQL

# Install the production customer cancellation RPC in the disposable schema.
"${PSQL[@]}" -f "$CANCELLATION_MIGRATION"

# Install the production availability RPC and final-assignment guard function.
# Readiness reconciliation and dispatch are installed after fixture construction.
"${PSQL[@]}" -f "$GPS_AVAILABILITY_MIGRATION"
"${PSQL[@]}" -f "$GPS_TRANSITIONS_MIGRATION"
"${PSQL[@]}" -f "$AVAILABILITY_MIGRATION"
"${PSQL[@]}" -f "$ASSIGNMENT_GUARD_MIGRATION"

# Widen the race window without modifying production code. The row locks and
# unique indexes under test are the ones created by the production migration.
"${PSQL[@]}" <<'SQL'
CREATE FUNCTION public.sjelle_test_pause_offer_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM pg_sleep(1);
  RETURN NEW;
END;
$function$;

CREATE TRIGGER sjelle_test_pause_offer_insert
BEFORE INSERT ON public.sjelle_driver_offers
FOR EACH ROW EXECUTE FUNCTION public.sjelle_test_pause_offer_insert();

CREATE FUNCTION public.sjelle_test_pause_ride_assignment()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.status = 'searching' AND NEW.status = 'driver_assigned' THEN
    PERFORM pg_sleep(1);
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER sjelle_test_pause_ride_assignment
BEFORE UPDATE ON public.sjelle_rides
FOR EACH ROW EXECUTE FUNCTION public.sjelle_test_pause_ride_assignment();
SQL

CITY="10000000-0000-4000-8000-000000000001"
DRIVER="20000000-0000-4000-8000-000000000001"
DRIVER_2="20000000-0000-4000-8000-000000000002"
DRIVER_3="20000000-0000-4000-8000-000000000003"
DRIVER_4="20000000-0000-4000-8000-000000000004"
DRIVER_5="20000000-0000-4000-8000-000000000005"
DRIVER_6="20000000-0000-4000-8000-000000000006"
DRIVER_7="20000000-0000-4000-8000-000000000007"
DRIVER_8="20000000-0000-4000-8000-000000000008"
DRIVER_9="20000000-0000-4000-8000-000000000009"
DRIVER_10="20000000-0000-4000-8000-000000000010"
DRIVER_11="20000000-0000-4000-8000-000000000011"
RIDE_1="30000000-0000-4000-8000-000000000001"
RIDE_2="30000000-0000-4000-8000-000000000002"
RIDE_3="30000000-0000-4000-8000-000000000003"
RIDE_4="30000000-0000-4000-8000-000000000004"
RIDE_5="30000000-0000-4000-8000-000000000005"
RIDE_6="30000000-0000-4000-8000-000000000006"
RIDE_7="30000000-0000-4000-8000-000000000007"
RIDE_8="30000000-0000-4000-8000-000000000008"
RIDE_9="30000000-0000-4000-8000-000000000009"
RIDE_OLD="30000000-0000-4000-8000-000000000099"
ORDER_1="40000000-0000-4000-8000-000000000001"
ORDER_2="40000000-0000-4000-8000-000000000002"
ORDER_3="40000000-0000-4000-8000-000000000003"
ORDER_4="40000000-0000-4000-8000-000000000004"
ORDER_5="40000000-0000-4000-8000-000000000005"
ORDER_6="40000000-0000-4000-8000-000000000006"
DELIVERY_1="50000000-0000-4000-8000-000000000001"
DELIVERY_2="50000000-0000-4000-8000-000000000002"
DELIVERY_3="50000000-0000-4000-8000-000000000003"
DELIVERY_4="50000000-0000-4000-8000-000000000004"
DELIVERY_5="50000000-0000-4000-8000-000000000005"
DELIVERY_6="50000000-0000-4000-8000-000000000006"

"${PSQL[@]}" <<SQL
INSERT INTO public.sjelle_cities (id, active, rides_enabled, food_enabled)
VALUES ('$CITY', true, true, true);

INSERT INTO public.sjelle_driver_profiles
  (user_id, review_status, online, city_id, selected_mode)
VALUES
  ('$DRIVER', 'approved', true, '$CITY', 'ride'),
  ('$DRIVER_2', 'approved', true, '$CITY', 'delivery'),
  ('$DRIVER_3', 'approved', true, '$CITY', 'ride'),
  ('$DRIVER_4', 'approved', true, '$CITY', 'ride'),
  ('$DRIVER_5', 'approved', true, '$CITY', 'delivery'),
  ('$DRIVER_6', 'approved', false, '$CITY', 'ride'),
  ('$DRIVER_7', 'approved', false, '$CITY', 'ride'),
  ('$DRIVER_8', 'approved', false, '$CITY', 'delivery'),
  ('$DRIVER_9', 'approved', false, '$CITY', 'delivery'),
  ('$DRIVER_10', 'approved', false, '$CITY', 'ride'),
  ('$DRIVER_11', 'approved', false, '$CITY', 'ride');

INSERT INTO public.sjelle_driver_locations
  (driver_id, recorded_at, latitude, longitude, accuracy_m)
VALUES
  ('$DRIVER', now(), 42.37, 21.15, 10),
  ('$DRIVER_2', now(), 42.371, 21.151, 12),
  ('$DRIVER_3', now(), 42.372, 21.152, 14),
  ('$DRIVER_4', now() - interval '10 minutes', 42.373, 21.153, 16),
  ('$DRIVER_5', now() - interval '10 minutes', 42.374, 21.154, 18),
  ('$DRIVER_6', now() - interval '10 minutes', 42.375, 21.155, 20),
  ('$DRIVER_7', now() - interval '10 minutes', 42.376, 21.156, 22),
  ('$DRIVER_8', now() - interval '10 minutes', 42.377, 21.157, 24),
  ('$DRIVER_9', now() - interval '10 minutes', 42.378, 21.158, 26),
  ('$DRIVER_10', now(), 42.379, 21.159, 28),
  ('$DRIVER_11', now(), 42.380, 21.160, 30);

INSERT INTO public.sjelle_vehicles
  (driver_id, review_status, document_expires_at, vehicle_type)
VALUES
  ('$DRIVER', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_2', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_3', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_4', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_5', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_6', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_7', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_8', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_9', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_10', 'approved', current_date + 30, 'sedan'),
  ('$DRIVER_11', 'approved', current_date + 30, 'sedan');

INSERT INTO public.sjelle_driver_documents
  (driver_id, document_type, review_status, expires_at)
SELECT drivers.driver_id, docs.document_type, 'approved', current_date + 30
FROM unnest(ARRAY['$DRIVER', '$DRIVER_2', '$DRIVER_3', '$DRIVER_4', '$DRIVER_5', '$DRIVER_6', '$DRIVER_7', '$DRIVER_8', '$DRIVER_9', '$DRIVER_10', '$DRIVER_11']::uuid[]) AS drivers(driver_id)
CROSS JOIN unnest(ARRAY[
  'identity', 'driving_licence', 'vehicle_registration', 'insurance'
]::text[]) AS docs(document_type);

INSERT INTO public.sjelle_rides
  (id, city_id, pickup_lat, pickup_lon, vehicle_type, status)
VALUES
  ('$RIDE_1', '$CITY', 42.375, 21.155, 'sedan', 'searching'),
  ('$RIDE_2', '$CITY', 42.376, 21.156, 'sedan', 'searching'),
  ('$RIDE_3', '$CITY', 42.377, 21.157, 'sedan', 'searching'),
  ('$RIDE_4', '$CITY', 42.378, 21.158, 'sedan', 'searching'),
  ('$RIDE_5', '$CITY', 42.379, 21.159, 'sedan', 'driver_assigned'),
  ('$RIDE_6', '$CITY', 42.380, 21.160, 'sedan', 'searching'),
  ('$RIDE_7', '$CITY', 42.381, 21.161, 'sedan', 'searching'),
  ('$RIDE_8', '$CITY', 42.382, 21.162, 'sedan', 'searching'),
  ('$RIDE_9', '$CITY', 42.383, 21.163, 'sedan', 'searching');

INSERT INTO public.sjelle_food_orders (id, city_id, status)
VALUES
  ('$ORDER_1', '$CITY', 'accepted'),
  ('$ORDER_2', '$CITY', 'accepted'),
  ('$ORDER_3', '$CITY', 'accepted'),
  ('$ORDER_4', '$CITY', 'accepted'),
  ('$ORDER_5', '$CITY', 'accepted'),
  ('$ORDER_6', '$CITY', 'accepted');

INSERT INTO public.sjelle_delivery_jobs
  (id, order_id, pickup_lat, pickup_lon, status, driver_id)
VALUES
  ('$DELIVERY_1', '$ORDER_1', 42.375, 21.155, 'searching', NULL),
  ('$DELIVERY_2', '$ORDER_2', 42.376, 21.156, 'assigned', '$DRIVER_3'),
  ('$DELIVERY_3', '$ORDER_3', 42.377, 21.157, 'searching', NULL),
  ('$DELIVERY_4', '$ORDER_4', 42.378, 21.158, 'searching', NULL),
  ('$DELIVERY_5', '$ORDER_5', 42.379, 21.159, 'searching', NULL),
  ('$DELIVERY_6', '$ORDER_6', 42.380, 21.160, 'searching', NULL);

UPDATE public.sjelle_rides
   SET driver_id = '$DRIVER_2'
 WHERE id = '$RIDE_5';
SQL

# Install production readiness reconciliation after fixtures are complete so
# evidence-change triggers participate in the races without disrupting setup.
"${PSQL[@]}" -f "$READINESS_RECONCILIATION_MIGRATION"
"${PSQL[@]}" -f "$MIGRATION"

# Install the production assignment guard after deliberately cross-mode
# historical fixtures are created. The guard itself comes from the migration.
"${PSQL[@]}" <<'SQL'
CREATE TRIGGER sjelle_guard_ride_driver_assignment
BEFORE INSERT OR UPDATE OF driver_id ON public.sjelle_rides
FOR EACH ROW EXECUTE FUNCTION public.sjelle_guard_driver_assignment();

CREATE TRIGGER sjelle_guard_delivery_driver_assignment
BEFORE INSERT OR UPDATE OF driver_id ON public.sjelle_delivery_jobs
FOR EACH ROW EXECUTE FUNCTION public.sjelle_guard_driver_assignment();

CREATE FUNCTION public.sjelle_test_pause_delivery_assignment()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.status = 'searching' AND NEW.status = 'assigned' THEN
    PERFORM pg_sleep(1);
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER sjelle_test_pause_delivery_assignment
BEFORE UPDATE ON public.sjelle_delivery_jobs
FOR EACH ROW EXECUTE FUNCTION public.sjelle_test_pause_delivery_assignment();
SQL

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

scalar() {
  "${PSQL[@]}" -Atq -c "$1" | tr -d '[:space:]'
}

assert_eq() {
  local actual="$1"
  local expected="$2"
  local label="$3"
  [[ "$actual" == "$expected" ]] || fail "$label: expected $expected, got $actual"
}

count_matches() {
  local pattern="$1"
  shift
  local matches
  matches="$(grep -h -o -- "$pattern" "$@" 2>/dev/null || true)"
  if [[ -z "$matches" ]]; then
    printf '0\n'
  else
    printf '%s\n' "$matches" | wc -l | tr -d '[:space:]'
  fi
}

run_pair() {
  local command_1="$1"
  local command_2="$2"
  local output_1="$3"
  local output_2="$4"
  local pid_1 pid_2 rc_1=0 rc_2=0

  "${PSQL[@]}" -Atq -c "$command_1" >"$output_1" 2>&1 &
  pid_1=$!
  sleep 0.05
  "${PSQL[@]}" -Atq -c "$command_2" >"$output_2" 2>&1 &
  pid_2=$!

  set +e
  wait "$pid_1"; rc_1=$?
  wait "$pid_2"; rc_2=$?
  set -e

  printf '%s %s\n' "$rc_1" "$rc_2"
}

assert_both_succeeded() {
  local rc_1="$1" rc_2="$2" output_1="$3" output_2="$4" label="$5"
  if [[ "$rc_1" != "0" || "$rc_2" != "0" ]]; then
    cat "$output_1" "$output_2" >&2
    fail "$label: expected both SQL calls to complete, got exit codes $rc_1/$rc_2"
  fi
}

assert_one_unique_conflict() {
  local rc_1="$1" rc_2="$2" output_1="$3" output_2="$4" index_name="$5"
  local failed_output
  if [[ "$rc_1" == "0" && "$rc_2" != "0" ]]; then
    failed_output="$output_2"
  elif [[ "$rc_1" != "0" && "$rc_2" == "0" ]]; then
    failed_output="$output_1"
  else
    cat "$output_1" "$output_2" >&2
    fail "expected exactly one unique-index conflict for $index_name; exit codes were $rc_1/$rc_2"
  fi

  if ! grep -q "$index_name" "$failed_output"; then
    cat "$failed_output" >&2
    fail "concurrent insert failed for a reason other than $index_name"
  fi
}

assert_one_driver_assignment_conflict() {
  local rc_1="$1" rc_2="$2" output_1="$3" output_2="$4" label="$5"
  local failed_output
  if [[ "$rc_1" == "0" && "$rc_2" != "0" ]]; then
    failed_output="$output_2"
  elif [[ "$rc_1" != "0" && "$rc_2" == "0" ]]; then
    failed_output="$output_1"
  else
    cat "$output_1" "$output_2" >&2
    fail "$label: expected exactly one successful assignment and one rejected assignment; exit codes were $rc_1/$rc_2"
  fi

  if ! grep -q "DRIVER_HAS_ACTIVE_JOB" "$failed_output"; then
    cat "$failed_output" >&2
    fail "$label: losing assignment failed for a reason other than DRIVER_HAS_ACTIVE_JOB"
  fi
}

assert_one_expected_conflict() {
  local rc_1="$1" rc_2="$2" output_1="$3" output_2="$4" expected_error="$5" label="$6"
  local failed_output
  if [[ "$rc_1" == "0" && "$rc_2" != "0" ]]; then
    failed_output="$output_2"
  elif [[ "$rc_1" != "0" && "$rc_2" == "0" ]]; then
    failed_output="$output_1"
  else
    cat "$output_1" "$output_2" >&2
    fail "$label: expected one committed operation and one rejected operation; exit codes were $rc_1/$rc_2"
  fi

  if ! grep -q "$expected_error" "$failed_output"; then
    cat "$failed_output" >&2
    fail "$label: expected rejection $expected_error"
  fi
}

# 1. Two simultaneous dispatches for one ride must serialize on the job lock.
read -r rc_1 rc_2 <<<"$(run_pair \
  "select public.sjelle_offer_next_driver('ride', '$RIDE_1'::uuid);" \
  "select public.sjelle_offer_next_driver('ride', '$RIDE_1'::uuid);" \
  "$TMP_DIR/same-job-1.out" "$TMP_DIR/same-job-2.out")"
assert_both_succeeded "$rc_1" "$rc_2" "$TMP_DIR/same-job-1.out" "$TMP_DIR/same-job-2.out" "same-job dispatch"
assert_eq "$(count_matches '"offered": true' "$TMP_DIR/same-job-1.out" "$TMP_DIR/same-job-2.out")" "1" "same-job dispatch must create exactly one offer"
assert_eq "$(count_matches '"reason": "OFFER_ALREADY_PENDING"' "$TMP_DIR/same-job-1.out" "$TMP_DIR/same-job-2.out")" "1" "same-job retry must observe the existing offer"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_offers where ride_id = '$RIDE_1' and status = 'offered'")" "1" "same ride pending-offer count"

# 2. Two different rides competing for one eligible driver must not both
#    acquire the driver row. SKIP LOCKED lets one win without a stale snapshot
#    causing a unique-index exception in the other transaction.
"${PSQL[@]}" -c "update public.sjelle_driver_offers set status = 'withdrawn' where status = 'offered'"
read -r rc_1 rc_2 <<<"$(run_pair \
  "select public.sjelle_offer_next_driver('ride', '$RIDE_1'::uuid);" \
  "select public.sjelle_offer_next_driver('ride', '$RIDE_2'::uuid);" \
  "$TMP_DIR/competing-jobs-1.out" "$TMP_DIR/competing-jobs-2.out")"
assert_both_succeeded "$rc_1" "$rc_2" "$TMP_DIR/competing-jobs-1.out" "$TMP_DIR/competing-jobs-2.out" "competing-job dispatch"
assert_eq "$(count_matches '"offered": true' "$TMP_DIR/competing-jobs-1.out" "$TMP_DIR/competing-jobs-2.out")" "1" "one driver must receive at most one offer"
assert_eq "$(count_matches '"reason": "NO_ELIGIBLE_DRIVER"' "$TMP_DIR/competing-jobs-1.out" "$TMP_DIR/competing-jobs-2.out")" "1" "losing dispatch must safely report no eligible driver"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_offers where driver_id = '$DRIVER' and status = 'offered'")" "1" "driver pending-offer count"

# 3. An expired row still participates in the partial index until its status is
#    transitioned. Dispatch must expire that driver's stale row before insert.
"${PSQL[@]}" -c "update public.sjelle_driver_offers set status = 'withdrawn' where status = 'offered'"
"${PSQL[@]}" <<SQL
INSERT INTO public.sjelle_driver_offers
  (driver_id, job_kind, ride_id, status, expires_at)
VALUES ('$DRIVER', 'ride', '$RIDE_OLD', 'offered', now() - interval '1 minute');
SQL
"${PSQL[@]}" -Atq -c "select public.sjelle_offer_next_driver('ride', '$RIDE_3'::uuid);" >"$TMP_DIR/stale-cleanup.out"
assert_eq "$(scalar "select status from public.sjelle_driver_offers where ride_id = '$RIDE_OLD'")" "expired" "stale offer must be transitioned before reassignment"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_offers where ride_id = '$RIDE_3' and status = 'offered'")" "1" "new offer after stale cleanup"

# 4. Two simultaneous accepts of the same offer must produce one assignment,
#    one accepted response, and one audit/event pair.
OFFER_ID="$(scalar "select id from public.sjelle_driver_offers where ride_id = '$RIDE_3' and status = 'offered'")"
[[ -n "$OFFER_ID" ]] || fail "expected the stale-cleanup dispatch to create an offer"
read -r rc_1 rc_2 <<<"$(run_pair \
  "select public.sjelle_respond_driver_offer('$DRIVER'::uuid, '$OFFER_ID'::uuid, 'accept');" \
  "select public.sjelle_respond_driver_offer('$DRIVER'::uuid, '$OFFER_ID'::uuid, 'accept');" \
  "$TMP_DIR/accept-1.out" "$TMP_DIR/accept-2.out")"
assert_both_succeeded "$rc_1" "$rc_2" "$TMP_DIR/accept-1.out" "$TMP_DIR/accept-2.out" "concurrent offer acceptance"
assert_eq "$(count_matches '"status": "accepted"' "$TMP_DIR/accept-1.out" "$TMP_DIR/accept-2.out")" "1" "exactly one acceptance response"
assert_eq "$(count_matches '"status": "job_not_available"' "$TMP_DIR/accept-1.out" "$TMP_DIR/accept-2.out")" "1" "losing acceptance must see the assigned job"
assert_eq "$(scalar "select status from public.sjelle_rides where id = '$RIDE_3'")" "driver_assigned" "persisted ride assignment state"
assert_eq "$(scalar "select status from public.sjelle_driver_offers where id = '$OFFER_ID'")" "accepted" "persisted offer state"
assert_eq "$(scalar "select count(*) from public.sjelle_ride_events where ride_id = '$RIDE_3' and event_type = 'driver.assigned'")" "1" "assignment event count"
assert_eq "$(scalar "select count(*) from public.sjelle_audit_logs where target_id = '$RIDE_3' and action = 'ride.offer.accepted'")" "1" "assignment audit count"

# 5. Candidate selection must exclude drivers who already have active jobs in
#    the other service mode. Separate immutable fixtures avoid invoking the
#    production availability-change trigger during this dispatch-only test.
"${PSQL[@]}" -Atq -c "select public.sjelle_offer_next_driver('delivery', '$DELIVERY_1'::uuid);" >"$TMP_DIR/active-ride-blocks-delivery.out"
assert_eq "$(count_matches '"reason": "NO_ELIGIBLE_DRIVER"' "$TMP_DIR/active-ride-blocks-delivery.out")" "1" "active ride must block delivery dispatch"

"${PSQL[@]}" -Atq -c "select public.sjelle_offer_next_driver('ride', '$RIDE_4'::uuid);" >"$TMP_DIR/active-delivery-blocks-ride.out"
assert_eq "$(count_matches '"reason": "NO_ELIGIBLE_DRIVER"' "$TMP_DIR/active-delivery-blocks-ride.out")" "1" "active delivery must block ride dispatch"

# 6. Exercise the actual production partial unique indexes with concurrent
#    direct writes, proving they remain a backstop if a trusted writer bypasses
#    candidate selection.
"${PSQL[@]}" -c "update public.sjelle_driver_offers set status = 'withdrawn' where status = 'offered'"
read -r rc_1 rc_2 <<<"$(run_pair \
  "begin; insert into public.sjelle_driver_offers (driver_id, job_kind, ride_id, status, expires_at) values ('$DRIVER', 'ride', '$RIDE_1', 'offered', now() + interval '1 minute'); commit;" \
  "begin; insert into public.sjelle_driver_offers (driver_id, job_kind, delivery_job_id, status, expires_at) values ('$DRIVER', 'delivery', '$DELIVERY_1', 'offered', now() + interval '1 minute'); commit;" \
  "$TMP_DIR/driver-index-1.out" "$TMP_DIR/driver-index-2.out")"
assert_one_unique_conflict "$rc_1" "$rc_2" "$TMP_DIR/driver-index-1.out" "$TMP_DIR/driver-index-2.out" "sjelle_driver_offers_one_pending_per_driver_idx"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_offers where driver_id = '$DRIVER' and status = 'offered'")" "1" "driver unique-index row count"

"${PSQL[@]}" -c "update public.sjelle_driver_offers set status = 'withdrawn' where status = 'offered'"
read -r rc_1 rc_2 <<<"$(run_pair \
  "begin; insert into public.sjelle_driver_offers (driver_id, job_kind, ride_id, status, expires_at) values ('$DRIVER', 'ride', '$RIDE_1', 'offered', now() + interval '1 minute'); commit;" \
  "begin; insert into public.sjelle_driver_offers (driver_id, job_kind, ride_id, status, expires_at) values ('$DRIVER_2', 'ride', '$RIDE_1', 'offered', now() + interval '1 minute'); commit;" \
  "$TMP_DIR/ride-index-1.out" "$TMP_DIR/ride-index-2.out")"
assert_one_unique_conflict "$rc_1" "$rc_2" "$TMP_DIR/ride-index-1.out" "$TMP_DIR/ride-index-2.out" "sjelle_driver_offers_one_pending_per_ride_idx"

"${PSQL[@]}" -c "update public.sjelle_driver_offers set status = 'withdrawn' where status = 'offered'"
read -r rc_1 rc_2 <<<"$(run_pair \
  "begin; insert into public.sjelle_driver_offers (driver_id, job_kind, delivery_job_id, status, expires_at) values ('$DRIVER', 'delivery', '$DELIVERY_1', 'offered', now() + interval '1 minute'); commit;" \
  "begin; insert into public.sjelle_driver_offers (driver_id, job_kind, delivery_job_id, status, expires_at) values ('$DRIVER_2', 'delivery', '$DELIVERY_1', 'offered', now() + interval '1 minute'); commit;" \
  "$TMP_DIR/delivery-index-1.out" "$TMP_DIR/delivery-index-2.out")"
assert_one_unique_conflict "$rc_1" "$rc_2" "$TMP_DIR/delivery-index-1.out" "$TMP_DIR/delivery-index-2.out" "sjelle_driver_offers_one_pending_per_delivery_idx"

# Refresh only the two assignment-test drivers after dispatch-only checks. Their
# stale fixture GPS intentionally kept them out of candidate selection above.
"${PSQL[@]}" -c "update public.sjelle_driver_locations set recorded_at = now() where driver_id in ('$DRIVER_4', '$DRIVER_5')"

# 7. The final production assignment trigger must serialize two distinct rides
#    competing for the same verified driver, not merely serialize offer creation.
read -r rc_1 rc_2 <<<"$(run_pair \
  "update public.sjelle_rides set driver_id = '$DRIVER_4', status = 'driver_assigned', accepted_at = now() where id = '$RIDE_6';" \
  "update public.sjelle_rides set driver_id = '$DRIVER_4', status = 'driver_assigned', accepted_at = now() where id = '$RIDE_7';" \
  "$TMP_DIR/assignment-ride-1.out" "$TMP_DIR/assignment-ride-2.out")"
assert_one_driver_assignment_conflict "$rc_1" "$rc_2" "$TMP_DIR/assignment-ride-1.out" "$TMP_DIR/assignment-ride-2.out" "concurrent ride assignment"
assert_eq "$(scalar "select count(*) from public.sjelle_rides where driver_id = '$DRIVER_4' and status in ('driver_assigned', 'driver_arriving', 'driver_arrived', 'in_progress')")" "1" "one active ride per driver after assignment race"

# 8. The same database guard must protect the delivery table under the same race.
read -r rc_1 rc_2 <<<"$(run_pair \
  "update public.sjelle_delivery_jobs set driver_id = '$DRIVER_5', status = 'assigned', assigned_at = now() where id = '$DELIVERY_3';" \
  "update public.sjelle_delivery_jobs set driver_id = '$DRIVER_5', status = 'assigned', assigned_at = now() where id = '$DELIVERY_4';" \
  "$TMP_DIR/assignment-delivery-1.out" "$TMP_DIR/assignment-delivery-2.out")"
assert_one_driver_assignment_conflict "$rc_1" "$rc_2" "$TMP_DIR/assignment-delivery-1.out" "$TMP_DIR/assignment-delivery-2.out" "concurrent delivery assignment"
assert_eq "$(scalar "select count(*) from public.sjelle_delivery_jobs where driver_id = '$DRIVER_5' and status in ('assigned', 'arriving', 'arrived', 'in_progress')")" "1" "one active delivery per driver after assignment race"


# 9. An offline transition that obtains the profile lock first must commit;
#    the later final ride assignment must observe offline state and fail.
"${PSQL[@]}" <<SQL
UPDATE public.sjelle_driver_locations
   SET recorded_at = now()
 WHERE driver_id IN ('$DRIVER_6', '$DRIVER_7', '$DRIVER_8', '$DRIVER_9');
SELECT public.sjelle_set_driver_availability('$DRIVER_6'::uuid, true, 'ride');
SELECT public.sjelle_set_driver_availability('$DRIVER_7'::uuid, true, 'ride');
SELECT public.sjelle_set_driver_availability('$DRIVER_8'::uuid, true, 'delivery');
SELECT public.sjelle_set_driver_availability('$DRIVER_9'::uuid, true, 'delivery');
SQL

# Pause availability writes after the production GPS-privacy trigger has run.
"${PSQL[@]}" <<'SQL'
CREATE FUNCTION public.sjelle_test_pause_profile_availability()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.online IS DISTINCT FROM NEW.online
     OR OLD.selected_mode IS DISTINCT FROM NEW.selected_mode THEN
    PERFORM pg_sleep(1);
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER sjelle_test_pause_profile_availability
BEFORE UPDATE OF online, selected_mode ON public.sjelle_driver_profiles
FOR EACH ROW EXECUTE FUNCTION public.sjelle_test_pause_profile_availability();
SQL

read -r rc_1 rc_2 <<<"$(run_pair "select public.sjelle_set_driver_availability('$DRIVER_7'::uuid, false, 'ride');" "update public.sjelle_rides set driver_id = '$DRIVER_7', status = 'driver_assigned', accepted_at = now() where id = '$RIDE_8';" "$TMP_DIR/offline-first-state.out" "$TMP_DIR/offline-first-assignment.out")"
assert_one_expected_conflict "$rc_1" "$rc_2" "$TMP_DIR/offline-first-state.out" "$TMP_DIR/offline-first-assignment.out" "DRIVER_NOT_AVAILABLE" "driver offline transition wins before ride assignment"
assert_eq "$(scalar "select online::text from public.sjelle_driver_profiles where user_id = '$DRIVER_7'")" "false" "offline-first profile state"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_7'")" "0" "offline-first precise location purge"
assert_eq "$(scalar "select status || ':' || coalesce(driver_id::text, 'null') from public.sjelle_rides where id = '$RIDE_8'")" "searching:null" "offline-first ride remains unassigned"

# 10. If final ride assignment locks the profile first, a later offline action
#     must be rejected because the committed active ride now owns the driver.
read -r rc_1 rc_2 <<<"$(run_pair "update public.sjelle_rides set driver_id = '$DRIVER_6', status = 'driver_assigned', accepted_at = now() where id = '$RIDE_9';" "select public.sjelle_set_driver_availability('$DRIVER_6'::uuid, false, 'ride');" "$TMP_DIR/assignment-first-ride.out" "$TMP_DIR/assignment-first-offline.out")"
assert_one_expected_conflict "$rc_1" "$rc_2" "$TMP_DIR/assignment-first-ride.out" "$TMP_DIR/assignment-first-offline.out" "DRIVER_HAS_ACTIVE_JOB" "ride assignment wins before driver offline transition"
assert_eq "$(scalar "select status || ':' || driver_id::text from public.sjelle_rides where id = '$RIDE_9'")" "driver_assigned:$DRIVER_6" "assignment-first ride remains assigned"
assert_eq "$(scalar "select online::text from public.sjelle_driver_profiles where user_id = '$DRIVER_6'")" "true" "assignment-first driver remains online"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_6'")" "1" "active ride retains driver location"

# 11. If a mode switch wins first, the later delivery assignment must observe
#     the new mode and fail rather than assign a courier in Ride mode.
read -r rc_1 rc_2 <<<"$(run_pair "select public.sjelle_set_driver_availability('$DRIVER_8'::uuid, true, 'ride');" "update public.sjelle_delivery_jobs set driver_id = '$DRIVER_8', status = 'assigned', assigned_at = now() where id = '$DELIVERY_5';" "$TMP_DIR/mode-first-state.out" "$TMP_DIR/mode-first-assignment.out")"
assert_one_expected_conflict "$rc_1" "$rc_2" "$TMP_DIR/mode-first-state.out" "$TMP_DIR/mode-first-assignment.out" "DRIVER_NOT_AVAILABLE" "driver mode switch wins before delivery assignment"
assert_eq "$(scalar "select selected_mode::text from public.sjelle_driver_profiles where user_id = '$DRIVER_8'")" "ride" "mode-first profile state"
assert_eq "$(scalar "select status || ':' || coalesce(driver_id::text, 'null') from public.sjelle_delivery_jobs where id = '$DELIVERY_5'")" "searching:null" "mode-first delivery remains unassigned"

# 12. If delivery assignment locks the profile first, a later mode switch must
#     be rejected because the committed active delivery now owns the driver.
read -r rc_1 rc_2 <<<"$(run_pair "update public.sjelle_delivery_jobs set driver_id = '$DRIVER_9', status = 'assigned', assigned_at = now() where id = '$DELIVERY_6';" "select public.sjelle_set_driver_availability('$DRIVER_9'::uuid, true, 'ride');" "$TMP_DIR/assignment-first-delivery.out" "$TMP_DIR/assignment-first-mode.out")"
assert_one_expected_conflict "$rc_1" "$rc_2" "$TMP_DIR/assignment-first-delivery.out" "$TMP_DIR/assignment-first-mode.out" "DRIVER_HAS_ACTIVE_JOB" "delivery assignment wins before driver mode switch"
assert_eq "$(scalar "select status || ':' || driver_id::text from public.sjelle_delivery_jobs where id = '$DELIVERY_6'")" "assigned:$DRIVER_9" "assignment-first delivery remains assigned"
assert_eq "$(scalar "select selected_mode::text from public.sjelle_driver_profiles where user_id = '$DRIVER_9'")" "delivery" "assignment-first delivery mode remains unchanged"


# 13. GPS refresh wins the profile lock first; the later offline transaction
# deletes the committed fix before its own state change commits.
psql -X -v ON_ERROR_STOP=1 -c "select public.sjelle_set_driver_availability('$DRIVER_10'::uuid, true, 'ride');"
psql -X -v ON_ERROR_STOP=1 <<SQL
CREATE FUNCTION public.sjelle_test_pause_driver_location_refresh()
RETURNS trigger LANGUAGE plpgsql AS \$function\$
BEGIN
  IF OLD.driver_id = '$DRIVER_10'::uuid THEN PERFORM pg_sleep(1); END IF;
  RETURN NEW;
END;
\$function\$;
CREATE TRIGGER sjelle_test_pause_driver_location_refresh
BEFORE UPDATE ON public.sjelle_driver_locations
FOR EACH ROW EXECUTE FUNCTION public.sjelle_test_pause_driver_location_refresh();
SQL
read -r rc_1 rc_2 <<<"$(run_pair "select public.sjelle_update_driver_location_if_online('$DRIVER_10'::uuid, 42.381, 21.161, 15, 180);" "select public.sjelle_set_driver_availability('$DRIVER_10'::uuid, false, 'ride');" "$TMP_DIR/gps-refresh-first-update.out" "$TMP_DIR/gps-refresh-first-offline.out")"
assert_both_succeeded "$rc_1" "$rc_2" "$TMP_DIR/gps-refresh-first-update.out" "$TMP_DIR/gps-refresh-first-offline.out" "GPS refresh wins before offline"
assert_eq "$(scalar "select online::text from public.sjelle_driver_profiles where user_id = '$DRIVER_10'")" "false" "GPS-refresh-first driver final availability"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_10'")" "0" "offline must purge a GPS refresh that committed first"

# 14. Offline wins the profile lock first; a later GPS refresh must return
# DRIVER_OFFLINE and must not recreate a precise location row.
psql -X -v ON_ERROR_STOP=1 -c "select public.sjelle_set_driver_availability('$DRIVER_11'::uuid, true, 'ride');"
read -r rc_1 rc_2 <<<"$(run_pair "select public.sjelle_set_driver_availability('$DRIVER_11'::uuid, false, 'ride');" "select public.sjelle_update_driver_location_if_online('$DRIVER_11'::uuid, 42.382, 21.162, 15, 90);" "$TMP_DIR/offline-first-gps-offline.out" "$TMP_DIR/offline-first-gps-refresh.out")"
assert_one_expected_conflict "$rc_1" "$rc_2" "$TMP_DIR/offline-first-gps-offline.out" "$TMP_DIR/offline-first-gps-refresh.out" "DRIVER_OFFLINE" "offline transition wins before GPS refresh"
assert_eq "$(scalar "select online::text from public.sjelle_driver_profiles where user_id = '$DRIVER_11'")" "false" "offline-first GPS profile state"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_11'")" "0" "offline-first GPS refresh must not recreate location"

# 15. Re-online requires a new fresh GPS fix. Missing, out-of-Kosovo and
# inaccurate fixes must fail without leaving the driver online or storing GPS.
set +e
psql -X -v ON_ERROR_STOP=1 -Atq -c "select public.sjelle_set_driver_availability('$DRIVER_11'::uuid, true, 'ride');" >"$TMP_DIR/reonline-without-gps.out" 2>&1
rc=$?
set -e
[[ "$rc" != "0" ]] || fail "driver unexpectedly went online without a fresh GPS fix"
grep -q "DRIVER_LOCATION_REQUIRED" "$TMP_DIR/reonline-without-gps.out" || { cat "$TMP_DIR/reonline-without-gps.out" >&2; fail "missing GPS returned the wrong readiness error"; }

set +e
psql -X -v ON_ERROR_STOP=1 -Atq -c "select public.sjelle_set_driver_availability_with_location('$DRIVER_11'::uuid, true, 'ride', 45.0, 21.0, 10);" >"$TMP_DIR/reonline-outside-kosovo.out" 2>&1
rc=$?
set -e
[[ "$rc" != "0" ]] || fail "out-of-Kosovo GPS fix unexpectedly enabled availability"
grep -q "INVALID_LOCATION" "$TMP_DIR/reonline-outside-kosovo.out" || { cat "$TMP_DIR/reonline-outside-kosovo.out" >&2; fail "out-of-Kosovo GPS returned the wrong error"; }

set +e
psql -X -v ON_ERROR_STOP=1 -Atq -c "select public.sjelle_set_driver_availability_with_location('$DRIVER_11'::uuid, true, 'ride', 42.383, 21.163, 1501);" >"$TMP_DIR/reonline-inaccurate-gps.out" 2>&1
rc=$?
set -e
[[ "$rc" != "0" ]] || fail "inaccurate GPS fix unexpectedly enabled availability"
grep -q "GPS_ACCURACY_TOO_LOW" "$TMP_DIR/reonline-inaccurate-gps.out" || { cat "$TMP_DIR/reonline-inaccurate-gps.out" >&2; fail "inaccurate GPS returned the wrong error"; }
assert_eq "$(scalar "select online::text from public.sjelle_driver_profiles where user_id = '$DRIVER_11'")" "false" "invalid GPS attempts must preserve offline state"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_11'")" "0" "invalid GPS attempts must not store precise location"

# The atomic first-fix path restores online availability and GPS together.
psql -X -v ON_ERROR_STOP=1 -c "select public.sjelle_set_driver_availability_with_location('$DRIVER_11'::uuid, true, 'ride', 42.384, 21.164, 20);"
assert_eq "$(scalar "select online::text from public.sjelle_driver_profiles where user_id = '$DRIVER_11'")" "true" "valid first GPS fix must enable availability"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_11' and recorded_at >= now() - interval '2 minutes' and accuracy_m between 0 and 1500")" "1" "valid first GPS fix must be fresh and persisted"
psql -X -v ON_ERROR_STOP=1 -c "select public.sjelle_set_driver_availability('$DRIVER_11'::uuid, false, 'ride');"
assert_eq "$(scalar "select count(*) from public.sjelle_driver_locations where driver_id = '$DRIVER_11'")" "0" "final offline transition must purge recovered GPS"
psql -X -v ON_ERROR_STOP=1 -c "DROP TRIGGER sjelle_test_pause_driver_location_refresh ON public.sjelle_driver_locations; DROP FUNCTION public.sjelle_test_pause_driver_location_refresh();"


# 16. Customer cancellation and driver acceptance serialize on the same job lock.
CUSTOMER="60000000-0000-4000-8000-000000000001"
RIDE_CANCEL_FIRST="30000000-0000-4000-8000-000000000101"
RIDE_ACCEPT_FIRST="30000000-0000-4000-8000-000000000102"
DRIVER_CANCEL_FIRST="$DRIVER_10"
DRIVER_ACCEPT_FIRST="$DRIVER_11"

"${PSQL[@]}" -c "select public.sjelle_set_driver_availability_with_location('$DRIVER_CANCEL_FIRST'::uuid, true, 'ride', 42.385, 21.165, 20);"
"${PSQL[@]}" -c "select public.sjelle_set_driver_availability_with_location('$DRIVER_ACCEPT_FIRST'::uuid, true, 'ride', 42.386, 21.166, 20);"
"${PSQL[@]}" <<SQL
INSERT INTO public.sjelle_rides
  (id, city_id, pickup_lat, pickup_lon, vehicle_type, status, customer_id)
VALUES
  ('$RIDE_CANCEL_FIRST', '$CITY', 42.385, 21.165, 'sedan', 'searching', '$CUSTOMER'),
  ('$RIDE_ACCEPT_FIRST', '$CITY', 42.386, 21.166, 'sedan', 'searching', '$CUSTOMER');

INSERT INTO public.sjelle_driver_offers
  (driver_id, job_kind, ride_id, status, expires_at)
VALUES
  ('$DRIVER_CANCEL_FIRST', 'ride', '$RIDE_CANCEL_FIRST', 'offered', now() + interval '2 minutes'),
  ('$DRIVER_ACCEPT_FIRST', 'ride', '$RIDE_ACCEPT_FIRST', 'offered', now() + interval '2 minutes');
SQL

"${PSQL[@]}" <<'SQL'
CREATE FUNCTION public.sjelle_test_pause_customer_cancellation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF NEW.status = 'cancelled_by_customer' THEN PERFORM pg_sleep(1); END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER sjelle_test_pause_customer_cancellation
BEFORE UPDATE ON public.sjelle_rides
FOR EACH ROW EXECUTE FUNCTION public.sjelle_test_pause_customer_cancellation();
SQL

# Cancellation wins: acceptance waits for the advisory lock and sees a terminal job.
OFFER_CANCEL_FIRST="$(scalar "select id from public.sjelle_driver_offers where ride_id = '$RIDE_CANCEL_FIRST' and status = 'offered'")"
read -r rc_1 rc_2 <<<"$(run_pair \
  "select public.sjelle_cancel_ride('$CUSTOMER'::uuid, '$RIDE_CANCEL_FIRST'::uuid);" \
  "select public.sjelle_respond_driver_offer('$DRIVER_CANCEL_FIRST'::uuid, '$OFFER_CANCEL_FIRST'::uuid, 'accept');" \
  "$TMP_DIR/cancel-first-cancel.out" "$TMP_DIR/cancel-first-accept.out")"
assert_both_succeeded "$rc_1" "$rc_2" "$TMP_DIR/cancel-first-cancel.out" "$TMP_DIR/cancel-first-accept.out" "cancellation wins acceptance race"
assert_eq "$(count_matches '"status": "job_not_available"' "$TMP_DIR/cancel-first-accept.out")" "1" "acceptance after cancellation response"
assert_eq "$(scalar "select status from public.sjelle_rides where id = '$RIDE_CANCEL_FIRST'")" "cancelled_by_customer" "cancellation-first ride state"
assert_eq "$(scalar "select status from public.sjelle_driver_offers where id = '$OFFER_CANCEL_FIRST'")" "withdrawn" "cancellation-first offer state"
assert_eq "$(scalar "select count(*) from public.sjelle_ride_events where ride_id = '$RIDE_CANCEL_FIRST' and event_type = 'ride.cancelled'")" "1" "cancellation-first event count"
assert_eq "$(scalar "select count(*) from public.sjelle_audit_logs where target_id = '$RIDE_CANCEL_FIRST' and action = 'ride.cancelled' and metadata->>'reason' = 'customer_cancelled'")" "1" "cancellation-first audit count"

# Acceptance wins: cancellation waits, then receives RIDE_NOT_CANCELLABLE.
OFFER_ACCEPT_FIRST="$(scalar "select id from public.sjelle_driver_offers where ride_id = '$RIDE_ACCEPT_FIRST' and status = 'offered'")"
read -r rc_1 rc_2 <<<"$(run_pair \
  "select public.sjelle_respond_driver_offer('$DRIVER_ACCEPT_FIRST'::uuid, '$OFFER_ACCEPT_FIRST'::uuid, 'accept');" \
  "select public.sjelle_cancel_ride('$CUSTOMER'::uuid, '$RIDE_ACCEPT_FIRST'::uuid);" \
  "$TMP_DIR/accept-first-accept.out" "$TMP_DIR/accept-first-cancel.out")"
[[ "$rc_1" == "0" ]] || { cat "$TMP_DIR/accept-first-accept.out" >&2; fail "acceptance-first transaction failed"; }
[[ "$rc_2" != "0" ]] && grep -q "RIDE_NOT_CANCELLABLE" "$TMP_DIR/accept-first-cancel.out" || { cat "$TMP_DIR/accept-first-cancel.out" >&2; fail "cancellation must lose after assignment"; }
assert_eq "$(scalar "select status || ':' || driver_id::text from public.sjelle_rides where id = '$RIDE_ACCEPT_FIRST'")" "driver_assigned:$DRIVER_ACCEPT_FIRST" "acceptance-first ride state"
assert_eq "$(scalar "select status from public.sjelle_driver_offers where id = '$OFFER_ACCEPT_FIRST'")" "accepted" "acceptance-first offer state"
assert_eq "$(scalar "select count(*) from public.sjelle_ride_events where ride_id = '$RIDE_ACCEPT_FIRST' and event_type = 'ride.cancelled'")" "0" "acceptance-first cancellation event count"
assert_eq "$(scalar "select count(*) from public.sjelle_audit_logs where target_id = '$RIDE_ACCEPT_FIRST' and action = 'ride.cancelled'")" "0" "acceptance-first cancellation audit count"

# Cancellation remains restricted to the trusted service role.
assert_eq "$(scalar "select has_function_privilege('anon', 'public.sjelle_cancel_ride(uuid,uuid)', 'EXECUTE')::text")" "false" "anonymous cancellation privilege"
assert_eq "$(scalar "select has_function_privilege('authenticated', 'public.sjelle_cancel_ride(uuid,uuid)', 'EXECUTE')::text")" "false" "authenticated cancellation privilege"
assert_eq "$(scalar "select has_function_privilege('service_role', 'public.sjelle_cancel_ride(uuid,uuid)', 'EXECUTE')::text")" "true" "service role cancellation privilege"
"${PSQL[@]}" -c "DROP TRIGGER sjelle_test_pause_customer_cancellation ON public.sjelle_rides; DROP FUNCTION public.sjelle_test_pause_customer_cancellation();"

printf 'PASS: production Sjelle SQL survived dispatch, assignment, availability, GPS refresh/offline races, atomic first-fix recovery and precise-location privacy checks.\n'
