/**
 * Run the SVV Lens lookup locally against real APIs, using the repo .env.
 * No cache, no auth: this exercises lookup.js exactly as the Worker runs it.
 *
 * Usage: node worker/company-lens/test-local.js nexcade.ai [more domains]
 */
import "dotenv/config";
import { lookup } from "./src/lookup.js";

const domains = process.argv.slice(2);
if (!domains.length) {
  console.error("Usage: node worker/company-lens/test-local.js <domain> [...]");
  process.exit(1);
}

for (const d of domains) {
  const t0 = Date.now();
  const r = await lookup(d, process.env, { onPartial: (p) => console.log(`  quick facts at ${((Date.now() - t0) / 1000).toFixed(1)}s: ${p.name}, ${p.location || "location unknown"}`) });
  console.log(`\n===== ${d} (${((Date.now() - t0) / 1000).toFixed(1)}s) =====`);
  console.log(JSON.stringify(r, null, 2));
}
