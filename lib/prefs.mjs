import fs from "node:fs";
import path from "node:path";

export const PREFS_VERSION = 2;

export const DEFAULT_PREFS = Object.freeze({
  version: PREFS_VERSION,
  hiddenAccounts: [],
  hiddenProviders: [],
  staleDays: 7,
  hideStale: true,
  hideLapsed: false,
  hideDisabled: false,
  permanentOnly: false,
  defaultTab: "credits",
  sortBy: "soonest",
  remoteNodes: [],
});

const VALID_TABS = new Set(["credits", "timeline", "cycle", "balance", "all"]);
const VALID_SORTS = new Set(["soonest", "expiringAmount", "remaining", "provider"]);

export function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
}

function sanitizeStringList(list, maxLen = 200) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > 256 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sanitizeRemoteNodes(nodes) {
  if (!Array.isArray(nodes)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue;
    const urlStr = String(raw.url || "").trim();
    if (!urlStr || urlStr.length > 512) continue;
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const id = String(raw.id || urlStr).trim().slice(0, 80);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(raw.name || parsed.host).trim().slice(0, 64),
      url: parsed.href.replace(/\/+$/, ""),
      enabled: raw.enabled !== false,
    });
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizePrefs(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const staleDaysNum = Number(src.staleDays);
  const fromLegacyV1 = src.version === undefined || Number(src.version) < PREFS_VERSION;
  return {
    version: PREFS_VERSION,
    hiddenAccounts: sanitizeStringList(src.hiddenAccounts),
    hiddenProviders: sanitizeStringList(src.hiddenProviders),
    staleDays: Number.isFinite(staleDaysNum) && staleDaysNum >= 0 && staleDaysNum <= 365 ? Math.round(staleDaysNum) : DEFAULT_PREFS.staleDays,
    hideStale: typeof src.hideStale === "boolean" ? src.hideStale : DEFAULT_PREFS.hideStale,
    // v2 migration: do not auto-hide lapsed/disabled accounts (e.g. Doubao signed in on another Magpie)
    hideLapsed: fromLegacyV1 ? DEFAULT_PREFS.hideLapsed : typeof src.hideLapsed === "boolean" ? src.hideLapsed : DEFAULT_PREFS.hideLapsed,
    hideDisabled: fromLegacyV1 ? DEFAULT_PREFS.hideDisabled : typeof src.hideDisabled === "boolean" ? src.hideDisabled : DEFAULT_PREFS.hideDisabled,
    permanentOnly: typeof src.permanentOnly === "boolean" ? src.permanentOnly : DEFAULT_PREFS.permanentOnly,
    defaultTab: VALID_TABS.has(src.defaultTab) ? src.defaultTab : DEFAULT_PREFS.defaultTab,
    sortBy: VALID_SORTS.has(src.sortBy) ? src.sortBy : DEFAULT_PREFS.sortBy,
    remoteNodes: sanitizeRemoteNodes(src.remoteNodes),
  };
}

export function createPrefsStore(dataDir) {
  const file = path.join(dataDir, "prefs.json");

  function read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return normalizePrefs(parsed);
    } catch {
      return normalizePrefs({});
    }
  }

  function update(patch) {
    const cur = read();
    const merged = { ...cur, version: PREFS_VERSION };
    if (patch && typeof patch === "object") {
      for (const key of Object.keys(DEFAULT_PREFS)) {
        if (key === "version") continue;
        if (Object.prototype.hasOwnProperty.call(patch, key)) {
          merged[key] = patch[key];
        }
      }
    }
    const next = normalizePrefs(merged);
    writeAtomic(file, JSON.stringify(next, null, 2) + "\n");
    return next;
  }

  return { file, read, update };
}
