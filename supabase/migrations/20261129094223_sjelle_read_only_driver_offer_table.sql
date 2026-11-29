-- The Edge Function reads offer rows directly, but all offer mutations must
-- pass through the locked, service-role-only database RPCs. Keeping the
-- service_role table grant read-only prevents a future API path from bypassing
-- the driver/job locks, expiry cleanup or single-pending-offer invariant.
revoke all on table public.sjelle_driver_offers from service_role;
grant select on table public.sjelle_driver_offers to service_role;
