import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 锁根在系统临时目录下、全机共用;本文件会整个删掉它,不隔离就会删掉同时在跑的别的 run 的锁。
const privateTmp = mkdtempSync(join(tmpdir(), "test-locks-"));
Object.assign(process.env, { TMPDIR: privateTmp, TEMP: privateTmp, TMP: privateTmp });
const { runGlobalTestEnvironmentSerial } = await import("../lib/formal-runtime/test-locks.js");

test.after(() => rm(privateTmp, { recursive: true, force: true }));

const TEST_LOCK_ROOT = join(tmpdir(), "openclaw-test-locks");
const GLOBAL_LOCK_DIR = join(TEST_LOCK_ROOT, "global-test-environment");
const OWNER_FILE = join(GLOBAL_LOCK_DIR, "owner.json");

async function resetLockRoot() {
  await rm(TEST_LOCK_ROOT, { recursive: true, force: true });
}

test("runGlobalTestEnvironmentSerial reaps stale lock owned by dead process", async () => {
  await resetLockRoot();
  await mkdir(GLOBAL_LOCK_DIR, { recursive: true });
  await writeFile(OWNER_FILE, JSON.stringify({
    pid: 999999,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  }, null, 2));

  let entered = false;
  await runGlobalTestEnvironmentSerial(async () => {
    entered = true;
  }, {
    timeoutMs: 200,
    pollMs: 10,
  });

  assert.equal(entered, true);
  await resetLockRoot();
});

test("runGlobalTestEnvironmentSerial reaps stale legacy lock without owner metadata", async () => {
  await resetLockRoot();
  await mkdir(GLOBAL_LOCK_DIR, { recursive: true });
  const staleAt = new Date(Date.now() - 60_000);
  await utimes(GLOBAL_LOCK_DIR, staleAt, staleAt);

  let entered = false;
  await runGlobalTestEnvironmentSerial(async () => {
    entered = true;
  }, {
    timeoutMs: 200,
    pollMs: 10,
  });

  assert.equal(entered, true);
  await resetLockRoot();
});
