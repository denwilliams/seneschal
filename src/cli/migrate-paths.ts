import { loadConfig } from "../config/load.ts";
import { migrateWorkspacePaths } from "../workspace/migrate-paths.ts";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(`Stop and back up first.
Source checkout: npm run migrate-paths -- --stopped [options]
Docker Compose: docker compose run --rm --no-deps harness node dist/cli/migrate-paths.js --stopped [options]
Options for moved legacy data: --from-data-dir /old/data [--from-data-dir-alias /old/alias] --confirm-channel C1 ...
See docs/relocation.md. No work is dispatched; failures are reported per channel.`);
} else {
  let fromDataDir: string | undefined;
  let fromDataDirAlias: string | undefined;
  const confirmChannels: string[] = [];
  let stopped = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--stopped") stopped = true;
    else if (arg === "--from-data-dir" || arg === "--from-data-dir-alias" || arg === "--confirm-channel") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      if (arg === "--from-data-dir") fromDataDir = value;
      else if (arg === "--from-data-dir-alias") fromDataDirAlias = value;
      else confirmChannels.push(value);
    } else throw new Error(`Unknown migration option: ${arg}`);
  }
  const { dataDir } = loadConfig(process.env.HARNESS_CONFIG);
  const results = await migrateWorkspacePaths({ dataDir, stopped, fromDataDir, fromDataDirAlias, confirmChannels });
  for (const result of results) console.log(JSON.stringify(result));
  if (results.some(result => result.status === "failed")) process.exitCode = 1;
}
