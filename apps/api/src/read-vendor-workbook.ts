import ExcelJS from "exceljs";
import { IMPORT_HEADERS, type WorkbookVendorRow } from "./vendor-import-core";

function cellText(value: ExcelJS.CellValue) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "object" && "text" in value && typeof value.text === "string") return value.text;
  return "";
}

export async function readVendorWorkbook(filePath: string): Promise<WorkbookVendorRow[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.getWorksheet("Procure_Company_List");
  if (!sheet) throw new Error("Workbook must contain the Procure_Company_List sheet.");

  const headerIndexes = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, column) => {
    headerIndexes.set(cellText(cell.value).trim(), column);
  });
  const missing = IMPORT_HEADERS.filter((header) => !headerIndexes.has(header));
  if (missing.length) {
    throw new Error(`Workbook is missing required columns: ${missing.join(", ")}.`);
  }

  const rows: WorkbookVendorRow[] = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const value = (header: typeof IMPORT_HEADERS[number]) => row.getCell(headerIndexes.get(header)!).value;
    const raw = (header: typeof IMPORT_HEADERS[number]) => cellText(value(header));
    const fields = IMPORT_HEADERS.map(raw);
    if (fields.every((field) => !field.trim())) continue;

    rows.push({
      rowNumber,
      tallyLedgerName: raw("Ledger Name"),
      gstin: raw("GSTIN"),
      pan: raw("PAN / Income Tax No."),
      legalName: raw("Mailing Name"),
      addressLine: raw("Address"),
      state: raw("State"),
      pincode: raw("Pincode"),
      country: raw("Country"),
      placeOfSupply: raw("Place of Supply"),
      bankName: raw("Bank Name"),
      rawBankName: raw("Bank Name"),
      accountNo: raw("Account Number"),
      accountNoIsText: typeof value("Account Number") === "string",
      ifsc: raw("IFSC Code"),
    });
  }
  return rows;
}
