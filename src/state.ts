import { join } from "node:path";

import type { Links } from "./model.ts";
import type { NativeCache } from "./t3/api.ts";
import { readJson, writeFileAtomic } from "./util/files.ts";
import { UserError } from "./util/misc.ts";

const VERSION = 1;

interface PairState {
  links: Links;
  native: NativeCache;
}

interface StateFile {
  version: number;
  /** One entry per T3 Code environment and Orca installation. */
  pairs: Record<string, PairState>;
}

/** What belongs together on both sides, remembered between runs. */
export class State {
  private readonly path: string;
  private readonly file: StateFile;
  private readonly key: string;

  constructor(directory: string, t3EnvironmentId: string, orcaInstallationId: string) {
    this.path = join(directory, "links.json");
    this.key = `${t3EnvironmentId} ${orcaInstallationId}`;
    this.file = readJson<StateFile>(this.path) ?? { version: VERSION, pairs: {} };
    if (this.file.version !== VERSION) {
      throw new UserError(
        `${this.path} was written by another version of t3code2orca.`,
        "Update t3code2orca, or move that file away to start over.",
      );
    }
    this.file.pairs[this.key] ??= { links: { projects: [], threads: [] }, native: {} };
  }

  get links(): Links {
    return this.file.pairs[this.key]!.links;
  }

  get native(): NativeCache {
    return this.file.pairs[this.key]!.native;
  }

  save(): void {
    writeFileAtomic(this.path, `${JSON.stringify(this.file, null, 1)}\n`);
  }
}
