import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { WorkflowKind } from "../store/sqlite-store.js";

export type AtomicPermission =
  | "workflow:research"
  | "workflow:development"
  | "dashboard:read"
  | "dashboard:admin"
  | "user:manage";

export type UserRoleName = "owner" | "developer" | "member";
export type WorkerDeliveryMode = "worker_group" | "thread_relay";

export interface UserQuotaPolicy {
  maxDailyRuns: number | null;
  maxMonthlyRuns: number | null;
  maxActiveRuns: number | null;
  maxReworksPerRun: number | null;
  maxMonthlyTokens: number | null;
}

export interface RoleDefinition {
  name: UserRoleName;
  description: string;
  permissions: AtomicPermission[];
  defaultQuota: UserQuotaPolicy;
}

export interface ConfiguredUser {
  id: string;
  unionId: string;
  openId: string;
  displayName: string;
  avatarUrl?: string;
  role: UserRoleName;
  status: "active" | "disabled";
  isExternal: boolean;
  workerDeliveryMode: WorkerDeliveryMode;
  allowedIntakeChats: string[];
  permissions: AtomicPermission[];
  quota: UserQuotaPolicy;
}

export interface UsersConfigSnapshot {
  externalIntakeChats: string[];
  roles: Record<UserRoleName, RoleDefinition>;
  users: ConfiguredUser[];
}

const VALID_PERMISSIONS = new Set<AtomicPermission>([
  "workflow:research",
  "workflow:development",
  "dashboard:read",
  "dashboard:admin",
  "user:manage",
]);

export const DEFAULT_ROLES: Record<UserRoleName, RoleDefinition> = {
  owner: {
    name: "owner",
    description: "系统拥有者与管理员",
    permissions: [
      "workflow:research",
      "workflow:development",
      "dashboard:read",
      "dashboard:admin",
      "user:manage",
    ],
    defaultQuota: {
      maxDailyRuns: null,
      maxMonthlyRuns: null,
      maxActiveRuns: null,
      maxReworksPerRun: null,
      maxMonthlyTokens: null,
    },
  },
  developer: {
    name: "developer",
    description: "研发协作者",
    permissions: ["workflow:research", "workflow:development", "dashboard:read"],
    defaultQuota: {
      maxDailyRuns: 15,
      maxMonthlyRuns: 150,
      maxActiveRuns: 2,
      maxReworksPerRun: 8,
      maxMonthlyTokens: 10_000_000,
    },
  },
  member: {
    name: "member",
    description: "普通使用方（仅方案调研）",
    permissions: ["workflow:research"],
    defaultQuota: {
      maxDailyRuns: 10,
      maxMonthlyRuns: 100,
      maxActiveRuns: 1,
      maxReworksPerRun: 5,
      maxMonthlyTokens: 5_000_000,
    },
  },
};

/**
 * Maps any workflow kind (single or multi-stage pipeline) to the set of atomic permissions
 * required to execute it. No combinatorial permission names needed.
 */
export function requiredPermissionsForWorkflowKind(
  kind: WorkflowKind,
): AtomicPermission[] {
  switch (kind) {
    case "research":
      return ["workflow:research"];
    case "development":
      return ["workflow:development"];
    case "research_then_development":
      return ["workflow:research", "workflow:development"];
  }
}

export function userHasPermission(
  user: Pick<ConfiguredUser, "permissions">,
  permission: AtomicPermission,
): boolean {
  return user.permissions.includes(permission);
}

export function userHasAllPermissions(
  user: Pick<ConfiguredUser, "permissions">,
  permissions: AtomicPermission[],
): boolean {
  return permissions.every((p) => user.permissions.includes(p));
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function parseNullableNumber(val: unknown, fallback: number | null): number | null {
  if (val === null) return null;
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.floor(val);
  }
  return fallback;
}

function parseQuota(raw: unknown, fallback: UserQuotaPolicy): UserQuotaPolicy {
  const rec = asRecord(raw);
  if (!rec) return { ...fallback };
  return {
    maxDailyRuns: parseNullableNumber(rec.max_daily_runs, fallback.maxDailyRuns),
    maxMonthlyRuns: parseNullableNumber(rec.max_monthly_runs, fallback.maxMonthlyRuns),
    maxActiveRuns: parseNullableNumber(rec.max_active_runs, fallback.maxActiveRuns),
    maxReworksPerRun: parseNullableNumber(rec.max_reworks_per_run, fallback.maxReworksPerRun),
    maxMonthlyTokens: parseNullableNumber(rec.max_monthly_tokens, fallback.maxMonthlyTokens),
  };
}

function parsePermissions(raw: unknown, fallback: AtomicPermission[]): AtomicPermission[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: AtomicPermission[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_PERMISSIONS.has(item as AtomicPermission)) {
      if (!out.includes(item as AtomicPermission)) {
        out.push(item as AtomicPermission);
      }
    }
  }
  return out;
}

function parseRoleName(raw: unknown): UserRoleName {
  if (raw === "owner" || raw === "developer" || raw === "member") {
    return raw;
  }
  return "member";
}

export class UserDirectory {
  private readonly filePath: string;
  private cachedMtimeMs = -1;
  private cachedSnapshot: UsersConfigSnapshot;
  private readonly fallbackOwner: {
    openId?: string;
    unionId?: string;
    displayName?: string;
  };

  constructor(
    configFile: string | undefined,
    fallbackOwner: {
      openId?: string;
      unionId?: string;
      displayName?: string;
    } = {},
  ) {
    this.fallbackOwner = fallbackOwner;
    this.filePath = path.resolve(configFile || "config/users.yaml");
    this.cachedSnapshot = this.buildFallbackSnapshot();
    this.reloadIfChanged();
  }

  getConfigPath(): string {
    return this.filePath;
  }

  private buildFallbackSnapshot(): UsersConfigSnapshot {
    const ownerUnion = this.fallbackOwner.unionId?.trim() || "";
    const ownerOpen = this.fallbackOwner.openId?.trim() || "";
    const users: ConfiguredUser[] = [];
    if (ownerUnion || ownerOpen) {
      users.push({
        id: "usr_owner",
        unionId: ownerUnion || ownerOpen,
        openId: ownerOpen,
        displayName: this.fallbackOwner.displayName || "Owner",
        role: "owner",
        status: "active",
        isExternal: false,
        workerDeliveryMode: "worker_group",
        allowedIntakeChats: [],
        permissions: [...DEFAULT_ROLES.owner.permissions],
        quota: { ...DEFAULT_ROLES.owner.defaultQuota },
      });
    }
    return {
      externalIntakeChats: [],
      roles: {
        owner: { ...DEFAULT_ROLES.owner },
        developer: { ...DEFAULT_ROLES.developer },
        member: { ...DEFAULT_ROLES.member },
      },
      users,
    };
  }

  reloadIfChanged(): UsersConfigSnapshot {
    try {
      if (!fs.existsSync(this.filePath)) {
        return this.cachedSnapshot;
      }
      const stat = fs.statSync(this.filePath);
      if (stat.mtimeMs === this.cachedMtimeMs) {
        return this.cachedSnapshot;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = asRecord(YAML.parse(raw));
      if (!parsed) return this.cachedSnapshot;

      const roles: Record<UserRoleName, RoleDefinition> = {
        owner: { ...DEFAULT_ROLES.owner },
        developer: { ...DEFAULT_ROLES.developer },
        member: { ...DEFAULT_ROLES.member },
      };

      const rawRoles = asRecord(parsed.roles);
      if (rawRoles) {
        for (const roleKey of ["owner", "developer", "member"] as const) {
          const rObj = asRecord(rawRoles[roleKey]);
          if (!rObj) continue;
          const base = DEFAULT_ROLES[roleKey];
          roles[roleKey] = {
            name: roleKey,
            description:
              typeof rObj.description === "string" && rObj.description.trim()
                ? rObj.description.trim()
                : base.description,
            permissions: parsePermissions(rObj.permissions, base.permissions),
            defaultQuota: parseQuota(rObj.default_quota, base.defaultQuota),
          };
        }
      }

      const externalIntakeChats = Array.isArray(parsed.external_intake_chats)
        ? parsed.external_intake_chats
            .map((x) => String(x || "").trim())
            .filter(Boolean)
        : [];

      const users: ConfiguredUser[] = [];
      const seenIds = new Set<string>();
      if (Array.isArray(parsed.users)) {
        for (const item of parsed.users) {
          const u = asRecord(item);
          if (!u) continue;
          const unionId = typeof u.union_id === "string" ? u.union_id.trim() : "";
          const openId = typeof u.open_id === "string" ? u.open_id.trim() : "";
          if (!unionId && !openId) continue;
          const id =
            typeof u.id === "string" && u.id.trim()
              ? u.id.trim()
              : `usr_${(unionId || openId).slice(-12)}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);

          const role = parseRoleName(u.role);
          const roleDef = roles[role];
          const isExternal = Boolean(u.is_external);
          const workerDeliveryMode: WorkerDeliveryMode =
            u.worker_delivery_mode === "thread_relay"
              ? "thread_relay"
              : u.worker_delivery_mode === "worker_group"
                ? "worker_group"
                : isExternal
                  ? "thread_relay"
                  : "worker_group";
          const allowedIntakeChats = Array.isArray(u.allowed_intake_chats)
            ? u.allowed_intake_chats.map((c) => String(c || "").trim()).filter(Boolean)
            : [];

          users.push({
            id,
            unionId: unionId || openId,
            openId,
            displayName:
              typeof u.display_name === "string" && u.display_name.trim()
                ? u.display_name.trim()
                : id,
            avatarUrl:
              typeof u.avatar_url === "string" && u.avatar_url.trim()
                ? u.avatar_url.trim()
                : undefined,
            role,
            status: u.status === "disabled" ? "disabled" : "active",
            isExternal,
            workerDeliveryMode,
            allowedIntakeChats,
            permissions: parsePermissions(u.permissions, roleDef.permissions),
            quota: parseQuota(u.quota, roleDef.defaultQuota),
          });
        }
      }

      // Ensure configured fallback owner is always present as an owner
      const ownerUnion = this.fallbackOwner.unionId?.trim() || "";
      const ownerOpen = this.fallbackOwner.openId?.trim() || "";
      if (
        (ownerUnion || ownerOpen) &&
        !users.some(
          (u) =>
            (ownerUnion && u.unionId === ownerUnion) ||
            (ownerOpen && u.openId === ownerOpen),
        )
      ) {
        users.unshift({
          id: "usr_owner",
          unionId: ownerUnion || ownerOpen,
          openId: ownerOpen,
          displayName: this.fallbackOwner.displayName || "Owner",
          role: "owner",
          status: "active",
          isExternal: false,
          workerDeliveryMode: "worker_group",
          allowedIntakeChats: [],
          permissions: [...roles.owner.permissions],
          quota: { ...roles.owner.defaultQuota },
        });
      }

      this.cachedSnapshot = { externalIntakeChats, roles, users };
      this.cachedMtimeMs = stat.mtimeMs;
    } catch (err) {
      console.warn(
        `[UserDirectory] Failed to load ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return this.cachedSnapshot;
  }

  getSnapshot(): UsersConfigSnapshot {
    return this.reloadIfChanged();
  }

  getOwnerUser(): ConfiguredUser | undefined {
    const snap = this.reloadIfChanged();
    return (
      snap.users.find((u) => u.role === "owner" && u.status === "active") ??
      snap.users[0]
    );
  }

  isExternalIntakeChat(chatId?: string | null): boolean {
    if (!chatId) return false;
    const snap = this.reloadIfChanged();
    return snap.externalIntakeChats.includes(chatId);
  }

  findById(userId?: string | null): ConfiguredUser | undefined {
    if (!userId) return undefined;
    const snap = this.reloadIfChanged();
    return snap.users.find((u) => u.id === userId);
  }

  findByFeishuIdentity(openId?: string | null, unionId?: string | null): ConfiguredUser | undefined {
    const snap = this.reloadIfChanged();
    const cleanUnion = unionId?.trim();
    const cleanOpen = openId?.trim();
    if (cleanUnion) {
      const byUnion = snap.users.find((u) => u.unionId === cleanUnion);
      if (byUnion) return byUnion;
    }
    if (cleanOpen) {
      const byOpen = snap.users.find((u) => u.openId === cleanOpen);
      if (byOpen) return byOpen;
    }
    return undefined;
  }

  resolveAuthorizedFeishuUser(
    openId?: string | null,
    unionId?: string | null,
  ): ConfiguredUser | null {
    const snap = this.reloadIfChanged();
    // If no users configured at all (e.g. local/open test mode), allow synthetic owner
    if (snap.users.length === 0) {
      return {
        id: "usr_owner",
        unionId: unionId?.trim() || openId?.trim() || "local_owner",
        openId: openId?.trim() || "",
        displayName: "Owner",
        role: "owner",
        status: "active",
        isExternal: false,
        workerDeliveryMode: "worker_group",
        allowedIntakeChats: [],
        permissions: [...snap.roles.owner.permissions],
        quota: { ...snap.roles.owner.defaultQuota },
      };
    }

    const user = this.findByFeishuIdentity(openId, unionId);
    if (!user || user.status !== "active") {
      return null;
    }
    return user;
  }

  isIntakeChatAllowedForUser(user: ConfiguredUser, chatId?: string | null): boolean {
    if (user.role === "owner") return true;
    if (user.allowedIntakeChats.length === 0) return true;
    return Boolean(chatId && user.allowedIntakeChats.includes(chatId));
  }
}
