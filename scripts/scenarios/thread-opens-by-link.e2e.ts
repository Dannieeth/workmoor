import { expect } from "e2e";

import { test, WEB } from "./t6.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ t6, app, screen }) => {
    const project = await t6.project("demo");
    const thread = await t6.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await t6.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
