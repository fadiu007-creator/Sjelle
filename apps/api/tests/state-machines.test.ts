import test from "node:test";
import assert from "node:assert/strict";
import {
  canTransitionRide,
  canTransitionFoodOrder,
  assertRideTransition,
  assertFoodOrderTransition,
  isRideStatus,
  isFoodOrderStatus,
  type RideStatus,
  type FoodOrderStatus,
} from "../src/domain/state-machines.ts";

const rideGraph: Record<RideStatus, readonly RideStatus[]> = {
  searching: ["driver_assigned", "cancelled_by_customer", "cancelled_by_platform", "no_driver_found"],
  driver_assigned: ["driver_arriving", "cancelled_by_customer", "cancelled_by_driver", "cancelled_by_platform"],
  driver_arriving: ["driver_arrived", "cancelled_by_customer", "cancelled_by_driver", "cancelled_by_platform"],
  driver_arrived: ["in_progress", "cancelled_by_customer", "cancelled_by_driver", "cancelled_by_platform"],
  in_progress: ["completed", "cancelled_by_platform"],
  completed: [],
  cancelled_by_customer: [],
  cancelled_by_driver: [],
  cancelled_by_platform: [],
  no_driver_found: [],
};

const foodGraph: Record<FoodOrderStatus, readonly FoodOrderStatus[]> = {
  submitted: ["accepted", "rejected", "cancelled"],
  accepted: ["preparing", "rejected", "cancelled"],
  preparing: ["ready_for_pickup", "cancelled"],
  ready_for_pickup: ["courier_assigned", "cancelled"],
  courier_assigned: ["picked_up", "cancelled", "delivery_failed"],
  picked_up: ["delivered", "delivery_failed"],
  delivered: [],
  rejected: [],
  cancelled: [],
  delivery_failed: [],
};

test("ride transition implementation exactly matches the approved lifecycle graph", () => {
  const statuses = Object.keys(rideGraph) as RideStatus[];
  for (const from of statuses) {
    for (const to of statuses) {
      const expected = rideGraph[from].includes(to);
      assert.equal(canTransitionRide(from, to), expected, `ride transition ${from} -> ${to}`);
      if (expected) assert.doesNotThrow(() => assertRideTransition(from, to));
      else assert.throws(() => assertRideTransition(from, to), /Invalid ride transition/);
    }
  }
});

test("food order transition implementation exactly matches restaurant and courier lifecycle", () => {
  const statuses = Object.keys(foodGraph) as FoodOrderStatus[];
  for (const from of statuses) {
    for (const to of statuses) {
      const expected = foodGraph[from].includes(to);
      assert.equal(canTransitionFoodOrder(from, to), expected, `food transition ${from} -> ${to}`);
      if (expected) assert.doesNotThrow(() => assertFoodOrderTransition(from, to));
      else assert.throws(() => assertFoodOrderTransition(from, to), /Invalid food order transition/);
    }
  }
});

test("ride terminal states cannot reopen or move to another terminal state", () => {
  const terminal: RideStatus[] = [
    "completed", "cancelled_by_customer", "cancelled_by_driver",
    "cancelled_by_platform", "no_driver_found",
  ];
  const statuses = Object.keys(rideGraph) as RideStatus[];
  for (const from of terminal) {
    assert.deepEqual(rideGraph[from], []);
    for (const to of statuses) assert.equal(canTransitionRide(from, to), false, `${from} -> ${to}`);
  }
});

test("food terminal states cannot reopen or move to another terminal state", () => {
  const terminal: FoodOrderStatus[] = ["delivered", "rejected", "cancelled", "delivery_failed"];
  const statuses = Object.keys(foodGraph) as FoodOrderStatus[];
  for (const from of terminal) {
    assert.deepEqual(foodGraph[from], []);
    for (const to of statuses) assert.equal(canTransitionFoodOrder(from, to), false, `${from} -> ${to}`);
  }
});

test("ride cannot skip driver arrival and pickup milestones", () => {
  assert.equal(canTransitionRide("searching", "driver_arriving"), false);
  assert.equal(canTransitionRide("driver_assigned", "driver_arrived"), false);
  assert.equal(canTransitionRide("driver_arrived", "completed"), false);
  assert.equal(canTransitionRide("in_progress", "cancelled_by_customer"), false);
});

test("courier cannot pick up an order before restaurant readiness and assignment", () => {
  assert.equal(canTransitionFoodOrder("preparing", "picked_up"), false);
  assert.equal(canTransitionFoodOrder("ready_for_pickup", "picked_up"), false);
  assert.equal(canTransitionFoodOrder("submitted", "courier_assigned"), false);
  assert.equal(canTransitionFoodOrder("courier_assigned", "delivered"), false);
});

test("unknown persisted lifecycle values are rejected safely", () => {
  const invalid = "legacy_or_corrupt_status";
  assert.equal(isRideStatus(invalid), false);
  assert.equal(isFoodOrderStatus(invalid), false);
  assert.equal(canTransitionRide(invalid as RideStatus, "searching"), false);
  assert.equal(canTransitionRide("searching", invalid as RideStatus), false);
  assert.equal(canTransitionFoodOrder(invalid as FoodOrderStatus, "submitted"), false);
  assert.equal(canTransitionFoodOrder("submitted", invalid as FoodOrderStatus), false);
  assert.throws(() => assertRideTransition(invalid as RideStatus, "searching"), /Invalid ride transition/);
  assert.throws(() => assertFoodOrderTransition(invalid as FoodOrderStatus, "submitted"), /Invalid food order transition/);
  assert.equal(isRideStatus(null), false);
  assert.equal(isFoodOrderStatus(42), false);
});


test("non-string runtime values produce domain errors rather than formatter TypeErrors", () => {
  const invalid = Symbol("corrupt_status");
  assert.equal(isRideStatus(invalid), false);
  assert.equal(isFoodOrderStatus(invalid), false);
  assert.throws(
    () => assertRideTransition(invalid as unknown as RideStatus, "searching"),
    /Invalid ride transition: Symbol\(corrupt_status\) -> searching/,
  );
  assert.throws(
    () => assertFoodOrderTransition(invalid as unknown as FoodOrderStatus, "submitted"),
    /Invalid food order transition: Symbol\(corrupt_status\) -> submitted/,
  );
});
