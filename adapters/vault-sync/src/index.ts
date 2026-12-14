import { realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { VaultSyncAdapter, VaultSyncResult } from "@orca-newsroom/contracts";

export * from "./s3.js";
export * from "./aws.js";

const execFileAsync = promisify(execFile);

export interface GitVaultSyncOptions {
  remote?: string;
  branch?: string;
  autoCommit?: boolean;
  autoPush?: boolean;
}

/**
 * Git 同步适配器（跨 Linux/macOS 启用 precomposeUnicode 以保证 NFC 一致性）。
 */
export class GitVaultSyncAdapter implements VaultSyncAdapter {
  readonly id = "git";
  private readonly remote: string;
  private readonly branch: string;
  private readonly autoCommit: boolean;
  private readonly autoPush: boolean;

  constructor(options: GitVaultSyncOptions = {}) {
    this.remote = options.remote ?? "origin";
    this.branch = options.branch ?? "main";
    this.autoCommit = options.autoCommit ?? true;
    this.autoPush = options.autoPush ?? true;
  }

  async healthCheck(vaultRoot: string): Promise<{ ok: boolean; details: string }> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", vaultRoot, "rev-parse", "--show-toplevel"], {
        timeout: 5000
      });
      const ok = (await realpath(stdout.trim())) === (await realpath(vaultRoot));
      return { ok, details: ok ? `Git repository ready at ${vaultRoot}` : "Not a git working tree" };
    } catch (error) {
      return {
        ok: false,
        details: `Git check failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async pull(vaultRoot: string): Promise<{ updated: boolean; note?: string }> {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", vaultRoot, "pull", "--ff-only", this.remote, this.branch],
      { timeout: 30000 }
    );
    const updated = !stdout.includes("Already up to date");
    return { updated, note: stdout.trim() };
  }

  async sync(params: {
    vaultRoot: string;
    message: string;
    paths?: string[];
  }): Promise<VaultSyncResult> {
    const { vaultRoot, message, paths } = params;
    const statusRes = await execFileAsync("git", ["-C", vaultRoot, "status", "--porcelain"], {
      timeout: 10000
    });
    const changedFiles = statusRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (changedFiles.length === 0 || !this.autoCommit) {
      return {
        adapter: this.id,
        changedFiles,
        committed: false,
        pushed: false,
        note: changedFiles.length === 0 ? "Working tree clean" : "autoCommit disabled"
      };
    }

    const addArgs = paths && paths.length > 0 ? ["add", "--", ...paths] : ["add", "--", "."];
    await execFileAsync("git", ["-C", vaultRoot, ...addArgs], { timeout: 10000 });
    await execFileAsync("git", ["-C", vaultRoot, "commit", "-m", message], { timeout: 10000 });
    const rev = await execFileAsync("git", ["-C", vaultRoot, "rev-parse", "--short", "HEAD"], {
      timeout: 5000
    });

    let pushed = false;
    if (this.autoPush) {
      await execFileAsync("git", ["-C", vaultRoot, "push", this.remote, this.branch], {
        timeout: 30000
      });
      pushed = true;
    }

    return {
      adapter: this.id,
      changedFiles,
      committed: true,
      pushed,
      revision: rev.stdout.trim()
    };
  }
}
