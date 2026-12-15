import fs from "node:fs";
import path from "node:path";

export interface SkillMetadata {
  name: string;
  description: string;
  dirPath: string;
  realPath: string;
  skillFile: string;
  updatedAt: string;
  sourceRoot: string;
  references: string[];
}

export interface LoadedSkillDocument {
  meta: SkillMetadata;
  content: string;
  truncated: boolean;
}

export class HostSkillCatalog {
  private cache: Map<string, SkillMetadata> = new Map();
  private lastScanAt = 0;
  private readonly skillDirs: string[];
  private readonly reloadTtlMs: number;
  private readonly maxFileBytes: number;
  private readonly defaultDocSkills: string[];

  constructor(
    skillDirs: string[],
    reloadTtlMs = 15_000,
    maxFileBytes = 65_536,
    defaultDocSkills: string[] = [],
  ) {
    this.skillDirs = skillDirs;
    this.reloadTtlMs = reloadTtlMs;
    this.maxFileBytes = maxFileBytes;
    this.defaultDocSkills = defaultDocSkills;
  }

  listSkills(forceReload = false): SkillMetadata[] {
    this.ensureFresh(forceReload);
    return Array.from(this.cache.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  getSkill(name: string, forceReload = false): SkillMetadata | undefined {
    this.ensureFresh(forceReload);
    return this.cache.get(name);
  }

  readSkillDocument(name: string, subPath = "SKILL.md"): LoadedSkillDocument | null {
    const meta = this.getSkill(name);
    if (!meta) return null;

    const normalized = path.normalize(subPath).replace(/^(\.\.(\/|\\|$))+/, "");
    const target = path.resolve(meta.realPath, normalized);
    if (!target.startsWith(meta.realPath + path.sep) && target !== meta.realPath) {
      throw new Error(`Path traversal denied for skill ${name}: ${subPath}`);
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return null;
    }
    const realTarget = fs.realpathSync(target);
    if (
      !realTarget.startsWith(meta.realPath + path.sep) &&
      realTarget !== meta.realPath
    ) {
      throw new Error(`Symlink escape denied for skill ${name}: ${subPath}`);
    }

    const buf = fs.readFileSync(target);
    const truncated = buf.byteLength > this.maxFileBytes;
    const content = truncated
      ? buf.subarray(0, this.maxFileBytes).toString("utf8") +
        `\n\n[Truncated at ${this.maxFileBytes} bytes]`
      : buf.toString("utf8");

    return { meta, content, truncated };
  }

  /**
   * Builds the preloaded prompt block for default_doc_skills (verbatim SKILL.md + references index).
   * Runtime never overrides or rewrites authoritative skill rules.
   */
  buildDefaultDocSkillsPrompt(): string {
    const blocks: string[] = [];
    for (const skillName of this.defaultDocSkills) {
      const doc = this.readSkillDocument(skillName, "SKILL.md");
      if (!doc) continue;
      const refsSection =
        doc.meta.references.length > 0
          ? `\nReferences index (load via read_host_skill):\n${doc.meta.references
              .map((r) => `- ${r}`)
              .join("\n")}`
          : "";
      blocks.push(
        `<host_skill name="${doc.meta.name}" realPath="${doc.meta.realPath}" updatedAt="${doc.meta.updatedAt}">\n${doc.content}${refsSection}\n</host_skill>`,
      );
    }
    return blocks.join("\n\n");
  }

  private ensureFresh(forceReload: boolean): void {
    const now = Date.now();
    if (!forceReload && now - this.lastScanAt < this.reloadTtlMs && this.cache.size > 0) {
      return;
    }
    this.scan();
    this.lastScanAt = now;
  }

  private scan(): void {
    const next = new Map<string, SkillMetadata>();

    for (const rootDir of this.skillDirs) {
      if (!rootDir || !fs.existsSync(rootDir)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(rootDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        const entryPath = path.join(rootDir, entry.name);
        let realPath: string;
        try {
          realPath = fs.realpathSync(entryPath);
          if (!fs.statSync(realPath).isDirectory()) continue;
        } catch {
          continue;
        }

        const skillFile = path.join(realPath, "SKILL.md");
        if (!fs.existsSync(skillFile)) continue;

        let stat: fs.Stats;
        try {
          stat = fs.statSync(skillFile);
        } catch {
          continue;
        }

        const headerText = fs
          .readFileSync(skillFile, "utf8")
          .slice(0, 2048);
        const { name, description } = parseFrontmatter(headerText, entry.name);

        // First-seen directory wins to keep deterministic priority without copying files
        if (next.has(name)) continue;

        const references = listReferences(realPath);

        next.set(name, {
          name,
          description,
          dirPath: entryPath,
          realPath,
          skillFile,
          updatedAt: stat.mtime.toISOString(),
          sourceRoot: rootDir,
          references,
        });
      }
    }

    this.cache = next;
  }
}

function parseFrontmatter(
  text: string,
  fallbackName: string,
): { name: string; description: string } {
  let name = fallbackName;
  let description = "";
  const match = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (match?.[1]) {
    const fm = match[1];
    const nameMatch = fm.match(/^name:\s*["']?([^\n"']+)["']?/m);
    const descMatch = fm.match(/^description:\s*["']?([^\n"']+)["']?/m);
    if (nameMatch?.[1]) name = nameMatch[1].trim();
    if (descMatch?.[1]) description = descMatch[1].trim();
  }
  return { name, description };
}

function listReferences(skillRealPath: string): string[] {
  const refDir = path.join(skillRealPath, "references");
  if (!fs.existsSync(refDir)) return [];
  const out: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.posix.join(relPrefix, e.name);
      if (e.isDirectory()) {
        walk(full, rel);
      } else if (e.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(refDir, "references");
  return out.sort();
}
