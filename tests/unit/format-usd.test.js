import { expect, it } from "vitest";
import { formatUsd } from "@/lib/budget/formatUsd.js";

it.each([
  ["1000000", "0.001", "0,001"],
  ["10000000", "0.01", "0,01"],
  ["7400", "0.0000074", "0,0000074"],
  ["0", "0.00", "0,00"],
  ["9007199254740993123456789", "9,007,199,254,740,993.123456789", "9.007.199.254.740.993,123456789"],
])("localizes %s nano-USD without rounding", (source, en, pt) => {
  expect(formatUsd(source, "en-US", { nano: true })).toContain(en);
  expect(formatUsd(source, "pt-BR", { nano: true })).toContain(pt);
});

it("distinguishes an unknown charge from exact provider zero and sub-nano charges", () => {
  expect(formatUsd(null, "en")).toBeNull();
  expect(formatUsd("0", "en")).toContain("0.00");
  expect(formatUsd("0.000000000123", "en")).toContain("0.000000000123");
});
