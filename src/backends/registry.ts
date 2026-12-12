import type { BackendKind } from "../config/schema.js";
import type {
  AgentBackend,
  AgentExecutionRequest,
  AgentExecutionResult,
} from "./types.js";

export class BackendRegistry {
  private readonly backends = new Map<BackendKind, AgentBackend>();

  register(backend: AgentBackend): void {
    this.backends.set(backend.kind, backend);
  }

  get(kind: BackendKind): AgentBackend {
    const found = this.backends.get(kind);
    if (!found) {
      throw new Error(`No AgentBackend registered for kind=${kind}`);
    }
    return found;
  }

  async execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const backend = this.get(req.roleConfig.backend ?? "direct_http");
    return backend.execute(req);
  }
}
