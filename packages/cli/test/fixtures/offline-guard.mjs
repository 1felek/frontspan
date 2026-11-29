import { writeSync } from "node:fs";
import { Socket } from "node:net";

function rejectNetwork() {
  // Mark attempts synchronously, even if the CLI catches the error and exits.
  writeSync(2, "FRONTSPAN_TEST_NETWORK_ATTEMPT\n");
  throw new Error("Network is not allowed in CLI subprocess tests.");
}

// Also catches HTTP clients that do not use the global fetch implementation.
globalThis.fetch = rejectNetwork;
Socket.prototype.connect = rejectNetwork;
