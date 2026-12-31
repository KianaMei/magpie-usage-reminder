import { parseProviderAgent, providerDisplayName } from "./magpie-store.mjs";
import { round2, supportsLiveAdapter } from "./adapters.mjs";

const DAY_MS = 86400_000;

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
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const prefixes = [`${provider}|${user}|`, `${provider}|${user.toLowerCase()}|`];
  let best = null;
  for (const [k, v] of Object.entries(creditsDaily)) {
    const kl = k.toLowerCase();
    if (!prefixes.some((p) => kl.startsWith(p.toLowerCase()))) continue;
    const dayVal = v?.days?.[today];
    if (Number.isFinite(Number(dayVal))) {
      // Prefer main Total / Credits over aside Daily pool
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
        note: isFreeMonthly ? "月度重置（未用完不结转）" : kind === "expire" ? "到期永久清零" : "长期有效",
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

function buildFallbackLotsFromWindows(windows, now) {
  if (!Array.isArray(windows) || !windows.length) return [];
  // Prefer non-aside primary credit window if present
  const primary = windows.find((w) => !w?.aside && (w?.unit === "credits" || w?.runsOutAt)) || windows[0];
  if (!primary) return [];

  const nums = normalizeDisplayNumber(primary);
  const lots = [];
  const runsOutAt = primary.runsOutAt ? Date.parse(primary.runsOutAt) : 0;
  const runsOut = parseNumber(primary.runsOut);
  const resetsAt = primary.resetsAt ? Date.parse(primary.resetsAt) : 0;
  const outlasts = parseNumber(primary.outlasts) || 0;
  const unit = primary.unit || "credits";

  if (runsOutAt > now && runsOut !== null && runsOut > 0) {
    lots.push({
      name: `${primary.name || "积分"}（最近到期批次）`,
      remain: round2(runsOut),
      unit,
      expiresAt: new Date(runsOutAt).toISOString(),
      kind: "expire",
      note: "来自 Magpie quotas.json（点刷新展开全部分批）",
    });
    const rest = nums.remain !== null ? round2(Math.max(0, nums.remain - runsOut)) : 0;
    if (rest > 0) {
      if (resetsAt > now && resetsAt !== runsOutAt && outlasts < rest) {
        const atReset = round2(Math.max(0, rest - outlasts));
        if (atReset > 0) {
          lots.push({
            name: `${primary.name || "积分"}（周期重置部分）`,
            remain: atReset,
            unit,
            expiresAt: new Date(resetsAt).toISOString(),
            kind: "reset",
            note: "随周期重置（未用完清零）",
          });
        }
        if (outlasts > 0) {
          lots.push({
            name: `${primary.name || "积分"}（后续批次）`,
            remain: round2(outlasts),
            unit,
            expiresAt: null,
            kind: "permanent",
            note: "晚于最近周期到期（点刷新看具体日期）",
          });
        }
      } else {
        lots.push({
          name: `${primary.name || "积分"}（其余批次）`,
          remain: rest,
          unit,
          expiresAt: null,
          kind: "permanent",
          note: "后续到期或长期有效（点刷新展开明细）",
        });
      }
    }
  } else if (resetsAt > now && nums.remain !== null && nums.remain > 0) {
    const atReset = round2(Math.max(0, nums.remain - outlasts));
    if (atReset > 0) {
      lots.push({
        name: primary.name || "周期额度",
        remain: atReset,
        total: nums.total,
        unit,
        expiresAt: new Date(resetsAt).toISOString(),
        kind: "reset",
        note: "随周期重置",
      });
    }
    if (outlasts > 0) {
      lots.push({
        name: `${primary.name || "积分"}（跨周期保留）`,
        remain: round2(outlasts),
        unit,
        expiresAt: null,
        kind: "permanent",
        note: "跨周期保留余额",
      });
    }
  } else if (nums.remain !== null && nums.remain > 0) {
    lots.push({
      name: primary.name || "可用积分",
      remain: nums.remain,
      total: nums.total,
      unit,
      expiresAt: null,
      kind: "permanent",
      note: "无明确到期时间",
    });
  }

  return lots;
}

function classifyAccount(quota, detail) {
  if (detail?.lots?.length) return "credits";
  const windows = Array.isArray(quota?.windows) ? quota.windows : [];
  const hasCreditUnit = windows.some(
    (w) => String(w?.unit || "").toLowerCase() === "credits" || Boolean(w?.runsOutAt) || Number(w?.outlasts) > 0
  );
  if (hasCreditUnit) return "credits";
  if (windows.length > 0) return "cycle";
  if (quota?.balance) return "balance";
  return "cycle";
}

function computeSoonest(lots, windows, now) {
  let soonestAll = null;
  let soonestPerm = null;

  for (const lot of lots) {
    if (!lot?.expiresAt || !(Number(lot.remain) > 0)) continue;
    const ms = Date.parse(lot.expiresAt);
    if (!Number.isFinite(ms) || ms <= now) continue;

    if (!soonestAll || ms < soonestAll.ms) {
      soonestAll = { ms, at: lot.expiresAt, amount: lot.remain, kind: lot.kind, unit: lot.unit || "credits" };
    } else if (ms === soonestAll.ms) {
      soonestAll.amount = round2(soonestAll.amount + lot.remain);
      if (lot.kind === "expire") soonestAll.kind = "expire";
    }

    if (lot.kind === "expire") {
      if (!soonestPerm || ms < soonestPerm.ms) {
        soonestPerm = { ms, at: lot.expiresAt, amount: lot.remain, kind: "expire", unit: lot.unit || "credits" };
      } else if (ms === soonestPerm.ms) {
        soonestPerm.amount = round2(soonestPerm.amount + lot.remain);
      }
    }
  }

  // Fallback for cycle accounts with resetsAt
  if (!soonestAll && Array.isArray(windows)) {
    for (const w of windows) {
      const ms = w?.resetsAt ? Date.parse(w.resetsAt) : 0;
      if (ms > now && (!soonestAll || ms < soonestAll.ms)) {
        const nums = normalizeDisplayNumber(w);
        soonestAll = {
          ms,
          at: new Date(ms).toISOString(),
          amount: nums.remain,
          kind: "reset",
          unit: w.unit || "%",
        };
      }
    }
  }

  return {
    soonestAll: soonestAll ? { at: soonestAll.at, amount: round2(soonestAll.amount || 0), kind: soonestAll.kind, unit: soonestAll.unit } : null,
    soonestPermanent: soonestPerm ? { at: soonestPerm.at, amount: round2(soonestPerm.amount), kind: "expire", unit: soonestPerm.unit } : null,
  };
}

export function buildLocalSnapshot({ state, detailsCache = {}, authKeys = new Set(), prefs, now = Date.now() }) {
  const { host, version, quotas, logins, providers, pluginProviders, creditsDaily, wbPlusSnapshot } = state;
  const staleDaysLimit = Number(prefs?.staleDays ?? 7);
  const nodeId = "local";
  const nodeName = host || "local";

  // Index logins by (provider, user.toLowerCase()) and by home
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
    const login = loginsByProvUser.get(`${provider}/${user.toLowerCase()}`) || loginsByProvUser.get(`${provider}/${keyRest.toLowerCase()}`) || null;
    if (login?.id) matchedLoginIds.add(login.id);

    const home = login?.home ? String(login.home) : "";
    const readAt = String(q.readAt || entry?.at || "");
    const readMs = readAt ? Date.parse(readAt) : 0;
    const ageDays = readMs > 0 ? (now - readMs) / DAY_MS : Infinity;
    const isStale = staleDaysLimit > 0 && ageDays > staleDaysLimit;

    // Pick freshest detail source: live adapter cache vs wbplus snapshot vs quotas.json fallback
    let detail = detailsCache[key] || null;
    const wbSeed = seedLotsFromWorkBuddyPlus(wbPlusSnapshot, provider, user);
    if (wbSeed && (!detail || (wbSeed.at && (!detail.at || Date.parse(wbSeed.at) > Date.parse(detail.at))))) {
      detail = wbSeed;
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

    const category = classifyAccount(q, detail);
    const lots = detail?.lots ? detail.lots : category === "credits" ? buildFallbackLotsFromWindows(windows, now) : [];
    const { soonestAll, soonestPermanent } = computeSoonest(lots, windows, now);

    // Build unified numeric summary
    const primaryWin = windows.find((w) => !w.aside) || windows[0] || null;
    const primaryNums = primaryWin ? normalizeDisplayNumber(primaryWin) : { total: null, used: null, remain: null, usedPct: null };
    const balParsed = parseBalanceValue(q.balance);

    const summary = {
      remain: detail ? detail.remain : primaryNums.remain,
      total: detail ? detail.total : primaryNums.total,
      used: detail ? detail.used : primaryNums.used,
      usedPct:
        detail && detail.total > 0
          ? round2(Math.max(0, Math.min(100, (detail.used / detail.total) * 100)))
          : primaryNums.usedPct,
      unit: detail ? detail.unit : primaryWin?.unit || (balParsed.currency || (primaryNums.usedPct !== null ? "%" : null)),
      balanceText: q.balance ? String(q.balance) : null,
      balanceCurrency: balParsed.currency,
      balanceValue: balParsed.value,
      todayUsed: findTodayCreditsUsed(creditsDaily, provider, user),
    };

    const enabled = login ? login.on !== false : true;
    const lapsed = Boolean(login?.lapsed);
    const lapsedReason = lapsed ? String(login.lapsed) : null;
    const error = q.error ? String(q.error) : null;
    const status = lapsed
      ? "lapsed"
      : !enabled
        ? "disabled"
        : error
          ? "error"
          : isStale
            ? "stale"
            : "ok";

    const hasAuthKey = Boolean(home && authKeys.has(home));
    const canRefresh = supportsLiveAdapter(provider) && hasAuthKey;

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
      detailSource: detail?.source || "quotas-json",
      canRefresh,
      summary,
      lots,
      soonest: soonestAll,
      soonestPermanent,
      windows,
    });
  }

  // Also include logins that have no entry in quotas.json (e.g. lapsed accounts)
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
      category: "cycle",
      status: lapsed ? "lapsed" : !enabled ? "disabled" : "stale",
      enabled,
      lapsed,
      lapsedReason: lapsed ? String(login.lapsed) : null,
      error: null,
      isStale: true,
      ageDays: null,
      readAt: login?.seen ? String(login.seen) : null,
      detailAt: null,
      detailSource: "logins-only",
      canRefresh: supportsLiveAdapter(provider) && hasAuthKey,
      summary: {
        remain: null,
        total: null,
        used: null,
        usedPct: null,
        unit: null,
        balanceText: null,
        balanceCurrency: null,
        balanceValue: null,
        todayUsed: null,
      },
      lots: [],
      soonest: null,
      soonestPermanent: null,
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
        accounts.push({
          ...acc,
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
    const isHidden = hiddenAccounts.has(acc.id) || hiddenAccounts.has(acc.key) || hiddenProviders.has(acc.provider);
    acc.hidden = isHidden;
    if (isHidden) counts.hidden++;
    if (acc.isStale) counts.stale++;
    if (acc.lapsed) counts.lapsed++;
    if (!acc.enabled) counts.disabled++;
    if (acc.category === "credits") counts.credits++;
    else if (acc.category === "cycle") counts.cycle++;
    else if (acc.category === "balance") counts.balance++;

    const visibleForStats =
      !isHidden &&
      !(prefs?.hideStale && acc.isStale) &&
      !(prefs?.hideLapsed && acc.lapsed) &&
      !(prefs?.hideDisabled && !acc.enabled);

    if (!visibleForStats) continue;

    if (acc.summary?.balanceCurrency && Number.isFinite(acc.summary.balanceValue)) {
      walletTotals[acc.summary.balanceCurrency] = round2((walletTotals[acc.summary.balanceCurrency] || 0) + acc.summary.balanceValue);
    }

    for (const lot of acc.lots || []) {
      if (!lot.expiresAt || !(lot.remain > 0)) continue;
      const ms = Date.parse(lot.expiresAt);
      if (!Number.isFinite(ms) || ms <= now) continue;
      const delta = ms - now;

      expiringEvents.push({
        accountId: acc.id,
        key: acc.key,
        nodeName: acc.nodeName,
        provider: acc.provider,
        providerName: acc.providerName,
        user: acc.user,
        lotName: lot.name,
        remain: lot.remain,
        total: lot.total ?? null,
        unit: lot.unit || "credits",
        expiresAt: lot.expiresAt,
        kind: lot.kind,
        grantCount: lot.grantCount || 1,
        note: lot.note || "",
      });

      const targets = [];
      if (delta <= DAY_MS) targets.push(buckets.h24);
      if (delta <= 3 * DAY_MS) targets.push(buckets.d3);
      if (delta <= 7 * DAY_MS) targets.push(buckets.d7);
      if (delta <= 30 * DAY_MS) targets.push(buckets.d30);

      for (const b of targets) {
        if (lot.kind === "expire") b.permanent = round2(b.permanent + lot.remain);
        else if (lot.kind === "reset") b.reset = round2(b.reset + lot.remain);
        b.count += 1;
        b.accountIds.add(acc.id);
      }
    }
  }

  expiringEvents.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || b.remain - a.remain);

  const serializedBuckets = Object.fromEntries(
    Object.entries(buckets).map(([k, v]) => [
      k,
      {
        permanent: round2(v.permanent),
        reset: round2(v.reset),
        total: round2(v.permanent + v.reset),
        lotCount: v.count,
        accountCount: v.accountIds.size,
      },
    ])
  );

  return {
    generatedAt,
    node,
    counts,
    buckets: serializedBuckets,
    walletTotals,
    expiringEvents,
    accounts,
    remoteStatuses,
  };
}

export function formatExportMarkdown(snapshot, { permanentOnly = false } = {}) {
  const rows = (snapshot.expiringEvents || []).filter((e) => !permanentOnly || e.kind === "expire");
  const lines = [
    `# Magpie 积分到期提醒 (${snapshot.generatedAt})`,
    "",
    "| 到期时间 | 节点 | 供应商 | 账号 | 积分包 | 剩余 | 性质 |",
    "| --- | --- | --- | --- | --- | ---: | --- |",
  ];
  for (const r of rows) {
    const dt = new Date(Date.parse(r.expiresAt) + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ") + " UTC+8";
    const kindLabel = r.kind === "expire" ? "永久过期" : r.kind === "reset" ? "周期重置" : "长期";
    lines.push(`| ${dt} | ${r.nodeName} | ${r.providerName} | ${r.user} | ${r.lotName} | ${r.remain} | ${kindLabel} |`);
  }
  if (rows.length === 0) {
    lines.push("| - | - | - | - | 暂无即将到期批次 | 0 | - |");
  }
  return lines.join("\n") + "\n";
}

export function formatExportCsv(snapshot, { permanentOnly = false } = {}) {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = (snapshot.expiringEvents || []).filter((e) => !permanentOnly || e.kind === "expire");
  const lines = ["expiresAt,node,provider,account,lot,remain,total,unit,kind"];
  for (const r of rows) {
    lines.push(
      [r.expiresAt, r.nodeName, r.providerName, r.user, r.lotName, r.remain, r.total ?? "", r.unit, r.kind]
        .map(esc)
        .join(",")
    );
  }
  return lines.join("\n") + "\n";
}
