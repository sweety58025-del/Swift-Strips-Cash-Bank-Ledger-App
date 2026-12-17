import { expect, test } from "playwright/test";

const summary = {
  asOf: "2026-12-10T00:00:00.000Z",
  vendorsOweUsPaise: "1234500",
  weOweVendorsPaise: "0",
  officePaise: "0",
  homePaise: "0",
  unallocatedPaise: "0",
  exchangesThisMonth: "1",
  vendorPositions: [{ id: "vendor-1", name: "Example Supplier", netPaise: "-1234500", label: "Vendor owes us ₹12,345", pendingDays: 2 }],
  needsAttention: { undistributedReceipts: "0", openApprovals: "0", disputedVendors: "0", missingProofs: "0", backdatedEntries: "0", dayNotClosed: "0" },
  recentActivity: [{
    id: "audit-dashboard-1",
    action: "CREATE_RECEIPT",
    entity: "CashReceipt",
    entityId: "receipt-1",
    timestamp: "2026-12-10T09:00:00.000Z",
    actorName: "Finance User",
    actorEmail: "finance@example.test",
  }],
  oldestPendingBalanceDays: 2,
  trends: [],
  cashDestinations: [],
  recentExchanges: [],
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth/me", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ id: "user-1", email: "finance@example.test", name: "Finance User", role: "OWNER" }),
  }));
  await page.route("**/api/dashboard/summary**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(summary),
  }));
  await page.route("**/api/vendors", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{
      id: "vendor-1",
      name: "Example Supplier",
      phone: "9876543210",
      status: "ACTIVE",
      accountNoLast4: "1234",
      netPaise: "-1234500",
      statusText: "Vendor owes us ₹12,345",
      pendingDays: 2,
    }] }),
  }));
});

test("renders live summary data returned by the API", async ({ page }) => {
  await page.goto("/");

  expect(await page.title()).toBe("Swift Cash Ledger");
  await expect(page.getByRole("heading", { name: "Ledger overview" })).toBeVisible();
  await expect(page.locator(".dashboard-company-logo")).toHaveAttribute("src", "/swift_logo.png");
  await expect(page.locator(".workspace-brand-logo")).toHaveAttribute("src", "/swift_logo.png");
  await expect.poll(() => page.locator(".app-layout").evaluate((element) => getComputedStyle(element).fontFamily))
    .toContain("Inter Variable");
  await expect(page.getByText("Swift Strips India Private Limited").first()).toBeVisible();
  await expect(page.getByText("Example Supplier")).toBeVisible();
  await expect(page.getByText("₹12,345").first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Audit trail" })).toBeVisible();
  await expect(page.getByText("Finance User · CashReceipt #receipt-1")).toBeVisible();
});

test("shows searchable audit entries with actor and before-after details", async ({ page }) => {
  const auditResponse = {
    items: [{
      id: "audit-1",
      action: "CREATE_TRANSFER",
      entity: "BankTransfer",
      entityId: "transfer-1",
      beforeJson: null,
      afterJson: JSON.stringify({ amountPaise: 5000000, purpose: "Supplier payment" }),
      ip: "192.0.2.10",
      timestamp: "2026-12-10T09:00:00.000Z",
      userId: "user-1",
      actorName: "Finance User",
      actorEmail: "finance@example.test",
      actorRole: "OWNER",
    }],
    page: 1,
    pageSize: 25,
    total: 1,
    totalPages: 1,
    filters: { actions: ["CREATE_TRANSFER"], entities: ["BankTransfer"] },
  };
  await page.route("**/api/audit**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(auditResponse),
  }));
  await page.goto("/#audit");

  await expect(page.getByRole("heading", { name: "Audit log" })).toBeVisible();
  await expect(page.getByRole("table").getByText("Finance User", { exact: true })).toBeVisible();
  await expect(page.getByText("transfer-1")).toBeVisible();
  await page.getByText("View details").click();
  await expect(page.getByText('"amountPaise": 5000000')).toBeVisible();
  await expect(page.getByText("IP address: 192.0.2.10")).toBeVisible();

  await page.getByRole("textbox", { name: "Search audit log" }).fill("transfer-1");
  const filteredRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname.endsWith("/api/audit") && url.searchParams.get("search") === "transfer-1";
  });
  await page.getByRole("button", { name: "Apply filters" }).click();
  await filteredRequest;
});

test("applies a custom date range to dashboard activity requests", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Ledger overview" })).toBeVisible();

  await page.locator(".dashboard-heading .date-range-button").click();
  const dialog = page.getByRole("dialog", { name: "Filter dashboard activity by date" });
  await dialog.locator('input[type="date"]').nth(0).fill("2026-01-03");
  await dialog.locator('input[type="date"]').nth(1).fill("2026-02-04");

  const filteredRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname.endsWith("/api/dashboard/summary")
      && url.searchParams.get("from") === "2026-01-03"
      && url.searchParams.get("to") === "2026-02-04";
  });
  await dialog.getByRole("button", { name: "Apply dates" }).click();
  await filteredRequest;
});

test("explains an empty connected vendor list and opens the add form", async ({ page }) => {
  await page.unroute("**/api/vendors");
  await page.route("**/api/vendors", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.goto("/#vendors");

  await expect(page.getByText("No vendor records in this ledger")).toBeVisible();
  await expect(page.getByText(/connected ledger currently contains no vendor rows/)).toBeVisible();
  await page.getByRole("button", { name: "Add first vendor" }).click();
  await expect(page.getByRole("heading", { name: "Add vendor" })).toBeVisible();
});

test("submits all entered vendor details to the API", async ({ page }) => {
  let submitted: Record<string, string> | undefined;
  await page.route("**/api/vendors", async (route) => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "vendor-2" }) });
      return;
    }
    await route.fallback();
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Add vendor" }).click();
  await page.getByLabel("Vendor name").fill("Second Supplier");
  await page.getByLabel("Phone").fill("9876543210");
  await page.getByLabel("Account holder").fill("Second Supplier Pvt Ltd");
  await page.getByLabel("Bank name").fill("Example Bank");
  await page.getByLabel("Account number").fill("123456789012");
  await page.getByLabel("IFSC").fill("ABCD0123456");
  await page.getByLabel("GSTIN / PAN").fill("27AAPFU0939F1ZV");
  await page.getByRole("button", { name: "Save vendor" }).click();

  await expect(page.getByRole("status")).toHaveText("Vendor added.");
  expect(submitted).toMatchObject({
    name: "Second Supplier",
    bankHolder: "Second Supplier Pvt Ltd",
    gstinPan: "27AAPFU0939F1ZV",
  });
});

test("adds a vendor when only the name is provided", async ({ page }) => {
  let submitted: Record<string, string> | undefined;
  await page.route("**/api/vendors", async (route) => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "vendor-3" }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [{
        id: "vendor-3",
        name: "Name Only Supplier",
        phone: null,
        status: "ACTIVE",
        accountNoLast4: null,
        netPaise: "0",
        statusText: "Settled",
        pendingDays: 0,
      }] }),
    });
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Add vendor" }).click();
  await page.getByLabel("Vendor name").fill("Name Only Supplier");
  for (const label of ["Phone", "Account holder", "Bank name", "Account number", "IFSC", "GSTIN / PAN"]) {
    await expect(page.getByLabel(label)).not.toHaveAttribute("required");
  }
  await page.getByRole("button", { name: "Save vendor" }).click();

  await expect(page.getByRole("status")).toHaveText("Vendor added.");
  await expect(page.getByRole("row").filter({ hasText: "Name Only Supplier" })).toContainText("Not provided");
  expect(submitted).toMatchObject({ name: "Name Only Supplier" });
});

test("explains when vendor data is missing and keeps company bank selection optional", async ({ page }) => {
  await page.unroute("**/api/vendors");
  await page.route("**/api/vendors", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.goto("/#exchange");

  await expect(page.getByLabel("Vendor")).toContainText("No vendors configured");
  await expect(page.getByText("Add a vendor or import the approved vendor workbook")).toBeVisible();
  await expect(page.getByLabel("Company bank account")).toContainText("No company accounts configured");
  await expect(page.getByText("Optional. Transfers can be recorded without linking a company bank account.")).toBeVisible();
});

test("saves the transfer and cash distribution through one exchange request", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{ id: "bank-1", name: "Current Account", bankName: "Example Bank", accountNoLast4: "1234" }] }),
  }));
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "office", name: "Office Cash Box" },
      { id: "home", name: "Home Custody" },
      { id: "site-safe", name: "Site Safe" },
    ] }),
  }));
  await page.route("**/api/exchanges", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "exchange-1" }) });
  });

  await page.goto("/#exchange");
  await page.getByLabel("Vendor").selectOption("vendor-1");
  await page.getByLabel("Company bank account").selectOption("bank-1");
  await page.getByLabel("Transfer amount (₹)").fill("100");
  await page.getByLabel("UTR / reference").fill("UTR123456");
  await page.getByLabel("Cash received (₹)").fill("50");
  await expect(page.getByLabel("Received by cash ledger")).toContainText("Home Custody");
  await expect(page.getByLabel("Received by cash ledger")).toContainText("Office Cash Box");
  await page.getByLabel("Received by (person)").fill("Office custodian");
  await page.getByLabel("Received by cash ledger").selectOption("office");
  await page.getByRole("button", { name: "Review and save" }).click();

  await expect(page.getByRole("status")).toHaveText("Exchange saved. ₹50 cash credited to Office Cash Box.");
  expect(submitted).toMatchObject({
    vendorId: "vendor-1",
    amountPaise: 10000,
    receipt: {
      amountPaise: 5000,
      receivedBy: "Office custodian",
      distributions: [{ custodyId: "office", amountPaise: 5000, handedTo: "Office custodian" }],
    },
  });
});

test("shows cash ledger activity and exports the selected account to CSV", async ({ page }) => {
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "office", name: "Office Cash Box", balancePaise: "25000" },
      { id: "home", name: "Home Custody", balancePaise: "0" },
    ] }),
  }));
  await page.route("**/api/custody/entries", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      {
        id: "distribution-1",
        date: "2026-12-10T00:00:00.000Z",
        custodyId: "office",
        custodyName: "Office Cash Box",
        direction: "in",
        amountPaise: "25000",
        runningPaise: "25000",
        reason: "distribution",
        reference: "receipt-1",
        handedTo: "Office Custodian",
        acknowledgement: "Received in full",
        state: "ACKNOWLEDGED",
      },
      {
        id: "distribution-2",
        date: "2026-12-09T00:00:00.000Z",
        custodyId: "home",
        custodyName: "Home Custody",
        direction: "in",
        amountPaise: "10000",
        runningPaise: "0",
        reason: "distribution",
        reference: "receipt-2",
        handedTo: "Home Custodian",
        acknowledgement: null,
        state: "PENDING_ACKNOWLEDGEMENT",
      },
    ] }),
  }));
  await page.goto("/#cash");

  await expect(page.getByText("Office Custodian")).toBeVisible();
  await expect(page.getByText("Home Custodian")).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Balance after" })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "Office Custodian" })).toContainText("₹250");
  await page.getByLabel("Filter cash ledger by account").selectOption("office");
  await expect(page.getByText("Office Custodian")).toBeVisible();
  await expect(page.getByText("Home Custodian")).toHaveCount(0);

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("swift-cash-ledger.csv");
  const stream = await download.createReadStream();
  if (!stream) throw new Error("CSV export could not be read");
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const csv = Buffer.concat(chunks).toString("utf8");
  expect(csv).toContain('"Office Cash Box"');
  expect(csv).toContain('"250.00"');
  expect(csv).not.toContain("Home Custody");
});

test("acknowledges a pending cash distribution from the custody ledger", async ({ page }) => {
  const distribution = {
    id: "distribution-2",
    date: "2026-12-09T00:00:00.000Z",
    custodyId: "home",
    custodyName: "Home Custody",
    direction: "in",
    amountPaise: "10000",
    runningPaise: "0",
    reason: "distribution",
    reference: "receipt-2",
    handedTo: "Home Custodian",
    acknowledgement: null as string | null,
    state: "PENDING_ACKNOWLEDGEMENT",
  };
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{ id: "home", name: "Home Custody", balancePaise: "0" }] }),
  }));
  await page.route("**/api/custody/entries", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [distribution] }),
  }));
  await page.route("**/api/distributions/distribution-2/acknowledge", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ acknowledgement: "Received in full" });
    distribution.acknowledgement = "Received in full";
    distribution.state = "ACKNOWLEDGED";
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ acknowledged: true }) });
  });
  page.on("dialog", (dialog) => void dialog.accept("Received in full"));
  await page.goto("/#cash");
  await page.getByRole("button", { name: "Acknowledge" }).click();

  await expect(page.getByRole("status")).toHaveText("Cash distribution acknowledged.");
  await expect(page.getByText("acknowledged", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Acknowledge" })).toHaveCount(0);
});

test("creates a user and reveals the initial credentials once", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  const users = [{
    id: "owner-1",
    email: "owner@example.test",
    name: "Finance Owner",
    role: "OWNER",
    active: true,
    totpEnabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  }];
  await page.route("**/api/admin/users", async (route) => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      users.push({
        id: "user-2",
        email: String(submitted.email),
        name: String(submitted.name),
        role: String(submitted.role),
        active: true,
        totpEnabled: false,
        createdAt: "2026-12-12T00:00:00.000Z",
      });
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "user-2", totpRequired: true }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: users }) });
  });

  await page.goto("/#users");
  await expect(page.getByRole("heading", { name: "Users", exact: true })).toBeVisible();
  await page.getByLabel("Full name").fill("Accounts Teammate");
  await page.getByLabel("Email address").fill("accounts@example.test");
  await page.getByLabel("Access role").selectOption("ACCOUNTS");
  await page.getByRole("button", { name: "Create user" }).click();

  await expect(page.getByRole("status")).toContainText("Account created");
  await expect(page.getByText("Accounts Teammate")).toBeVisible();
  const initialPassword = await page.getByLabel("Initial password").inputValue();
  expect(initialPassword).toMatch(/^[a-f0-9]{48}$/);
  expect(submitted).toMatchObject({
    email: "accounts@example.test",
    name: "Accounts Teammate",
    role: "ACCOUNTS",
    password: initialPassword,
  });
  await expect(page.getByText("Setup required")).toBeVisible();
});

test("lets a signed-in user change their own password", async ({ page }) => {
  let submitted: Record<string, string> | undefined;
  await page.route("**/api/auth/password/change", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ changed: true }) });
  });
  await page.goto("/#dashboard");
  await page.getByRole("button", { name: "Change password" }).first().click();
  await page.getByLabel("Current password").fill("Current-Password-123");
  await page.getByLabel("New password", { exact: true }).fill("New-Strong-Password-456");
  await page.getByLabel("Confirm new password").fill("New-Strong-Password-456");
  await page.getByRole("button", { name: "Update password" }).click();

  await expect(page.getByRole("status")).toHaveText("Password changed successfully.");
  expect(submitted).toEqual({
    currentPassword: "Current-Password-123",
    newPassword: "New-Strong-Password-456",
  });

  await page.getByRole("button", { name: "Close" }).click();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("dialog", { name: "Change password" })).toBeVisible();
});

test("lets an Owner issue a temporary password to another user", async ({ page }) => {
  let submitted: Record<string, string> | undefined;
  await page.route("**/api/admin/users", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "user-1", email: "owner@example.test", name: "Finance Owner", role: "OWNER", active: true, totpEnabled: true, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "user-2", email: "accounts@example.test", name: "Accounts Teammate", role: "ACCOUNTS", active: true, totpEnabled: true, createdAt: "2026-01-02T00:00:00.000Z" },
    ] }),
  }));
  await page.route("**/api/admin/users/user-2/password", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ reset: true, id: "user-2" }) });
  });
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/#users");
  await page.getByRole("button", { name: "Reset password" }).click();

  await expect(page.getByRole("status")).toHaveText("Password reset for Accounts Teammate. Share the temporary password securely.");
  await expect(page.getByLabel("Temporary password")).toHaveValue(/^[a-f0-9]{48}$/);
  expect(submitted?.password).toMatch(/^[a-f0-9]{48}$/);
});

test("dark theme styles data panels and cards across workspace pages", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("swift-ledger-theme", "light"));
  await page.goto("/#vendors");
  await expect(page.getByRole("heading", { name: "Vendors" })).toBeVisible();
  await page.getByRole("button", { name: "Grid view" }).click();
  await page.getByRole("button", { name: "Dark mode" }).click();

  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(() => page.locator(".vendor-card").evaluate((element) => getComputedStyle(element).backgroundColor))
    .toBe("rgb(17, 29, 49)");
  await expect.poll(() => page.locator("body").evaluate((element) => getComputedStyle(element).backgroundColor))
    .toBe("rgb(12, 20, 35)");
});

test("opens mobile navigation as a drawer and closes after page selection", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#dashboard");

  const sidebar = page.locator(".app-sidebar");
  await expect(sidebar).toBeHidden();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Vendors" })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Home Custody", exact: true })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Office Cash Box", exact: true })).toBeVisible();
  await sidebar.getByRole("link", { name: "Vendors" }).click();

  await expect(page).toHaveURL(/#vendors$/);
  await expect(sidebar).toBeHidden();
  await expect(page.getByRole("heading", { name: "Vendors", exact: true })).toBeVisible();
});

test("opens focused Home and Office cash ledgers from navigation with working actions", async ({ page }) => {
  await page.route("**/api/cash-ledger/accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "home-ledger", ledgerId: "cash-home", name: "Home Custody", balancePaise: "400000", active: true },
      { id: "office-ledger", ledgerId: "cash-office", name: "Office Cash Box", balancePaise: "250000", active: true },
    ] }),
  }));
  await page.route("**/api/cash-ledger/accounts/*/entries**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      items: [],
      inTransit: [],
      openingBalancePaise: "0",
      closingBalancePaise: "0",
      total: 0,
    }),
  }));
  await page.goto("/#dashboard");

  await page.getByRole("link", { name: "Home Custody", exact: true }).click();
  await expect(page).toHaveURL(/#custody\/home$/);
  await expect(page.getByRole("heading", { name: "Home Custody", exact: true })).toBeVisible();
  await expect(page.getByRole("article").filter({ hasText: "Home Custody" })).toContainText("₹4,000");
  await expect(page.getByRole("article").filter({ hasText: "Office Cash Box" })).toHaveCount(0);
  await page.getByRole("button", { name: "Move or spend cash from Home Custody" }).click();
  const homeDialog = page.getByRole("dialog", { name: "Cash Distribution & Transfers" });
  await expect(homeDialog.getByLabel("Cash paid from")).toHaveValue("home-ledger");
  await homeDialog.getByRole("button", { name: "Close" }).click();

  await page.getByRole("link", { name: "Office Cash Box", exact: true }).click();
  await expect(page).toHaveURL(/#custody\/office$/);
  await expect(page.getByRole("heading", { name: "Office Cash Box", exact: true })).toBeVisible();
  await expect(page.getByRole("article").filter({ hasText: "Office Cash Box" })).toContainText("₹2,500");
  await page.getByRole("button", { name: "Move or spend cash from Office Cash Box" }).click();
  const officeDialog = page.getByRole("dialog", { name: "Cash Distribution & Transfers" });
  await expect(officeDialog.getByLabel("Cash paid from")).toHaveValue("office-ledger");
});

test("shows Home source trace and records a partial cash return", async ({ page }) => {
  let submittedReturn: Record<string, unknown> | undefined;
  await page.route("**/api/cash-ledger/accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "home-ledger", ledgerId: "cash-home", name: "Home Custody", balancePaise: "100000", active: true },
      { id: "office-ledger", ledgerId: "cash-office", name: "Office Cash Box", balancePaise: "0", active: true },
    ] }),
  }));
  await page.route("**/api/cash-ledger/accounts/*/entries**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      items: [{
        id: "cash-payment-1",
        date: "2026-12-10",
        type: "PAYMENT",
        direction: "out",
        amountPaise: "50000",
        runningPaise: "50000",
        purpose: "Site supplies",
        counterparty: "Site supplier",
        state: "ACKNOWLEDGED",
        sourceLots: [
          { sourceLabel: "Alpro cash receipt", utr: "UTR-EXCHANGE-1234" },
          { sourceLabel: "unattributed", utr: "UTR not linked" },
        ],
      }],
      inTransit: [],
      openingBalancePaise: "100000",
      closingBalancePaise: "100000",
      total: 1,
    }),
  }));
  await page.route("**/api/cash-movements/cash-payment-1/returns", async (route) => {
    submittedReturn = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "cash-return-1" }) });
  });
  await page.goto("/#custody/home");

  await expect(page.getByText("Alpro cash receipt · UTR-EXCHANGE-1234")).toBeVisible();
  await expect(page.getByText("unattributed · UTR not linked")).toBeVisible();
  await page.getByRole("button", { name: "Record return" }).click();
  const dialog = page.getByRole("dialog", { name: "Return cash against payment" });
  await dialog.getByLabel("Return amount (₹)").fill("200");
  await dialog.getByRole("button", { name: "Record return" }).click();

  await expect.poll(() => submittedReturn?.amountPaise).toBe(20000);
  expect(submittedReturn?.idempotencyKey).toEqual(expect.any(String));
});

test("allows an Owner to approve and reject reversal requests on screen", async ({ page }) => {
  const pending = [
    { id: "reversal-approve", entityType: "CustodyEntry", entityId: "cash-entry-1", reason: "Wrong account", createdAt: "2026-12-10T09:00:00.000Z", requesterName: "Accounts", requesterEmail: "accounts@example.test" },
    { id: "reversal-reject", entityType: "VendorLedgerEntry", entityId: "vendor-entry-2", reason: "Needs supporting evidence", createdAt: "2026-12-10T10:00:00.000Z", requesterName: "Accounts", requesterEmail: "accounts@example.test" },
  ];
  const decisions: Array<{ path: string; body: Record<string, unknown> }> = [];
  await page.route("**/api/approvals/reversals", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: pending }),
  }));
  await page.route("**/api/reversals/**", async (route) => {
    decisions.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "APPROVED" }) });
  });
  await page.addInitScript(() => { window.prompt = () => "Owner reviewed the reversal"; });
  await page.goto("/#approvals");

  await expect(page.getByRole("heading", { name: "Pending reversals" })).toBeVisible();
  await page.locator(".reversal-approval-list article").filter({ hasText: "cash-entry-1" })
    .getByRole("button", { name: "Approve reversal" }).click();
  await expect(page.getByRole("status")).toHaveText("Reversal approved and posted.");
  await page.locator(".reversal-approval-list article").filter({ hasText: "vendor-entry-2" })
    .getByRole("button", { name: "Reject" }).click();
  await expect(page.getByRole("status")).toHaveText("Reversal request rejected; balances were not changed.");
  expect(decisions).toEqual([
    { path: "/api/reversals/reversal-approve/approve", body: { reason: "Owner reviewed the reversal" } },
    { path: "/api/reversals/reversal-reject/reject", body: { reason: "Owner reviewed the reversal" } },
  ]);
});

test("lets Home acknowledge or reject in-transit cash", async ({ page }) => {
  const transitDecisions: string[] = [];
  await page.route("**/api/cash-ledger/accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "home-ledger", ledgerId: "cash-home", name: "Home Custody", balancePaise: "0", active: true },
      { id: "office-ledger", ledgerId: "cash-office", name: "Office Cash Box", balancePaise: "0", active: true },
    ] }),
  }));
  await page.route("**/api/cash-ledger/accounts/*/entries**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      items: [],
      inTransit: [
        { id: "transfer-1", movementId: "movement-1", sourceType: "CUSTODY_MOVEMENT", date: "2026-12-10", amountPaise: "5000", purpose: "Home cash", counterpartySnapshot: "Home custodian", fromAccount: "Office Cash Box", sourceLots: [{ sourceLabel: "Alpro cash receipt" }] },
        { id: "distribution-1", movementId: "movement-2", sourceType: "CASH_DISTRIBUTION", date: "2026-12-10", amountPaise: "3000", purpose: "Cash pool allocation", counterpartySnapshot: "Accounts", fromAccount: "Cash Pool", sourceLots: [{ sourceLabel: "unattributed" }] },
      ],
      openingBalancePaise: "0",
      closingBalancePaise: "0",
      total: 0,
    }),
  }));
  await page.route("**/api/custody/transfers/*/acknowledge", async (route) => {
    transitDecisions.push(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ acknowledged: true }) });
  });
  await page.route("**/api/distributions/*/reject", async (route) => {
    transitDecisions.push(new URL(route.request().url()).pathname);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rejected: true }) });
  });
  await page.addInitScript(() => { window.prompt = () => "Received in good order"; });
  await page.goto("/#custody/home");

  const transit = page.locator(".transit-panel");
  await expect(page.getByText("In transit (not spendable)")).toBeVisible();
  await expect(page.getByText("Alpro cash receipt")).toBeVisible();
  const transitCards = transit.locator(".transit-list article");
  await transitCards.nth(0).getByRole("button", { name: "Acknowledge" }).click();
  await transitCards.nth(1).getByRole("button", { name: "Reject" }).click();
  expect(transitDecisions).toEqual([
    "/api/custody/transfers/transfer-1/acknowledge",
    "/api/distributions/distribution-1/reject",
  ]);
});

test("records a vendor opening balance from the Vendors transaction dialog", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/vendors/vendor-1/opening-balance**", async (route) => {
    if (route.request().method() === "POST") {
      submitted = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "opening-1", state: "ACTIVE" }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ active: null, transfersSentPaise: "0", cashReceivedPaise: "0", currentBalancePaise: "0", priorEntryCount: 0 }),
    });
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Record Vendor Transaction" }).click();

  const dialog = page.getByRole("dialog", { name: "Opening Balance" });
  await expect(dialog.getByText("Vendor Opening Balance")).toBeVisible();
  await dialog.getByLabel("Vendor").selectOption("vendor-1");
  await dialog.getByLabel("Opening Amount (₹)").fill("5000");
  await expect(dialog.getByText("Vendor owes you ₹5,000")).toBeVisible();
  await dialog.getByRole("button", { name: "Record Opening Balance" }).click();

  await expect.poll(() => submitted?.amountPaise).toBe(500000);
  expect(submitted?.direction).toBe("TO_TAKE");
});

test("records an Office/Home transfer from Cash Distribution & Transfers", async ({ page }) => {
  const submitted: Array<Record<string, unknown>> = [];
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "home-ledger", name: "Home Custody", balancePaise: "400000" },
      { id: "office-ledger", name: "Office Cash Box", balancePaise: "250000" },
      { id: "cash-pool", name: "Cash Pool", balancePaise: "0" },
    ] }),
  }));
  await page.route("**/api/custody/entries", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/custody/transfers", async (route) => {
    submitted.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ linkedRecord: "transfer-1" }) });
  });
  await page.goto("/#cash");
  await page.getByRole("button", { name: "Cash Distribution & Transfers" }).click();

  const dialog = page.getByRole("dialog", { name: "Cash Distribution & Transfers" });
  await dialog.getByLabel("Amount to Pay (₹)").fill("2000");
  await dialog.getByRole("button", { name: "Record Transfer" }).click();

  await expect.poll(() => submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ fromCustodyId: "home-ledger", toCustodyId: "office-ledger", amountPaise: 200000 });

  await page.getByRole("article").filter({ hasText: "Office Cash Box" }).getByRole("button", { name: "Move or spend cash from Office Cash Box" }).click();
  const reverseDialog = page.getByRole("dialog", { name: "Cash Distribution & Transfers" });
  await expect(reverseDialog.getByLabel("Cash paid from")).toHaveValue("office-ledger");
  await reverseDialog.getByLabel("Amount to Pay (₹)").fill("500");
  await reverseDialog.getByRole("button", { name: "Record Transfer" }).click();
  await expect.poll(() => submitted).toHaveLength(2);
  expect(submitted[1]).toMatchObject({ fromCustodyId: "office-ledger", toCustodyId: "home-ledger", amountPaise: 50000 });
});

test("records cash paid from a custody ledger to an external place with purpose", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{ id: "office-ledger", name: "Office Cash Box", balancePaise: "250000" }] }),
  }));
  await page.route("**/api/custody/entries", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/custody/transfers", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ linkedRecord: "disbursement-1" }) });
  });
  await page.goto("/#cash");
  await page.getByRole("button", { name: "Cash Distribution & Transfers" }).click();

  const dialog = page.getByRole("dialog", { name: "Cash Distribution & Transfers" });
  await dialog.getByLabel("Movement type").selectOption("external");
  await dialog.getByLabel("Paid / handed to").fill("Project Site A");
  await dialog.getByLabel("Purpose").fill("Wages");
  await dialog.getByLabel("Amount to Pay (₹)").fill("1500");
  await dialog.getByRole("button", { name: "Record Cash Out" }).click();

  await expect.poll(() => submitted?.externalDestination).toBe("Project Site A");
  expect(submitted).toMatchObject({ fromCustodyId: "office-ledger", purpose: "Wages", amountPaise: 150000 });
  expect(submitted).not.toHaveProperty("toCustodyId");
});

test("records a manual vendor bill from Single Ledger Entry", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{ id: "office-ledger", name: "Office Cash Box", balancePaise: "0" }] }),
  }));
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/vendor-entries", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "vendor-entry-1" }) });
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Record Vendor Transaction" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Single Ledger Entry" }).click();

  const dialog = page.getByRole("dialog", { name: "Single Ledger Entry" });
  const form = dialog.locator("form.transaction-modal-form");
  await expect.poll(() => form.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => form.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(1);
  await dialog.getByLabel("Vendor", { exact: true }).selectOption("vendor-1");
  await dialog.getByLabel("Entry type").selectOption("VENDOR_BILL");
  await dialog.getByLabel("Amount (₹)").fill("1250.50");
  await dialog.getByLabel("Bill reference").fill("BILL-12");
  await dialog.getByRole("button", { name: "Record ledger entry" }).click();

  await expect.poll(() => submitted?.kind).toBe("VENDOR_BILL");
  expect(submitted?.amountPaise).toBe(125050);
  expect(submitted?.reference).toBe("BILL-12");
});

test("records a bank payment from Single Ledger Entry without selecting a company bank", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/exchanges", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "exchange-2" }) });
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Record Vendor Transaction" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Single Ledger Entry" }).click();
  const dialog = page.getByRole("dialog", { name: "Single Ledger Entry" });
  await dialog.getByLabel("Vendor", { exact: true }).selectOption("vendor-1");
  await dialog.getByLabel("Amount (₹)").fill("950");
  await dialog.getByLabel("UTR / reference").fill("UTR987654");
  await dialog.getByRole("button", { name: "Record ledger entry" }).click();

  await expect.poll(() => submitted?.amountPaise).toBe(95000);
  expect(submitted).not.toHaveProperty("bankAccountId");
});

test("downloads a filtered vendor statement and Excel reconciliation report", async ({ page }) => {
  const reportRequests: string[] = [];
  await page.route("**/api/vendors*", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{
      id: "vendor-1",
      name: "Example Supplier",
      phone: "9876543210",
      status: "ACTIVE",
      accountNoLast4: "1234",
      netPaise: "-1234500",
      statusText: "Vendor owes us ₹12,345",
      pendingDays: 2,
    }] }),
  }));
  await page.route("**/api/reports/**", async (route) => {
    const url = new URL(route.request().url());
    reportRequests.push(url.toString());
    const filename = url.pathname.includes("vendor-statement") ? "swift-vendor-statement.csv" : "swift-reconciliation.xlsx";
    await route.fulfill({
      status: 200,
      contentType: url.searchParams.get("format") === "xlsx"
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "text/csv",
      headers: { "Content-Disposition": `attachment; filename="${filename}"` },
      body: "report",
    });
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await page.getByLabel("Vendor").selectOption("vendor-1");
  await page.getByLabel("From").fill("2026-12-01");
  await page.getByLabel("To").fill("2026-12-10");

  const statementDownload = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download CSV" }).first().click();
  expect((await statementDownload).suggestedFilename()).toBe("swift-vendor-statement.csv");

  const reconciliationDownload = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download Excel" }).last().click();
  expect((await reconciliationDownload).suggestedFilename()).toBe("swift-reconciliation.xlsx");
  expect(reportRequests).toHaveLength(2);
  expect(reportRequests[0]).toContain("vendorId=vendor-1");
  expect(reportRequests[0]).toContain("from=2026-12-01");
  expect(reportRequests[0]).toContain("to=2026-12-10");
  expect(reportRequests[1]).toContain("format=xlsx");
});

test("assigns a manual vendor cash receipt to the selected custody ledger", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "home-ledger", name: "Home Custody", balancePaise: "0" },
      { id: "office-ledger", name: "Office Cash Box", balancePaise: "0" },
    ] }),
  }));
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/receipts", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "receipt-1" }) });
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Record Vendor Transaction" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Single Ledger Entry" }).click();

  const dialog = page.getByRole("dialog", { name: "Single Ledger Entry" });
  await dialog.getByLabel("Vendor", { exact: true }).selectOption("vendor-1");
  await dialog.getByLabel("Entry type").selectOption("CASH_RECEIPT");
  await dialog.getByLabel("Amount (₹)").fill("5000000");
  await dialog.getByLabel("Received by (cash ledger)").selectOption("home-ledger");
  await expect(dialog.getByText("The receipt will be credited immediately to Home Custody.")).toBeVisible();
  await dialog.getByRole("button", { name: "Record ledger entry" }).click();

  await expect.poll(() => submitted?.amountPaise).toBe(500000000);
  expect(submitted?.distributions).toEqual([
    { custodyId: "home-ledger", amountPaise: 500000000, handedTo: "Accounts" },
  ]);
});

test("records a barter exchange with a partially allocated receipt", async ({ page }) => {
  let submitted: {
    receipt?: {
      amountPaise: number;
      date: string;
      distributions: Array<{ custodyId: string; amountPaise: number; handedTo: string }>;
    };
  } | undefined;
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "office-ledger", name: "Office Cash Box", balancePaise: "0" },
      { id: "home-ledger", name: "Home Custody", balancePaise: "0" },
    ] }),
  }));
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [{ id: "bank-1", name: "Main account", bankName: "Swift Bank", accountNoLast4: "1234" }] }),
  }));
  await page.route("**/api/exchanges", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "exchange-1" }) });
  });
  await page.goto("/#vendors");
  await page.getByRole("button", { name: "Record Vendor Transaction" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Barter Swap & Cash Split" }).click();

  const dialog = page.getByRole("dialog", { name: "Barter Swap & Cash Split" });
  await dialog.locator("select").nth(0).selectOption("vendor-1");
  await dialog.locator("select").nth(1).selectOption("bank-1");
  await dialog.getByLabel("Paid to vendor (₹)").fill("1000");
  await dialog.getByLabel("UTR / bank reference").fill("UTR123456");
  await dialog.getByLabel("Cash received (₹)").fill("200");
  await dialog.getByLabel("Allocate to Office Cash Box (₹)").fill("100");
  await dialog.getByLabel("Allocate to Home Custody (₹)").fill("50");
  await dialog.getByRole("button", { name: "Save barter exchange" }).click();

  await expect.poll(() => submitted?.receipt?.amountPaise).toBe(20000);
  expect(submitted?.receipt?.date).toBeTruthy();
  expect(submitted?.receipt?.distributions).toEqual([
    { custodyId: "office-ledger", amountPaise: 10000, handedTo: "Accounts" },
    { custodyId: "home-ledger", amountPaise: 5000, handedTo: "Accounts" },
  ]);
});

test("shows vendor ledger balance summaries and actionable record buttons", async ({ page }) => {
  await page.route("**/api/vendors/vendor-1/ledger", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      vendor: {
        id: "vendor-1",
        name: "Example Supplier",
        status: "ACTIVE",
        accountNoLast4: "1234",
        phone: "9876543210",
        bankName: "Swift Bank",
        ifsc: "SWFT0000001",
        statusText: "Vendor owes us ₹2,000",
      },
      lines: [],
      runningPaise: "-200000",
      summary: {
        balancePaise: "-200000",
        bankPaidPaise: "40000",
        cashPaidPaise: "25000",
        vendorBillsPaise: "30000",
        cashReceivedPaise: "15000",
      },
    }),
  }));
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/bank-accounts", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.goto("/#vendor/vendor-1");

  await expect(page.getByRole("heading", { name: "Example Supplier" })).toBeVisible();
  await expect(page.locator(".vendor-accounting-summary")).toContainText("Vendor bills");
  await expect(page.locator(".vendor-accounting-summary")).toContainText("Cash paid");
  await expect(page.locator(".vendor-accounting-summary")).toContainText("₹2,000");
  await page.getByRole("button", { name: "Record cash" }).click();
  await expect(page.getByRole("dialog", { name: "Single Ledger Entry" })).toBeVisible();
});

test("uploads and views proof for a vendor ledger entry", async ({ page }) => {
  let uploaded = false;
  let uploadContentType = "";
  await page.route("**/api/vendors/vendor-1/ledger", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      vendor: { id: "vendor-1", name: "Example Supplier", status: "ACTIVE", accountNoLast4: null, phone: null, statusText: "Settled" },
      lines: [{ id: "transfer-1", type: "TRANSFER", date: "2026-12-10", amountPaise: "2500", utr: "UTR-PROOF", state: "POSTED", isReversal: false, runningPaise: "-2500" }],
      runningPaise: "-2500",
      summary: { balancePaise: "-2500", bankPaidPaise: "2500", cashPaidPaise: "0", vendorBillsPaise: "0", cashReceivedPaise: "0" },
    }),
  }));
  await page.route("**/api/proofs*", async (route) => {
    if (route.request().method() === "POST") {
      uploaded = true;
      uploadContentType = route.request().headers()["content-type"];
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ id: "proof-1" }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: uploaded ? [{
        id: "proof-1",
        originalName: "bank-proof.pdf",
        entityLabel: "UTR-PROOF",
        entryDate: "2026-12-10",
        amountPaise: "2500",
        sizeBytes: 32,
        downloadUrl: "/api/proofs/proof-1/file",
      }] : [] }),
    });
  });
  await page.route("**/api/proofs/proof-1/file", (route) => route.fulfill({
    status: 200,
    contentType: "application/pdf",
    body: "%PDF-1.7\nproof",
  }));
  await page.goto("/#vendor/vendor-1");
  await page.getByRole("button", { name: "Proofs", exact: true }).click();
  await page.getByLabel("Ledger entry").selectOption("transfer-1");
  await page.locator('input[type="file"]').setInputFiles({
    name: "bank-proof.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.7\nproof"),
  });
  await page.getByRole("button", { name: "Upload proof" }).click();
  await expect(page.getByText("bank-proof.pdf")).toBeVisible();
  expect(uploaded).toBe(true);
  expect(uploadContentType).toContain("multipart/form-data");
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("link", { name: "View" }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(/\/api\/proofs\/proof-1\/file$/);
});

test("adds vendor bank details after vendor creation", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/vendors/vendor-1/ledger", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      vendor: {
        id: "vendor-1",
        name: "Example Supplier",
        status: "ACTIVE",
        accountNoLast4: null,
        phone: "9876543210",
        bankHolder: null,
        bankName: null,
        ifsc: null,
        statusText: "Settled",
      },
      lines: [],
      runningPaise: "0",
      summary: { balancePaise: "0", bankPaidPaise: "0", cashPaidPaise: "0", vendorBillsPaise: "0", cashReceivedPaise: "0" },
    }),
  }));
  await page.route("**/api/vendors/vendor-1/bank-details", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "vendor-bank-1", accountNoLast4: "9012" }) });
  });
  await page.goto("/#vendor/vendor-1");
  await page.getByRole("button", { name: "Add bank details" }).click();
  const dialog = page.getByRole("dialog", { name: "Add bank details" });
  await dialog.getByLabel("Account holder").fill("Example Holder");
  await dialog.getByLabel("Bank name").fill("Example Bank");
  await dialog.getByLabel("Account number").fill("123456789012");
  await dialog.getByLabel("IFSC").fill("ABCD0123456");
  await dialog.getByRole("button", { name: "Save bank details" }).click();

  await expect.poll(() => submitted?.accountNo).toBe("123456789012");
  expect(submitted).toMatchObject({ bankHolder: "Example Holder", bankName: "Example Bank", ifsc: "ABCD0123456" });
});

test("allocates existing unallocated cash to Office and Home", async ({ page }) => {
  let submitted: Record<string, unknown> | undefined;
  await page.route("**/api/dashboard/summary**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ...summary, unallocatedPaise: "50000" }),
  }));
  await page.route("**/api/custody", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [
      { id: "office-ledger", name: "Office Cash Box", balancePaise: "0" },
      { id: "home-ledger", name: "Home Custody", balancePaise: "0" },
    ] }),
  }));
  await page.route("**/api/custody/entries", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ items: [] }),
  }));
  await page.route("**/api/cash-pool/split", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ allocatedPaise: "30000" }) });
  });
  await page.goto("/#cash");
  await page.getByRole("button", { name: "Cash Distribution & Transfers" }).click();

  const dialog = page.getByRole("dialog", { name: "Cash Distribution & Transfers" });
  await dialog.getByRole("button", { name: "Split Unallocated Pool" }).click();
  await dialog.getByLabel("Allocate to Office Cash Box (₹)").fill("200");
  await dialog.getByLabel("Allocate to Home Custody (₹)").fill("100");
  await dialog.getByRole("button", { name: "Allocate cash" }).click();

  await expect.poll(() => submitted?.allocations).toEqual([
    { custodyId: "office-ledger", amountPaise: 20000 },
    { custodyId: "home-ledger", amountPaise: 10000 },
  ]);
});
