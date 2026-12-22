// lib/state/state-file-utils.js — File utilities, locking, and path safety
import { mkdir, readFile, rm, writeFile, rename, stat, symlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { HOME, IS_WINDOWS } from "./state-paths.js";

// Lock maps — owned here, withLock operates on them directly
export const operationLocks = new Map();
const recentOperationGuards = new Map(); // key → timeout handle
const CROSS_PROCESS_LOCK_ROOT = join(tmpdir(), "openclaw-state-locks");

// Windows 上目标文件正被别的句柄打开(并发读者/写者、杀毒扫描)时,覆盖式 rename 会拿到这几个码,
// 句柄一放就好;POSIX 的 rename 没有这个状态,遇错即真错,不重试。
const WINDOWS_SHARING_ERROR_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_RETRY_BUDGET_MS = 5000;

async function renameReplacing(sourcePath, targetPath) {
  const deadline = Date.now() + WINDOWS_RENAME_RETRY_BUDGET_MS;
  for (;;) {
    try {
      await rename(sourcePath, targetPath);
      return;
    } catch (error) {
      if (!IS_WINDOWS || !WINDOWS_SHARING_ERROR_CODES.has(error?.code) || Date.now() >= deadline) throw error;
      await sleep(5 + Math.random() * 20);
    }
  }
}

export async function atomicWriteFile(filePath, data) {
  const tmp = filePath + `.tmp-${randomBytes(4).toString("hex")}`;
  // 父目录先保证存在:运行时目录(control-plane/ 等)被 gitignore,全新 checkout(CI)里缺席,
  // 原子写的临时文件与正本同目录,父缺席=ENOENT。属"原子写"契约的一部分,不是各调用方的事。
  await mkdir(dirname(tmp), { recursive: true });
  await writeFile(tmp, data);
  await renameReplacing(tmp, filePath);
}

// 目录级链的唯一写点。type 用 junction:Windows 建符号链接要特权(或开发者模式),目录联接不要,
// 而 lstat/readlink/unlink/rm 对两者同语义;POSIX 忽略 type,照旧是符号链接。
// 联接只认绝对目标,与树链规范(绝对路径目标)一致,resolve 兜底。
export async function linkDirectory(targetDir, linkPath) {
  await symlink(resolve(targetDir), linkPath, "junction");
}

function buildCrossProcessLockPath(key) {
  return join(
    CROSS_PROCESS_LOCK_ROOT,
    createHash("sha256").update(key).digest("hex"),
  );
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readCrossProcessLockOwner(lockPath) {
  try {
    const raw = await readFile(join(lockPath, "owner.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function maybeClearStaleCrossProcessLock(lockPath, key, timeoutMs, pollMs) {
  const owner = await readCrossProcessLockOwner(lockPath);
  if (!owner || owner.key !== key) {
    const lockStat = await stat(lockPath).catch(() => null);
    const orphanGraceMs = Math.max(250, pollMs * 4);
    if (lockStat && (Date.now() - lockStat.mtimeMs) > orphanGraceMs) {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {});
      return true;
    }
    return false;
  }

  const ownerPid = Number(owner.pid) || 0;
  const ownerTs = Number(owner.ts) || 0;
  const stale = !isProcessAlive(ownerPid)
    || (ownerTs > 0 && (Date.now() - ownerTs) > timeoutMs);
  if (!stale) {
    return false;
  }

  await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  return true;
}

// 建锁目录失败是不是因为锁被占着。Windows:前任持有者的锁目录处于"待删除"态时,mkdir 报 EPERM 而不是 EEXIST,同样是占用。
export function isLockDirectoryHeld(error) {
  return error?.code === "EEXIST" || (IS_WINDOWS && error?.code === "EPERM");
}

async function acquireCrossProcessLock(key, { timeoutMs = 30000, pollMs = 25 } = {}) {
  const lockPath = buildCrossProcessLockPath(key);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  await mkdir(CROSS_PROCESS_LOCK_ROOT, { recursive: true });

  while (Date.now() < deadline) {
    try {
      await mkdir(lockPath);
      await writeFile(join(lockPath, "owner.json"), JSON.stringify({
        key,
        pid: process.pid,
        ts: Date.now(),
      }, null, 2), "utf8");
      return async () => {
        // 等锁者可能正读着 owner.json:Windows 上目录会短暂删不掉,重试到删净,否则锁要等超时才清。
        await rm(lockPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {});
      };
    } catch (error) {
      if (!isLockDirectoryHeld(error)) {
        throw error;
      }
      lastError = error;
      const cleared = await maybeClearStaleCrossProcessLock(lockPath, key, timeoutMs, pollMs);
      if (!cleared) {
        await sleep(pollMs);
      }
    }
  }

  throw new Error(`withLock("${key}") timed out after ${timeoutMs}ms`, { cause: lastError });
}

export async function withLock(key, fn, { timeoutMs = 30000 } = {}) {
  const normalizedKey = typeof key === "string" && key.trim()
    ? key.trim()
    : String(key || "");
  if (!normalizedKey || typeof fn !== "function") {
    return fn?.();
  }

  const previous = operationLocks.get(normalizedKey) || Promise.resolve();
  let releaseCurrent;
  const current = new Promise((resolve) => {
    releaseCurrent = resolve;
  });
  operationLocks.set(normalizedKey, current);

  // Timeout guard: if previous lock holder hangs, don't block forever
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    const h = setTimeout(() => {
      timedOut = true;
      reject(new Error(`withLock("${normalizedKey}") timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    h?.unref?.();
  });

  try {
    await Promise.race([previous, timeoutPromise]);
  } catch (e) {
    if (timedOut) {
      console.error(`[withLock] ${e.message}`);
      // Force-release stale lock so subsequent callers aren't blocked
      if (operationLocks.get(normalizedKey) === current) {
        operationLocks.delete(normalizedKey);
      }
      releaseCurrent?.();
      throw e;
    }
  }

  let releaseCrossProcessLock = null;
  try {
    releaseCrossProcessLock = await acquireCrossProcessLock(normalizedKey, { timeoutMs });
    return await fn();
  } finally {
    await releaseCrossProcessLock?.();
    if (operationLocks.get(normalizedKey) === current) {
      operationLocks.delete(normalizedKey);
    }
    releaseCurrent?.();
  }
}

export function rememberRecentOperation(key, ttlMs = 60000) {
  if (!key || recentOperationGuards.has(key)) {
    return false;
  }

  const handle = setTimeout(() => {
    recentOperationGuards.delete(key);
  }, ttlMs);
  handle?.unref?.();
  recentOperationGuards.set(key, handle);
  return true;
}

export function clearRecentOperationGuards() {
  for (const [, handle] of recentOperationGuards.entries()) {
    clearTimeout(handle);
  }
  recentOperationGuards.clear();
}

export function esc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function readJsonFile(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// 路径的 `/` 分隔形态:写进配置/合约/索引、给 agent 看、与模式匹配时用;POSIX 上原样返回。
export function toSlashPath(filePath) {
  return String(filePath || "").split(sep).join("/");
}

// 路径与文件名的比较形态:Windows 文件系统大小写不敏感,同一处的不同大小写拼写必须判为同一个;
// 物理化只归一已存在的部分,还没建出来的文件名保留调用方的拼写,所以比较时仍要过这里。POSIX 原样返回。
export function comparablePath(value) {
  return IS_WINDOWS && typeof value === "string" ? value.toLowerCase() : value;
}

export function isSamePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

// 路径包含的唯一判定(词法,含根本身;异盘符与 UNC 天然不含)。
export function isInsidePath(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  const target = comparablePath(resolve(targetPath));
  const root = comparablePath(resolve(rootPath));
  return target === root || target.startsWith(`${root}${sep}`);
}

export function isPathWithin(filePath, allowedDir) {
  return isInsidePath(String(filePath).replace(/^~/, HOME), allowedDir);
}
