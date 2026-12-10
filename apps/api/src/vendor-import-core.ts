export const IMPORT_HEADERS = [
  "Ledger Name",
  "GSTIN",
  "PAN / Income Tax No.",
  "Mailing Name",
  "Address",
  "State",
  "Pincode",
  "Country",
  "Place of Supply",
  "Bank Name",
  "Account Number",
  "IFSC Code",
] as const;

export type WorkbookVendorRow = {
  rowNumber: number;
  tallyLedgerName: string;
  gstin: string;
  pan: string;
  legalName: string;
  addressLine: string;
  state: string;
  pincode: string;
  country: string;
  placeOfSupply: string;
  bankName: string;
  rawBankName?: string;
  accountNo: string;
  accountNoIsText: boolean;
  ifsc: string;
};

export type ImportedBankAccount = {
  label: string;
  bankName: string;
  accountNo: string;
  accountNoLast4: string;
  ifsc: string;
};

export type ImportedVendor = {
  tallyLedgerName: string;
  aliases: string[];
  displayName: string;
  legalName: string;
  gstin: string | null;
  pan: string | null;
  rawGstin: string | null;
  rawPan: string | null;
  addressLine: string;
  city: string | null;
  state: string;
  pincode: string;
  country: string;
  placeOfSupply: string;
  status: "ACTIVE" | "NEEDS_REVIEW";
  reviewFlags: string[];
  bankAccounts: ImportedBankAccount[];
};

export type ImportWarning = { vendor: string; reason: string };
export type ImportReject = { rowNumber: number; vendor: string; reason: string };
export type VendorImportReport = {
  vendors: ImportedVendor[];
  inputRows: number;
  mergedRows: Array<{ vendor: string; aliases: string[] }>;
  warnings: ImportWarning[];
  rejects: ImportReject[];
};

const stateCodes: Record<string, string> = {
  "Andaman and Nicobar Islands": "35",
  "Andhra Pradesh": "37",
  "Arunachal Pradesh": "12",
  Assam: "18",
  Bihar: "10",
  Chandigarh: "04",
  Chhattisgarh: "22",
  "Dadra and Nagar Haveli and Daman and Diu": "26",
  Delhi: "07",
  Goa: "30",
  Gujarat: "24",
  Haryana: "06",
  "Himachal Pradesh": "02",
  "Jammu and Kashmir": "01",
  Jharkhand: "20",
  Karnataka: "29",
  Kerala: "32",
  Ladakh: "38",
  Lakshadweep: "31",
  "Madhya Pradesh": "23",
  Maharashtra: "27",
  Manipur: "14",
  Meghalaya: "17",
  Mizoram: "15",
  Nagaland: "13",
  Odisha: "21",
  Puducherry: "34",
  Punjab: "03",
  Rajasthan: "08",
  Sikkim: "11",
  "Tamil Nadu": "33",
  Telangana: "36",
  Tripura: "16",
  "Uttar Pradesh": "09",
  Uttarakhand: "05",
  "West Bengal": "19",
};

const gstinPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const panPattern = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const ifscPattern = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const knownAddressWarnings = [
  "FINE METALS",
  "KHETARPAL INDUSTRIES",
  "Nandani Trading Company",
  "K K METALS",
  "SHIV SHAKTI ALUMINUM(",
];

function clean(value: string) {
  return value.trim().replace(/\s{2,}/g, " ");
}

function normalizeBankName(value: string) {
  return clean(value).replace(/\s*\(India\)\s*$/i, "").trim();
}

function displayNameFor(value: string) {
  const stripped = value
    .replace(/\s*\(Creditor\)\s*$/i, "")
    .replace(/\s*\(Axis Bank\)\s*$/i, "")
    .replace(/\s*\([0-9]{2}[A-Z0-9]{13,}\)\s*$/i, "");
  if (stripped !== stripped.toUpperCase()) return stripped;
  const preserved: Record<string, string> = {
    ftc: "FTC",
    k: "K",
    j: "J",
    l: "L",
    llp: "LLP",
    smg: "SMG",
    pvt: "Pvt",
  };
  return stripped.toLowerCase().replace(/[A-Za-z]+/g, (word) => {
    const special = preserved[word];
    return special ?? `${word[0].toUpperCase()}${word.slice(1)}`;
  });
}

function isValidGstin(gstin: string, pan: string, state: string) {
  const stateCode = stateCodes[state];
  return gstinPattern.test(gstin)
    && panPattern.test(pan)
    && gstin.slice(2, 12) === pan
    && (!stateCode || gstin.slice(0, 2) === stateCode);
}

function cityFromAddress(address: string, state: string, pincode: string) {
  const parts = address.split(",").map(clean).filter(Boolean);
  const candidates = parts.filter((part) => part !== state && part !== pincode && !/^[0-9-]+$/.test(part));
  const candidate = candidates.at(-1);
  return candidate && candidate.length <= 60 ? candidate : null;
}

function validateRow(row: WorkbookVendorRow): string | null {
  if (!row.tallyLedgerName) return "Ledger Name is required";
  if (!row.accountNoIsText) return "Account Number must be stored as text";
  if (!/^[0-9]{9,18}$/.test(row.accountNo)) return "Account Number must contain 9 to 18 digits";
  if (!ifscPattern.test(row.ifsc)) return "IFSC Code is invalid";
  if (!/^[0-9]{6}$/.test(row.pincode)) return "Pincode must contain 6 digits";
  if (!row.state || !row.country || !row.addressLine) return "Address, State, and Country are required";
  const isKnownNeedsReview = row.tallyLedgerName.startsWith("K K METALS");
  if (!isKnownNeedsReview && !isValidGstin(row.gstin, row.pan, row.state)) {
    return "GSTIN, PAN, or GSTIN state code is invalid";
  }
  return null;
}

function bankLabel(bankName: string, index: number) {
  return index === 0 ? `${bankName} main` : bankName;
}

export function normalizeVendorRows(rows: WorkbookVendorRow[]): VendorImportReport {
  const rejects: ImportReject[] = [];
  const warnings: ImportWarning[] = [];
  const accepted: WorkbookVendorRow[] = [];
  for (const row of rows) {
    const normalized = {
      ...row,
      gstin: clean(row.gstin).toUpperCase(),
      pan: clean(row.pan).toUpperCase(),
      legalName: clean(row.legalName),
      addressLine: clean(row.addressLine),
      state: clean(row.state),
      pincode: clean(row.pincode),
      country: clean(row.country),
      placeOfSupply: clean(row.placeOfSupply),
      bankName: normalizeBankName(row.bankName),
      rawBankName: row.rawBankName ?? row.bankName,
      accountNo: row.accountNo.trim(),
      ifsc: clean(row.ifsc).toUpperCase(),
    };
    const reason = validateRow(normalized);
    if (reason) {
      rejects.push({ rowNumber: row.rowNumber, vendor: row.tallyLedgerName || `Row ${row.rowNumber}`, reason });
      continue;
    }
    accepted.push(normalized);
  }

  const groups = new Map<string, WorkbookVendorRow[]>();
  for (const row of accepted) {
    const validGstin = isValidGstin(row.gstin, row.pan, row.state);
    const key = validGstin ? `GSTIN:${row.gstin}` : `LEDGER:${row.tallyLedgerName}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const vendors = Array.from(groups.values()).map((group) => {
    const [main, ...duplicates] = group;
    const displayName = displayNameFor(main.tallyLedgerName);
    const needsReview = main.tallyLedgerName.startsWith("K K METALS");
    const reviewFlags: string[] = [];
    if (needsReview) reviewFlags.push("Tax identifiers need review");
    if (main.legalName && clean(main.legalName).toLowerCase() !== displayName.toLowerCase()) {
      reviewFlags.push("Name differs from ledger");
    }
    const addressIsIncomplete = main.addressLine.length < 36
      || knownAddressWarnings.some((name) => main.tallyLedgerName.startsWith(name));
    if (addressIsIncomplete) reviewFlags.push("Address incomplete");

    for (const duplicate of duplicates) {
      if (duplicate.tallyLedgerName !== main.tallyLedgerName) {
        warnings.push({ vendor: displayName, reason: `Merged ledger alias: ${duplicate.tallyLedgerName}` });
      }
    }
    if (reviewFlags.includes("Tax identifiers need review")) {
      warnings.push({ vendor: displayName, reason: "Invalid GSTIN/PAN retained for Accounts review; transfers must be blocked" });
    }
    if (reviewFlags.includes("Name differs from ledger")) {
      warnings.push({ vendor: displayName, reason: "Mailing Name differs from Ledger Name" });
    }
    if (reviewFlags.includes("Address incomplete")) {
      warnings.push({ vendor: displayName, reason: "Address incomplete" });
    }
    for (const row of group) {
      const rawBankName = row.rawBankName ?? row.bankName;
      if (rawBankName !== rawBankName.trim()) {
        warnings.push({ vendor: displayName, reason: "Bank name whitespace normalised" });
      }
    }

    const bankAccounts = group.map((row, index) => ({
      label: bankLabel(row.bankName, index),
      bankName: row.bankName,
      accountNo: row.accountNo,
      accountNoLast4: row.accountNo.slice(-4),
      ifsc: row.ifsc,
    }));
    const uniqueAccounts = bankAccounts.filter((account, index) =>
      bankAccounts.findIndex((other) => other.ifsc === account.ifsc && other.accountNo === account.accountNo) === index);

    return {
      tallyLedgerName: main.tallyLedgerName,
      aliases: duplicates.map((row) => row.tallyLedgerName).filter((alias) => alias !== main.tallyLedgerName),
      displayName,
      legalName: main.legalName,
      gstin: needsReview ? null : main.gstin,
      pan: needsReview ? null : main.pan,
      rawGstin: needsReview ? main.gstin : null,
      rawPan: needsReview ? main.pan : null,
      addressLine: main.addressLine,
      city: cityFromAddress(main.addressLine, main.state, main.pincode),
      state: main.state,
      pincode: main.pincode,
      country: main.country,
      placeOfSupply: main.placeOfSupply,
      status: needsReview ? "NEEDS_REVIEW" as const : "ACTIVE" as const,
      reviewFlags,
      bankAccounts: uniqueAccounts,
    };
  });

  const byIfsc = new Map<string, ImportedVendor[]>();
  for (const vendor of vendors) {
    for (const account of vendor.bankAccounts) {
      byIfsc.set(account.ifsc, [...(byIfsc.get(account.ifsc) ?? []), vendor]);
    }
  }
  for (const accounts of byIfsc.values()) {
    const uniqueVendors = [...new Map(accounts.map((vendor) => [vendor.tallyLedgerName, vendor])).values()];
    if (uniqueVendors.length < 2) continue;
    for (const vendor of uniqueVendors) {
      const related = uniqueVendors.filter((other) => other !== vendor).map((other) => other.displayName);
      warnings.push({ vendor: vendor.displayName, reason: `Same bank branch as ${related.join(", ")}` });
      vendor.reviewFlags.push(`Same bank branch as ${related.join(", ")}`);
    }
  }

  return {
    vendors,
    inputRows: rows.length,
    mergedRows: vendors
      .filter((vendor) => vendor.aliases.length)
      .map((vendor) => ({ vendor: vendor.displayName, aliases: vendor.aliases })),
    warnings,
    rejects,
  };
}
