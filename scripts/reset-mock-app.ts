/** Restores mock-app to its original, buggy state so the demo can run again. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function resetMockApp(root = ROOT): Promise<void> {
  await fs.copyFile(path.join(root, "examples", "fixtures", "orders.buggy.ts"), path.join(root, "mock-app", "src", "orders.ts"));
  await fs.rm(path.join(root, "mock-app", "tests", "orders.tdai.test.ts"), { force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await resetMockApp();
  console.log("mock-app reset: src/orders.ts restored, generated test removed.");
}
