import { AgentLoop } from "../../runtime/agent-loop.js";
import { DirectHttpLLMClient, type LLMClient } from "../../runtime/llm-client.js";
import type {
  AgentHarness,
  HarnessExecutionContext,
  HarnessExecutionResult,
} from "../types.js";

/**
 * Default in-process execution harness powered by AgentLoop + LLMClient.
 */
export class BuiltinLoopHarness implements AgentHarness {
  readonly kind = "builtin_loop" as const;
  private readonly loop: AgentLoop;

  constructor(llmClient: LLMClient = new DirectHttpLLMClient()) {
    this.loop = new AgentLoop(llmClient);
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    return this.loop.execute(ctx);
  }
}
