import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { version as pkgVersion } from "../package.json";

const execFileAsync = promisify(execFile);
const MODULE_PATH = fileURLToPath(import.meta.url);
const IS_STANDALONE_BINARY =
  MODULE_PATH.startsWith("/$bunfs") || MODULE_PATH.includes("/$bunfs/");
const REPO_ROOT = IS_STANDALONE_BINARY
  ? ""
  : resolve(dirname(MODULE_PATH), "..");

function isSupervisedProcess(): boolean {
  return Boolean(
    process.env.WEBADB_SUPERVISED === "1" ||
      process.env.LAUNCH_JOB_LABEL ||
      process.env.INVOCATION_ID ||
      process.env.PM2_HOME ||
      process.env.CONTAINER ||
      existsSync("/.dockerenv"),
  );
}

export interface NodeVersionInfo {
  version: string;
  gitCommit?: string;
  gitBranch?: string;
  canSelfUpdate: boolean;
  updateMethod: "git" | "tarball" | "none";
  runtime: string;
}

async function tryExec(
  cmd: string,
  args: string[],
  cwd = REPO_ROOT,
  timeoutMs = 15_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? "").trim(),
      stderr: (e.stderr ?? e.message ?? "").trim(),
    };
  }
}

export async function getNodeVersionInfo(): Promise<NodeVersionInfo> {
  const hasSourceDir = !IS_STANDALONE_BINARY && Boolean(REPO_ROOT) && existsSync(join(REPO_ROOT, "package.json"));
  const isGit = hasSourceDir && existsSync(join(REPO_ROOT, ".git"));
  let gitCommit: string | undefined;
  let gitBranch: string | undefined;
  if (isGit) {
    const rev = await tryExec("git", ["rev-parse", "--short", "HEAD"]);
    if (rev.ok && rev.stdout) gitCommit = rev.stdout;
    const br = await tryExec("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (br.ok && br.stdout) gitBranch = br.stdout;
  }
  const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun
    ?.version;
  const runtime =
    typeof bunVersion === "string"
      ? `bun ${bunVersion}`
      : `node ${process.version}`;

  return {
    version: pkgVersion,
    gitCommit,
    gitBranch,
    canSelfUpdate: hasSourceDir,
    updateMethod: isGit ? "git" : hasSourceDir ? "tarball" : "none",
    runtime,
  };
}

let updateInFlight = false;

export async function runNodeSelfUpdate(options?: {
  tarballUrl?: string;
  restart?: boolean;
}): Promise<{
  ok: boolean;
  method: "git" | "tarball";
  previousCommit?: string;
  currentCommit?: string;
  restarting: boolean;
  output: string;
}> {
  if (updateInFlight) {
    throw new Error("节点正在更新中，请稍候");
  }
  updateInFlight = true;
  let restartScheduled = false;
  try {
    const before = await getNodeVersionInfo();
    if (!before.canSelfUpdate) {
      throw new Error(
        "当前为独立二进制程序，请通过 Homebrew (brew upgrade awsl-webadb) 或重新下载最新发行版进行更新",
      );
    }
    let method: "git" | "tarball" = "git";
    let output = "";

    if (options?.tarballUrl) {
      const parsed = new URL(options.tarballUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("仅支持 http/https 更新包地址");
      }
      method = "tarball";
      const res = await fetch(parsed.toString(), {
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        throw new Error(`下载更新包失败 (HTTP ${res.status})`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const tmp = await mkdtemp(join(tmpdir(), "webadb-update-"));
      const tgzPath = join(tmp, "update.tar.gz");
      try {
        await writeFile(tgzPath, bytes);
        const extracted = await tryExec(
          "tar",
          ["-xzf", tgzPath, "-C", REPO_ROOT],
          REPO_ROOT,
          60_000,
        );
        if (!extracted.ok) {
          throw new Error(extracted.stderr || "解压更新包失败");
        }
        output = extracted.stdout || "已解压更新包";
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      }
    } else if (existsSync(join(REPO_ROOT, ".git"))) {
      const pull = await tryExec(
        "git",
        ["pull", "--ff-only"],
        REPO_ROOT,
        60_000,
      );
      if (!pull.ok) {
        throw new Error(pull.stderr || "git pull --ff-only 失败");
      }
      output = pull.stdout || "Already up to date.";
    } else {
      throw new Error(
        "当前节点非 git 仓库，请传入 tarballUrl（例如 awsl-webadb update-node --tarball-url ...）",
      );
    }

    // Install dependencies if bun or npm is available
    const hasBun = (await tryExec("which", ["bun"])).ok;
    const installResult = hasBun
      ? await tryExec("bun", ["install"], REPO_ROOT, 120_000)
      : await tryExec(
          "npm",
          ["install", "--no-package-lock"],
          REPO_ROOT,
          120_000,
        );
    if (!installResult.ok) {
      const detail =
        installResult.stderr || installResult.stdout || "退出码非 0";
      throw new Error(
        `源码可能已更新，但依赖安装失败（已跳过自动重启）：${detail}`,
      );
    }

    // Rebuild production web assets after source & dependency update
    const buildResult = hasBun
      ? await tryExec("bun", ["run", "build"], REPO_ROOT, 120_000)
      : await tryExec("npm", ["run", "build"], REPO_ROOT, 120_000);
    if (!buildResult.ok) {
      const detail = buildResult.stderr || buildResult.stdout || "退出码非 0";
      throw new Error(
        `源码和依赖已更新，但前端构建失败（已跳过自动重启）：${detail}`,
      );
    }

    const after = await getNodeVersionInfo();
    const supervised = isSupervisedProcess();
    const restarting = options?.restart !== false && supervised;
    if (restarting) {
      restartScheduled = true;
      // Allow HTTP/Mesh response to flush before exiting so launchd/systemd/Docker restarts us cleanly
      setTimeout(() => process.exit(0), 600);
    }

    return {
      ok: true,
      method,
      previousCommit: before.gitCommit,
      currentCommit: after.gitCommit,
      restarting,
      output:
        options?.restart !== false && !supervised
          ? `${output}\n（当前非守护进程模式，未自动退出，请手动重启服务以加载新版本）`
          : output,
    };
  } finally {
    if (!restartScheduled) {
      updateInFlight = false;
    }
  }
}
