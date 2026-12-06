import assert from "node:assert/strict";
import { once } from "node:events";
import process from "node:process";

// Self-test of the cut controller only; no transaction, filesystem I/O or receipt.
for (const cut of process.argv.slice(2)) {
  const release = once(process, "message");
  process.send({ cut });
  const [message] = await release;
  assert.deepEqual(message, { resume: cut });
}
process.disconnect();
