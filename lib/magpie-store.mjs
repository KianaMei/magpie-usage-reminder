import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function resolveMagpieDir(explicitDir) {
  const candidates = [
    explicitDir,
    process.env.MAGPIE_CONFIG_DIR,
    process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, "magpie") : "",
    path.join(os.homedir(), ".config", "magpie"),
  ];
  for (const dir of candidates) {
    if (!dir || typeof dir !== "string") continue;
    const resolved = path.resolve(dir);
    if (
      fs.existsSync(path.join(resolved, "quotas.json")) ||
      fs.existsSync(path.join(resolved, "logins.json")) ||
      fs.existsSync(path.join(resolved, "providers.json"))
    ) {
      return resolved;
    }
  }
  return path.resolve(explicitDir || process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), ".config", "magpie"));
}

/**
 * Reads non-secret operational state from a Magpie config directory.
 * Credentials in plugin-auth.json are intentionally NOT returned here.
 */
export function loadMagpieState(magpieDir) {
  const quotas = readJsonSafe(path.join(magpieDir, "quotas.json"), {}) || {};
  const loginsRaw = readJsonSafe(path.join(magpieDir, "logins.json"), []);
  const logins = Array.isArray(loginsRaw) ? loginsRaw : [];
  const providersRaw = readJsonSafe(path.join(magpieDir, "providers.json"), {});
  const providers = Array.isArray(providersRaw?.providers) ? providersRaw.providers : [];
  const pluginProvidersRaw = readJsonSafe(path.join(magpieDir, "plugin-providers.json"), []);
  const pluginProviders = Array.isArray(pluginProvidersRaw) ? pluginProvidersRaw : [];
  const creditsDaily = readJsonSafe(path.join(magpieDir, "credits-daily.json"), {}) || {};
  const gateway = readJsonSafe(path.join(magpieDir, "gateway.json"), {}) || {};
  const checkin = readJsonSafe(path.join(magpieDir, "plugin-checkin.json"), {}) || {};

  // Optional zero-request reuse of magpie-workbuddy-plus snapshot if installed locally
  const wbPlusSnapshot = readWorkBuddyPlusSnapshot(magpieDir);

  const host = String(gateway?.host || os.hostname() || "local");
  const version = String(gateway?.version || "");

  return {
    magpieDir,
    host,
    version,
    quotas,
    logins,
    providers,
    pluginProviders,
    creditsDaily,
    checkin,
    wbPlusSnapshot,
  };
}

/**
 * Reads ONLY credentials needed on the backend for read-only billing endpoints.
 * Callers must NEVER include any returned field in HTTP responses or logs.
 */
export function readPluginAuthMap(magpieDir) {
  const raw = readJsonSafe(path.join(magpieDir, "plugin-auth.json"), {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function readWorkBuddyPlusSnapshot(magpieDir) {
  const file = path.join(magpieDir, "plugins", "node_modules", "magpie-workbuddy-plus", "page", "data.js");
  try {
    const txt = fs.readFileSync(file, "utf8");
    const idx = txt.indexOf("=");
    if (idx < 0) return null;
    const body = txt.slice(idx + 1).trim().replace(/;\s*$/, "");
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function providerDisplayName(providerId, providers, pluginProviders, quotaName) {
  if (quotaName && typeof quotaName === "string" && quotaName.trim()) {
    return quotaName.trim();
  }
  const pp = pluginProviders.find((p) => p?.id === providerId);
  if (pp?.name) return String(pp.name);
  const pr = providers.find((p) => p?.id === providerId);
  if (pr?.name) return String(pr.name);
  return providerId;
}

export function parseProviderAgent(agent) {
  const s = String(agent || "");
  if (s.startsWith("plugin:")) return s.slice("plugin:".length);
  return s;
}
