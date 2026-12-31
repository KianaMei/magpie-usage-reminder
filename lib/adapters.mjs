import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./prefs.mjs";

const FAR_FUTURE_MS = 730 * 86400_000;
const FETCH_TIMEOUT_MS = 8_000;
const RACCOON_DAILY_CAP = 2100;

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function parseBeijingTime(text) {
  const s = String(text || "").trim();
  if (!s) return 0;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    const t = Date.parse(s.replace(" ", "T") + "+08:00");
    return Number.isFinite(t) ? t : 0;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

export function parseFlexibleTime(v) {
  if (v === undefined || v === null || v === "") return 0;
  if (typeof v === "string" && !/^\d+$/.test(v.trim())) {
    return parseBeijingTime(v);
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n;
}

function meterNum(...values) {
  for (const v of values) {
    if ((typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v))) {
      return Number(v);
    }
  }
  return undefined;
}

function stripBearer(token) {
  return String(token || "").trim().replace(/^Bearer\s+/i, "");
}

// ---- WorkBuddy / WorkBuddy AI Parser & Adapter --------------------------------

export function parseWorkBuddyResourceRows(rows, now = Date.now()) {
  const grouped = new Map();
  let totalRemain = 0;
  let totalLimit = 0;

  for (const r of Array.isArray(rows) ? rows : []) {
    const unit = (String(r?.CapacityUnit ?? "").trim() || String(r?.OriginUnit ?? "").trim()).toLowerCase();
    const isCredit = !unit || unit === "credit" || unit === "credits";
    if (!isCredit) continue;

    const isSlice = String(r?.CapacityType) === "4";
    const cycleEnd = parseBeijingTime(r?.CycleEndTime);
    const expiredTime = parseBeijingTime(r?.ExpiredTime);
    const deductionEnd = Number(r?.DeductionEndTime) || 0;

    // Skip rows whose cycle or deduction already ended
    if (cycleEnd > 0 && cycleEnd <= now) continue;

    const grantSize = meterNum(r?.CapacitySizePrecise, r?.CapacitySize);
    const cycleSize = meterNum(r?.CycleCapacitySizePrecise, r?.CycleCapacitySize);
    const cycleUsed = meterNum(r?.CycleCapacityUsedPrecise, r?.CycleCapacityUsed);
    const size = cycleSize ?? grantSize ?? 0;

    let remain = meterNum(r?.CycleCapacityRemainPrecise, r?.CycleCapacityRemain);
    if (remain === undefined && cycleSize !== undefined && cycleUsed !== undefined) {
      remain = Math.max(0, cycleSize - cycleUsed);
    }
    if (remain === undefined) {
      remain = meterNum(r?.CapacityRemainPrecise, r?.CapacityRemain);
    }
    if (remain === undefined) {
      const used = meterNum(r?.CapacityUsedPrecise, r?.CapacityUsed);
      remain = grantSize !== undefined && used !== undefined ? Math.max(0, grantSize - used) : 0;
    }

    totalLimit += size;
    totalRemain += remain;

    if (remain <= 0) continue;

    const candidates = [cycleEnd, deductionEnd, expiredTime].filter((t) => t > 0 && t <= now + FAR_FUTURE_MS);
    const endMs = candidates.length ? Math.min(...candidates) : 0;
    if (endMs > 0 && endMs <= now) continue;

    const name = String(r?.PackageName || r?.ProductName || "积分包").trim();
    const code = String(r?.PackageCode || "").trim();
    const kind = isSlice ? "reset" : endMs > 0 ? "expire" : "permanent";
    const expiresAt = endMs > 0 ? new Date(endMs).toISOString() : null;

    const groupKey = `${code}|${name}|${kind}|${expiresAt || ""}`;
    const existing = grouped.get(groupKey) || {
      name,
      code,
      remain: 0,
      total: 0,
      unit: "credits",
      expiresAt,
      kind,
      grantCount: 0,
      note: isSlice ? "月度重置（未用完不结转）" : kind === "expire" ? "到期永久清零" : "长期有效",
    };
    existing.remain += remain;
    existing.total += size;
    existing.grantCount += 1;
    grouped.set(groupKey, existing);
  }

  const lots = [...grouped.values()]
    .map((g) => ({
      ...g,
      remain: round2(g.remain),
      total: round2(g.total),
      used: round2(Math.max(0, g.total - g.remain)),
    }))
    .sort((a, b) => {
      const ta = a.expiresAt ? Date.parse(a.expiresAt) : Infinity;
      const tb = b.expiresAt ? Date.parse(b.expiresAt) : Infinity;
      return ta - tb || b.remain - a.remain;
    });

  return {
    unit: "credits",
    remain: round2(totalRemain),
    total: round2(totalLimit),
    used: round2(Math.max(0, totalLimit - totalRemain)),
    lots,
  };
}

export async function fetchWorkBuddyDetails(providerId, auth, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS, now = Date.now() } = {}) {
  if (!auth?.access || !auth?.uid) {
    throw new Error("缺少 WorkBuddy 登录凭据（请在 Magpie 中重新登录）");
  }
  const isIntl = providerId === "workbuddy-ai";
  const origin = isIntl ? "https://www.workbuddy.ai" : "https://www.workbuddy.cn";
  const app = isIntl ? "workbuddy-ai" : "WorkBuddy";
  const headers = {
    Authorization: `Bearer ${stripBearer(auth.access)}`,
    "X-User-Id": String(auth.uid),
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    Origin: origin,
    Referer: `${origin}/profile/growth-center`,
    "X-Domain": String(auth.domain || new URL(origin).host),
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": "5.9.3",
    "X-Requested-With": "XMLHttpRequest",
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "User-Agent": `WorkBuddy/5.9.3 ${app}/5.9.3 CLI/2.165.0`,
    ...(auth.enterpriseId
      ? { "X-Enterprise-Id": String(auth.enterpriseId), "X-Tenant-Id": String(auth.enterpriseId) }
      : { "X-No-Enterprise-Id": "1" }),
  };

  async function call(url) {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`WorkBuddy 接口返回非 JSON（HTTP ${res.status}）`);
    }
    if (res.status === 401 || payload?.code === 401) {
      throw new Error("登录态已失效，请在 Magpie 中刷新或重新登录");
    }
    if (!res.ok || (payload?.code !== undefined && payload.code !== 0)) {
      throw new Error(`WorkBuddy 查询失败（HTTP ${res.status}${payload?.code ? `, code ${payload.code}` : ""}）`);
    }
    return payload?.data ?? payload;
  }

  let data;
  try {
    data = await call(`${origin}/billing/meter/get-user-resource`);
  } catch (err) {
    if (isIntl) throw err;
    data = await call("https://copilot.tencent.com/v2/billing/meter/get-user-resource");
  }

  const found = data?.Response?.Data ?? data;
  const rows = found?.Accounts ?? (found?.TotalCount === 0 ? [] : null);
  if (!Array.isArray(rows)) {
    throw new Error("WorkBuddy 响应缺少 Accounts 字段");
  }
  return parseWorkBuddyResourceRows(rows, now);
}

// ---- Trae CN Parser & Adapter -------------------------------------------------

const TRAE_PRODUCT_NAMES = {
  0: "免费版月度赠送",
  1: "Pro 套餐",
  2: "加量积分包",
  3: "活动 / 签到奖励",
  4: "Pro+ 套餐",
  5: "Pro+ 加量包",
  6: "Ultra 套餐",
  7: "按量付费",
  8: "Lite 套餐",
  9: "邀请奖励包",
  100: "Express 套餐",
};

const TRAE_SUB_TYPES = new Set([1, 4, 6, 8, 100]);

export function parseTraeEntitlementResponse(payload, now = Date.now()) {
  const packs = payload?.user_entitlement_pack_list ?? payload?.data?.user_entitlement_pack_list;
  if (!Array.isArray(packs)) {
    throw new Error("Trae 响应缺少 user_entitlement_pack_list");
  }

  const grouped = new Map();
  let totalLimit = 0;
  let totalUsed = 0;
  let unlimited = false;

  for (const p of packs) {
    const bi = p?.entitlement_base_info ?? {};
    const limit = Number(bi?.quota?.credits_limit);
    if (!Number.isFinite(limit)) continue;
    const used = Math.max(0, Number(p?.usage?.credits_amount) || 0);
    if (limit === -1) {
      unlimited = true;
    } else if (limit >= 0) {
      totalLimit += limit;
    }
    totalUsed += used;

    const endMs = parseFlexibleTime(bi.end_time ?? bi.expire_time ?? p?.end_time);
    const remain = limit === -1 ? 0 : Math.max(0, limit - used);
    if (endMs > 0 && endMs <= now) continue;
    if (limit !== -1 && remain <= 0) continue;

    const ptype = Number(bi?.product_type);
    const isPaidSub = TRAE_SUB_TYPES.has(ptype) && Number(bi?.charge_amount || 0) > 0;
    const kind = isPaidSub ? "reset" : endMs > 0 ? "expire" : "permanent";
    const expiresAt = endMs > 0 ? new Date(endMs).toISOString() : null;
    const name = String(
      p?.display_desc ||
        bi?.product_extra?.package_extra?.package_name ||
        p?.group_name ||
        bi?.product_name ||
        bi?.pack_name ||
        bi?.name ||
        TRAE_PRODUCT_NAMES[ptype] ||
        `积分包 (type ${Number.isFinite(ptype) ? ptype : "?"})`
    ).trim();

    const gkey = `${ptype}|${name}|${kind}|${expiresAt || ""}`;
    const existing = grouped.get(gkey) || {
      name,
      code: Number.isFinite(ptype) ? `type_${ptype}` : "",
      remain: 0,
      total: 0,
      unit: "credits",
      expiresAt,
      kind,
      grantCount: 0,
      note: isPaidSub ? "订阅周期重置" : kind === "expire" ? "到期清零" : "长期有效",
    };
    existing.remain += remain;
    existing.total += limit > 0 ? limit : 0;
    existing.grantCount += 1;
    grouped.set(gkey, existing);
  }

  const lots = [...grouped.values()]
    .map((g) => ({
      ...g,
      remain: round2(g.remain),
      total: round2(g.total),
      used: round2(Math.max(0, g.total - g.remain)),
    }))
    .sort((a, b) => {
      const ta = a.expiresAt ? Date.parse(a.expiresAt) : Infinity;
      const tb = b.expiresAt ? Date.parse(b.expiresAt) : Infinity;
      return ta - tb || b.remain - a.remain;
    });

  const totalRemain = round2(Math.max(0, totalLimit - totalUsed));
  return {
    unit: "credits",
    remain: totalRemain,
    total: round2(totalLimit),
    used: round2(totalUsed),
    unlimited,
    lots,
  };
}

export async function fetchTraeDetails(providerId, auth, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS, now = Date.now() } = {}) {
  if (!auth?.access) {
    throw new Error("缺少 Trae 登录凭据（请在 Magpie 中重新登录）");
  }
  const token = stripBearer(auth.access);
  const host = providerId === "trae-global" ? "https://api-sg-central.trae.ai" : "https://api.trae.cn";
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Cloud-IDE-JWT ${token}`,
    "X-Cloudide-Token": token,
    "x-ide-token": token,
    ...(auth.uid ? { "x-uid": String(auth.uid) } : {}),
    ...(auth.deviceId ? { "x-device-id": String(auth.deviceId) } : {}),
    ...(auth.machineId ? { "x-machine-id": String(auth.machineId) } : {}),
    "x-request-id": randomUUID(),
    "x-ide-version-type": "stable",
  };

  const res = await fetchImpl(`${host}/trae/api/v2/pay/ide_user_ent_usage`, {
    method: "POST",
    headers,
    body: JSON.stringify({ require_usage: true, req_source: 0 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Trae 接口返回非 JSON（HTTP ${res.status}）`);
  }
  if (res.status === 401 || payload?.code === 1001) {
    throw new Error("Trae 登录态已过期，请在 Magpie 中刷新");
  }
  if (!res.ok) {
    throw new Error(`Trae 查询失败（HTTP ${res.status}）`);
  }
  return parseTraeEntitlementResponse(payload, now);
}

// ---- Raccoon (商汤小浣熊) Parser & Adapter ------------------------------------

function allocateGrantsBackwards(grants, balance) {
  let left = Math.max(0, Math.floor(Number(balance) || 0));
  return [...grants]
    .sort((a, b) => b.expMs - a.expMs)
    .map((g) => {
      const held = Math.min(g.pts, left);
      left -= held;
      return { ...g, held };
    })
    .filter((g) => g.held > 0);
}

export function parseRaccoonBillsAndBalance({ avail, daily, items }, now = Date.now()) {
  const safeAvail = Math.max(0, Math.floor(Number(avail) || 0));
  const safeDaily = daily !== null && daily !== undefined && Number.isFinite(Number(daily))
    ? Math.max(0, Math.floor(Number(daily)))
    : null;

  const liveDaily = [];
  const liveOther = [];
  let grantedTotal = 0;

  for (const item of Array.isArray(items) ? items : []) {
    const pts = Math.floor(Number(item?.points) || 0);
    if (pts <= 0) continue;
    const expStr = typeof item?.expire_at === "string" ? item.expire_at : "";
    const expMs = expStr ? Date.parse(expStr) : Infinity;
    if (Number.isFinite(expMs) && expMs <= now) continue;
    grantedTotal += pts;
    const biz = String(item?.biz_type ?? "");
    const label = String(item?.event_name || (biz === "daily_grant" ? "每日免费积分池" : "赠送 / 充值积分")).trim();
    if (biz === "daily_grant" && Number.isFinite(expMs)) {
      liveDaily.push({ pts, expMs, name: "每日免费积分池", biz });
    } else {
      liveOther.push({ pts, expMs: Number.isFinite(expMs) ? expMs : Infinity, name: label, biz });
    }
  }

  const lotsMap = new Map();
  function addLot({ name, held, pts, expMs, note }) {
    const isPerm = !Number.isFinite(expMs);
    const expiresAt = isPerm ? null : new Date(expMs).toISOString();
    const kind = isPerm ? "permanent" : "expire";
    const key = `${name}|${kind}|${expiresAt || ""}`;
    const cur = lotsMap.get(key) || {
      name,
      remain: 0,
      total: 0,
      unit: "credits",
      expiresAt,
      kind,
      grantCount: 0,
      note,
    };
    cur.remain += held;
    cur.total += pts;
    cur.grantCount += 1;
    lotsMap.set(key, cur);
  }

  let allocatedTotal = 0;
  if (safeDaily !== null && safeDaily > 0) {
    const heldDaily = allocateGrantsBackwards(liveDaily, safeDaily);
    let dailySum = 0;
    for (const g of heldDaily) {
      dailySum += g.held;
      addLot({ name: "每日免费积分池", held: g.held, pts: g.pts, expMs: g.expMs, note: "7天滚动到期（每日新发300）" });
    }
    if (safeDaily > dailySum) {
      addLot({
        name: "每日免费积分池（未匹配账单）",
        held: safeDaily - dailySum,
        pts: Math.max(RACCOON_DAILY_CAP, safeDaily),
        expMs: Infinity,
        note: "账单未覆盖部分",
      });
    }
    allocatedTotal += safeDaily;
  }

  const otherBalance = Math.max(0, safeAvail - allocatedTotal);
  if (otherBalance > 0) {
    const heldOther = allocateGrantsBackwards(liveOther, otherBalance);
    let otherSum = 0;
    for (const g of heldOther) {
      otherSum += g.held;
      addLot({
        name: g.name,
        held: g.held,
        pts: g.pts,
        expMs: g.expMs,
        note: Number.isFinite(g.expMs) ? "到期清零" : "长期有效积分",
      });
    }
    if (otherBalance > otherSum) {
      addLot({
        name: "基础 / 长期积分",
        held: otherBalance - otherSum,
        pts: otherBalance - otherSum,
        expMs: Infinity,
        note: "长期有效积分",
      });
    }
  }

  const lots = [...lotsMap.values()]
    .map((g) => ({ ...g, remain: round2(g.remain), total: round2(g.total) }))
    .sort((a, b) => {
      const ta = a.expiresAt ? Date.parse(a.expiresAt) : Infinity;
      const tb = b.expiresAt ? Date.parse(b.expiresAt) : Infinity;
      return ta - tb || b.remain - a.remain;
    });

  const total = grantedTotal >= safeAvail ? grantedTotal : safeAvail;
  return {
    unit: "credits",
    remain: safeAvail,
    total,
    used: Math.max(0, total - safeAvail),
    lots,
  };
}

export async function fetchRaccoonDetails(auth, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS, now = Date.now() } = {}) {
  if (!auth?.access) {
    throw new Error("缺少小浣熊登录凭据（请在 Magpie 中重新登录）");
  }
  const token = stripBearer(auth.access);
  const origin = (process.env.RACCOON_MAIN_SITE_URL || "https://www.xiaohuanxiong.com").replace(/\/+$/, "");

  async function getJson(apiPath) {
    const res = await fetchImpl(`${origin}${apiPath}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let payload = {};
    try {
      payload = JSON.parse(text) ?? {};
    } catch {}
    if (res.status === 401 || payload?.code === 200001 || payload?.code === 200003) {
      throw new Error("小浣熊登录态已失效，请在 Magpie 中重新登录");
    }
    if (!res.ok || (typeof payload?.code === "number" && payload.code !== 0)) {
      throw new Error(`小浣熊接口返回 HTTP ${res.status}${payload?.code ? `, code ${payload.code}` : ""}`);
    }
    return payload?.data ?? payload;
  }

  let avail = null;
  let daily = null;
  try {
    const p = await getJson("/api/web/points/v1/balance");
    if (Number.isFinite(Number(p?.available_points))) {
      avail = Number(p.available_points);
      if (Number.isFinite(Number(p?.daily_points))) daily = Number(p.daily_points);
    }
  } catch (err) {
    if (String(err?.message || "").includes("失效")) throw err;
  }
  if (avail === null) {
    const info = await getJson("/api/web/office/v3/setting_info");
    const n = Number(info?.available_points);
    if (!Number.isFinite(n)) throw new Error("无法读取小浣熊可用积分");
    avail = n;
  }

  let items = [];
  try {
    let cursor = "";
    const seenCursors = new Set();
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ type: "income", "paging.limit": "100" });
      if (cursor) q.set("cursor", cursor);
      const d = await getJson(`/api/web/points/v2/bills?${q}`);
      if (!Array.isArray(d?.items)) break;
      items.push(...d.items);
      const next = String(d.next_cursor ?? d.paging?.next_cursor ?? "");
      if (!next || d.items.length === 0 || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
  } catch (err) {
    if (String(err?.message || "").includes("失效")) throw err;
    try {
      const d = await getJson("/api/web/points/v1/bills?type=income&paging.limit=200&paging.offset=0");
      if (Array.isArray(d?.items)) items = d.items;
    } catch {
      // Balance alone is still valid even if bills endpoint returns 403
    }
  }

  return parseRaccoonBillsAndBalance({ avail, daily, items }, now);
}

// ---- Adapter Registry & Disk Cache --------------------------------------------

const LIVE_PROVIDERS = new Set(["workbuddy-ai", "workbuddy", "trae-cn", "trae-global", "raccoon"]);

export function supportsLiveAdapter(providerId) {
  return LIVE_PROVIDERS.has(providerId);
}

export async function runLiveAdapter(providerId, auth, opts = {}) {
  if (providerId === "workbuddy-ai" || providerId === "workbuddy") {
    return fetchWorkBuddyDetails(providerId, auth, opts);
  }
  if (providerId === "trae-cn" || providerId === "trae-global") {
    return fetchTraeDetails(providerId, auth, opts);
  }
  if (providerId === "raccoon") {
    return fetchRaccoonDetails(auth, opts);
  }
  throw new Error(`供应商 ${providerId} 暂不支持独立明细强刷（自动跟随 Magpie 同步）`);
}

export function createDetailsCache(dataDir, nowFn = () => Date.now()) {
  const file = path.join(dataDir, "details-cache.json");
  let cache = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) cache = raw;
  } catch {}

  function get(key) {
    return cache[key] || null;
  }

  function getAll() {
    return { ...cache };
  }

  function set(key, detail) {
    cache[key] = {
      at: new Date(nowFn()).toISOString(),
      source: "live-adapter",
      ...detail,
    };
    try {
      writeAtomic(file, JSON.stringify(cache, null, 2) + "\n");
    } catch {}
    return cache[key];
  }

  return { file, get, getAll, set };
}
