import { readFile, writeFile } from "node:fs/promises";

import { withLock } from "../../lib/state/state-file-utils.js";

const [counterFile, lockKey, rounds] = process.argv.slice(2);
for (let round = 0; round < Number(rounds); round += 1) {
  await withLock(lockKey, async () => {
    const current = Number(await readFile(counterFile, "utf8"));
    await writeFile(counterFile, String(current + 1), "utf8");
  });
}
