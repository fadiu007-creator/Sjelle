-- Serialize offer creation and acceptance per Sjelle job and driver.
-- The current dispatch design is sequential: one 45-second offer at a time.
-- Database locks and partial unique indexes enforce one pending offer per job
-- and one pending offer per driver across ride and delivery services.

create unique index if not exists sjelle_driver_offers_one_pending_per_ride_idx
  on public.sjelle_driver_offers (ride_id)
  where job_kind = 'ride' and ride_id is not null and status = 'offered';

create unique index if not exists sjelle_driver_offers_one_pending_per_delivery_idx
  on public.sjelle_driver_offers (delivery_job_id)
  where job_kind = 'delivery' and delivery_job_id is not null and status = 'offered';

-- The driver-wide partial unique index includes every row whose status is
-- 'offered', even when its expiry timestamp has passed. Release stale rows
-- before creating the index so a timed-out offer cannot block a new job.
update public.sjelle_driver_offers
   set status = 'expired'
 where status = 'offered'
   and expires_at <= now();

create unique index if not exists sjelle_driver_offers_one_pending_per_driver_idx
  on public.sjelle_driver_offers (driver_id)
  where status = 'offered';

comment on index public.sjelle_driver_offers_one_pending_per_driver_idx is
  'A driver may have at most one outstanding offer across rides and deliveries. Expired offers must leave offered state before reassignment.';

comment on index public.sjelle_driver_offers_one_pending_per_ride_idx is
  'At most one outstanding offer may exist for a Sjelle ride. Expired offers must transition out of offered before retry.';
comment on index public.sjelle_driver_offers_one_pending_per_delivery_idx is
  'At most one outstanding offer may exist for a Sjelle delivery. Expired offers must transition out of offered before retry.';

create or replace function public.sjelle_offer_next_driver(
  p_job_kind text,
  p_job_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_city_id uuid;
  v_lat double precision;
  v_lon double precision;
  v_vehicle_type text;
  v_driver_id uuid;
  v_offer_id uuid;
begin
  if p_job_kind is null or p_job_kind not in ('ride', 'delivery') or p_job_id is null then
    raise exception using errcode = 'P0001', message = 'INVALID_JOB_KIND';
  end if;

  -- All dispatch attempts for the same job serialize before reading its state.
  perform pg_advisory_xact_lock(
    hashtextextended('sjelle_dispatch_job:' || p_job_kind || ':' || p_job_id::text, 0)
  );

  if p_job_kind = 'ride' then
    select city_id, pickup_lat, pickup_lon, vehicle_type
      into v_city_id, v_lat, v_lon, v_vehicle_type
      from public.sjelle_rides
     where id = p_job_id
       and status = 'searching'
     for update;
  else
    select o.city_id, j.pickup_lat, j.pickup_lon, null::text
      into v_city_id, v_lat, v_lon, v_vehicle_type
      from public.sjelle_delivery_jobs j
      join public.sjelle_food_orders o on o.id = j.order_id
     where j.id = p_job_id
       and j.status = 'searching'
       and o.status not in ('submitted', 'rejected', 'cancelled', 'delivered', 'delivery_failed')
     for update of j;
  end if;

  if v_city_id is null then
    return jsonb_build_object('offered', false, 'reason', 'JOB_NOT_SEARCHABLE');
  end if;

  if p_job_kind = 'ride' and not exists (
    select 1 from public.sjelle_cities c
     where c.id = v_city_id and c.active and c.rides_enabled
  ) then
    return jsonb_build_object('offered', false, 'reason', 'CITY_UNAVAILABLE');
  end if;

  if p_job_kind = 'delivery' and not exists (
    select 1 from public.sjelle_cities c
     where c.id = v_city_id and c.active and c.food_enabled
  ) then
    return jsonb_build_object('offered', false, 'reason', 'CITY_UNAVAILABLE');
  end if;

  -- A live offer owns the job until it is accepted, rejected, withdrawn or expires.
  if exists (
    select 1
      from public.sjelle_driver_offers o
     where o.job_kind = p_job_kind
       and o.status = 'offered'
       and o.expires_at > now()
       and (
         (p_job_kind = 'ride' and o.ride_id = p_job_id)
         or (p_job_kind = 'delivery' and o.delivery_job_id = p_job_id)
       )
  ) then
    return jsonb_build_object('offered', false, 'reason', 'OFFER_ALREADY_PENDING');
  end if;

  -- Candidate selection locks the driver before stale offer rows are changed.
  -- This preserves the profile -> offer lock order used by evidence reconciliation.
  select d.user_id into v_driver_id
    from public.sjelle_driver_profiles d
    join public.sjelle_driver_locations l on l.driver_id = d.user_id
   where d.review_status = 'approved'
     and d.online
     and d.city_id = v_city_id
     and d.selected_mode = case
       when p_job_kind = 'ride' then 'ride'::public.sjelle_driver_mode
       else 'delivery'::public.sjelle_driver_mode
     end
     and l.recorded_at >= now() - interval '2 minutes'
     and l.recorded_at <= now() + interval '15 seconds'
     and l.latitude between 41.7 and 43.4
     and l.longitude between 19.7 and 22.0
     and l.accuracy_m between 0 and 1500
     and exists (
       select 1
         from public.sjelle_vehicles v
        where v.driver_id = d.user_id
          and v.review_status = 'approved'
          and (v.document_expires_at is null or v.document_expires_at >= current_date)
          and (p_job_kind = 'delivery' or v.vehicle_type = v_vehicle_type)
     )
     and not exists (
       select 1
         from (
           select distinct on (doc.document_type)
             doc.document_type, doc.review_status, doc.expires_at
             from public.sjelle_driver_documents doc
            where doc.driver_id = d.user_id
              and doc.document_type in ('identity', 'driving_licence', 'vehicle_registration', 'insurance')
            order by doc.document_type, doc.created_at desc, doc.id desc
         ) latest
        where latest.review_status <> 'approved'
           or (latest.expires_at is not null and latest.expires_at < current_date)
     )
     and (
       select count(*)
         from (
           select distinct on (doc.document_type)
             doc.document_type, doc.review_status, doc.expires_at
             from public.sjelle_driver_documents doc
            where doc.driver_id = d.user_id
              and doc.document_type in ('identity', 'driving_licence', 'vehicle_registration', 'insurance')
            order by doc.document_type, doc.created_at desc, doc.id desc
         ) latest
        where latest.review_status = 'approved'
          and (latest.expires_at is null or latest.expires_at >= current_date)
     ) = 4
     and not exists (
       select 1
         from public.sjelle_driver_offers old
        where old.driver_id = d.user_id
          and old.job_kind = p_job_kind
          and (
            (p_job_kind = 'ride' and old.ride_id = p_job_id)
            or (p_job_kind = 'delivery' and old.delivery_job_id = p_job_id)
          )
          and (
            old.status in ('offered', 'accepted', 'rejected')
            or (old.status = 'expired' and old.created_at > now() - interval '10 minutes')
          )
     )
     and not exists (
       select 1
         from public.sjelle_driver_offers pending
        where pending.driver_id = d.user_id
          and pending.status = 'offered'
          and pending.expires_at > now()
     )
     and not exists (
       select 1
         from public.sjelle_rides r
        where r.driver_id = d.user_id
          and r.status in ('driver_assigned', 'driver_arriving', 'driver_arrived', 'in_progress')
     )
     and not exists (
       select 1
         from public.sjelle_delivery_jobs j
        where j.driver_id = d.user_id
          and j.status in ('assigned', 'arriving', 'arrived', 'in_progress')
     )
     and (
       6371000 * acos(least(1.0, greatest(-1.0,
         sin(radians(v_lat)) * sin(radians(l.latitude)) +
         cos(radians(v_lat)) * cos(radians(l.latitude)) * cos(radians(l.longitude - v_lon))
       )))
     ) <= 15000
   order by (
     6371000 * acos(least(1.0, greatest(-1.0,
       sin(radians(v_lat)) * sin(radians(l.latitude)) +
       cos(radians(v_lat)) * cos(radians(l.latitude)) * cos(radians(l.longitude - v_lon))
     )))
   ) asc
   limit 1
   for update of d skip locked;

  -- If no driver is available, still release expired offers so a later retry can
  -- acquire the unique pending-offer slot without requiring a cleanup worker first.
  update public.sjelle_driver_offers
     set status = 'expired'
   where job_kind = p_job_kind
     and status = 'offered'
     and expires_at <= now()
     and (
       (p_job_kind = 'ride' and ride_id = p_job_id)
       or (p_job_kind = 'delivery' and delivery_job_id = p_job_id)
     );

  if v_driver_id is null then
    return jsonb_build_object('offered', false, 'reason', 'NO_ELIGIBLE_DRIVER');
  end if;

  -- Expired offers are indexed by status, not by wall-clock time. Clear any
  -- stale offer owned by this selected driver before inserting the next one.
  update public.sjelle_driver_offers
     set status = 'expired'
   where driver_id = v_driver_id
     and status = 'offered'
     and expires_at <= now();

  insert into public.sjelle_driver_offers (
    driver_id, job_kind, ride_id, delivery_job_id, status, expires_at
  ) values (
    v_driver_id,
    p_job_kind,
    case when p_job_kind = 'ride' then p_job_id else null end,
    case when p_job_kind = 'delivery' then p_job_id else null end,
    'offered',
    now() + interval '45 seconds'
  )
  returning id into v_offer_id;

  return jsonb_build_object(
    'offered', true,
    'offer_id', v_offer_id,
    'driver_id', v_driver_id,
    'expires_in_seconds', 45
  );
end;
$function$;

create or replace function public.sjelle_respond_driver_offer(
  p_driver_id uuid,
  p_offer_id uuid,
  p_response text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_job_kind text;
  v_job_id uuid;
  v_offer public.sjelle_driver_offers%rowtype;
  v_profile public.sjelle_driver_profiles%rowtype;
  v_ride public.sjelle_rides%rowtype;
  v_job public.sjelle_delivery_jobs%rowtype;
  v_order public.sjelle_food_orders%rowtype;
  v_next jsonb;
  v_city_id uuid;
begin
  if p_driver_id is null or p_offer_id is null or p_response is null or p_response not in ('accept', 'reject') then
    raise exception using errcode = 'P0001', message = 'INVALID_OFFER_RESPONSE';
  end if;

  -- Read the target identifiers without locking the offer. Every competing
  -- response must lock job -> driver profile -> offer in that order.
  select o.job_kind,
         case when o.job_kind = 'ride' then o.ride_id else o.delivery_job_id end
    into v_job_kind, v_job_id
    from public.sjelle_driver_offers o
   where o.id = p_offer_id
     and o.driver_id = p_driver_id;

  if not found or v_job_kind not in ('ride', 'delivery') or v_job_id is null then
    raise exception using errcode = 'P0001', message = 'OFFER_NOT_FOUND';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended('sjelle_dispatch_job:' || v_job_kind || ':' || v_job_id::text, 0)
  );

  if v_job_kind = 'ride' then
    select * into v_ride
      from public.sjelle_rides
     where id = v_job_id
     for update;

    if not found or v_ride.status::text <> 'searching' then
      update public.sjelle_driver_offers
         set status = 'withdrawn'
       where id = p_offer_id and driver_id = p_driver_id and status = 'offered';
      return jsonb_build_object('status', 'job_not_available');
    end if;

    v_city_id := v_ride.city_id;
  else
    select * into v_job
      from public.sjelle_delivery_jobs
     where id = v_job_id
     for update;

    if not found or v_job.status::text <> 'searching' then
      update public.sjelle_driver_offers
         set status = 'withdrawn'
       where id = p_offer_id and driver_id = p_driver_id and status = 'offered';
      return jsonb_build_object('status', 'job_not_available');
    end if;

    select * into v_order
      from public.sjelle_food_orders
     where id = v_job.order_id;

    if not found or v_order.status::text in ('submitted', 'rejected', 'cancelled', 'delivered', 'delivery_failed') then
      update public.sjelle_driver_offers
         set status = 'withdrawn'
       where id = p_offer_id and driver_id = p_driver_id and status = 'offered';
      return jsonb_build_object('status', 'job_not_available');
    end if;

    v_city_id := v_order.city_id;
  end if;

  select * into v_profile
    from public.sjelle_driver_profiles
   where user_id = p_driver_id
   for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'DRIVER_NOT_AVAILABLE';
  end if;

  if v_profile.review_status::text <> 'approved'
     or not v_profile.online
     or v_profile.selected_mode::text <> (case when v_job_kind = 'ride' then 'ride' else 'delivery' end)
     or v_profile.city_id is distinct from v_city_id then
    raise exception using errcode = 'P0001', message = 'DRIVER_NOT_AVAILABLE';
  end if;

  select * into v_offer
    from public.sjelle_driver_offers
   where id = p_offer_id
     and driver_id = p_driver_id
   for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'OFFER_NOT_FOUND';
  end if;

  if v_offer.job_kind is distinct from v_job_kind
     or (case when v_offer.job_kind = 'ride' then v_offer.ride_id else v_offer.delivery_job_id end) is distinct from v_job_id then
    raise exception using errcode = 'P0001', message = 'OFFER_NOT_FOUND';
  end if;

  if v_offer.status <> 'offered' then
    raise exception using errcode = 'P0001', message = 'OFFER_EXPIRED';
  end if;

  if v_offer.expires_at <= now() then
    update public.sjelle_driver_offers set status = 'expired' where id = v_offer.id;
    v_next := public.sjelle_offer_next_driver(v_offer.job_kind, v_job_id);
    return jsonb_build_object(
      'status', 'expired',
      'next_driver_offered', coalesce((v_next->>'offered')::boolean, false)
    );
  end if;

  if v_job_kind = 'ride' then
    if not exists (
      select 1 from public.sjelle_cities c
       where c.id = v_city_id and c.active and c.rides_enabled
    ) then
      update public.sjelle_driver_offers set status = 'withdrawn' where id = v_offer.id;
      return jsonb_build_object('status', 'city_unavailable');
    end if;
  else
    if not exists (
      select 1 from public.sjelle_cities c
       where c.id = v_city_id and c.active and c.food_enabled
    ) then
      update public.sjelle_driver_offers set status = 'withdrawn' where id = v_offer.id;
      return jsonb_build_object('status', 'city_unavailable');
    end if;
  end if;

  if p_response = 'reject' then
    update public.sjelle_driver_offers set status = 'rejected' where id = v_offer.id;
    v_next := public.sjelle_offer_next_driver(v_offer.job_kind, v_job_id);
    return jsonb_build_object(
      'status', 'rejected',
      'next_driver_offered', coalesce((v_next->>'offered')::boolean, false)
    );
  end if;

  if v_job_kind = 'ride' then
    update public.sjelle_rides
       set driver_id = p_driver_id,
           status = 'driver_assigned',
           accepted_at = now()
     where id = v_ride.id;

    update public.sjelle_driver_offers set status = 'accepted' where id = v_offer.id;
    update public.sjelle_driver_offers
       set status = 'withdrawn'
     where ride_id = v_ride.id and id <> v_offer.id and status = 'offered';

    -- A driver may have a legacy or concurrently-created offer for another job.
    -- Acceptance consumes the driver's single-flight slot and withdraws it.
    update public.sjelle_driver_offers
       set status = 'withdrawn'
     where driver_id = p_driver_id
       and id <> v_offer.id
       and status = 'offered';

    insert into public.sjelle_ride_events(ride_id, actor_id, event_type, event_data)
    values (v_ride.id, p_driver_id, 'driver.assigned',
      jsonb_build_object('driver_id', p_driver_id, 'offer_id', v_offer.id));

    insert into public.sjelle_audit_logs(actor_id, action, target_type, target_id, metadata)
    values (p_driver_id, 'ride.offer.accepted', 'ride', v_ride.id::text,
      jsonb_build_object('offer_id', v_offer.id));

    return jsonb_build_object('status', 'accepted', 'job_kind', 'ride', 'job_id', v_ride.id);
  end if;

  update public.sjelle_delivery_jobs
     set driver_id = p_driver_id,
         status = 'assigned',
         assigned_at = now()
   where id = v_job.id;

  update public.sjelle_food_orders
     set status = case when status = 'ready_for_pickup' then 'courier_assigned'::public.sjelle_food_order_status else status end,
         updated_at = now()
   where id = v_job.order_id
     and status in ('accepted', 'preparing', 'ready_for_pickup');

  update public.sjelle_driver_offers set status = 'accepted' where id = v_offer.id;
  update public.sjelle_driver_offers
     set status = 'withdrawn'
   where delivery_job_id = v_job.id and id <> v_offer.id and status = 'offered';

  -- A driver may have a legacy or concurrently-created offer for another job.
  -- Acceptance consumes the driver's single-flight slot and withdraws it.
  update public.sjelle_driver_offers
     set status = 'withdrawn'
   where driver_id = p_driver_id
     and id <> v_offer.id
     and status = 'offered';

  insert into public.sjelle_audit_logs(actor_id, action, target_type, target_id, metadata)
  values (p_driver_id, 'delivery.offer.accepted', 'delivery_job', v_job.id::text,
    jsonb_build_object('offer_id', v_offer.id, 'order_id', v_job.order_id));

  return jsonb_build_object('status', 'accepted', 'job_kind', 'delivery', 'job_id', v_job.id);
end;
$function$;

revoke all on function public.sjelle_offer_next_driver(text, uuid) from public, anon, authenticated;
grant execute on function public.sjelle_offer_next_driver(text, uuid) to service_role;

revoke all on function public.sjelle_respond_driver_offer(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.sjelle_respond_driver_offer(uuid, uuid, text) to service_role;


-- Any online/offline, mode or city change invalidates pending offers created
-- under the driver's previous availability snapshot.
create or replace function public.sjelle_reconcile_dispatch_after_profile_availability()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
begin
  if old.online is distinct from new.online
     or old.selected_mode is distinct from new.selected_mode
     or old.city_id is distinct from new.city_id then
    perform public.sjelle_reconcile_driver_dispatch_after_readiness_change(new.user_id, true);
  end if;
  return new;
end;
$function$;

drop trigger if exists sjelle_reconcile_dispatch_after_profile_availability
  on public.sjelle_driver_profiles;
create trigger sjelle_reconcile_dispatch_after_profile_availability
after update of online, selected_mode, city_id
on public.sjelle_driver_profiles
for each row
execute function public.sjelle_reconcile_dispatch_after_profile_availability();

revoke all on function public.sjelle_reconcile_dispatch_after_profile_availability()
  from public, anon, authenticated, service_role;
