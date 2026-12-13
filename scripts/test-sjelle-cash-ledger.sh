#!/usr/bin/env bash
set -Eeuo pipefail

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
[[ "${PGHOST:-}" == "127.0.0.1" && "${PGDATABASE:-}" == "sjelle_ci" ]] || fail "refusing to run outside disposable sjelle_ci PostgreSQL"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COLLECTION="$ROOT/supabase/migrations/20261108082416_sjelle_cash_collection_ledger.sql"
HANDOVER="$ROOT/supabase/migrations/20261124083441_sjelle_driver_cash_handover_workflow.sql"
[[ -f "$COLLECTION" && -f "$HANDOVER" ]] || fail "required production cash migrations are missing"
command -v psql >/dev/null || fail "psql is required"
PSQL=(psql -X -v ON_ERROR_STOP=1)
MAJOR="$("${PSQL[@]}" -Atq -c "select current_setting('server_version_num')::int / 10000")"
[[ "$MAJOR" == 17 ]] || fail "expected PostgreSQL 17, found $MAJOR"

"${PSQL[@]}" <<'SQL'
create extension if not exists pgcrypto;
create schema if not exists auth;
create table auth.users(id uuid primary key);
do $roles$
begin
  if not exists(select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role nologin; end if;
end $roles$;
create type public.sjelle_cash_status as enum ('due','collected');
create type public.sjelle_app_role as enum ('admin','customer','driver');
create table public.sjelle_driver_profiles(
  user_id uuid primary key, review_status text not null, city_id uuid, online boolean not null default false
);
create table public.sjelle_user_roles(user_id uuid not null, role public.sjelle_app_role not null);
create table public.sjelle_rides(
  id uuid primary key, customer_id uuid not null, driver_id uuid not null,
  status text not null, payment_method text not null,
  quoted_amount_cents bigint, final_amount_cents bigint,
  sjelle_cash_status public.sjelle_cash_status not null default 'due'
);
create table public.sjelle_food_orders(
  id uuid primary key, customer_id uuid not null, status text not null,
  payment_method text not null, total_cents bigint not null,
  sjelle_cash_status public.sjelle_cash_status not null default 'due'
);
create table public.sjelle_delivery_jobs(
  id uuid primary key, order_id uuid not null, driver_id uuid, created_at timestamptz not null default now()
);
create table public.sjelle_ledger_entries(
  id uuid primary key default gen_random_uuid(),
  related_ride_id uuid, related_order_id uuid,
  account_type text not null, account_user_id uuid,
  amount_cents bigint not null check(amount_cents <> 0),
  currency char(3) not null default 'EUR',
  entry_type text not null, idempotency_key text not null unique,
  metadata jsonb not null default '{}'::jsonb, created_at timestamptz not null default now(),
  constraint sjelle_ledger_entries_check check(related_ride_id is not null or related_order_id is not null),
  constraint sjelle_ledger_entries_account_type_check check(account_type in ('customer_cash_due','driver_cash_collected','driver_payable','platform_revenue','platform_cash_on_hand','merchant_payable','refund_due','adjustment'))
);
create table public.sjelle_audit_logs(
  id uuid primary key default gen_random_uuid(), actor_id uuid not null,
  action text not null, target_type text not null, target_id text not null,
  reason text, metadata jsonb not null default '{}'::jsonb, created_at timestamptz not null default now()
);
SQL

"${PSQL[@]}" -f "$COLLECTION"
"${PSQL[@]}" -f "$HANDOVER"

CUSTOMER=10000000-0000-4000-8000-000000000001
DRIVER=20000000-0000-4000-8000-000000000001
ADMIN=30000000-0000-4000-8000-000000000001
RIDE=40000000-0000-4000-8000-000000000001
ORDER=50000000-0000-4000-8000-000000000001
DELIVERY=60000000-0000-4000-8000-000000000001

"${PSQL[@]}" <<SQL
insert into auth.users(id) values ('$CUSTOMER'),('$DRIVER'),('$ADMIN');
insert into public.sjelle_driver_profiles(user_id,review_status) values ('$DRIVER','approved');
insert into public.sjelle_user_roles(user_id,role) values ('$ADMIN','admin');
insert into public.sjelle_rides(id,customer_id,driver_id,status,payment_method,quoted_amount_cents,final_amount_cents)
values ('$RIDE','$CUSTOMER','$DRIVER','completed','cash',1250,1300);
insert into public.sjelle_food_orders(id,customer_id,status,payment_method,total_cents)
values ('$ORDER','$CUSTOMER','delivered','cash',2400);
insert into public.sjelle_delivery_jobs(id,order_id,driver_id)
values ('$DELIVERY','$ORDER','$DRIVER');
update public.sjelle_rides set sjelle_cash_status='collected' where id='$RIDE';
update public.sjelle_food_orders set sjelle_cash_status='collected' where id='$ORDER';
do \$assert\$
declare n integer; total bigint;
begin
  select count(*) into n from public.sjelle_ledger_entries;
  if n <> 4 then raise exception 'expected four collection entries, got %',n; end if;
  select sum(amount_cents) into total from public.sjelle_ledger_entries;
  if total <> 0 then raise exception 'collection movements are not balanced: %',total; end if;
end \$assert\$;
-- Replaying the terminal cash flag must not add another posting.
update public.sjelle_rides set sjelle_cash_status='due' where id='$RIDE';
update public.sjelle_rides set sjelle_cash_status='collected' where id='$RIDE';
do \$assert\$
begin
  if (select count(*) from public.sjelle_ledger_entries) <> 4 then
    raise exception 'collection replay created duplicate ledger entries';
  end if;
end \$assert\$;
-- A partial handover reduces the driver liability and increases platform cash.
select public.sjelle_record_driver_cash_handover(
  '$ADMIN','$DRIVER',1000,'cash-handover-test-0001','CI receipt'
);
do \$assert\$
declare driver_balance bigint; platform_balance bigint; handovers integer;
begin
  select sum(amount_cents) into driver_balance from public.sjelle_ledger_entries
   where account_type='driver_cash_collected' and account_user_id='$DRIVER';
  select sum(amount_cents) into platform_balance from public.sjelle_ledger_entries
   where account_type='platform_cash_on_hand';
  select count(*) into handovers from public.sjelle_cash_handovers;
  if driver_balance <> 2700 then raise exception 'wrong driver balance after handover: %',driver_balance; end if;
  if platform_balance <> 1000 then raise exception 'wrong platform cash: %',platform_balance; end if;
  if handovers <> 1 then raise exception 'expected one handover, got %',handovers; end if;
end \$assert\$;
-- Same key and same parameters is an idempotent replay.
select public.sjelle_record_driver_cash_handover(
  '$ADMIN','$DRIVER',1000,'cash-handover-test-0001','CI receipt'
);
do \$assert\$
begin
  if (select count(*) from public.sjelle_cash_handovers) <> 1 then
    raise exception 'handover replay created a duplicate';
  end if;
end \$assert\$;
-- Same key with changed parameters must be rejected.
do \$assert\$
begin
  begin
    perform public.sjelle_record_driver_cash_handover(
      '$ADMIN','$DRIVER',900,'cash-handover-test-0001','CI receipt'
    );
    raise exception 'expected IDEMPOTENCY_KEY_REUSED';
  exception when others then
    if sqlerrm not like '%IDEMPOTENCY_KEY_REUSED%' then raise; end if;
  end;
end \$assert\$;
-- Over-collection/over-handover is rejected without changing balances.
do \$assert\$
begin
  begin
    perform public.sjelle_record_driver_cash_handover(
      '$ADMIN','$DRIVER',999999,'cash-handover-test-0002','too much'
    );
    raise exception 'expected CASH_HANDOVER_EXCEEDS_BALANCE';
  exception when others then
    if sqlerrm not like '%CASH_HANDOVER_EXCEEDS_BALANCE%' then raise; end if;
  end;
end \$assert\$;
do \$assert\$
begin
  if (select count(*) from public.sjelle_cash_handovers) <> 1 then
    raise exception 'rejected handover left a persisted record';
  end if;
  if (select count(*) from public.sjelle_ledger_entries where account_type='platform_cash_on_hand') <> 1 then
    raise exception 'rejected handover changed platform cash';
  end if;
end \$assert\$;
-- Audit failure must roll back the handover row and both ledger movements.
create function public.sjelle_test_reject_cash_audit()
returns trigger language plpgsql as \$function\$
begin raise exception 'TEST_AUDIT_FAILURE'; end;
\$function\$;
create trigger sjelle_test_reject_cash_audit
before insert on public.sjelle_audit_logs
for each row execute function public.sjelle_test_reject_cash_audit();
do \$assert\$
begin
  begin
    perform public.sjelle_record_driver_cash_handover(
      '$ADMIN','$DRIVER',500,'cash-handover-test-0003','rollback test'
    );
    raise exception 'expected audit failure';
  exception when others then
    if sqlerrm not like '%TEST_AUDIT_FAILURE%' then raise; end if;
  end;
end \$assert\$;
do \$assert\$
begin
  if (select count(*) from public.sjelle_cash_handovers) <> 1 then
    raise exception 'audit failure did not roll back handover row';
  end if;
  if (select count(*) from public.sjelle_ledger_entries where account_type='platform_cash_on_hand') <> 1 then
    raise exception 'audit failure did not roll back ledger movements';
  end if;
end \$assert\$;
-- Remove the injected failure before testing independent concurrent handovers.
-- The audit rollback scenario above deliberately installed this trigger.
drop trigger sjelle_test_reject_cash_audit on public.sjelle_audit_logs;

-- Zero-value cash jobs are valid but must not create forbidden zero-value ledger rows.
insert into public.sjelle_rides(id,customer_id,driver_id,status,payment_method,quoted_amount_cents,final_amount_cents)
values ('40000000-0000-4000-8000-000000000002','$CUSTOMER','$DRIVER','completed','cash',0,0);
update public.sjelle_rides
   set sjelle_cash_status='collected'
 where id='40000000-0000-4000-8000-000000000002';
do \$assert\$
begin
  if (select count(*) from public.sjelle_ledger_entries) <> 6 then
    raise exception 'zero-value job unexpectedly created ledger movements';
  end if;
end \$assert\$;
-- Reconciliation summary must include all six movements and preserve signed balances.
do \$assert\$
declare page jsonb; total text; returned integer; has_more boolean; driver_net text; platform_net text;
begin
  page := public.sjelle_admin_reconciliation_page(
    '2000-01-01 00:00:00+00','2100-01-01 00:00:00+00',250,null,null
  );
  total := page #>> '{meta,total_entries}';
  returned := (page #>> '{meta,returned}')::integer;
  has_more := (page #>> '{meta,has_more}')::boolean;
  select item->>'net_amount_cents' into driver_net
    from jsonb_array_elements(page->'summary') item
   where item->>'account_type'='driver_cash_collected';
  select item->>'net_amount_cents' into platform_net
    from jsonb_array_elements(page->'summary') item
   where item->>'account_type'='platform_cash_on_hand';
  if total <> '6' or returned <> 6 or has_more then
    raise exception 'reconciliation page metadata incorrect: %',page->'meta';
  end if;
  if driver_net <> '2700' or platform_net <> '1000' then
    raise exception 'reconciliation signed balances incorrect: driver %, platform %',driver_net,platform_net;
  end if;
end \$assert\$;
-- Reconciliation keyset pagination must return every row exactly once across pages.
do \$assert\$
declare first_page jsonb; second_page jsonb; third_page jsonb; c1 jsonb; c2 jsonb;
begin
  first_page := public.sjelle_admin_reconciliation_page(
    '2000-01-01 00:00:00+00','2100-01-01 00:00:00+00',2,null,null
  );
  if (first_page #>> '{meta,returned}')::integer <> 2
     or (first_page #>> '{meta,has_more}')::boolean is not true then
    raise exception 'first reconciliation page metadata incorrect: %', first_page->'meta';
  end if;
  c1 := first_page #> '{meta,next_cursor}';
  if c1 is null or c1 = 'null'::jsonb then raise exception 'first page omitted next cursor'; end if;
  second_page := public.sjelle_admin_reconciliation_page(
    '2000-01-01 00:00:00+00','2100-01-01 00:00:00+00',2,
    (c1->>'created_at')::timestamptz,(c1->>'id')::uuid
  );
  if (second_page #>> '{meta,returned}')::integer <> 2
     or (second_page #>> '{meta,has_more}')::boolean is not true then
    raise exception 'second reconciliation page metadata incorrect: %', second_page->'meta';
  end if;
  c2 := second_page #> '{meta,next_cursor}';
  if c2 is null or c2 = 'null'::jsonb then raise exception 'second page omitted next cursor'; end if;
  third_page := public.sjelle_admin_reconciliation_page(
    '2000-01-01 00:00:00+00','2100-01-01 00:00:00+00',2,
    (c2->>'created_at')::timestamptz,(c2->>'id')::uuid
  );
  if (third_page #>> '{meta,returned}')::integer <> 2
     or (third_page #>> '{meta,has_more}')::boolean is not false
     or third_page #> '{meta,next_cursor}' <> 'null'::jsonb then
    raise exception 'final reconciliation page metadata incorrect: %', third_page->'meta';
  end if;
  if (select count(distinct id) from (
      select (item->>'id')::uuid id from jsonb_array_elements(first_page->'data') item
      union all
      select (item->>'id')::uuid id from jsonb_array_elements(second_page->'data') item
      union all
      select (item->>'id')::uuid id from jsonb_array_elements(third_page->'data') item
    ) pages) <> 6 then
    raise exception 'reconciliation pagination duplicated or skipped entries';
  end if;
end \$assert\$;
-- Invalid page sizes and partially specified cursors must be rejected.
do \$assert\$
begin
  begin
    perform public.sjelle_admin_reconciliation_page(
      '2000-01-01 00:00:00+00','2100-01-01 00:00:00+00',0,null,null
    );
    raise exception 'expected INVALID_PAGE_SIZE';
  exception when others then
    if sqlerrm not like '%INVALID_PAGE_SIZE%' then raise; end if;
  end;
  begin
    perform public.sjelle_admin_reconciliation_page(
      '2000-01-01 00:00:00+00','2100-01-01 00:00:00+00',10,now(),null
    );
    raise exception 'expected INVALID_RECONCILIATION_CURSOR';
  exception when others then
    if sqlerrm not like '%INVALID_RECONCILIATION_CURSOR%' then raise; end if;
  end;
end \$assert\$;
-- Privileged cash RPCs must not be executable by public client roles.
do \$assert\$
begin
  if has_function_privilege('anon','public.sjelle_record_driver_cash_handover(uuid,uuid,bigint,text,text)','EXECUTE')
     or has_function_privilege('authenticated','public.sjelle_record_driver_cash_handover(uuid,uuid,bigint,text,text)','EXECUTE') then
    raise exception 'cash handover RPC is executable by a client role';
  end if;
  if not has_function_privilege('service_role','public.sjelle_record_driver_cash_handover(uuid,uuid,bigint,text,text)','EXECUTE') then
    raise exception 'service_role cannot execute cash handover RPC';
  end if;
  if has_function_privilege('anon','public.sjelle_admin_reconciliation_page(timestamptz,timestamptz,integer,timestamptz,uuid)','EXECUTE')
     or has_function_privilege('authenticated','public.sjelle_admin_reconciliation_page(timestamptz,timestamptz,integer,timestamptz,uuid)','EXECUTE') then
    raise exception 'reconciliation RPC is executable by a client role';
  end if;
end \$assert\$;
select 'PASS: production Sjelle cash collection and handover migrations passed isolated PostgreSQL accounting tests' as result;
SQL

# Competing administrator handovers must serialize against one driver's balance.
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
set +e
psql -X -v ON_ERROR_STOP=1 -Atq -c "select public.sjelle_record_driver_cash_handover('$ADMIN','$DRIVER',2000,'cash-handover-race-0001','race A')" >"$TMP_DIR/a" 2>&1 &
PID_A=$!
sleep 0.05
psql -X -v ON_ERROR_STOP=1 -Atq -c "select public.sjelle_record_driver_cash_handover('$ADMIN','$DRIVER',2000,'cash-handover-race-0002','race B')" >"$TMP_DIR/b" 2>&1 &
PID_B=$!
wait "$PID_A"; RC_A=$?
wait "$PID_B"; RC_B=$?
set -e
if [[ "$RC_A" == "0" && "$RC_B" != "0" ]]; then
  grep -q 'CASH_HANDOVER_EXCEEDS_BALANCE' "$TMP_DIR/b" || { cat "$TMP_DIR/b" >&2; fail "unexpected competing handover failure"; }
elif [[ "$RC_B" == "0" && "$RC_A" != "0" ]]; then
  grep -q 'CASH_HANDOVER_EXCEEDS_BALANCE' "$TMP_DIR/a" || { cat "$TMP_DIR/a" >&2; fail "unexpected competing handover failure"; }
else
  cat "$TMP_DIR/a" "$TMP_DIR/b" >&2
  fail "expected exactly one competing handover to succeed"
fi
"${PSQL[@]}" <<SQL
do \$assert\$
begin
  if (select count(*) from public.sjelle_cash_handovers) <> 2 then
    raise exception 'unexpected concurrent handover row count';
  end if;
  if (select sum(amount_cents) from public.sjelle_ledger_entries where account_type='driver_cash_collected' and account_user_id='$DRIVER') <> 700 then
    raise exception 'incorrect driver balance after competing handovers';
  end if;
  if (select sum(amount_cents) from public.sjelle_ledger_entries where account_type='platform_cash_on_hand') <> 3000 then
    raise exception 'incorrect platform cash after competing handovers';
  end if;
end \$assert\$;
SQL
printf 'PASS: competing administrator handovers serialize without overdrawing driver cash\n'
# Cash collection and handover must share the same per-driver advisory lock.
# Starting balance is 700; a new 500 collection races a 1000 handover.
RACE_RIDE=40000000-0000-4000-8000-000000000003
"${PSQL[@]}" -c "insert into public.sjelle_rides(id,customer_id,driver_id,status,payment_method,quoted_amount_cents,final_amount_cents) values ('$RACE_RIDE','$CUSTOMER','$DRIVER','completed','cash',500,500)"
set +e
psql -X -v ON_ERROR_STOP=1 -Atq -c "update public.sjelle_rides set sjelle_cash_status='collected' where id='$RACE_RIDE'" >"$TMP_DIR/collection" 2>&1 &
PID_COLLECTION=$!
sleep 0.02
psql -X -v ON_ERROR_STOP=1 -Atq -c "select public.sjelle_record_driver_cash_handover('$ADMIN','$DRIVER',1000,'cash-handover-race-0003','collection race')" >"$TMP_DIR/handover" 2>&1 &
PID_HANDOVER=$!
wait "$PID_COLLECTION"; RC_COLLECTION=$?
wait "$PID_HANDOVER"; RC_HANDOVER=$?
set -e
[[ "$RC_COLLECTION" == "0" ]] || { cat "$TMP_DIR/collection" >&2; fail "cash collection failed during handover race"; }
if [[ "$RC_HANDOVER" != "0" ]]; then
  grep -q 'CASH_HANDOVER_EXCEEDS_BALANCE' "$TMP_DIR/handover" || { cat "$TMP_DIR/handover" >&2; fail "unexpected handover race failure"; }
fi
"${PSQL[@]}" <<SQL
do \\$assert\\$
declare driver_balance bigint; platform_balance bigint; handovers integer;
begin
  select sum(amount_cents) into driver_balance from public.sjelle_ledger_entries
   where account_type='driver_cash_collected' and account_user_id='$DRIVER';
  select sum(amount_cents) into platform_balance from public.sjelle_ledger_entries
   where account_type='platform_cash_on_hand';
  select count(*) into handovers from public.sjelle_cash_handovers;
  if $RC_HANDOVER = 0 then
    if driver_balance <> 200 or platform_balance <> 4000 or handovers <> 3 then
      raise exception 'collection-first race totals incorrect: driver %, platform %, handovers %',driver_balance,platform_balance,handovers;
    end if;
  else
    if driver_balance <> 1200 or platform_balance <> 3000 or handovers <> 2 then
      raise exception 'handover-first race totals incorrect: driver %, platform %, handovers %',driver_balance,platform_balance,handovers;
    end if;
  end if;
end \\$assert\\$;
SQL
printf 'PASS: cash collection and administrator handover serialize on the same driver lock\\n'
