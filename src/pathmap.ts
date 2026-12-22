import type { OrcaRepo, T3Project } from "./model.ts";
import { joinInside, normalizePath, relativeInside } from "./util/paths.ts";
import { UserError } from "./util/misc.ts";

interface Rule {
  t3: string;
  orca: string;
}

/** Translates folders between the two machines. On one machine every path is its own translation. */
export class PathMap {
  private readonly rules: Rule[];
  private readonly sameMachine: boolean;

  constructor(rules: readonly Rule[], sameMachine: boolean) {
    // The most specific rule wins.
    this.rules = [...rules].sort((a, b) => normalizePath(b.t3).length - normalizePath(a.t3).length);
    this.sameMachine = sameMachine;
  }

  toOrca(path: string): string | null {
    return this.translate(path, "t3", "orca");
  }

  toT3(path: string): string | null {
    return this.translate(path, "orca", "t3");
  }

  private translate(path: string, from: keyof Rule, to: keyof Rule): string | null {
    for (const rule of this.rules) {
      const rest = relativeInside(rule[from], path);
      if (rest !== null) return joinInside(rule[to], rest);
    }
    return this.sameMachine ? path : null;
  }

  /**
   * Adds the clones both machines have of one repository. A repository cloned twice on either
   * side is left out, since nothing says which clone is meant.
   */
  withClones(projects: readonly T3Project[], repos: readonly OrcaRepo[]): PathMap {
    if (this.sameMachine) return this;
    const only = <T extends { remoteKey: string | null }>(items: readonly T[], key: string) => {
      const found = items.filter((item) => item.remoteKey === key);
      return found.length === 1 ? found[0]! : null;
    };
    const clones: Rule[] = [];
    for (const { root, remoteKey } of projects) {
      if (!remoteKey || this.toOrca(root) !== null) continue;
      const repo = only(repos, remoteKey);
      if (repo && only(projects, remoteKey)) clones.push({ t3: root, orca: repo.path });
    }
    return new PathMap([...this.rules, ...clones], false);
  }
}

/** Reads `--map <T3 folder>=<Orca folder>`. */
export function parseMap(value: string): Rule {
  const cut = value.indexOf("=");
  const t3 = value.slice(0, cut).trim();
  const orca = value.slice(cut + 1).trim();
  if (cut < 1 || !t3 || !orca) {
    throw new UserError(
      `Cannot read --map "${value}".`,
      "Write it as <folder in T3 Code>=<folder in Orca>, such as /home/me/code=C:\\Users\\me\\code",
    );
  }
  return { t3, orca };
}
