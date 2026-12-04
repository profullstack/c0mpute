import { expect, test } from "bun:test";
import { c0mputeMonthlyUsd } from "./storage-compare";

// The comparison table's c0mpute column: GB (decimal) to GiB, three copies, at the $0.004 floor.
test("c0mpute storage cost for a cloud-drive tier", () => {
  expect(c0mputeMonthlyUsd(50)).toBeCloseTo(0.56, 2);
  expect(c0mputeMonthlyUsd(200)).toBeCloseTo(2.24, 2);
  expect(c0mputeMonthlyUsd(2000)).toBeCloseTo(22.35, 2);
  expect(c0mputeMonthlyUsd(0)).toBe(0);
});
