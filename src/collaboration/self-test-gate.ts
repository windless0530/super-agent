export interface SelfTestCaseResult {
  name: string;
  command: string;
  exitCode: number;
  outputPreview?: string;
}

export interface SelfTestHandoff {
  specVersion: string; // must match frozen spec-lock.md SHA-256
  branch: string;
  commitSha: string;
  testCases: SelfTestCaseResult[];
  previewRequired: boolean;
  previewUrl?: string;
  previewPort?: number;
  notes?: string;
}

export interface SelfTestGateResult {
  passed: boolean;
  reasons: string[];
  probeStatus?: number;
}

export function isLocalOnlyUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.endsWith(".local")
    );
  } catch {
    return true;
  }
}

export function parseSelfTestHandoff(rawText: string): SelfTestHandoff | null {
  const jsonBlocks = Array.from(rawText.matchAll(/```json\s*([\s\S]*?)```/gi));
  for (let i = jsonBlocks.length - 1; i >= 0; i -= 1) {
    try {
      const obj = JSON.parse(jsonBlocks[i][1]);
      if (obj && typeof obj === "object" && ("specVersion" in obj || "testCases" in obj)) {
        return {
          specVersion: String(obj.specVersion || ""),
          branch: String(obj.branch || ""),
          commitSha: String(obj.commitSha || ""),
          testCases: Array.isArray(obj.testCases)
            ? obj.testCases.map((tc: any) => ({
                name: String(tc.name || "unnamed"),
                command: String(tc.command || ""),
                exitCode: Number(tc.exitCode ?? -1),
                outputPreview: tc.outputPreview ? String(tc.outputPreview).slice(0, 300) : undefined,
              }))
            : [],
          previewRequired: Boolean(obj.previewRequired),
          previewUrl: obj.previewUrl ? String(obj.previewUrl) : undefined,
          previewPort: obj.previewPort ? Number(obj.previewPort) : undefined,
          notes: obj.notes ? String(obj.notes) : undefined,
        };
      }
    } catch {
      // continue searching
    }
  }
  return null;
}

export async function verifySelfTestHandoff(params: {
  handoff: SelfTestHandoff | null;
  expectedSpecSha256: string;
  runId: string;
  protectedBranches: string[];
  mainServerPort: number;
  probeUrl?: (url: string) => Promise<number>;
}): Promise<SelfTestGateResult> {
  const reasons: string[] = [];
  const h = params.handoff;

  if (!h) {
    return {
      passed: false,
      reasons: [
        "缺失结构化 SelfTestHandoff JSON 块（需包含 specVersion, branch, commitSha, testCases, previewRequired, previewUrl）。",
      ],
    };
  }

  if (!h.specVersion || h.specVersion !== params.expectedSpecSha256) {
    reasons.push(
      `specVersion 哈希不匹配：提交=${h.specVersion || "(空)"}，期望冻结哈希=${params.expectedSpecSha256}`,
    );
  }

  if (!h.branch || !h.branch.includes(params.runId)) {
    reasons.push(
      `Git 分支名非法：当前=${h.branch || "(空)"}，必须包含任务编号 ${params.runId}（推荐 feat/${params.runId}）`,
    );
  }

  if (params.protectedBranches.includes(h.branch)) {
    reasons.push(`禁止在受保护分支提交：${h.branch}`);
  }

  if (!h.commitSha || !/^[0-9a-f]{7,40}$/i.test(h.commitSha)) {
    reasons.push(`缺少合法 Git commitSha（实际：${h.commitSha || "(空)"}）`);
  }

  if (!Array.isArray(h.testCases) || h.testCases.length === 0) {
    reasons.push("testCases 为空：必须至少提供一条真实执行的自测用例及 exitCode=0 证据。");
  } else {
    const failed = h.testCases.filter((tc) => tc.exitCode !== 0);
    if (failed.length > 0) {
      reasons.push(
        `存在未通过的自测用例：${failed.map((f) => `${f.name}(exitCode=${f.exitCode})`).join(", ")}`,
      );
    }
  }

  let probeStatus: number | undefined;
  if (h.previewRequired) {
    if (!h.previewUrl) {
      reasons.push("该项目要求提供可体验环境，但 previewUrl 为空。");
    } else if (isLocalOnlyUrl(h.previewUrl)) {
      reasons.push(
        `previewUrl 禁止仅留本地环回地址（${h.previewUrl}），必须提供外部 MacBook 可直连地址。`,
      );
    } else if (h.previewPort === params.mainServerPort) {
      reasons.push(`体验环境端口不可与主服务端口 ${params.mainServerPort} 冲突。`);
    } else if (params.probeUrl) {
      try {
        probeStatus = await params.probeUrl(h.previewUrl);
        if (probeStatus < 200 || probeStatus >= 400) {
          reasons.push(`体验环境探测返回异常状态码 HTTP ${probeStatus} (${h.previewUrl})`);
        }
      } catch (err) {
        reasons.push(
          `体验环境不可访问 (${h.previewUrl}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    passed: reasons.length === 0,
    reasons,
    probeStatus,
  };
}
