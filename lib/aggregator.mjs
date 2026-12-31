import { parseProviderAgent, providerDisplayName } from "./magpie-store.mjs";
import { round2, supportsLiveAdapter } from "./adapters.mjs";

const DAY_MS = 86400_000;
const BEIJING_OFFSET_MS = 8 * 3600_000;
export const LIVE_DETAIL_TTL_MS = 20_000;

// Providers known to use credit/expiry models. They stay in the Credits & Expiry tab
// and are NEVER auto-hidden as stale even when temporarily lapsed or awaiting sync on this machine.
export const CREDIT_PROVIDERS = new Set([
  "workbuddy",
  "workbuddy-ai",
  "trae-cn",
  "trae-global",
  "raccoon",
  "doubao",
  "doubao-work",
  "qoder",
  "qoder-cn",
  "qoder-team",
  "qwenwork",
  "qwenwork-intl",
  "qwenwork-enterprise",
  "codearts",
  "officeace",
  "kiro",
  "minimax-code",
  "minimax-code-global",
]);

function isCreditUnit(unit) {
  const u = String(unit || "").trim().toLowerCase();
  return u === "credits" || u === "credit" || u === "points" || u === "point" || u === "积分" || u === "次";
}

function toBeijingDateKey(ms) {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function parseNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeDisplayNumber(w) {
  const limit = parseNumber(w?.limit);
  const amount = parseNumber(w?.amount);
  const balance = parseNumber(w?.balance);
  const usedPct = parseNumber(w?.used);

  if (limit !== null && limit > 0) {
    const used = amount !== null ? amount : usedPct !== null ? (limit * usedPct) / 100 : 0;
    return {
      total: round2(limit),
      used: round2(used),
      remain: round2(Math.max(0, limit - used)),
      usedPct: round2(Math.max(0, Math.min(100, (used / limit) * 100))),
    };
  }
  if (balance !== null) {
    return {
      total: null,
      used: null,
      remain: round2(balance),
      usedPct: null,
    };
  }
  // Card-style window (e.g. Doubao activity card: amount = remaining count, no limit)
  if (amount !== null && limit === null && usedPct === null) {
    return {
      total: null,
      used: null,
      remain: round2(amount),
      usedPct: null,
    };
  }
  if (usedPct !== null) {
    return {
      total: 100,
      used: round2(usedPct),
      remain: round2(Math.max(0, 100 - usedPct)),
      usedPct: round2(Math.max(0, Math.min(100, usedPct))),
    };
  }
  return { total: null, used: null, remain: null, usedPct: null };
}

function parseBalanceValue(bal) {
  if (typeof bal !== "string") return { currency: null, value: null };
  const s = bal.trim();
  const m = /^([¥$€£]|CNY|USD)\s*([0-9][0-9,]*(?:\.[0-9]+)?)$/i.exec(s);
  if (!m) return { currency: null, value: null };
  const sym = m[1].toUpperCase();
  const currency = sym === "¥" || sym === "CNY" ? "CNY" : sym === "$" || sym === "USD" ? "USD" : sym;
  const value = Number(m[2].replace(/,/g, ""));
  return { currency, value: Number.isFinite(value) ? round2(value) : null };
}

function findTodayCreditsUsed(creditsDaily, provider, user) {
  if (!creditsDaily || typeof creditsDaily !== "object" || !user) return null;
  const today = toBeijingDateKey(Date.now());
  const prefixes = [`${provider}|${user}|`, `${provider}|${user.toLowerCase()}|`];
  let best = null;
  for (const [k, v] of Object.entries(creditsDaily)) {
    const kl = k.toLowerCase();
    if (!prefixes.some((p) => kl.startsWith(p.toLowerCase()))) continue;
    const dayVal = v?.days?.[today];
    if (Number.isFinite(Number(dayVal))) {
      const isMain = kl.endsWith("|total credits") || kl.endsWith("|credits");
      if (best === null || isMain) best = round2(Number(dayVal));
    }
  }
  return best;
}

function seedLotsFromWorkBuddyPlus(wbPlusSnapshot, provider, user) {
  if (!wbPlusSnapshot || !Array.isArray(wbPlusSnapshot.accounts)) return null;
  const wantRealm = provider === "workbuddy-ai" ? "intl" : provider === "workbuddy" ? "cn" : null;
  if (!wantRealm) return null;
  const targetUser = String(user || "").toLowerCase();
  const acc = wbPlusSnapshot.accounts.find(
    (a) => a?.realm === wantRealm && String(a?.name || "").toLowerCase() === targetUser
  );
  if (!acc?.balance || !Array.isArray(acc.balance.packages)) return null;

  const lots = [];
  for (const pkg of acc.balance.packages) {
    const name = String(pkg?.name || "积分包");
    const isFreeMonthly = /free plan subscription/i.test(name) || name.includes("套餐基础") || name.includes("月度额度");
    const pkgLots = Array.isArray(pkg.lots) && pkg.lots.length ? pkg.lots : [{ balance: pkg.balance, expires: pkg.expires }];
    for (const l of pkgLots) {
      const rem = round2(l?.balance);
      if (!(rem > 0)) continue;
      const expMs = Number(l?.expires) || 0;
      const expiresAt = expMs > 0 ? new Date(expMs).toISOString() : null;
      const kind = isFreeMonthly ? "reset" : expiresAt ? "expire" : "permanent";
      lots.push({
        name,
        remain: rem,
        total: round2(pkg.size || rem),
        used: round2(Math.max(0, (pkg.size || rem) - rem)),
        unit: "credits",
        expiresAt,
        kind,
      });
    }
  }
  lots.sort((a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity));
  const atMs = Number(wbPlusSnapshot.balanceAt) || Date.parse(wbPlusSnapshot.generated || "") || 0;
  return {
    at: atMs > 0 ? new Date(atMs).toISOString() : null,
    source: "wbplus-cache",
    unit: "credits",
    remain: round2(acc.balance.balance),
    total: round2(acc.balance.size),
    used: round2(Math.max(0, (acc.balance.size || 0) - (acc.balance.balance || 0))),
    lots,
  };
}

function extractLotsFromSingleWindow(w, now) {
  const nums = normalizeDisplayNumber(w);
  const lots = [];
  const runsOutAt = w.runsOutAt ? Date.parse(w.runsOutAt) : 0;
  const runsOut = parseNumber(w.runsOut);
  const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : 0;
  const outlasts = parseNumber(w.outlasts) || 0;
  const unit = w.unit || "credits";

  if (runsOutAt > now && (runsOut !== null && runsOut > 0 ? runsOut : nums.remain) > 0) {
    const expiringAmt = runsOut !== null && runsOut > 0 ? round2(runsOut) : nums.remain;
    lots.push({
      name: w.name || "积分",
      remain: expiringAmt,
      unit,
      expiresAt: new Date(runsOutAt).toISOString(),
      kind: "expire",
    });
    const rest = nums.remain !== null ? round2(Math.max(0, nums.remain - expiringAmt)) : 0;
    if (rest > 0) {
      if (resetsAt > now && resetsAt !== runsOutAt && outlasts < rest) {
        const atReset = round2(Math.max(0, rest - outlasts));
        if (atReset > 0) {
          lots.push({
            name: w.name || "积分",
            remain: atReset,
            unit,
            expiresAt: new Date(resetsAt).toISOString(),
            kind: "reset",
          });
        }
        if (outlasts > 0) {
          lots.push({
            name: w.name || "积分",
            remain: round2(outlasts),
            unit,
            expiresAt: null,
            kind: "permanent",
          });
        }
      } else {
        lots.push({
          name: w.name || "积分",
          remain: rest,
          unit,
          expiresAt: null,
          kind: "permanent",
        });
      }
    }
  } else if (resetsAt > now && nums.remain !== null && nums.remain > 0) {
    const atReset = round2(Math.max(0, nums.remain - outlasts));
    if (atReset > 0) {
      lots.push({
        name: w.name || "周期额度",
        remain: atReset,
        total: nums.total,
        unit,
        expiresAt: new Date(resetsAt).toISOString(),
        kind: "reset",
      });
    }
    if (outlasts > 0) {
      lots.push({
        name: w.name || "积分",
        remain: round2(outlasts),
        unit,
        expiresAt: null,
        kind: "permanent",
      });
    }
  } else if (nums.remain !== null && nums.remain > 0) {
    lots.push({
      name: w.name || "可用积分",
      remain: nums.remain,
      total: nums.total,
      unit,
      expiresAt: null,
      kind: "permanent",
    });
  }
  return lots;
}

export function buildFallbackLotsFromWindows(windows, now) {
  if (!Array.isArray(windows) || !windows.length) return [];

  // Filter out pure info/checkin windows that carry neither numbers nor expiry timestamps
  const meaningful = windows.filter(
    (w) =>
      parseNumber(w?.limit) !== null ||
      parseNumber(w?.amount) !== null ||
      parseNumber(w?.balance) !== null ||
      parseNumber(w?.runsOut) !== null ||
      Boolean(w?.runsOutAt) ||
      Boolean(w?.resetsAt)
  );
  if (!meaningful.length) return [];

  // If there is an aggregate "Total credits" window or a single non-aside window beside aside sub-windows
  // (WorkBuddy, Raccoon, Trae), read only the primary non-aside window(s) to avoid double counting.
  const nonAside = meaningful.filter((w) => !w?.aside);
  const targets = nonAside.length > 0 ? nonAside : [meaningful[0]];

  // If one window is explicitly named "Total credits", use it alone
  const totalWin = targets.find((w) => /^total\s+credits$/i.test(String(w?.name || "").trim()));
  const selected = totalWin ? [totalWin] : targets;

  const lots = [];
  for (const w of selected) {
    lots.push(...extractLotsFromSingleWindow(w, now));
  }
  return lots;
}

/**
 * Aggregates lots into a clean per-day (UTC+8) expiry schedule.
 * Days with 0 expiring credits are omitted. Permanent (no-expiry) credits are
 * returned separately as `permanentRemain` instead of polluting daily rows.
 */
export function buildDailySchedule(lots, now = Date.now()) {
  const byDay = new Map();
  let permanentRemain = 0;

  for (const lot of Array.isArray(lots) ? lots : []) {
    const rem = round2(lot?.remain);
    if (!(rem > 0)) continue;
    if (!lot?.expiresAt || lot.kind === "permanent") {
      permanentRemain = round2(permanentRemain + rem);
      continue;
    }
    const ms = Date.parse(lot.expiresAt);
    if (!Number.isFinite(ms) || ms <= now) continue;

    const date = toBeijingDateKey(ms);
    const cur = byDay.get(date) || {
      date,
      earliestMs: ms,
      earliestAt: new Date(ms).toISOString(),
      expire: 0,
      reset: 0,
      total: 0,
      unit: lot.unit || "credits",
    };
    if (ms < cur.earliestMs) {
      cur.earliestMs = ms;
      cur.earliestAt = new Date(ms).toISOString();
    }
    if (lot.kind === "reset") cur.reset = round2(cur.reset + rem);
    else cur.expire = round2(cur.expire + rem);
    cur.total = round2(cur.expire + cur.reset);
    byDay.set(date, cur);
  }

  const days = [...byDay.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(({ earliestMs: _ignore, ...row }) => ({
      ...row,
      kind: row.expire > 0 && row.reset > 0 ? "mixed" : row.expire > 0 ? "expire" : "reset",
    }));

  return { days, permanentRemain };
}

function classifyAccount(provider, quota, detail) {
  if (detail?.lots?.length) return "credits";
  if (CREDIT_PROVIDERS.has(provider)) return "credits";
  const windows = Array.isArray(quota?.windows) ? quota.windows : [];
  const hasCreditUnit = windows.some(
    (w) => isCreditUnit(w?.unit) || Boolean(w?.runsOutAt) || Number(w?.outlasts) > 0
  );
  if (hasCreditUnit) return "credits";
  if (windows.length > 0) return "cycle";
  if (quota?.balance) return "balance";
  return "cycle";
}

function computeSoonestFromSchedule(dailySchedule, windows, now) {
  let soonestAll = null;
  let soonestPermanent = null;

  for (const day of dailySchedule) {
    if (!soonestAll && day.total > 0) {
      soonestAll = {
        date: day.date,
        at: day.earliestAt,
        amount: day.total,
        expire: day.expire,
        reset: day.reset,
        kind: day.kind,
        unit: day.unit || "credits",
      };
    }
    if (!soonestPermanent && day.expire > 0) {
      soonestPermanent = {
        date: day.date,
        at: day.earliestAt,
        amount: day.expire,
        expire: day.expire,
        reset: 0,
        kind: "expire",
        unit: day.unit || "credits",
      };
    }
    if (soonestAll && soonestPermanent) break;
  }

  if (!soonestAll && Array.isArray(windows)) {
    for (const w of windows) {
      const ms = w?.resetsAt ? Date.parse(w.resetsAt) : 0;
      if (ms > now && (!soonestAll || ms < Date.parse(soonestAll.at))) {
        const nums = normalizeDisplayNumber(w);
        soonestAll = {
          date: toBeijingDateKey(ms),
          at: new Date(ms).toISOString(),
          amount: round2(nums.remain || 0),
          expire: 0,
          reset: round2(nums.remain || 0),
          kind: "reset",
          unit: w.unit || "%",
        };
      }
    }
  }

  return { soonestAll, soonestPermanent };
}

function summarizeWindowsTotals(windows) {
  const meaningful = windows.filter((w) => !w?.aside && (w.limit > 0 || w.balance !== null || (w.amount !== null && w.limit === null && w.used === null)));
  if (!meaningful.length) {
    const first = windows[0];
    return first ? normalizeDisplayNumber(first) : { total: null, used: null, remain: null, usedPct: null };
  }
  const totalWin = meaningful.find((w) => /^total\s+credits$/i.test(String(w?.name || "").trim()));
  if (totalWin) return normalizeDisplayNumber(totalWin);
  if (meaningful.length === 1) return normalizeDisplayNumber(meaningful[0]);

  // Multi-pool credit account (e.g. Doubao: subscription + incentive pools)
  let total = 0;
  let used = 0;
  let remain = 0;
  let hasTotal = false;
  for (const w of meaningful) {
    const n = normalizeDisplayNumber(w);
    if (n.remain !== null) remain += n.remain;
    if (n.total !== null) {
      total += n.total;
      hasTotal = true;
    }
    if (n.used !== null) used += n.used;
  }
  return {
    total: hasTotal ? round2(total) : null,
    used: hasTotal ? round2(used) : null,
    remain: round2(remain),
    usedPct: hasTotal && total > 0 ? round2((used / total) * 100) : null,
  };
}

/**
 * Reconciles a cached multi-lot adapter snapshot against fresher quotas.json totals.
 * Invariant: when quotas.json is newer than detail.at and reports a different remaining balance,
 * NEVER display the stale higher detail balance — immediately reflect quotas.json's live balance
 * and deduct any consumed delta from earliest-expiring lots in FIFO order while flagging
 * `needsLiveReconcile = true` so the server automatically refreshes exact upstream lots.
 */
export function reconcileDetailWithQuotas(detail, winTotals, readMs, now = Date.now()) {
  if (!detail) return { detail: null, reconciled: false, needsLiveReconcile: false };
  const detailMs = detail.at ? Date.parse(detail.at) : 0;
  const qRemain = winTotals?.remain;
  const hasQRemain = qRemain !== null && qRemain !== undefined && Number.isFinite(qRemain);
  const quotasIsNewer = readMs > 0 && (!detailMs || readMs > detailMs + 1000);
  const delta = hasQRemain ? round2(detail.remain - qRemain) : 0;
  const balanceChanged = hasQRemain && Math.abs(delta) >= 0.01;

  if (!quotasIsNewer && !balanceChanged) {
    return { detail, reconciled: false, needsLiveReconcile: false };
  }

  // If quotas.json is clearly older than our live adapter (e.g., we just clicked Refresh
  // and Magpie hasn't polled quotas.json yet), trust our fresher live adapter — except if
  // quotas.json is within 5s clock skew and already shows a lower remaining balance.
  if (detailMs > 0 && readMs > 0 && detailMs > readMs + (delta > 0 ? 5000 : 0)) {
    return { detail, reconciled: false, needsLiveReconcile: false };
  }

  if (!hasQRemain) {
    return { detail, reconciled: false, needsLiveReconcile: quotasIsNewer };
  }

  // quotas.json is newer than detail.at
  if (!balanceChanged) {
    return { detail, reconciled: false, needsLiveReconcile: false };
  }

  // Balance dropped to 0 -> immediately clear all lots
  if (qRemain <= 0) {
    return {
      detail: {
        ...detail,
        at: new Date(readMs || now).toISOString(),
        source: "quotas-reconciled",
        remain: 0,
        total: winTotals.total ?? detail.total,
        used: winTotals.used ?? winTotals.total ?? detail.total,
        lots: [],
      },
      reconciled: true,
      needsLiveReconcile: true,
    };
  }

  // Balance decreased -> FIFO-deduct `delta` from earliest-expiring lots first (non-permanent before permanent)
  if (delta > 0) {
    let toDeduct = delta;
    const sorted = [...(detail.lots || [])].sort((a, b) => {
      const ta = a.expiresAt ? Date.parse(a.expiresAt) : Infinity;
      const tb = b.expiresAt ? Date.parse(b.expiresAt) : Infinity;
      return ta - tb;
    });
    const nextLots = [];
    for (const lot of sorted) {
      const rem = round2(lot.remain);
      if (rem <= 0) continue;
      if (toDeduct > 0) {
        const take = Math.min(rem, toDeduct);
        const left = round2(rem - take);
        toDeduct = round2(toDeduct - take);
        if (left > 0) {
          nextLots.push({ ...lot, remain: left });
        }
      } else {
        nextLots.push({ ...lot });
      }
    }
    return {
      detail: {
        ...detail,
        at: new Date(readMs || now).toISOString(),
        source: "quotas-reconciled",
        remain: round2(qRemain),
        total: winTotals.total ?? detail.total,
        used: winTotals.used ?? round2(Math.max(0, (winTotals.total ?? detail.total ?? qRemain) - qRemain)),
        lots: nextLots,
      },
      reconciled: true,
      needsLiveReconcile: true,
    };
  }

  // Balance increased (e.g., new check-in / monthly refill after detail.at)
  return {
    detail: {
      ...detail,
      at: new Date(readMs || now).toISOString(),
      source: "quotas-reconciled",
      remain: round2(qRemain),
      total: winTotals.total ?? detail.total,
      used: winTotals.used ?? round2(Math.max(0, (winTotals.total ?? detail.total ?? qRemain) - qRemain)),
    },
    reconciled: true,
    needsLiveReconcile: true,
  };
}

export function buildLocalSnapshot({ state, detailsCache = {}, authKeys = new Set(), prefs, now = Date.now() }) {
  const { host, version, quotas, logins, providers, pluginProviders, creditsDaily, wbPlusSnapshot } = state;
  const staleDaysLimit = Number(prefs?.staleDays ?? 7);
  const nodeId = "local";
  const nodeName = host || "local";

  const loginsByProvUser = new Map();
  const matchedLoginIds = new Set();

  for (const login of logins) {
    const prov = parseProviderAgent(login?.agent);
    if (!prov) continue;
    const userLower = String(login?.user || "").trim().toLowerCase();
    if (userLower) loginsByProvUser.set(`${prov}/${userLower}`, login);
  }

  const accounts = [];

  for (const [key, entry] of Object.entries(quotas)) {
    const q = entry?.quota || {};
    const slashIdx = key.indexOf("/");
    const keyProv = slashIdx > 0 ? key.slice(0, slashIdx) : key;
    const keyRest = slashIdx > 0 ? key.slice(slashIdx + 1) : "";
    const provider = String(q.provider || keyProv);
    const user = String(q.user || keyRest || provider);
    const login =
      loginsByProvUser.get(`${provider}/${user.toLowerCase()}`) ||
      loginsByProvUser.get(`${provider}/${keyRest.toLowerCase()}`) ||
      null;
    if (login?.id) matchedLoginIds.add(login.id);

    const home = login?.home ? String(login.home) : "";
    const readAt = String(q.readAt || entry?.at || "");
    const readMs = readAt ? Date.parse(readAt) : 0;
    const ageDays = readMs > 0 ? (now - readMs) / DAY_MS : Infinity;
    const isCreditProv = CREDIT_PROVIDERS.has(provider);
    const isStale = !isCreditProv && staleDaysLimit > 0 && ageDays > staleDaysLimit;

    // Pick freshest detail source: prefer our own live adapter cache; only use wbplus as cold-start seed
    let rawDetail = detailsCache[key] || null;
    if (!rawDetail) {
      const wbSeed = seedLotsFromWorkBuddyPlus(wbPlusSnapshot, provider, user);
      if (wbSeed && (!readMs || !wbSeed.at || Date.parse(wbSeed.at) >= readMs)) {
        rawDetail = wbSeed;
      }
    }

    const windows = (Array.isArray(q.windows) ? q.windows : []).map((w) => ({
      name: String(w?.name || ""),
      display: w?.display ? String(w.display) : null,
      used: parseNumber(w?.used),
      amount: parseNumber(w?.amount),
      limit: parseNumber(w?.limit),
      balance: parseNumber(w?.balance),
      unit: w?.unit ? String(w.unit) : null,
      resetsAt: w?.resetsAt ? String(w.resetsAt) : null,
      runsOutAt: w?.runsOutAt ? String(w.runsOutAt) : null,
      runsOut: parseNumber(w?.runsOut),
      outlasts: parseNumber(w?.outlasts),
      aside: Boolean(w?.aside),
    }));

    const winTotals = summarizeWindowsTotals(windows);
    const { detail, reconciled, needsLiveReconcile } = reconcileDetailWithQuotas(rawDetail, winTotals, readMs, now);
    const category = classifyAccount(provider, q, detail);
    const lots = detail?.lots ? detail.lots : category === "credits" ? buildFallbackLotsFromWindows(windows, now) : [];
    const { days: dailySchedule, permanentRemain } = buildDailySchedule(lots, now);
    const { soonestAll, soonestPermanent } = computeSoonestFromSchedule(dailySchedule, windows, now);

    const primaryWin = windows.find((w) => !w.aside) || windows[0] || null;
    const balParsed = parseBalanceValue(q.balance);

    const summary = {
      remain: detail ? detail.remain : winTotals.remain,
      total: detail ? detail.total : winTotals.total,
      used: detail ? detail.used : winTotals.used,
      usedPct:
        detail && detail.total > 0
          ? round2(Math.max(0, Math.min(100, (detail.used / detail.total) * 100)))
          : winTotals.usedPct,
      permanentRemain,
      unit: detail ? detail.unit : primaryWin?.unit || balParsed.currency || (winTotals.usedPct !== null ? "%" : null),
      balanceText: q.balance ? String(q.balance) : null,
      balanceCurrency: balParsed.currency,
      balanceValue: balParsed.value,
      todayUsed: findTodayCreditsUsed(creditsDaily, provider, user),
    };

    const enabled = login ? login.on !== false : true;
    const lapsed = Boolean(login?.lapsed);
    const lapsedReason = lapsed ? String(login.lapsed) : null;
    const error = q.error ? String(q.error) : null;
    const status = lapsed ? "lapsed" : !enabled ? "disabled" : error ? "error" : isStale ? "stale" : "ok";

    const hasAuthKey = Boolean(home && authKeys.has(home));
    const canRefresh = supportsLiveAdapter(provider) && hasAuthKey;
    const detailAtMs = detail?.at ? Date.parse(detail.at) : 0;
    const detailAgeMs = detailAtMs > 0 ? Math.max(0, now - detailAtMs) : Infinity;
    const detailExpired = detail?.source !== "live-adapter" || detailAgeMs >= LIVE_DETAIL_TTL_MS;
    const needsSync = canRefresh && enabled && !lapsed && (needsLiveReconcile || !rawDetail || detailExpired);

    accounts.push({
      id: `${nodeId}::${key}`,
      key,
      nodeId,
      nodeName,
      provider,
      providerName: providerDisplayName(provider, providers, pluginProviders, q.name),
      user: login?.user ? String(login.user) : user,
      home: home || null,
      plan: q.plan ? String(q.plan) : login?.plan ? String(login.plan) : null,
      category,
      status,
      enabled,
      lapsed,
      lapsedReason,
      error,
      isStale,
      ageDays: Number.isFinite(ageDays) ? round2(ageDays) : null,
      readAt: readAt || null,
      detailAt: detail?.at || null,
      detailAgeMs: Number.isFinite(detailAgeMs) ? Math.round(detailAgeMs) : null,
      detailSource: detail?.source || "quotas-json",
      reconciled,
      needsSync,
      canRefresh,
      summary,
      lots,
      dailySchedule,
      soonest: soonestAll,
      soonestPermanent,
      windows,
    });
  }

  // Include logins that have no entry in quotas.json (e.g. doubao / doubao-work logged in elsewhere or lapsed locally)
  for (const login of logins) {
    if (login?.id && matchedLoginIds.has(login.id)) continue;
    const provider = parseProviderAgent(login?.agent);
    if (!provider) continue;
    const user = String(login?.user || login?.home || login?.id || provider);
    const home = login?.home ? String(login.home) : null;
    const key = `${provider}/${user}`;
    const enabled = login?.on !== false;
    const lapsed = Boolean(login?.lapsed);
    const hasAuthKey = Boolean(home && authKeys.has(home));
    const isCreditProv = CREDIT_PROVIDERS.has(provider);
    const canRefresh = supportsLiveAdapter(provider) && hasAuthKey;
    const detail = detailsCache[key] || null;
    const lots = detail?.lots || [];
    const { days: dailySchedule, permanentRemain } = buildDailySchedule(lots, now);
    const { soonestAll, soonestPermanent } = computeSoonestFromSchedule(dailySchedule, [], now);
    const detailAtMs = detail?.at ? Date.parse(detail.at) : 0;
    const detailAgeMs = detailAtMs > 0 ? Math.max(0, now - detailAtMs) : Infinity;
    const detailExpired = detail?.source !== "live-adapter" || detailAgeMs >= LIVE_DETAIL_TTL_MS;
    const needsSync = canRefresh && enabled && !lapsed && (!detail || detailExpired);

    accounts.push({
      id: `${nodeId}::${key}`,
      key,
      nodeId,
      nodeName,
      provider,
      providerName: providerDisplayName(provider, providers, pluginProviders, null),
      user,
      home,
      plan: login?.plan ? String(login.plan) : null,
      category: isCreditProv || detail ? "credits" : "cycle",
      status: lapsed ? "lapsed" : !enabled ? "disabled" : "ok",
      enabled,
      lapsed,
      lapsedReason: lapsed ? String(login.lapsed) : null,
      error: null,
      isStale: false,
      ageDays: null,
      readAt: login?.seen ? String(login.seen) : null,
      detailAt: detail?.at || null,
      detailAgeMs: Number.isFinite(detailAgeMs) ? Math.round(detailAgeMs) : null,
      detailSource: detail?.source || "logins-only",
      reconciled: false,
      needsSync,
      canRefresh,
      summary: {
        remain: detail ? detail.remain : null,
        total: detail ? detail.total : null,
        used: detail ? detail.used : null,
        usedPct: detail && detail.total > 0 ? round2(Math.max(0, Math.min(100, (detail.used / detail.total) * 100))) : null,
        permanentRemain,
        unit: detail ? detail.unit : isCreditProv ? "credits" : null,
        balanceText: null,
        balanceCurrency: null,
        balanceValue: null,
        todayUsed: null,
      },
      lots,
      dailySchedule,
      soonest: soonestAll,
      soonestPermanent,
      windows: [],
    });
  }

  return finalizeSnapshot({
    generatedAt: new Date(now).toISOString(),
    node: { id: nodeId, name: nodeName, magpieVersion: version },
    accounts,
    remoteStatuses: [],
    prefs,
    now,
  });
}

export function mergeRemoteSnapshots(localSnapshot, remoteResults, prefs, now = Date.now()) {
  const accounts = [...localSnapshot.accounts];
  const remoteStatuses = [];

  for (const r of remoteResults) {
    remoteStatuses.push({
      id: r.node.id,
      name: r.node.name,
      url: r.node.url,
      ok: r.ok,
      count: r.accounts?.length || 0,
      error: r.error || null,
      fetchedAt: r.fetchedAt || new Date(now).toISOString(),
    });
    if (r.ok && Array.isArray(r.accounts)) {
      for (const acc of r.accounts) {
        const dailySchedule = Array.isArray(acc.dailySchedule)
          ? acc.dailySchedule
          : buildDailySchedule(acc.lots || [], now).days;
        accounts.push({
          ...acc,
          dailySchedule,
          id: `${r.node.id}::${acc.key}`,
          nodeId: r.node.id,
          nodeName: r.node.name,
          canRefresh: false,
          isRemote: true,
        });
      }
    }
  }

  return finalizeSnapshot({
    generatedAt: new Date(now).toISOString(),
    node: localSnapshot.node,
    accounts,
    remoteStatuses,
    prefs,
    now,
  });
}

export function finalizeSnapshot({ generatedAt, node, accounts, remoteStatuses, prefs, now = Date.now() }) {
  const hiddenAccounts = new Set(prefs?.hiddenAccounts || []);
  const hiddenProviders = new Set(prefs?.hiddenProviders || []);

  const buckets = {
    h24: { permanent: 0, reset: 0, count: 0, accountIds: new Set() },
    d3: { permanent: 0, reset: 0, count: 0, accountIds: new Set() },
    d7: { permanent: 0, reset: 0, count: 0, accountIds: new Set() },
    d30: { permanent: 0, reset: 0, count: 0, accountIds: new Set() },
  };

  const expiringEvents = [];
  const walletTotals = {};
  const providerMap = new Map();
  const counts = {
    total: accounts.length,
    credits: 0,
    cycle: 0,
    balance: 0,
    hidden: 0,
    stale: 0,
    lapsed: 0,
    disabled: 0,
  };

  for (const acc of accounts) {
    const provHidden = hiddenProviders.has(acc.provider);
    const accHidden = hiddenAccounts.has(acc.id) || hiddenAccounts.has(acc.key);
    const isHidden = accHidden || provHidden;
    acc.hidden = isHidden;
    if (isHidden) counts.hidden++;
    if (acc.isStale) counts.stale++;
    if (acc.lapsed) counts.lapsed++;
    if (!acc.enabled) counts.disabled++;
    if (acc.category === "credits") counts.credits++;
    else if (acc.category === "cycle") counts.cycle++;
    else if (acc.category === "balance") counts.balance++;

    // Build dynamic observed credit-provider summary list (only providers actually present)
    if (acc.category === "credits" && !accHidden) {
      let p = providerMap.get(acc.provider);
      if (!p) {
        p = {
          id: acc.provider,
          name: acc.providerName || acc.provider,
          enabled: !provHidden,
          totalRemain: 0,
          totalLimit: 0,
          hasRemain: false,
          hasLimit: false,
          permanentRemain: 0,
          hasActiveAccount: false,
          allLapsed: true,
          canRefresh: false,
          latestAtMs: 0,
          dayTotals: new Map(), // date -> { date, earliestMs, earliestAt, expire, reset, total }
        };
        providerMap.set(acc.provider, p);
      }
      const accActive = !acc.lapsed && acc.enabled;
      if (accActive) {
        p.hasActiveAccount = true;
        p.allLapsed = false;
        if (acc.canRefresh) {
          p.canRefresh = true;
        }
        const latestCandidate = Math.max(
          acc.detailAt ? Date.parse(acc.detailAt) : 0,
          acc.readAt ? Date.parse(acc.readAt) : 0
        );
        if (Number.isFinite(latestCandidate) && latestCandidate > p.latestAtMs) {
          p.latestAtMs = latestCandidate;
        }
        if (acc.summary?.remain !== null && acc.summary?.remain !== undefined && Number.isFinite(acc.summary.remain)) {
          p.totalRemain = round2(p.totalRemain + acc.summary.remain);
          p.hasRemain = true;
        }
        if (acc.summary?.total !== null && acc.summary?.total !== undefined && Number.isFinite(acc.summary.total)) {
          p.totalLimit = round2(p.totalLimit + acc.summary.total);
          p.hasLimit = true;
        }
        if (acc.summary?.permanentRemain > 0) {
          p.permanentRemain = round2(p.permanentRemain + acc.summary.permanentRemain);
        }
        const pSchedule = Array.isArray(acc.dailySchedule) ? acc.dailySchedule : buildDailySchedule(acc.lots || [], now).days;
        for (const day of pSchedule) {
          const ms = Date.parse(day.earliestAt);
          if (!Number.isFinite(ms) || ms <= now) continue;
          const cur = p.dayTotals.get(day.date) || {
            date: day.date,
            earliestMs: ms,
            earliestAt: day.earliestAt,
            expire: 0,
            reset: 0,
            total: 0,
          };
          if (ms < cur.earliestMs) {
            cur.earliestMs = ms;
            cur.earliestAt = day.earliestAt;
          }
          cur.expire = round2(cur.expire + (day.expire || 0));
          cur.reset = round2(cur.reset + (day.reset || 0));
          cur.total = round2(cur.expire + cur.reset);
          p.dayTotals.set(day.date, cur);
        }
      }
    }

    const visibleForStats =
      !isHidden &&
      !(prefs?.hideStale && acc.isStale) &&
      !(prefs?.hideLapsed && acc.lapsed) &&
      !(prefs?.hideDisabled && !acc.enabled);

    if (!visibleForStats) continue;

    if (acc.summary?.balanceCurrency && Number.isFinite(acc.summary.balanceValue)) {
      walletTotals[acc.summary.balanceCurrency] = round2((walletTotals[acc.summary.balanceCurrency] || 0) + acc.summary.balanceValue);
    }

    const schedule = Array.isArray(acc.dailySchedule) ? acc.dailySchedule : buildDailySchedule(acc.lots || [], now).days;
    for (const day of schedule) {
      const ms = Date.parse(day.earliestAt);
      if (!Number.isFinite(ms) || ms <= now) continue;
      const delta = ms - now;

      expiringEvents.push({
        accountId: acc.id,
        key: acc.key,
        nodeName: acc.nodeName,
        provider: acc.provider,
        providerName: acc.providerName,
        user: acc.user,
        date: day.date,
        expiresAt: day.earliestAt,
        expire: day.expire,
        reset: day.reset,
        remain: day.total,
        unit: day.unit || "credits",
        kind: day.kind,
      });

      const targets = [];
      if (delta <= DAY_MS) targets.push(buckets.h24);
      if (delta <= 3 * DAY_MS) targets.push(buckets.d3);
      if (delta <= 7 * DAY_MS) targets.push(buckets.d7);
      if (delta <= 30 * DAY_MS) targets.push(buckets.d30);

      for (const b of targets) {
        if (day.expire > 0) b.permanent = round2(b.permanent + day.expire);
        if (day.reset > 0) b.reset = round2(b.reset + day.reset);
        b.count += 1;
        b.accountIds.add(acc.id);
      }
    }
  }

  expiringEvents.sort((a, b) => a.date.localeCompare(b.date) || Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || b.remain - a.remain);

  const observedProviders = [...providerMap.values()]
    .map((p) => {
      const sortedDays = [...p.dayTotals.values()].sort((a, b) => a.date.localeCompare(b.date));
      const firstAll = sortedDays[0] || null;
      const firstPerm = sortedDays.find((d) => d.expire > 0) || null;
      return {
        id: p.id,
        name: p.name,
        enabled: p.enabled,
        totalRemain: p.hasRemain ? p.totalRemain : null,
        totalLimit: p.hasLimit ? p.totalLimit : null,
        permanentRemain: p.permanentRemain,
        hasActiveAccount: p.hasActiveAccount,
        allLapsed: p.allLapsed,
        canRefresh: p.canRefresh,
        latestAt: p.latestAtMs > 0 ? new Date(p.latestAtMs).toISOString() : null,
        soonest: firstAll
          ? {
              date: firstAll.date,
              at: firstAll.earliestAt,
              amount: firstAll.total,
              expire: firstAll.expire,
              reset: firstAll.reset,
              kind: firstAll.expire > 0 && firstAll.reset > 0 ? "mixed" : firstAll.expire > 0 ? "expire" : "reset",
            }
          : null,
        soonestPermanent: firstPerm
          ? {
              date: firstPerm.date,
              at: firstPerm.earliestAt,
              amount: firstPerm.expire,
              expire: firstPerm.expire,
              reset: 0,
              kind: "expire",
            }
          : null,
      };
    })
    .sort((a, b) => {
      // Active with upcoming expiry first, then active without expiry, then lapsed
      const ta = a.soonest?.at ? Date.parse(a.soonest.at) : Infinity;
      const tb = b.soonest?.at ? Date.parse(b.soonest.at) : Infinity;
      if (ta !== tb) return ta - tb;
      if (a.allLapsed !== b.allLapsed) return a.allLapsed ? 1 : -1;
      return a.name.localeCompare(b.name, "zh");
    });

  const serializedBuckets = Object.fromEntries(
    Object.entries(buckets).map(([k, v]) => [
      k,
      {
        permanent: round2(v.permanent),
        reset: round2(v.reset),
        total: round2(v.permanent + v.reset),
        dayCount: v.count,
        accountCount: v.accountIds.size,
      },
    ])
  );

  return {
    generatedAt,
    node,
    counts,
    buckets: serializedBuckets,
    observedProviders,
    walletTotals,
    expiringEvents,
    accounts,
    remoteStatuses,
  };
}

export function formatExportMarkdown(snapshot, { permanentOnly = false } = {}) {
  const rows = (snapshot.expiringEvents || []).filter((e) => !permanentOnly || e.expire > 0);
  const lines = [
    `# Magpie 每日积分到期清单 (${snapshot.generatedAt})`,
    "",
    "| 到期日期 | 节点 | 供应商 | 账号 | 当日到期积分 | 性质 |",
    "| --- | --- | --- | --- | ---: | --- |",
  ];
  for (const r of rows) {
    const amt = permanentOnly ? r.expire : r.remain;
    const kindLabel = permanentOnly
      ? "永久过期"
      : r.kind === "mixed"
        ? `永久 ${r.expire} + 重置 ${r.reset}`
        : r.kind === "expire"
          ? "永久过期"
          : "周期重置";
    lines.push(`| ${r.date} | ${r.nodeName} | ${r.providerName} | ${r.user} | ${amt} | ${kindLabel} |`);
  }
  if (rows.length === 0) {
    lines.push("| - | - | - | - | 0 | 暂无即将到期积分 |");
  }
  return lines.join("\n") + "\n";
}

export function formatExportCsv(snapshot, { permanentOnly = false } = {}) {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = (snapshot.expiringEvents || []).filter((e) => !permanentOnly || e.expire > 0);
  const lines = ["date,expiresAt,node,provider,account,amount,permanent,reset,unit,kind"];
  for (const r of rows) {
    const amt = permanentOnly ? r.expire : r.remain;
    lines.push(
      [r.date, r.expiresAt, r.nodeName, r.providerName, r.user, amt, r.expire, permanentOnly ? 0 : r.reset, r.unit, permanentOnly ? "expire" : r.kind]
        .map(esc)
        .join(",")
    );
  }
  return lines.join("\n") + "\n";
}
