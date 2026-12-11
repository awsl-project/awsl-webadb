import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { AdbEnvironmentInfo, AdbSource } from "../shared/nodes";
import { appDataDirectory } from "./app-cache";

const execFileAsync = promisify(execFile);

const BREW_CANDIDATES = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];

const PLATFORM_TOOLS_URLS: Record<string, string> = {
  darwin:
    "https://dl.google.com/android/repository/platform-tools-latest-darwin.zip",
  linux:
    "https://dl.google.com/android/repository/platform-tools-latest-linux.zip",
  win32:
    "https://dl.google.com/android/repository/platform-tools-latest-windows.zip",
};

function managedPlatformToolsDir() {
  return join(appDataDirectory(), "platform-tools");
}

function managedAdbPath() {
  return join(
    managedPlatformToolsDir(),
    process.platform === "win32" ? "adb.exe" : "adb",
  );
}

export function parseAdbVersionOutput(output: string): {
  version?: string;
  protocolVersion?: string;
} {
  const pkgMatch = /^Version\s+([^\s\r\n]+)/m.exec(output);
  const protoMatch = /Android Debug Bridge version\s+([^\s\r\n]+)/i.exec(output);
  return {
    version: pkgMatch?.[1]?.split("-")[0] ?? protoMatch?.[1],
    protocolVersion: protoMatch?.[1],
  };
}

async function runCommand(
  bin: string,
  args: string[],
  timeoutMs = 15_000,
  extraEnv?: Record<string, string>,
) {
  return execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      PATH: [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        process.env.PATH ?? "",
      ]
        .filter(Boolean)
        .join(process.platform === "win32" ? ";" : ":"),
      ...extraEnv,
    },
  });
}

function findBrewBinary(): string | null {
  if (process.platform !== "darwin") return null;
  for (const path of BREW_CANDIDATES) {
    if (existsSync(path)) return path;
  }
  return null;
}

async function resolveAdbCandidates(): Promise<string[]> {
  const raw: string[] = [];
  if (process.env.ADB_PATH?.trim()) {
    raw.push(process.env.ADB_PATH.trim());
  }
  if (process.platform === "darwin") {
    raw.push(
      "/opt/homebrew/bin/adb",
      "/usr/local/bin/adb",
      join(homedir(), "Library/Android/sdk/platform-tools/adb"),
    );
  } else if (process.platform === "linux") {
    raw.push(
      "/usr/bin/adb",
      "/usr/local/bin/adb",
      join(homedir(), "Android/Sdk/platform-tools/adb"),
    );
  }

  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const { stdout } = await runCommand(cmd, ["adb"], 2_000);
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) raw.push(trimmed);
    }
  } catch {}

  raw.push(managedAdbPath());

  const seenReal = new Set<string>();
  const resolved: string[] = [];
  for (const candidate of raw) {
    if (!existsSync(candidate)) continue;
    try {
      const real = await realpath(candidate);
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      resolved.push(candidate);
    } catch {}
  }
  return resolved;
}

async function classifySource(binaryPath: string): Promise<AdbSource> {
  try {
    const real = await realpath(binaryPath);
    if (
      real.includes("/Caskroom/android-platform-tools/") ||
      real.includes("/Cellar/android-platform-tools/")
    ) {
      return "homebrew";
    }
    const managedDir = managedPlatformToolsDir();
    if (existsSync(managedDir)) {
      const realManaged = await realpath(managedDir);
      if (real.startsWith(realManaged)) {
        return "managed";
      }
    }
  } catch {}
  return "system";
}

export function createAdbManager(options: {
  checkServerRunning: () => Promise<boolean>;
  adbPort?: number;
}) {
  const adbPort = options.adbPort ?? 5037;
  const adbServerArgs = (cmd: "start-server" | "kill-server") =>
    adbPort !== 5037 ? ["-P", String(adbPort), cmd] : [cmd];

  function isManagedPlatformSupported(): boolean {
    if (!PLATFORM_TOOLS_URLS[process.platform]) return false;
    // Official Google Linux platform-tools ZIP only ships x86_64 binaries.
    if (process.platform === "linux" && process.arch !== "x64") return false;
    return true;
  }

  let activeTask: Promise<AdbEnvironmentInfo> | null = null;
  let brewOutdatedCache: { outdated: boolean; checkedAt: number } | null = null;
  let managedUpToDate = false;
  const OUTDATED_TTL_MS = 10 * 60 * 1000;

  async function isBrewCaskOutdated(brew: string): Promise<boolean | null> {
    if (
      brewOutdatedCache &&
      Date.now() - brewOutdatedCache.checkedAt < OUTDATED_TTL_MS
    ) {
      return brewOutdatedCache.outdated;
    }
    try {
      const { stdout } = await runCommand(
        brew,
        ["outdated", "--cask", "android-platform-tools"],
        8_000,
        { HOMEBREW_NO_AUTO_UPDATE: "1" },
      );
      const outdated = stdout.trim().length > 0;
      brewOutdatedCache = { outdated, checkedAt: Date.now() };
      return outdated;
    } catch (error) {
      const err = error as { code?: number | string; stdout?: string };
      // Homebrew exits with code 1 when the named cask IS outdated and prints its name to stdout.
      if (err.code === 1 && typeof err.stdout === "string" && err.stdout.trim().length > 0) {
        brewOutdatedCache = { outdated: true, checkedAt: Date.now() };
        return true;
      }
      return null;
    }
  }

  async function detect(): Promise<AdbEnvironmentInfo> {
    const brew = findBrewBinary();
    const preferredInstaller = brew ? "homebrew" : "managed";
    const checkWithTimeout = Promise.race([
      options.checkServerRunning().catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
    ]);
    const [candidates, serverRunning] = await Promise.all([
      resolveAdbCandidates(),
      checkWithTimeout,
    ]);

    const probed: Array<{
      path: string;
      source: AdbSource;
      version?: string;
      protocolVersion?: string;
    }> = [];

    for (const path of candidates) {
      try {
        const [{ stdout }, source] = await Promise.all([
          runCommand(path, ["version"], 3_000),
          classifySource(path),
        ]);
        const parsed = parseAdbVersionOutput(stdout);
        probed.push({ path, source, ...parsed });
      } catch {}
    }

    if (probed.length === 0) {
      return {
        installed: false,
        source: "none",
        serverRunning,
        canInstall: Boolean(brew) || isManagedPlatformSupported(),
        canUpgrade: false,
        canUninstall: false,
        preferredInstaller,
      };
    }

    // Prefer system/homebrew over managed so a machine never runs duplicate versions
    const primary =
      probed.find((item) => item.source === "homebrew") ??
      probed.find((item) => item.source === "system") ??
      probed[0]!;

    const conflicts: string[] = [];
    if (probed.length > 1) {
      const distinctVersions = new Set(probed.map((p) => p.version || "unknown"));
      if (distinctVersions.size > 1) {
        conflicts.push(
          `检测到多个不同版本的 ADB：${probed
            .map((p) => `${p.version || "未知"} (${p.path})`)
            .join("、")}`,
        );
      }
    }

    let canUpgrade = false;
    let upToDate: boolean | undefined = undefined;
    if (primary.source === "homebrew" && brew) {
      const outdated = await isBrewCaskOutdated(brew);
      if (outdated !== null) {
        canUpgrade = outdated;
        upToDate = !outdated;
      }
    } else if (primary.source === "managed") {
      canUpgrade = isManagedPlatformSupported();
      upToDate = managedUpToDate ? true : undefined;
    }

    const canUninstall =
      primary.source === "homebrew" || primary.source === "managed";

    return {
      installed: true,
      source: primary.source,
      version: primary.version,
      protocolVersion: primary.protocolVersion,
      binaryPath: primary.path,
      serverRunning,
      canInstall: false,
      canUpgrade,
      canUninstall,
      upToDate,
      preferredInstaller,
      conflicts: conflicts.length > 0 ? conflicts : undefined,
    };
  }

  async function runSerialized(
    action: () => Promise<AdbEnvironmentInfo>,
  ): Promise<AdbEnvironmentInfo> {
    if (activeTask) {
      throw new Error("另一个 ADB 管理操作正在进行中，请稍候");
    }
    const task = action();
    activeTask = task;
    try {
      return await task;
    } finally {
      if (activeTask === task) activeTask = null;
    }
  }

  async function installManagedPlatformTools() {
    if (!isManagedPlatformSupported()) {
      throw new Error(
        `暂不支持自动安装 ${process.platform}/${process.arch} 平台的托管 ADB，请通过系统包管理器安装 android-tools`,
      );
    }
    const downloadUrl = PLATFORM_TOOLS_URLS[process.platform]!;
    const tmpRoot = join(appDataDirectory(), "tmp", `adb-${Date.now()}`);
    const zipPath = join(tmpRoot, "platform-tools.zip");
    const extractDir = join(tmpRoot, "extract");
    await mkdir(extractDir, { recursive: true });
    try {
      const res = await fetch(downloadUrl, {
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        throw new Error(`下载 platform-tools 失败 (HTTP ${res.status})`);
      }
      const data = Buffer.from(await res.arrayBuffer());
      await writeFile(zipPath, data);

      if (process.platform === "win32") {
        await runCommand("tar", ["-xf", zipPath, "-C", extractDir], 60_000);
      } else {
        await runCommand("unzip", ["-oq", zipPath, "-d", extractDir], 60_000);
      }

      const extractedDir = join(extractDir, "platform-tools");
      const targetDir = managedPlatformToolsDir();
      const adbBin = managedAdbPath();
      if (existsSync(adbBin)) {
        await runCommand(adbBin, adbServerArgs("kill-server"), 5_000).catch(
          () => undefined,
        );
      }
      await rm(targetDir, { recursive: true, force: true });
      await rename(extractedDir, targetDir);
      if (process.platform !== "win32") {
        await chmod(adbBin, 0o755);
      }
      await runCommand(adbBin, adbServerArgs("start-server"), 15_000);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  function startServer() {
    return runSerialized(async () => {
      const info = await detect();
      if (!info.installed || !info.binaryPath) {
        throw new Error("尚未安装 ADB，请先安装");
      }
      await runCommand(info.binaryPath, adbServerArgs("start-server"), 15_000);
      return detect();
    });
  }

  function install() {
    return runSerialized(async () => {
      const info = await detect();
      if (info.installed) {
        throw new Error(
          `本机已安装 ADB (${info.version || info.binaryPath})，无需重复安装`,
        );
      }
      const brew = findBrewBinary();
      if (brew) {
        await runCommand(
          brew,
          ["install", "--cask", "android-platform-tools"],
          180_000,
          { HOMEBREW_NO_AUTO_UPDATE: "1" },
        );
        brewOutdatedCache = { outdated: false, checkedAt: Date.now() };
        const after = await detect();
        if (after.binaryPath) {
          await runCommand(
            after.binaryPath,
            adbServerArgs("start-server"),
            15_000,
          ).catch(() => undefined);
        }
        return detect();
      }

      await installManagedPlatformTools();
      managedUpToDate = true;
      return detect();
    });
  }

  function upgrade() {
    return runSerialized(async () => {
      const info = await detect();
      if (!info.installed || !info.binaryPath) {
        throw new Error("尚未安装 ADB，请先安装");
      }
      if (info.source === "homebrew") {
        const brew = findBrewBinary();
        if (!brew) throw new Error("未找到 Homebrew");
        await runCommand(
          info.binaryPath,
          adbServerArgs("kill-server"),
          5_000,
        ).catch(() => undefined);
        try {
          await runCommand(
            brew,
            ["upgrade", "--cask", "android-platform-tools"],
            180_000,
            { HOMEBREW_NO_AUTO_UPDATE: "1" },
          );
        } catch (upgradeErr) {
          // Best-effort restore of the existing ADB daemon, then propagate the upgrade failure.
          await runCommand(
            info.binaryPath,
            adbServerArgs("start-server"),
            15_000,
          ).catch(() => undefined);
          throw upgradeErr;
        }
        brewOutdatedCache = { outdated: false, checkedAt: Date.now() };
        const after = await detect();
        if (after.binaryPath) {
          await runCommand(
            after.binaryPath,
            adbServerArgs("start-server"),
            15_000,
          ).catch(() => undefined);
        }
        return detect();
      }
      if (info.source === "managed") {
        await installManagedPlatformTools();
        managedUpToDate = true;
        return detect();
      }
      throw new Error(
        `当前 ADB 为系统/SDK 安装 (${info.binaryPath})，请通过原工具升级`,
      );
    });
  }

  function uninstall() {
    return runSerialized(async () => {
      const info = await detect();
      if (!info.installed || !info.binaryPath) {
        throw new Error("本机未安装 ADB");
      }
      if (info.source === "homebrew") {
        const brew = findBrewBinary();
        if (!brew) throw new Error("未找到 Homebrew");
        await runCommand(info.binaryPath, adbServerArgs("kill-server"), 5_000).catch(
          () => undefined,
        );
        await runCommand(
          brew,
          ["uninstall", "--cask", "android-platform-tools"],
          60_000,
          { HOMEBREW_NO_AUTO_UPDATE: "1" },
        );
        brewOutdatedCache = null;
        return detect();
      }
      if (info.source === "managed") {
        await runCommand(info.binaryPath, adbServerArgs("kill-server"), 5_000).catch(
          () => undefined,
        );
        await rm(managedPlatformToolsDir(), { recursive: true, force: true });
        managedUpToDate = false;
        return detect();
      }
      throw new Error(
        `出于安全考虑，不会卸载非托管的系统/SDK ADB (${info.binaryPath})`,
      );
    });
  }

  return {
    detect,
    startServer,
    install,
    upgrade,
    uninstall,
  };
}
