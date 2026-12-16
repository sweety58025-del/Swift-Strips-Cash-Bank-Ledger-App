import { test, expect } from "playwright/test";
import type { Page, Route } from "playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const fakeQr = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 21 21'%3E%3Cpath fill='white' d='M0 0h21v21H0z'/%3E%3Cpath fill='black' d='M1 1h7v7H1zm2 2v3h3V3zm10-2h7v7h-7zm2 2v3h3V3zM1 13h7v7H1zm2 2v3h3v-3zm8-4h3v3h-3zm4 0h5v3h-5zm-4 5h3v3h-3zm5-1h4v4h-4z'/%3E%3C/svg%3E";
const resetSummary = {
  asOf: "2026-12-10T00:00:00.000Z",
  vendorsOweUsPaise: "0",
  weOweVendorsPaise: "0",
  officePaise: "0",
  homePaise: "0",
  unallocatedPaise: "0",
  exchangesThisMonth: "0",
  vendorPositions: [],
  needsAttention: { undistributedReceipts: "0", openApprovals: "0", disputedVendors: "0", missingProofs: "0", backdatedEntries: "0", dayNotClosed: "0" },
  recentActivity: [],
  oldestPendingBalanceDays: 0,
  trends: [],
  cashDestinations: [],
  recentExchanges: [],
};

async function setJson(route: Route, status: number, body: unknown) {
  await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function openSignIn(page: Page, theme = "light", expired = false) {
  await page.addInitScript(({ themeValue, hadSession }) => {
    localStorage.setItem("swift-ledger-theme", themeValue);
    if (hadSession) {
      sessionStorage.setItem("swift-ledger-had-session", "true");
      sessionStorage.setItem("swift-ledger-last-email", "finance@example.test");
    }
  }, { themeValue: theme, hadSession: expired });
  await page.goto("/?state=sign-in");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
}

async function submitCredentials(page: Page) {
  await page.getByLabel("Work email").fill("finance@example.test");
  await page.locator("#login-password").fill("not-a-real-password");
  await page.getByRole("button", { name: "Sign in" }).click();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth/me", (route) => setJson(route, 401, { error: "Authentication required" }));
  await page.route("**/api/dashboard/summary**", (route) => setJson(route, 200, resetSummary));
});

test("keeps the sign-in page within the viewport on desktop and mobile", async ({ page }) => {
  for (const viewport of [
    { width: 320, height: 568 },
    { width: 360, height: 640 },
    { width: 375, height: 667 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 667, height: 375 },
    { width: 844, height: 390 },
    { width: 768, height: 600 },
    { width: 768, height: 900 },
    { width: 1024, height: 600 },
    { width: 1024, height: 768 },
    { width: 1280, height: 720 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(viewport);
    await openSignIn(page);
    const dimensions = await page.evaluate(() => ({
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      documentHeight: document.documentElement.scrollHeight,
      documentWidth: document.documentElement.scrollWidth,
      content: [...document.querySelectorAll(".auth-card,.auth-form-content,.auth-form-topbar,.auth-form-footer,.auth-brand-panel,.auth-brand-content,.auth-brand-message,.auth-trust-list,.auth-preview-card,.auth-brand-foot,.auth-mobile-brand,.auth-brand-lockup,.auth-brand-mark")]
        .map((element) => {
          const { top, bottom, left, right, height, width } = element.getBoundingClientRect();
          return { name: element.className, top, bottom, left, right, visible: height > 0 && width > 0 && getComputedStyle(element).visibility !== "hidden" };
        }),
      visibleBrandCount: [...document.querySelectorAll(".auth-brand-lockup")].filter((element) => {
        const { width, height } = element.getBoundingClientRect();
        return width > 0 && height > 0 && getComputedStyle(element).visibility !== "hidden";
      }).length,
      visibleBrandText: [...document.querySelectorAll(".auth-brand-lockup")].find((element) => {
        const { width, height } = element.getBoundingClientRect();
        return width > 0 && height > 0 && getComputedStyle(element).visibility !== "hidden";
      })?.innerText?.replace(/\s+/g, " ").trim(),
      visibleLogoCount: [...document.querySelectorAll(".auth-brand-mark")].filter((element) => {
        const { width, height } = element.getBoundingClientRect();
        return width > 0 && height > 0 && getComputedStyle(element).visibility !== "hidden";
      }).length,
      legalNameCount: document.body.innerText.match(/Swift Strips India\s+Private Limited/g)?.length ?? 0,
    }));
    expect(dimensions.visibleBrandCount, "only one company title should be visible").toBe(1);
    expect(dimensions.visibleLogoCount, "only one company logo should be visible").toBe(1);
    expect(dimensions.visibleBrandText).toBe("Swift Strips India Private Limited · Cash Ledger");
    expect(dimensions.legalNameCount, "show the legal company name only in the top-left title").toBe(1);
    expect(dimensions.documentWidth, `horizontal overflow at ${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(dimensions.viewportWidth);
    expect(
      dimensions.content.filter((element) => element.visible).every((element) =>
        element.top >= 0 && element.bottom <= (viewport.height >= 667 ? dimensions.viewportHeight : dimensions.documentHeight + 1)
        && element.left >= 0 && element.right <= dimensions.viewportWidth),
      `auth content is clipped at ${viewport.width}x${viewport.height}`,
    ).toBe(true);
    if (viewport.height >= 667) {
      expect(dimensions.documentHeight, `unnecessary vertical overflow at ${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(dimensions.viewportHeight);
    } else {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const footers = await page.evaluate(() => [...document.querySelectorAll(".auth-form-footer,.auth-brand-foot")]
        .filter((element) => {
          const { width, height } = element.getBoundingClientRect();
          return width > 0 && height > 0;
        })
        .map((element) => {
          const { top, bottom } = element.getBoundingClientRect();
          return { top, bottom };
        }));
      expect(footers.length).toBeGreaterThan(0);
      expect(footers.every(({ top, bottom }) => top >= 0 && bottom <= viewport.height), `footer is clipped at ${viewport.width}x${viewport.height}`).toBe(true);
    }
    const brandBounds = await page.locator(".auth-brand-lockup:visible").boundingBox();
    expect(brandBounds?.x, "company brand must remain at the top-left").toBeLessThan(viewport.width / 3);
    expect(brandBounds?.y, "company brand must remain at the top").toBeLessThan(viewport.height / 4);
  }
});

test("shows generic credential errors and no vendor data", async ({ page }) => {
  await page.route("**/api/auth/login", (route) => setJson(route, 401, { error: "Invalid credentials" }));
  await openSignIn(page);
  await expect(page.getByText("A K Metal Works")).toHaveCount(0);
  await expect(page.getByText("BAHETI RECYCLING INDUSTRIES LIMITED")).toHaveCount(0);
  await submitCredentials(page);
  await expect(page.getByRole("alert")).toContainText("Email or password is incorrect.");
  await page.getByRole("button", { name: "Forgot password?" }).click();
});

test("verifies and auto-submits a pasted six-digit code", async ({ page, context }) => {
  let loggedIn = false;
  await page.unroute("**/api/auth/me");
  await page.route("**/api/auth/me", (route) => {
    return loggedIn
      ? setJson(route, 200, { id: "test-user", email: "finance@example.test", name: "Test User", role: "ACCOUNTS" })
      : setJson(route, 401, { error: "Authentication required" });
  });
  await page.route("**/api/auth/login", (route) => setJson(route, 200, { requiresTotp: true, challenge: "test-challenge" }));
  await page.route("**/api/auth/totp", async (route) => {
    loggedIn = true;
    await setJson(route, 200, { authenticated: true });
  });
  await page.route("**/api/dashboard/summary**", (route) => setJson(route, 200, resetSummary));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openSignIn(page);
  await submitCredentials(page);
  const code = page.locator("#totp-code");
  await expect(code).toBeFocused();
  await page.evaluate(() => navigator.clipboard.writeText("123456"));
  await code.press("Control+V");
  await expect(page.getByRole("heading", { name: "Ledger overview" })).toBeVisible();
});

test("clears a rejected TOTP code and shows retry information", async ({ page }) => {
  await page.route("**/api/auth/login", (route) => setJson(route, 200, { requiresTotp: true, challenge: "test-challenge" }));
  await page.route("**/api/auth/totp", (route) => setJson(route, 401, { error: "Invalid TOTP code", attemptsRemaining: 2 }));
  await openSignIn(page);
  await submitCredentials(page);
  const code = page.locator("#totp-code");
  await code.fill("123456");
  await expect(page.getByText("That code didn’t work. Try again.")).toBeVisible();
  await expect(code).toHaveValue("");
  await expect(page.getByText("2 attempts remaining before a temporary lockout.")).toBeVisible();
});

test("displays the lockout timer returned by the API", async ({ page }) => {
  await page.route("**/api/auth/login", (route) => setJson(route, 429, { error: "Too many attempts. Try again later.", retryAfterSeconds: 90 }));
  await openSignIn(page);
  await submitCredentials(page);
  await expect(page.getByRole("heading", { name: "Sign-in temporarily locked" })).toBeVisible();
  await expect(page.locator(".auth-countdown strong")).toHaveText("01:30");
});

test("preserves email and shows the session-expired notice", async ({ page }) => {
  await openSignIn(page, "light", true);
  await expect(page.getByRole("alert")).toContainText("You were signed out after 15 minutes of inactivity.");
  await expect(page.getByLabel("Work email")).toHaveValue("finance@example.test");
});

test("submits a password reset request with neutral confirmation", async ({ page }) => {
  await page.route("**/api/auth/password-reset-request", (route) => setJson(route, 202, { accepted: true }));
  await openSignIn(page);
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByLabel("Work email").fill("finance@example.test");
  await page.getByRole("button", { name: "Send reset instructions" }).click();
  await expect(page.getByRole("heading", { name: "Request received" })).toBeVisible();
  await expect(page.getByText(/queued for your workspace Owner/)).toBeVisible();
});

test("supports keyboard-only sign in", async ({ page }) => {
  await page.route("**/api/auth/login", (route) => setJson(route, 401, { error: "Invalid credentials" }));
  await openSignIn(page);
  await page.keyboard.type("finance@example.test");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.type("not-a-real-password");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Email or password is incorrect.");
});

test("captures all auth states at the required sizes and themes", async ({ browser }) => {
  const output = resolve(process.cwd(), "../../docs/screens/auth/after");
  await mkdir(output, { recursive: true });

  for (const width of [1440, 1024, 768, 375]) {
    for (const theme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme });
      const page = await context.newPage();
      await page.route("**/api/auth/me", (route) => setJson(route, 401, { error: "Authentication required" }));

      const capture = async (name: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.screenshot({
          path: resolve(output, `${name}-${width}-${theme}.png`),
          fullPage: true,
          animations: "disabled",
          style: name === "recovery-codes" ? ".auth-recovery-code { color: transparent !important; }" : undefined,
        });
      };

      await page.addInitScript((themeValue) => localStorage.setItem("swift-ledger-theme", themeValue), theme);
      await page.route("**/api/auth/login", (route) => setJson(route, 200, { requiresTotp: true, challenge: "screenshot-challenge" }));
      await page.goto("/?state=sign-in");
      await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      await capture("sign-in");

      await submitCredentials(page);
      await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
      await capture("two-factor");

      await page.route("**/api/auth/login", (route) => setJson(route, 200, { requiresSetup: true, challenge: "setup-challenge" }));
      await page.route("**/api/auth/totp/setup", (route) => setJson(route, 200, { secret: "TESTSECRET123", uri: "otpauth://totp/test", qrCode: fakeQr }));
      await page.goto("/?state=setup");
      await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      await submitCredentials(page);
      await expect(page.getByRole("heading", { name: "Set up two-factor" })).toBeVisible();
      await capture("two-factor-setup");

      await page.route("**/api/auth/totp/enable", (route) => setJson(route, 200, {
        authenticated: true,
        recoveryCodes: ["ABC12345", "DEF67890", "GHI12345", "JKL67890", "MNO12345", "PQR67890", "STU12345", "VWX67890", "YZ123456", "A1B2C3D4"],
      }));
      await page.locator("#setup-code").fill("123456");
      await page.getByRole("button", { name: "Enable two-factor authentication" }).click();
      await expect(page.getByRole("heading", { name: "Save your recovery codes" })).toBeVisible();
      await capture("recovery-codes");

      await page.goto("/?state=forgot");
      await page.getByRole("button", { name: "Forgot password?" }).click();
      await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
      await capture("forgot-password");

      await page.route("**/api/auth/login", (route) => setJson(route, 429, { error: "Too many attempts.", retryAfterSeconds: 90 }));
      await page.goto("/?state=locked");
      await submitCredentials(page);
      await expect(page.getByRole("heading", { name: "Sign-in temporarily locked" })).toBeVisible();
      await capture("locked-out");

      await page.route("**/api/auth/login", (route) => route.abort());
      await page.goto("/?state=error");
      await submitCredentials(page);
      await expect(page.getByText(/Unable to reach the sign-in service/)).toBeVisible();
      await capture("error");

      await page.addInitScript(() => sessionStorage.setItem("swift-ledger-had-session", "true"));
      await page.goto("/?state=expired");
      await expect(page.getByText(/15 minutes of inactivity/)).toBeVisible();
      await capture("session-expired");
      await context.close();
    }
  }
});
