import type { CloudRunnerEndpointConfig } from "../../config/schema.js";
import {
  AgentAbortError,
  type AgentHarness,
  type HarnessExecutionContext,
  type HarnessExecutionResult,
} from "../types.js";

export interface CloudRunnerTransport {
  execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult>;
}

export class CloudRunnerNotConfiguredError extends Error {
  constructor(role: string) {
    super(
      `CloudRunnerHarness is reserved for remote runner execution, but no endpoint or CloudRunnerTransport is configured for role="${role}". Configure models.defaults.cloud_runner.endpoint (or roles.${role}.cloud_runner.endpoint) or inject a CloudRunnerTransport.`,
    );
    this.name = "CloudRunnerNotConfiguredError";
  }
}

export interface CloudRunnerHarnessOptions {
  defaultConfig?: CloudRunnerEndpointConfig;
  transport?: CloudRunnerTransport;
  fetchImpl?: typeof fetch;
}

/**
 * Reserved extension point for Cloud / Remote Runner execution backends.
 * Supports either an injected CloudRunnerTransport or HTTP JSON dispatch when an endpoint is configured.
 */
export class CloudRunnerHarness implements AgentHarness {
  readonly kind = "cloud_runner" as const;
  private readonly defaultConfig?: CloudRunnerEndpointConfig;
  private readonly transport?: CloudRunnerTransport;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CloudRunnerHarnessOptions = {}) {
    this.defaultConfig = options.defaultConfig;
    this.transport = options.transport;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult> {
    if (ctx.signal.aborted) {
      throw new AgentAbortError(
        ctx.signal.reason instanceof Error
          ? ctx.signal.reason.message
          : String(ctx.signal.reason || "cloud_runner session aborted"),
      );
    }

    if (this.transport) {
      return this.transport.execute(ctx);
    }

    const endpoint = ctx.cloudRunnerConfig?.endpoint ?? this.defaultConfig?.endpoint;
    if (!endpoint) {
      throw new CloudRunnerNotConfiguredError(ctx.role);
    }

    const startedAt = Date.now();
    const apiKey = ctx.cloudRunnerConfig?.api_key ?? this.defaultConfig?.api_key;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.defaultConfig?.headers ?? {}),
      ...(ctx.cloudRunnerConfig?.headers ?? {}),
    };
    if (apiKey && !headers.authorization) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const response = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: ctx.signal,
      body: JSON.stringify({
        sessionId: ctx.sessionId,
        agentId: ctx.agentId,
        role: ctx.role,
        displayName: ctx.displayName,
        model: ctx.model,
        budgets: ctx.budgets,
        toolPolicy: ctx.toolPolicy,
        defaultSkills: ctx.defaultSkills,
        workspaceRoot: ctx.workspaceRoot,
        systemPrompt: ctx.systemPrompt,
        messages: ctx.messages,
        jsonSchema: ctx.jsonSchema,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `CloudRunnerHarness HTTP ${response.status}: ${body.slice(0, 500)}`,
      );
    }

    const data = (await response.json()) as Partial<HarnessExecutionResult>;
    const usage = data.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    const text = String(data.text ?? "");
    if (text) {
      ctx.onTextDelta?.(text);
    }

    return {
      text,
      harness: "cloud_runner",
      model: String(data.model || ctx.model || "cloud-runner"),
      finishReason: data.finishReason ?? "stop",
      toolTrace: Array.isArray(data.toolTrace) ? data.toolTrace : [],
      usage: {
        inputTokens: Number(usage.inputTokens || 0),
        outputTokens: Number(usage.outputTokens || 0),
        thinkingTokens: usage.thinkingTokens,
        cacheReadTokens: usage.cacheReadTokens,
        totalTokens: Number(
          usage.totalTokens ||
            Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0),
        ),
      },
      durationMs: data.durationMs ?? Date.now() - startedAt,
      sessionId: ctx.sessionId,
      harnessSessionId: data.harnessSessionId ?? data.sessionId,
    };
  }
}
