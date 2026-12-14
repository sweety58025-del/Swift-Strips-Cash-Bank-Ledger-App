import { describe, expect, it } from "vitest";
import { describeVendorBalance, distributionRemainder, formatInr, openingSignedPaise, previewVendorNet, vendorNet } from "./ledger";

describe("ledger calculations", () => {
  it("settles a matched transfer and receipt", () => {
    expect(vendorNet(0n, [2000000n], [2000000n])).toBe(0n);
    expect(describeVendorBalance(0n)).toBe("Settled");
  });

  it("reports partial trial transfer to Vendor B as vendor owes us", () => {
    expect(describeVendorBalance(vendorNet(0n, [100000n], []))).toBe("Vendor owes us ₹1,000");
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

  it("reproduces the complete section 8 worked example", () => {
    const vendorANet = vendorNet(0n, [2000000n], [2000000n]);
    expect(vendorANet).toBe(0n);
    expect(describeVendorBalance(vendorANet)).toBe("Settled");

    const office = 1500000n;
    const home = 500000n;
    expect(distributionRemainder(2000000n, [office, home])).toBe(0n);

    const transferB = 100000n;
    expect(describeVendorBalance(vendorNet(0n, [transferB], []))).toBe("Vendor owes us ₹1,000");

    const vendorBNet = vendorNet(0n, [transferB], [150000n]);
    expect(vendorBNet).toBe(50000n);
    expect(describeVendorBalance(vendorBNet)).toBe("We owe vendor ₹500");

    const homeAfterReturn = home - 200000n;
    const officeAfterReturn = office + 200000n;
    expect(officeAfterReturn).toBe(1700000n);
    expect(homeAfterReturn).toBe(300000n);
  });

  it("maps opening directions and previews the ledger", () => {
    expect(openingSignedPaise("TO_TAKE", 500000n)).toBe(-500000n);
    expect(openingSignedPaise("TO_PAY", 500000n)).toBe(500000n);
    expect(previewVendorNet("TO_TAKE", 500000n, 2000000n, 2000000n)).toBe(-500000n);
    expect(describeVendorBalance(-500000n)).toBe("Vendor owes us ₹5,000");
  });
});
