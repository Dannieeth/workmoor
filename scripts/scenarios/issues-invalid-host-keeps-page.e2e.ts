import { expect } from "e2e";

import { test, WEB } from "./t6.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ t6, app, browser }) => {
  await t6.project("demo");
  await t6.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
