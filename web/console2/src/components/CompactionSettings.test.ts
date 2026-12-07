import { describe, it, expect } from "vitest";
import { compactionNumber } from "./CompactionSettings";
describe("compaction text conversion", () => {
  it("accepts finite decimal fractions as numbers", () => {
    for (const value of ["0.5", ".5", " 0.5 ", "5e-1", 0.5]) expect(compactionNumber(value)).toBe(0.5);
  });
  it("rejects blank, malformed, endpoints, coercible JSON and nonfinite values", () => {
    for (const value of ["", " ", "abc", "0.5junk", "0x0.8", "0x0", "1/2", "NaN", "Infinity", "1e999", "0", "1", "-0.1", "1.1", 0, 1, NaN, Infinity, true, null, [], {}, undefined]) expect(compactionNumber(value)).toBeUndefined();
  });
});
