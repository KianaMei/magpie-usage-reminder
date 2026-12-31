import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  fetchRaccoonDetails,
  parseRaccoonBillsAndBalance,
  parseTraeEntitlementResponse,
  parseWorkBuddyResourceRows,
} from "../lib/adapters.mjs";
import {
  buildDailySchedule,
  buildLocalSnapshot,
  formatExportCsv,
  formatExportMarkdown,
  LIVE_DETAIL_TTL_MS,
  reconcileDetailWithQuotas,
} from "../lib/aggregator.mjs";
import { DEFAULT_PREFS, normalizePrefs } from "../lib/prefs.mjs";
import { startServer } from "../lib/server.mjs";

const NOW = Date.parse("2026-12-31T12:00:00Z"); // 2026-12-31 20:00:00 UTC+8

test("parseWorkBuddyResourceRows separates permanent check-in/bonus lots from monthly free reset", () => {
  const rows = [
    {
      PackageCode: "TCACA_code_053_E7ena9i4Ov",
      PackageName: "Check-in Bonus Credits",
      CapacityType: 1,
      CapacityUnit: "credits",
      CycleCapacitySizePrecise: "25",
      CycleCapacityRemainPrecise: "19.08",
      CycleEndTime: "2026-12-31 23:59:59",
      DeductionEndTime: Date.parse("2026-12-31T15:59:59Z"),
    },
    {
      PackageCode: "TCACA_code_053_E7ena9i4Ov",
      PackageName: "Check-in Bonus Credits",
      CapacityType: 1,
      CapacityUnit: "credits",
      CycleCapacitySizePrecise: "125",
      CycleCapacityRemainPrecise: "125",
      CycleEndTime: "2026-12-31 23:59:59",
      DeductionEndTime: Date.parse("2026-12-31T15:59:59Z"),
    },
    {
      PackageCode: "TCACA_code_035_ArVxJcGDsm",
      PackageName: "Free Plan Subscription",
      CapacityType: 4,
      CapacityUnit: "credits",
      CycleCapacitySizePrecise: "100",
      CycleCapacityRemainPrecise: "69.64",
      CycleEndTime: "2026-12-31 23:59:59",
      DeductionEndTime: 2058140482000,
    },
    {
      PackageCode: "TCACA_code_006_DbXS0lrypC",
      PackageName: "Bonus Pack",
      CapacityType: 1,
      CapacityUnit: "credit",
      CycleCapacitySizePrecise: "250",
      CycleCapacityRemainPrecise: "250",
      CycleEndTime: "2027-01-05 09:41:22",
      DeductionEndTime: Date.parse("2027-01-05T01:41:22Z"),
    },
    {
      PackageCode: "TCACA_code_053_E7ena9i4Ov",
      PackageName: "Expired Grant",
      CapacityType: 1,
      CapacityUnit: "credits",
      CycleCapacitySizePrecise: "50",
      CycleCapacityRemainPrecise: "50",
      CycleEndTime: "2026-12-30 23:59:59",
      DeductionEndTime: Date.parse("2026-12-30T15:59:59Z"),
    },
  ];

  const parsed = parseWorkBuddyResourceRows(rows, NOW);
  assert.equal(parsed.remain, 463.72);
  assert.equal(parsed.total, 500);
  assert.equal(parsed.lots.length, 3);

  const checkin = parsed.lots.find((l) => l.name === "Check-in Bonus Credits");
  assert.equal(checkin.kind, "expire");
  assert.equal(checkin.remain, 144.08);
  assert.equal(checkin.grantCount, 2);
  assert.equal(checkin.expiresAt, "2026-12-31T15:59:59.000Z");

  const monthly = parsed.lots.find((l) => l.name === "Free Plan Subscription");
  assert.equal(monthly.kind, "reset");
  assert.equal(monthly.remain, 69.64);

  const bonus = parsed.lots.find((l) => l.name === "Bonus Pack");
  assert.equal(bonus.kind, "expire");
  assert.equal(bonus.remain, 250);
  assert.equal(bonus.expiresAt, "2027-01-05T01:41:22.000Z");
});

test("parseTraeEntitlementResponse extracts multiple expiring packs accurately", () => {
  const payload = {
    user_entitlement_pack_list: [
      {
        display_desc: "每月登录赠送",
        group_name: "每月登录积分",
        entitlement_base_info: {
          product_type: 2,
          charge_amount: 0,
          quota: { credits_limit: 200 },
          end_time: Math.floor(Date.parse("2026-12-31T15:59:59Z") / 1000),
        },
        usage: { credits_amount: 16.76 },
      },
      {
        display_desc: "签到奖励",
        group_name: "每日签到",
        entitlement_base_info: {
          product_type: 2,
          charge_amount: 0,
          quota: { credits_limit: 950 },
          end_time: Math.floor(Date.parse("2027-01-15T15:59:59Z") / 1000),
        },
        usage: { credits_amount: 0 },
      },
      {
        entitlement_base_info: {
          product_type: 1,
          charge_amount: 100,
          quota: { credits_limit: 500 },
          end_time: Math.floor(Date.parse("2027-01-20T15:59:59Z") / 1000),
        },
        usage: { credits_amount: 100 },
      },
    ],
  };

  const parsed = parseTraeEntitlementResponse(payload, NOW);
  assert.equal(parsed.total, 1650);
  assert.equal(parsed.used, 116.76);
  assert.equal(parsed.remain, 1533.24);
  assert.equal(parsed.lots.length, 3);
  assert.equal(parsed.lots[0].name, "每月登录赠送");
  assert.equal(parsed.lots[0].kind, "expire");
  assert.equal(parsed.lots[0].remain, 183.24);
  assert.equal(parsed.lots[1].name, "签到奖励");
  assert.equal(parsed.lots[2].kind, "reset");
  assert.equal(parsed.lots[2].remain, 400);
});

test("parseRaccoonBillsAndBalance allocates daily pool backwards across expiring days", () => {
  const parsed = parseRaccoonBillsAndBalance(
    {
      avail: 8580,
      daily: 580,
      items: [
        { biz_type: "daily_grant", points: 300, expire_at: "2027-01-05T15:59:59Z" },
        { biz_type: "daily_grant", points: 300, expire_at: "2027-01-06T15:59:59Z" },
        { biz_type: "reward", event_name: "新人礼包", points: 9000 },
      ],
    },
    NOW
  );
  assert.equal(parsed.remain, 8580);
  assert.equal(parsed.lots.length, 3);
  assert.equal(parsed.lots[0].expiresAt, "2027-01-05T15:59:59.000Z");
  assert.equal(parsed.lots[0].remain, 280);
  assert.equal(parsed.lots[1].expiresAt, "2027-01-06T15:59:59.000Z");
  assert.equal(parsed.lots[1].remain, 300);
  assert.equal(parsed.lots[2].kind, "permanent");
  assert.equal(parsed.lots[2].remain, 8000);
});

test("fetchRaccoonDetails unwraps { code: 0, data } envelope from balance and v2 bills", async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("/points/v1/balance")) {
      return new Response(
        JSON.stringify({ code: 0, data: { available_points: 8350, daily_points: 580 } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/points/v2/bills")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              { biz_type: "daily_grant", points: 300, expire_at: "2027-01-05T15:59:59Z" },
              { biz_type: "daily_grant", points: 300, expire_at: "2027-01-06T15:59:59Z" },
            ],
            next_cursor: "",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const detail = await fetchRaccoonDetails({ access: "dummy-token" }, { fetchImpl: mockFetch });
  assert.equal(detail.remain, 8350);
  assert.equal(detail.lots.length, 3);
  assert.equal(detail.lots[0].remain, 280);
  assert.equal(detail.lots[1].remain, 300);
});

test("HTTP server: zero secret leakage, single-flight refresh, prefs isolation, and remote merge", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-ur-test-"));
  const secretAccess = "SUPER_SECRET_ACCESS_TOKEN_99999";
  const secretRefresh = "SUPER_SECRET_REFRESH_TOKEN_88888";
  const secretPrivKey = "BEGIN_FAKE_PRIVATE_KEY_77777";

  fs.writeFileSync(
    path.join(tmpDir, "quotas.json"),
    JSON.stringify({
      "workbuddy-ai/alice@example.com": {
        at: "2026-12-31T19:50:00+08:00",
        quota: {
          provider: "workbuddy-ai",
          name: "WorkBuddy AI",
          plan: "Free plan",
          user: "alice@example.com",
          windows: [
            { name: "Total credits", used: 10, amount: 65, limit: 650, unit: "credits", resetsAt: "2026-12-31T15:59:59Z" },
          ],
          readAt: "2026-12-31T19:50:00+08:00",
        },
      },
      "deepseek/balance 1234": {
        at: "2026-12-31T19:50:00+08:00",
        quota: {
          provider: "deepseek",
          name: "DeepSeek",
          balance: "¥120.50",
          windows: [],
          readAt: "2026-12-31T19:50:00+08:00",
        },
      },
      "zcode/old": {
        at: "2026-11-20T10:00:00+08:00",
        quota: {
          provider: "zcode",
          name: "ZCode",
          windows: [{ name: "Weekly", used: 100, limit: 10000 }],
          readAt: "2026-11-20T10:00:00+08:00",
        },
      },
    })
  );

  fs.writeFileSync(
    path.join(tmpDir, "logins.json"),
    JSON.stringify([
      { id: "l1", agent: "plugin:workbuddy-ai", user: "alice@example.com", on: true, home: "workbuddy-ai" },
      { id: "l2", agent: "plugin:doubao", user: "expired-user", on: true, home: "doubao", lapsed: "expired" },
    ])
  );

  fs.writeFileSync(
    path.join(tmpDir, "plugin-auth.json"),
    JSON.stringify({
      "workbuddy-ai": {
        type: "oauth",
        access: secretAccess,
        refresh: secretRefresh,
        uid: "uid-alice",
        devicePrivateKey: secretPrivKey,
      },
    })
  );

  fs.writeFileSync(path.join(tmpDir, "plugins.json"), JSON.stringify({ plugins: [] }));
  const pluginsMtimeBefore = fs.statSync(path.join(tmpDir, "plugins.json")).mtimeMs;

  // Mock remote Magpie node
  const remoteSrv = http.createServer((req, res) => {
    if (req.url === "/api/public-snapshot") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          generatedAt: new Date(NOW).toISOString(),
          node: { id: "local", name: "mamba-remote" },
          accounts: [
            {
              id: "local::workbuddy-ai/remote-bob",
              key: "workbuddy-ai/remote-bob",
              nodeId: "local",
              nodeName: "mamba-remote",
              provider: "workbuddy-ai",
              providerName: "WorkBuddy AI",
              user: "remote-bob",
              category: "credits",
              status: "ok",
              enabled: true,
              lapsed: false,
              isStale: false,
              summary: { remain: 300, total: 300, used: 0, unit: "credits" },
              lots: [
                {
                  name: "Bonus Pack",
                  remain: 300,
                  total: 300,
                  unit: "credits",
                  expiresAt: "2027-01-02T12:00:00.000Z",
                  kind: "expire",
                },
              ],
              soonest: { at: "2027-01-02T12:00:00.000Z", amount: 300, kind: "expire", unit: "credits" },
              soonestPermanent: { at: "2027-01-02T12:00:00.000Z", amount: 300, kind: "expire", unit: "credits" },
              windows: [],
            },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => remoteSrv.listen(0, "127.0.0.1", r));
  const remotePort = remoteSrv.address().port;

  let upstreamCalls = 0;
  const mockFetch = async (url, init) => {
    if (String(url).startsWith(`http://127.0.0.1:${remotePort}`)) {
      return fetch(url, init);
    }
    upstreamCalls++;
    await new Promise((r) => setTimeout(r, 40));
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          Accounts: [
            {
              PackageCode: "TCACA_code_053_E7ena9i4Ov",
              PackageName: "Check-in Bonus Credits",
              CapacityType: 1,
              CapacityUnit: "credits",
              CycleCapacitySizePrecise: "500",
              CycleCapacityRemainPrecise: "485",
              CycleEndTime: "2026-12-31 23:59:59",
              DeductionEndTime: Date.parse("2026-12-31T15:59:59Z"),
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const srv = await startServer({
    port: 0,
    magpieDir: tmpDir,
    fetchImpl: mockFetch,
    nowFn: () => NOW,
  });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. Verify concurrent single-flight refresh fires only 1 upstream call
    const [r1, r2] = await Promise.all([
      fetch(`${base}/api/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "workbuddy-ai/alice@example.com" }),
      }),
      fetch(`${base}/api/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "workbuddy-ai/alice@example.com" }),
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(upstreamCalls, 1, "single-flight lock must deduplicate concurrent refreshes");

    // 2. Save remote node & hidden prefs; confirm plugins.json was NEVER touched
    const prefRes = await fetch(`${base}/api/prefs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        staleDays: 7,
        remoteNodes: [{ id: "mamba", name: "mamba-remote", url: `http://127.0.0.1:${remotePort}`, enabled: true }],
      }),
    });
    assert.equal(prefRes.status, 200);
    const prefJson = await prefRes.json();
    assert.equal(prefJson.ok, true);
    assert.equal(fs.statSync(path.join(tmpDir, "plugins.json")).mtimeMs, pluginsMtimeBefore);

    // 3. Check merged snapshot, buckets, stale filtering, and CORS header
    const snapRes = await fetch(`${base}/api/snapshot`);
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get("access-control-allow-origin"), "*");
    const snapText = await snapRes.text();
    assert.ok(!snapText.includes(secretAccess), "access token leaked in /api/snapshot!");
    assert.ok(!snapText.includes(secretRefresh), "refresh token leaked in /api/snapshot!");
    assert.ok(!snapText.includes(secretPrivKey), "private key leaked in /api/snapshot!");

    const snap = JSON.parse(snapText);
    assert.equal(snap.buckets.h24.permanent, 485);
    assert.equal(snap.buckets.d3.permanent, 785); // 485 local + 300 remote!
    assert.equal(snap.remoteStatuses.length, 1);
    assert.equal(snap.remoteStatuses[0].ok, true);
    assert.equal(snap.counts.stale >= 1, true);

    // 4. Verify export endpoints & zero secrets in exports and disk cache
    const mdText = await (await fetch(`${base}/api/export?format=md`)).text();
    assert.ok(mdText.includes("alice@example.com"));
    assert.ok(mdText.includes("remote-bob"));
    assert.ok(!mdText.includes(secretAccess));

    const csvText = await (await fetch(`${base}/api/export?format=csv`)).text();
    assert.ok(csvText.includes("2026-12-31"));
    assert.ok(csvText.includes("485"));
    assert.ok(!csvText.includes(secretAccess));

    const diskCache = fs.readFileSync(path.join(tmpDir, "usage-reminder", "details-cache.json"), "utf8");
    assert.ok(!diskCache.includes(secretAccess));
    assert.ok(!diskCache.includes(secretRefresh));

    // 5. Verify static HTML/JS/CSS served with CORS, no-store, version cache-buster, and no X-Frame-Options
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("x-frame-options"), null);
    assert.equal(htmlRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, /data-ui-version="\d+\.\d+\.\d+"/);
    assert.match(htmlBody, /app\.js\?v=\d+\.\d+\.\d+/);
  } finally {
    await srv.close();
    await new Promise((r) => remoteSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("formatExportMarkdown and formatExportCsv output daily rows and support permanentOnly filter", () => {
  const snap = buildLocalSnapshot({
    state: {
      host: "box",
      version: "0.1.8118",
      quotas: {
        "workbuddy-ai/u1": {
          at: new Date(NOW).toISOString(),
          quota: { provider: "workbuddy-ai", name: "WorkBuddy AI", user: "u1", windows: [] },
        },
      },
      logins: [],
      providers: [],
      pluginProviders: [],
      creditsDaily: {},
      wbPlusSnapshot: null,
    },
    detailsCache: {
      "workbuddy-ai/u1": {
        at: new Date(NOW).toISOString(),
        source: "live-adapter",
        unit: "credits",
        remain: 200,
        total: 200,
        used: 0,
        lots: [
          { name: "签到包", remain: 100, total: 100, unit: "credits", expiresAt: "2026-12-31T15:59:59.000Z", kind: "expire" },
          { name: "月度包", remain: 100, total: 100, unit: "credits", expiresAt: "2026-12-31T15:59:59.000Z", kind: "reset" },
        ],
      },
    },
    prefs: DEFAULT_PREFS,
    now: NOW,
  });

  const mdPerm = formatExportMarkdown(snap, { permanentOnly: true });
  assert.ok(mdPerm.includes("| 2026-12-31 |"));
  assert.ok(mdPerm.includes("| 100 | 永久过期 |"));
  assert.ok(!mdPerm.includes("月度包"));

  const mdAll = formatExportMarkdown(snap, { permanentOnly: false });
  assert.ok(mdAll.includes("| 200 | 永久 100 + 重置 100 |"));

  const csvAll = formatExportCsv(snap, { permanentOnly: false });
  assert.ok(csvAll.includes("2026-12-31"));
  assert.ok(csvAll.includes("mixed"));
});

test("buildDailySchedule merges same-day lots, skips empty days, and isolates permanent credits", () => {
  const { days, permanentRemain } = buildDailySchedule(
    [
      { name: "Check-in", remain: 544.08, unit: "credits", expiresAt: "2026-12-31T15:59:59Z", kind: "expire" },
      { name: "Free Plan", remain: 100, unit: "credits", expiresAt: "2026-12-31T15:59:59Z", kind: "reset" },
      { name: "Bonus", remain: 250, unit: "credits", expiresAt: "2027-01-05T01:41:22Z", kind: "expire" },
      { name: "Long term", remain: 7770, unit: "credits", expiresAt: null, kind: "permanent" },
    ],
    NOW
  );
  assert.equal(days.length, 2);
  assert.equal(days[0].date, "2026-12-31");
  assert.equal(days[0].total, 644.08);
  assert.equal(days[0].expire, 544.08);
  assert.equal(days[0].reset, 100);
  assert.equal(days[0].kind, "mixed");
  assert.equal(days[1].date, "2027-01-05");
  assert.equal(days[1].total, 250);
  assert.equal(days[1].kind, "expire");
  assert.equal(permanentRemain, 7770);
});

test("Doubao Chinese credit windows and locally-lapsed Doubao accounts stay in credits tab and are not auto-hidden", () => {
  // v1 legacy prefs should migrate hideLapsed to false
  const migrated = normalizePrefs({ staleDays: 7, hideLapsed: true, hideDisabled: true });
  assert.equal(migrated.hideLapsed, false);
  assert.equal(migrated.hideDisabled, false);

  const snap = buildLocalSnapshot({
    state: {
      host: "box",
      version: "0.1.8118",
      quotas: {
        "doubao/remote-active": {
          at: new Date(NOW).toISOString(),
          quota: {
            provider: "doubao",
            name: "豆荚",
            user: "remote-active",
            plan: "豆包工作（赠送）",
            windows: [
              { name: "订阅额度", amount: 100, limit: 500, unit: "积分", resetsAt: "2027-01-10T15:59:59Z" },
              { name: "活动赠送", amount: 200, limit: 1600, unit: "积分", runsOutAt: "2027-01-03T15:59:59Z", runsOut: 1400 },
              { name: "每日签到（今日已签）", usedNote: "已领取" },
            ],
            readAt: new Date(NOW).toISOString(),
          },
        },
      },
      logins: [
        { id: "d1", agent: "plugin:doubao", user: "ze · Edge 登录", on: true, home: "doubao", lapsed: "expired" },
        { id: "d2", agent: "plugin:doubao-work", user: "豆包工作 · 嘟嘟大魔王", on: true, home: "doubao-work" },
      ],
      providers: [],
      pluginProviders: [
        { id: "doubao", name: "豆荚" },
        { id: "doubao-work", name: "豆包工作" },
      ],
      creditsDaily: {},
      wbPlusSnapshot: null,
    },
    prefs: migrated,
    now: NOW,
  });

  const activeDoubao = snap.accounts.find((a) => a.user === "remote-active");
  assert.equal(activeDoubao.category, "credits");
  assert.equal(activeDoubao.summary.remain, 1800);
  assert.equal(activeDoubao.summary.total, 2100);
  assert.equal(activeDoubao.dailySchedule.length, 2);
  assert.equal(activeDoubao.dailySchedule[0].date, "2027-01-03");
  assert.equal(activeDoubao.dailySchedule[0].expire, 1400);
  assert.equal(activeDoubao.dailySchedule[1].date, "2027-01-10");
  assert.equal(activeDoubao.dailySchedule[1].reset, 400);

  const lapsedDoubao = snap.accounts.find((a) => a.user === "ze · Edge 登录");
  assert.equal(lapsedDoubao.category, "credits");
  assert.equal(lapsedDoubao.isStale, false);
  assert.equal(lapsedDoubao.lapsed, true);

  const doubaoWork = snap.accounts.find((a) => a.provider === "doubao-work");
  assert.equal(doubaoWork.category, "credits");
  assert.equal(doubaoWork.isStale, false);
});

test("reconcileDetailWithQuotas never lets stale details-cache hide newer quotas.json consumption or exhaustion", () => {
  const staleAt = "2026-12-31T13:05:00.000Z"; // 21:05 UTC+8
  const freshReadMs = Date.parse("2026-12-31T15:55:00.000Z"); // 23:55 UTC+8
  const staleDetail = {
    at: staleAt,
    source: "live-adapter",
    unit: "credits",
    remain: 670,
    total: 700,
    used: 30,
    lots: [
      { name: "Check-in", remain: 320, unit: "credits", expiresAt: "2026-12-31T15:59:59.000Z", kind: "expire" },
      { name: "Free Plan", remain: 100, unit: "credits", expiresAt: "2026-12-31T15:59:59.000Z", kind: "reset" },
      { name: "Bonus Pack", remain: 250, unit: "credits", expiresAt: "2027-01-05T01:41:22.000Z", kind: "expire" },
    ],
  };

  // Case 1: exhausted in quotas.json -> immediately zero out lots & remain
  const exhausted = reconcileDetailWithQuotas(staleDetail, { remain: 0, total: 700, used: 700 }, freshReadMs, freshReadMs);
  assert.equal(exhausted.reconciled, true);
  assert.equal(exhausted.needsLiveReconcile, true);
  assert.equal(exhausted.detail.remain, 0);
  assert.equal(exhausted.detail.lots.length, 0);

  // Case 2: partially burned down to 260 left (410 spent) -> FIFO deducts from 12-31 lots first, preserves Jan 5 250 lot
  const partial = reconcileDetailWithQuotas(staleDetail, { remain: 260, total: 700, used: 440 }, freshReadMs, freshReadMs);
  assert.equal(partial.reconciled, true);
  assert.equal(partial.needsLiveReconcile, true);
  assert.equal(partial.detail.remain, 260);
  assert.equal(partial.detail.lots.length, 2);
  assert.equal(partial.detail.lots[0].remain, 10);
  assert.equal(partial.detail.lots[0].expiresAt, "2026-12-31T15:59:59.000Z");
  assert.equal(partial.detail.lots[1].remain, 250);
  assert.equal(partial.detail.lots[1].expiresAt, "2027-01-05T01:41:22.000Z");

  // Case 3: live adapter is NEWER than quotas.json -> keep fresher live adapter untouched
  const freshAdapter = { ...staleDetail, at: "2026-12-31T15:56:00.000Z", remain: 200 };
  const kept = reconcileDetailWithQuotas(freshAdapter, { remain: 670, total: 700, used: 30 }, freshReadMs, freshReadMs);
  assert.equal(kept.reconciled, false);
  assert.equal(kept.detail.remain, 200);
});

test("server automatically syncs changed account when quotas.json updates and respects cooldown", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-ur-autosync-"));
  const quotasPath = path.join(tmpDir, "quotas.json");
  const t1 = Date.parse("2026-12-31T13:00:00Z");
  const t2 = Date.parse("2026-12-31T14:00:00Z");

  fs.writeFileSync(
    quotasPath,
    JSON.stringify({
      "workbuddy-ai/u1": {
        at: new Date(t1).toISOString(),
        quota: {
          provider: "workbuddy-ai",
          name: "WorkBuddy AI",
          user: "u1",
          windows: [{ name: "Total credits", amount: 100, limit: 650, unit: "credits", resetsAt: "2026-12-31T15:59:59Z" }],
          readAt: new Date(t1).toISOString(),
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(tmpDir, "logins.json"),
    JSON.stringify([{ id: "1", agent: "plugin:workbuddy-ai", user: "u1", on: true, home: "workbuddy-ai" }])
  );
  fs.writeFileSync(
    path.join(tmpDir, "plugin-auth.json"),
    JSON.stringify({ "workbuddy-ai": { type: "oauth", access: "tok", uid: "uid1" } })
  );

  let upstreamCalls = 0;
  let liveRemain = 550;
  const mockFetch = async () => {
    upstreamCalls++;
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          Accounts:
            liveRemain > 0
              ? [
                  {
                    PackageCode: "TCACA_code_053_E7ena9i4Ov",
                    PackageName: "Check-in Bonus Credits",
                    CapacityType: 1,
                    CapacityUnit: "credits",
                    CycleCapacitySizePrecise: "650",
                    CycleCapacityRemainPrecise: String(liveRemain),
                    CycleEndTime: "2026-12-31 23:59:59",
                    DeductionEndTime: Date.parse("2026-12-31T15:59:59Z"),
                  },
                ]
              : [],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  let clock = t1;
  const srv = await startServer({
    port: 0,
    magpieDir: tmpDir,
    fetchImpl: mockFetch,
    nowFn: () => clock,
    autoSyncCooldownMs: 5_000,
    enableWatch: false,
  });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // First snapshot triggers initial auto-sync because detailsCache is empty
    await fetch(`${base}/api/snapshot`);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(upstreamCalls, 1);

    // Now simulate Magpie writing exhausted balance to quotas.json 1 hour later
    clock = t2;
    liveRemain = 0;
    fs.writeFileSync(
      quotasPath,
      JSON.stringify({
        "workbuddy-ai/u1": {
          at: new Date(t2).toISOString(),
          quota: {
            provider: "workbuddy-ai",
            name: "WorkBuddy AI",
            user: "u1",
            windows: [{ name: "Total credits", amount: 650, limit: 650, unit: "credits", resetsAt: "2026-12-31T15:59:59Z" }],
            readAt: new Date(t2).toISOString(),
          },
        },
      })
    );

    // Immediate snapshot BEFORE background refresh finishes MUST ALREADY report 0 (never stale 550!)
    const snapImmediate = await (await fetch(`${base}/api/snapshot`)).json();
    const accImmediate = snapImmediate.accounts.find((a) => a.key === "workbuddy-ai/u1");
    assert.equal(accImmediate.summary.remain, 0);
    assert.equal(accImmediate.dailySchedule.length, 0);
    assert.equal(accImmediate.reconciled, true);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(upstreamCalls, 2, "auto-sync must refresh changed account after cooldown");

    // Repeated snapshot within cooldown must NOT trigger extra upstream calls
    await fetch(`${base}/api/snapshot`);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(upstreamCalls, 2, "cooldown must prevent spamming upstream");
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("observedProviders includes only present credit providers, excludes lapsed/disabled balances from card totals, and respects hiddenProviders", () => {
  const snap = buildLocalSnapshot({
    state: {
      host: "box",
      version: "0.1.8118",
      quotas: {
        "workbuddy-ai/active@example.com": {
          at: new Date(NOW).toISOString(),
          quota: {
            provider: "workbuddy-ai",
            name: "WorkBuddy AI",
            user: "active@example.com",
            windows: [{ name: "Total credits", amount: 50, limit: 250, unit: "credits", resetsAt: "2027-01-31T15:59:59Z" }],
            readAt: new Date(NOW).toISOString(),
          },
        },
        "workbuddy-ai/disabled@example.com": {
          at: new Date(NOW).toISOString(),
          quota: {
            provider: "workbuddy-ai",
            name: "WorkBuddy AI",
            user: "disabled@example.com",
            windows: [{ name: "Total credits", amount: 0, limit: 500, unit: "credits", resetsAt: "2027-01-31T15:59:59Z" }],
            readAt: new Date(NOW).toISOString(),
          },
        },
        "raccoon/r1": {
          at: new Date(NOW).toISOString(),
          quota: {
            provider: "raccoon",
            name: "商汤小浣熊",
            user: "r1",
            windows: [{ name: "积分", amount: 0, limit: 8000, unit: "credits" }],
            readAt: new Date(NOW).toISOString(),
          },
        },
      },
      logins: [
        { id: "l1", agent: "plugin:workbuddy-ai", user: "active@example.com", on: true, home: "workbuddy-ai" },
        { id: "l2", agent: "plugin:workbuddy-ai", user: "disabled@example.com", on: false, home: "workbuddy-ai-2" },
        { id: "l3", agent: "plugin:raccoon", user: "r1", on: true, home: "raccoon" },
        { id: "l4", agent: "plugin:doubao", user: "lapsed-user", on: true, home: "doubao", lapsed: "expired" },
      ],
      providers: [],
      pluginProviders: [{ id: "doubao", name: "豆荚" }],
      creditsDaily: {},
      wbPlusSnapshot: null,
    },
    prefs: { ...DEFAULT_PREFS, hiddenProviders: ["raccoon"] },
    now: NOW,
  });

  const byId = Object.fromEntries(snap.observedProviders.map((p) => [p.id, p]));
  assert.ok(byId["workbuddy-ai"], "present workbuddy-ai must be listed");
  assert.ok(byId["raccoon"], "present raccoon must be listed in observed list");
  assert.ok(byId["doubao"], "lapsed doubao stays listed for cross-Magpie visibility");
  assert.equal(byId["workbuddy"], undefined, "absent workbuddy CN must NOT appear in observedProviders");

  assert.equal(byId["workbuddy-ai"].enabled, true);
  assert.equal(byId["workbuddy-ai"].hasActiveAccount, true);
  assert.equal(byId["workbuddy-ai"].totalRemain, 200, "disabled account's 500 must NOT pollute active card total");

  assert.equal(byId["raccoon"].enabled, false, "hidden provider must report enabled=false");
  assert.equal(byId["doubao"].hasActiveAccount, false, "all-lapsed provider must not be treated as active card");
  assert.equal(byId["doubao"].totalRemain, null);
});

test("GET /api/snapshot?live=1 awaits fresh upstream balance on 20s TTL expiry and skips disabled providers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-ur-live-"));
  let clock = Date.parse("2027-01-01T00:00:00Z");

  fs.writeFileSync(
    path.join(tmpDir, "quotas.json"),
    JSON.stringify({
      "workbuddy-ai/u1": {
        at: new Date(clock).toISOString(),
        quota: {
          provider: "workbuddy-ai",
          name: "WorkBuddy AI",
          user: "u1",
          windows: [{ name: "Total credits", amount: 0, limit: 400, unit: "credits", resetsAt: "2027-01-31T15:59:59Z" }],
          readAt: new Date(clock).toISOString(),
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(tmpDir, "logins.json"),
    JSON.stringify([{ id: "1", agent: "plugin:workbuddy-ai", user: "u1", on: true, home: "workbuddy-ai" }])
  );
  fs.writeFileSync(
    path.join(tmpDir, "plugin-auth.json"),
    JSON.stringify({ "workbuddy-ai": { type: "oauth", access: "tok", uid: "uid1" } })
  );

  let upstreamCalls = 0;
  let liveRemain = 400;
  const mockFetch = async () => {
    upstreamCalls++;
    await new Promise((r) => setTimeout(r, 25));
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          Accounts: [
            {
              PackageCode: "TCACA_code_035_ArVxJcGDsm",
              PackageName: "Free Plan Subscription",
              CapacityType: 4,
              CapacityUnit: "credits",
              CycleCapacitySizePrecise: "400",
              CycleCapacityRemainPrecise: String(liveRemain),
              CycleEndTime: "2027-01-31 23:59:59",
              DeductionEndTime: Date.parse("2027-01-31T15:59:59Z"),
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const srv = await startServer({
    port: 0,
    magpieDir: tmpDir,
    fetchImpl: mockFetch,
    nowFn: () => clock,
    autoSyncCooldownMs: 5_000,
    enableWatch: false,
  });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. Cold start ?live=1 immediately awaits upstream and returns live-adapter balance
    const s1 = await (await fetch(`${base}/api/snapshot?live=1`)).json();
    assert.equal(upstreamCalls, 1);
    const a1 = s1.accounts.find((a) => a.key === "workbuddy-ai/u1");
    assert.equal(a1.detailSource, "live-adapter");
    assert.equal(a1.summary.remain, 400);

    // 2. Without touching quotas.json, credits drop upstream and 25s pass (> LIVE_DETAIL_TTL_MS)
    clock += LIVE_DETAIL_TTL_MS + 5_000;
    liveRemain = 120;
    const s2 = await (await fetch(`${base}/api/snapshot?live=1`)).json();
    assert.equal(upstreamCalls, 2);
    const a2 = s2.accounts.find((a) => a.key === "workbuddy-ai/u1");
    assert.equal(a2.summary.remain, 120, "live=1 must immediately return updated upstream balance");
    assert.equal(s2.observedProviders[0].totalRemain, 120);

    // 3. Disable workbuddy-ai via POST /api/prefs -> preserves version & stops upstream polling
    const prefRes = await (
      await fetch(`${base}/api/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hiddenProviders: ["workbuddy-ai"] }),
      })
    ).json();
    assert.ok(prefRes.snapshot.version, "POST /api/prefs snapshot must include version");
    assert.equal(prefRes.snapshot.observedProviders[0].enabled, false);

    clock += LIVE_DETAIL_TTL_MS + 10_000;
    liveRemain = 50;
    await fetch(`${base}/api/snapshot?live=1`);
    assert.equal(upstreamCalls, 2, "disabled provider must NOT be auto-refreshed");

    // 4. Verify v0.4.0 HTML uses dynamic provider cards instead of static 24h/3d/7d/30d buckets
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes('id="provider-cards-row"'));
    assert.ok(html.includes('id="btn-providers-mgr"'));
    assert.ok(!html.includes('id="buckets-row"'));
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SSE active-viewer sync loop auto-refreshes expired accounts while open and stops after disconnect", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-ur-sse-"));
  let clock = Date.parse("2027-01-01T00:00:00Z");

  fs.writeFileSync(
    path.join(tmpDir, "quotas.json"),
    JSON.stringify({
      "workbuddy-ai/u1": {
        at: new Date(clock).toISOString(),
        quota: {
          provider: "workbuddy-ai",
          name: "WorkBuddy AI",
          user: "u1",
          windows: [{ name: "Total credits", amount: 0, limit: 200, unit: "credits", resetsAt: "2027-01-31T15:59:59Z" }],
          readAt: new Date(clock).toISOString(),
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(tmpDir, "logins.json"),
    JSON.stringify([{ id: "1", agent: "plugin:workbuddy-ai", user: "u1", on: true, home: "workbuddy-ai" }])
  );
  fs.writeFileSync(
    path.join(tmpDir, "plugin-auth.json"),
    JSON.stringify({ "workbuddy-ai": { type: "oauth", access: "tok", uid: "uid1" } })
  );

  let upstreamCalls = 0;
  let liveRemain = 200;
  const mockFetch = async () => {
    upstreamCalls++;
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          Accounts: [
            {
              PackageCode: "TCACA_code_035_ArVxJcGDsm",
              PackageName: "Free Plan Subscription",
              CapacityType: 4,
              CapacityUnit: "credits",
              CycleCapacitySizePrecise: "200",
              CycleCapacityRemainPrecise: String(liveRemain),
              CycleEndTime: "2027-01-31 23:59:59",
              DeductionEndTime: Date.parse("2027-01-31T15:59:59Z"),
            },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const srv = await startServer({
    port: 0,
    magpieDir: tmpDir,
    fetchImpl: mockFetch,
    nowFn: () => clock,
    autoSyncCooldownMs: 10,
    activeSyncIntervalMs: 40,
    enableWatch: false,
  });
  const base = `http://127.0.0.1:${srv.port}`;

  try {
    await fetch(`${base}/api/snapshot?live=1`);
    assert.equal(upstreamCalls, 1);

    // Connect an SSE client (simulating open browser tab)
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { signal: ac.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Read initial hello event
    const firstChunk = await reader.read();
    assert.ok(decoder.decode(firstChunk.value).includes("event: hello"));

    // Expire TTL and lower upstream balance -> active loop must refresh & emit event: change
    clock += LIVE_DETAIL_TTL_MS + 5_000;
    liveRemain = 75;

    let gotChange = false;
    const deadline = Date.now() + 1500;
    while (!gotChange && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ done: true, value: null }), 500)),
      ]);
      if (chunk.value && decoder.decode(chunk.value).includes("event: change")) {
        gotChange = true;
      }
    }
    assert.equal(gotChange, true, "active SSE loop must emit change event after upstream refresh");
    assert.equal(upstreamCalls, 2);

    const snap = await (await fetch(`${base}/api/snapshot`)).json();
    assert.equal(snap.accounts[0].summary.remain, 75);

    // Disconnect SSE client -> active loop must stop and NOT fire further upstream calls
    ac.abort();
    await new Promise((r) => setTimeout(r, 80));
    const callsAfterClose = upstreamCalls;
    clock += LIVE_DETAIL_TTL_MS + 60_000;
    liveRemain = 10;
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(upstreamCalls, callsAfterClose, "active sync loop must stop once SSE viewers disconnect");
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
