import { expect } from "e2e";

import { test, WEB } from "./t6.ts";

test("A response fork gets its title in the app's language", WEB, async ({ t6, app, screen }) => {
  const project = await t6.project("demo");
  const thread = await t6.thread({ project, title: "Notizen", messages: ["first"] });
  await t6.open("/settings/general");
  await screen.getByLabel("Language", { exact: true }).tap({ timeout: 120_000 });
  await screen.getByText("Deutsch", { exact: true }).tap();
  await screen.getByLabel("Sprache", { exact: true }).waitFor();

  await t6.open(thread);
  await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
  await screen.getByRole("button", "Ab dieser Antwort forken").first().tap();
  const forkActions = screen.getByRole("button", "Thread-Aktionen für Fork von Notizen");

  await app.screenshot("german-fork-title");
  await expect(forkActions).toBeVisible();
});
