/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t6.ts";

test(
  "Pasting a padded website link keeps its thread URL label",
  WEB,
  async ({ t6, app, browser, screen }) => {
    const project = await t6.project("demo");
    const linked = await t6.thread({
      project,
      title: "Release checklist",
      messages: ["Draft the checklist"],
    });
    const target = await t6.thread({ project, title: "Release notes", messages: ["Start"] });
    await t6.open(target);
    const composer = screen.getByRole("textbox");
    await composer.tap();

    await browser.evaluate((threadId) => {
      const environment = window.location.pathname.split("/")[1];
      const href = `https://app.example.com/threads/${environment}/${encodeURIComponent(threadId)}`;
      const clipboardData = new DataTransfer();
      clipboardData.setData(
        "text/plain",
        `See [${href}]( https://example.com "Example") and ${href}`,
      );
      const editor = document.activeElement;
      if (!editor?.matches('[contenteditable="true"]')) throw new Error("Composer is not focused");
      return editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    }, linked.threadId);

    const chip = composer.getByText("Release checklist", { exact: true });
    await chip.first().waitFor();
    await app.screenshot("pasted-website-link");
    await expect(chip).toHaveCount(1);
    await expect(composer.getByText(/\[https:\/\/app\.t6\.codes\/threads\//)).toBeVisible();
  },
);
