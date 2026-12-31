import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_PORT, resolveMagpieDir, startServer } from "./lib/server.mjs";

let started = null;

function resolvePort(options) {
  for (const raw of [options?.port, process.env.MAGPIE_USAGE_REMINDER_PORT]) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  }
  return DEFAULT_PORT;
}

function start(input, options) {
  if (!started) {
    const port = resolvePort(options);
    const magpieDir = resolveMagpieDir(input?.directory);
    started = startServer({ port, magpieDir })
      .then((info) => {
        console.log(`[magpie-usage-reminder] listening on http://127.0.0.1:${info.port} (config: ${magpieDir})`);
        return info;
      })
      .catch((err) => {
        console.error("[magpie-usage-reminder] failed to start:", err?.message || err);
        return null;
      });
  }
  return started;
}

export default {
  id: "magpie-usage-reminder",
  server: async (input, options) => {
    // Do not block Magpie's plugin host init if port binding takes a moment;
    // catch everything so this page service can never destabilize other plugins.
    try {
      await Promise.race([
        start(input, options),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch (err) {
      console.error("[magpie-usage-reminder] init error:", err?.message || err);
    }
    return {};
  },
};

// Standalone CLI mode for local debugging: `node index.mjs --standalone`
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain && process.argv.includes("--standalone")) {
  start({}, {}).then((info) => {
    if (!info) process.exit(1);
  });
}
