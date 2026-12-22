import { describe, it, expect } from "vitest";
import { tileRanges } from "@/lib/print-image";

describe("tileRanges", () => {
  it("print normal vai inteiro", () => {
    expect(tileRanges(1800)).toEqual([[0, 1800]]);
    expect(tileRanges(2400)).toEqual([[0, 2400]]);
  });
  it("print longo é coberto até o fim, com sobreposição", () => {
    const ranges = tileRanges(9000);
    expect(ranges[0][0]).toBe(0);
    const [lastTop, lastH] = ranges[ranges.length - 1];
    expect(lastTop + lastH).toBe(9000);
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i][0]).toBe(ranges[i - 1][0] + ranges[i - 1][1] - 260);
    }
  });
});
