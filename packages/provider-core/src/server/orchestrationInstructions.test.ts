import { assert, describe, it } from "@effect/vitest";

import {
  stripT6PromptInstructions,
  T6_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T6_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T6_CODE_ORCHESTRATION_INSTRUCTIONS,
  t6AcpPromptWithInstructions,
  t6OrchestrationPrompt,
  t6OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("Project orchestration", () => {
  it("routes ACP, Cursor and OpenCode coordinators through project workers", () => {
    const state = {
      hasT6Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      interactionMode: "default",
      projectRole: "coordinator",
    } as const;
    const prompts = [
      t6AcpPromptWithInstructions({
        prompt: "Investigate",
        state,
        previousState: { ...state, projectRole: "worker" },
      }),
      t6OrchestrationPrompt({
        ...state,
        prompt: "Investigate",
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
      }),
      t6OrchestrationSystemPrompt(true, false, false, state.projectRole)!,
    ];
    for (const prompt of prompts) {
      assert.include(prompt, "never execute substantive work yourself");
      assert.include(prompt, "NEVER use provider-native subagent tools");
      assert.include(prompt, "Check `t6_project_workers_status` first");
      assert.include(prompt, "Continue existing workstreams with `t6_thread_send`");
      assert.include(prompt, "`delegate_task` only for new independent workstreams");
      assert.notInclude(prompt, "a new `delegate_task` by default");
      assert.notInclude(prompt, "use your native tool");
      assert.notInclude(prompt, "Ordinary coding tasks need no Workmoor tools");
      assert.notInclude(prompt, "Fix small findings yourself");
    }
    assert.equal(
      t6OrchestrationSystemPrompt(true, false, false, "worker"),
      T6_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
  });

  it("strips worker runtime suffixes while retaining quoted blocks", () => {
    const runtime = buildRuntimeInstructions({
      harness: "ACP",
      runtimePolicy: {
        cwd: null,
        projectRole: "worker",
        projectContextPrompt: "<project_context>Shared</project_context>",
      },
    });
    assert.equal(stripT6PromptInstructions("Continue." + runtime), "Continue.");
    assert.equal(
      stripT6PromptInstructions("Continue." + runtime.replace("Workmoor", "T6 Code")),
      "Continue.",
    );
    assert.equal(stripT6PromptInstructions(runtime + " Explain."), runtime + " Explain.");
  });
});

describe("Workmoor device instructions", () => {
  it.each([
    ["device", "## Workmoor devices"],
    ["browser", "## Workmoor browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t6OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT6Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T6_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T6_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t6OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t6OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t6OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T6_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t6OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT6Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T6_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT6Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t6AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t6AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Workmoor browser"), hasBrowserTools);
      assert.equal(
        t6AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t6AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Workmoor browser",
      );
    }
    assert.include(withDevices, T6_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t6AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t6AcpPromptWithInstructions({ prompt: "Hi.", state }), "## Workmoor devices");
    const withProxy = t6AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t6AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("strips echoed Workmoor prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t6AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT6Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT6PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");

    const wrappedWithEmbeddedClosingTag = t6AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT6Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT6PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT6PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT6PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT6PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT6PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT6PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedInline = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
    })} Why does it say that?`;
    assert.equal(stripT6PromptInstructions(quotedInline), quotedInline);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT6PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t6OrchestrationPrompt({
      prompt: "Run tests.",
      hasT6Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT6PromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <t6_code_instructions> show up in chat?";
    assert.equal(stripT6PromptInstructions(prose), prose);
  });
});
