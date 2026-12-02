/** `npm start` — runs the TDAI webhook server until interrupted. */
import { configFromEnv, createTdai } from "../app.js";

const config = configFromEnv();
const tdai = createTdai(config);
const port = Number(process.env.TDAI_PORT ?? 7070);
const { url } = await tdai.webhook.listen(port, process.env.TDAI_HOST ?? "127.0.0.1");

console.log(`TDAI listening on ${url}`);
console.log(`  POST ${url}/webhook        (Grafana / Prometheus / Datadog / generic JSON)`);
console.log(`  GET  ${url}/incidents/:id  (incident status)`);
console.log(`  workspace: ${config.workspaceRoot}`);
console.log(`  model:     ${tdai.modelClient.name}${config.dryRun ? " (dry run)" : ""}`);

const shutdown = async () => {
  console.log("Shutting down…");
  await tdai.webhook.close();
  await tdai.pipeline.idle();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
