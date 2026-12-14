export type LedgerAmount = number | bigint;

export function toPaise(value: LedgerAmount): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

export function vendorNet(
  openingSignedPaise: LedgerAmount,
  transfersPaise: LedgerAmount[],
  receiptsPaise: LedgerAmount[],
): bigint {
  const opening = toPaise(openingSignedPaise);
  const transfers = transfersPaise.reduce<bigint>((sum, amount) => sum + toPaise(amount), 0n);
  const receipts = receiptsPaise.reduce<bigint>((sum, amount) => sum + toPaise(amount), 0n);
  // Existing convention: net = receipts - transfers. To Take is negative; To Pay is positive.
  return opening + receipts - transfers;
}

export function describeVendorBalance(netPaise: bigint): string {
  if (netPaise < 0n) return `Vendor owes us ${formatInr(netPaise * -1n)}`;
  if (netPaise > 0n) return `We owe vendor ${formatInr(netPaise)}`;
  return "Settled";
}

export function distributionRemainder(receiptPaise: LedgerAmount, distributionsPaise: LedgerAmount[]): bigint {
  const received = toPaise(receiptPaise);
  const distributed = distributionsPaise.reduce<bigint>((sum, amount) => sum + toPaise(amount), 0n);
  if (distributed > received) throw new Error("Distributions cannot exceed the receipt amount");
  return received - distributed;
}

export function formatInr(amountPaise: bigint): string {
  const isNegative = amountPaise < 0n;
  const absolute = isNegative ? amountPaise * -1n : amountPaise;
  const rupees = absolute / 100n;
  const paise = absolute % 100n;
  const digits = rupees.toString();
  let lastThree = digits.slice(-3);
  const leading = digits.slice(0, -3);
  if (leading) lastThree = `${leading.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${lastThree}`;
  const exact = paise === 0n ? `₹${lastThree}` : `₹${lastThree}.${paise.toString().padStart(2, "0")}`;
  return isNegative ? `-${exact}` : exact;
}

export type OpeningDirection = "TO_TAKE" | "TO_PAY";

export function openingSignedPaise(direction: OpeningDirection, amountPaise: bigint): bigint {
  if (amountPaise < 0n) throw new Error("Opening balance amount must be positive");
  // Single sign-mapping helper: TO_TAKE is negative and TO_PAY is positive.
  return direction === "TO_TAKE" ? amountPaise * -1n : amountPaise;
}

export function previewVendorNet(
  direction: OpeningDirection,
  amountPaise: bigint,
  transfersPaise: bigint,
  receiptsPaise: bigint,
): bigint {
  return vendorNet(openingSignedPaise(direction, amountPaise), [transfersPaise], [receiptsPaise]);
}
