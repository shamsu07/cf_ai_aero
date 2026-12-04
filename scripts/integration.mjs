import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

await mkdir(".wrangler", { recursive: true });
const directory = await mkdtemp(".wrangler/integration-");
const configPath = `${directory}/wrangler.jsonc`;
const config = JSON.parse(await readFile("wrangler.jsonc", "utf8"));
delete config.ai;
config.main = "../../src/index.ts";
config.assets.directory = "../../public";
config.services = [{ binding: "AI", service: "aero-fixture-model" }];
await writeFile(configPath, JSON.stringify(config));

const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: `${directory}/logs` };
const worker = spawn(process.execPath, [
  "node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--ip", "127.0.0.1", "--port", "0",
  "--config", configPath, "--config", "test/fixtures/wrangler.jsonc", "--persist-to", `${directory}/state`,
], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
worker.stdout.on("data", (data) => { log += data; });
worker.stderr.on("data", (data) => { log += data; });

try {
  let base;
  for (let step = 0; step < 120; step += 1) {
    base = log.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (base || worker.exitCode !== null || worker.signalCode !== null) break;
    await wait(250);
  }
  if (!base) throw new Error("Local Worker did not start.");
  const smoke = spawn(process.execPath, ["scripts/smoke.mjs"], {
    env: { ...env, AERO_URL: base },
    stdio: "inherit",
  });
  const [code] = await once(smoke, "exit");
  if (code !== 0) throw new Error("Integration smoke failed.");
} catch (error) {
  console.error(log);
  throw error;
} finally {
  if (worker.exitCode === null && worker.signalCode === null) {
    const exited = once(worker, "exit");
    worker.kill();
    await exited;
  }
  await rm(directory, { recursive: true, force: true });
}
