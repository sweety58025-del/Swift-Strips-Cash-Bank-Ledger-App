import { describe, expect, it } from "vitest";
import { describeVendorBalance, distributionRemainder, formatInr, vendorNet } from "./ledger";

describe("ledger calculations", () => {
  it("settles a matched transfer and receipt", () => {
    expect(vendorNet([2000000n], [2000000n])).toBe(0n);
    expect(describeVendorBalance(0n)).toBe("Settled");
  });

  it("reports partial trial transfer to Vendor B as vendor owes us", () => {
    expect(describeVendorBalance(vendorNet([100000n], []))).toBe("Vendor owes us ₹1,000");
  });

  it("reports extra cash as we owe the vendor", () => {
    expect(describeVendorBalance(50000n)).toBe("We owe vendor ₹500");
  });

  it("rejects distributions over the receipt", () => {
    expect(() => distributionRemainder(2000000n, [1600000n, 500000n])).toThrow("cannot exceed");
  });

  it("returns the exact unallocated remainder", () => {
    expect(distributionRemainder(2000000n, [1500000n, 500000n])).toBe(0n);
  });

  it("formats Indian grouping", () => {
    expect(formatInr(12500000n)).toBe("₹1,25,000");
  });
});
