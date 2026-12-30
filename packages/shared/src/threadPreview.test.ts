import { expect, it } from "vite-plus/test";
import { cleanThreadTitle, threadProgress } from "./threadPreview.ts";

it("keeps the task in Chinese and English after stripping context and delegated labels", () => {
  expect(
    cleanThreadTitle(
      "[Image: a.png]\n<t6_context>hidden\npaths</t6_context>\n<user_request># **修复** `导出`</user_request>",
    ),
  ).toBe("修复 导出");
  expect(cleanThreadTitle("Implement Issue 2 (UI): [Fix exports](https://example.org)")).toBe(
    "Fix exports",
  );
  expect(cleanThreadTitle("Research: Compare worker synchronization", 24)).toBe(
    "Compare worker...",
  );
});

it("skips fenced output and generic completion text before the actual result", () => {
  expect(threadProgress("## Release notes\n\n- **Export** works again. Next step.")).toBe(
    "Export works again.",
  );
  expect(
    threadProgress(
      "已完成并提交，工作树干净。\n```sh\ngit status\n```\n- **0.4.0** 已上线。待复测。",
    ),
  ).toBe("0.4.0 已上线。");
});
