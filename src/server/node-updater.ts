import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { NODE_UPDATE_TIMEOUT_MS } from "../shared/nodes";
import { name as pkgName, version as pkgVersion } from "../../package.json";

const execFileAsync = promisify(execFile);
const MODULE_PATH = fileURLToPath(import.meta.url);
const IS_STANDALONE_BINARY =
  MODULE_PATH.startsWith("/$bunfs") || MODULE_PATH.includes("/$bunfs/");
const REPO_ROOT = IS_STANDALONE_BINARY
  ? ""
  : resolve(dirname(MODULE_PATH), "../..");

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

export const nodeUpdateMethod: NodeVersionInfo["updateMethod"] =
  IS_STANDALONE_BINARY || !existsSync(join(REPO_ROOT, "package.json"))
    ? "none"
    : existsSync(join(REPO_ROOT, ".git")) ? "git" : "tarball";

export async function getNodeVersionInfo(): Promise<NodeVersionInfo> {
  let gitCommit: string | undefined;
  let gitBranch: string | undefined;
  if (nodeUpdateMethod === "git") {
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
    canSelfUpdate: nodeUpdateMethod !== "none",
    updateMethod: nodeUpdateMethod,
    runtime,
  };
}

async function stageUpdate(tarballUrl?: string) {
  const deadline = Date.now() + NODE_UPDATE_TIMEOUT_MS - 45_000;
  const run = async (cmd: string, args: string[], cwd = REPO_ROOT, timeout = 15_000) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("更新超时");
    const result = await tryExec(cmd, args, cwd, Math.min(timeout, remaining));
    if (!result.ok) throw new Error(result.stderr || result.stdout || `${cmd} ${args[0]} 失败`);
    return result.stdout;
  };
  const root = join(REPO_ROOT, ".release");
  await mkdir(root, { recursive: true });
  const temp = await mkdtemp(join(root, "update-"));
  const stage = join(temp, "source");
  const backup = join(temp, "previous");
  const archive = join(temp, "update.tar");
  let keepBackup = false;
  try {
    await mkdir(stage);
    let target = "";
    const checkClean = async () => {
      if (await run("git", ["status", "--porcelain", "--untracked-files=no"])) {
        throw new Error("工作区有未提交的修改，已取消更新");
      }
      return run("git", ["rev-parse", "HEAD"]);
    };
    const original = nodeUpdateMethod === "git" ? await checkClean() : "";
    if (tarballUrl) {
      const url = new URL(tarballUrl);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("仅支持 http/https 更新包地址");
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`下载更新包失败 (HTTP ${res.status})`);
      await writeFile(archive, new Uint8Array(await res.arrayBuffer()));
    } else {
      await run("git", ["fetch"], REPO_ROOT, 60_000);
      target = await run("git", ["rev-parse", "@{u}"]);
      await run("git", ["merge-base", "--is-ancestor", original, target]);
      await run("git", ["archive", "-o", archive, target], REPO_ROOT, 60_000);
    }
    await run("tar", ["-xf", archive, "-C", stage], temp, 60_000);
    const pkg = JSON.parse(await readFile(join(stage, "package.json"), "utf8"));
    if (pkg.name !== pkgName || !existsSync(join(stage, "bun.lock"))) {
      throw new Error("更新包缺少 WebADB 项目或依赖锁文件");
    }
    await run("bun", ["install", "--frozen-lockfile"], stage, 120_000);
    await run("bun", ["run", "build"], stage, 120_000);
    if (!existsSync(join(stage, "dist/index.html"))) throw new Error("构建产物缺失");
    if (original && original !== (await checkClean())) throw new Error("更新期间工作区已变化");
    const paths = ["node_modules", "dist"];
    await mkdir(backup);
    if (tarballUrl) {
      paths.push("src", "public", "scripts", "package.json", "bun.lock",
        "index.html", "vite.config.ts", "tsconfig.json", "components.json",
        "native/android", "native/hyperconnect/crates",
        "native/hyperconnect/Cargo.toml", "native/hyperconnect/Cargo.lock");
      // Preserve the installed bridge and local build cache under target/.
      await mkdir(join(backup, "native/hyperconnect"), { recursive: true });
      await mkdir(join(REPO_ROOT, "native/hyperconnect"), { recursive: true });
      // Leave local Worker credentials, dependencies and Wrangler state in place.
      await mkdir(join(backup, "worker"));
      await mkdir(join(REPO_ROOT, "worker"), { recursive: true });
      for (const name of await readdir(join(stage, "worker"))) {
        if (name === ".env.example" || (!name.startsWith(".") && name !== "node_modules")) {
          paths.push(join("worker", name));
        }
      }
    }
    if (original) await writeFile(join(backup, "commit"), original);
    const moved: string[] = [];
    try {
      for (const name of paths) {
        const live = join(REPO_ROOT, name);
        if (existsSync(live)) await rename(live, join(backup, name));
        moved.push(name);
        await rename(join(stage, name), live);
      }
      if (target) {
        try {
          await run("git", ["merge", "--ff-only", target], REPO_ROOT, 60_000);
        } catch (error) {
          // A post-merge hook can time out after the fast-forward has committed.
          const head = await tryExec("git", ["rev-parse", "HEAD"]);
          if (!head.ok || (head.stdout !== original && head.stdout !== target)) {
            keepBackup = true;
            throw new Error(`无法确认更新后的 Git 版本，已保留备份 ${backup}`, { cause: error });
          }
          if (head.stdout === original) throw error;
        }
      }
    } catch (error) {
      if (keepBackup) throw error;
      keepBackup = true;
      for (const name of moved.reverse()) {
        const live = join(REPO_ROOT, name);
        if (existsSync(live)) await rename(live, join(stage, name));
        if (existsSync(join(backup, name))) await rename(join(backup, name), live);
      }
      keepBackup = false;
      throw error;
    }
    keepBackup = true;
    const previous = join(root, "webadb-previous");
    try {
      await rm(previous, { recursive: true, force: true });
      await rename(backup, previous);
      keepBackup = false;
      return `构建成功，上一版本保存在 ${previous}`;
    } catch {
      return `构建成功，上一版本保存在 ${backup}`;
    }
  } finally {
    if (!keepBackup) await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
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
        "当前为独立程序，请通过原安装渠道升级。自行编译的版本请更新源码并重新构建",
      );
    }
    const method = options?.tarballUrl ? "tarball" : "git";
    if (method === "git" && before.updateMethod !== "git") {
      throw new Error("当前节点非 git 仓库，请通过 update-node --tarball-url 指定更新包");
    }
    const output = await stageUpdate(options?.tarballUrl);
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
