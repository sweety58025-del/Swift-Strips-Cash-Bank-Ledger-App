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
  await page.route("**/api/dashboard/summary", (route) => route.fulfill({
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

  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByText("Example Supplier")).toBeVisible();
  await expect(page.getByText("₹12,345").first()).toBeVisible();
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
