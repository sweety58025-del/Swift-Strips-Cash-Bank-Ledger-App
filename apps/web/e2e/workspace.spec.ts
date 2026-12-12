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
  recentActivity: [],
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

test("explains when exchange dropdown data is missing from the connected database", async ({ page }) => {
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
  await expect(page.getByText("An Owner must configure a company bank account before exchanges can be recorded.")).toBeVisible();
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
    body: JSON.stringify({ items: [{ id: "office", name: "Office Cash Box" }, { id: "home", name: "Home Custody" }] }),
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
  await page.getByLabel("Office distribution (₹)").fill("50");
  await page.getByRole("button", { name: "Review and save" }).click();

  await expect(page.getByRole("status")).toHaveText("Exchange saved successfully.");
  expect(submitted).toMatchObject({
    vendorId: "vendor-1",
    amountPaise: 10000,
    receipt: { amountPaise: 5000, distributions: [{ custodyId: "office", amountPaise: 5000 }] },
  });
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
  await sidebar.getByRole("link", { name: "Vendors" }).click();

  await expect(page).toHaveURL(/#vendors$/);
  await expect(sidebar).toBeHidden();
  await expect(page.getByRole("heading", { name: "Vendors", exact: true })).toBeVisible();
});
