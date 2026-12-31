(() => {
  const DAY_MS = 86400_000;
  const HOUR_MS = 3600_000;
  const BEIJING_MS = 8 * HOUR_MS;
  const UI_VERSION = document.documentElement.dataset.uiVersion || "";

  // Apply theme tokens forwarded by Magpie boot page
  function applyThemeFromQuery() {
    const q = new URLSearchParams(location.search);
    const theme = q.get("theme");
    if (theme === "dark" || theme === "light") {
      document.documentElement.dataset.theme = theme;
    } else if (matchMedia("(prefers-color-scheme: light)").matches) {
      document.documentElement.dataset.theme = "light";
    }
    if (q.get("wall") === "1") {
      document.documentElement.dataset.wall = "1";
    }
    const rawTokens = q.get("tokens");
    if (rawTokens) {
      try {
        const parsed = JSON.parse(decodeURIComponent(escape(atob(rawTokens))));
        const root = document.documentElement.style;
        for (const [k, v] of Object.entries(parsed || {})) {
          if (typeof v === "string" && v.trim()) {
            root.setProperty(`--${k}`, v.trim());
          }
        }
      } catch {}
    }
  }

  applyThemeFromQuery();

  const state = {
    snapshot: null,
    prefs: {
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
    },
    activeTab: "credits",
    search: "",
    providerFilter: "",
    expanded: new Set(),
    refreshingKeys: new Set(),
    refreshingAll: false,
    sseConnected: false,
    showFilteredSection: false,
    toastTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(n) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return "-";
    const num = Number(n);
    if (Math.abs(num - Math.round(num)) < 0.005) {
      return Math.round(num).toLocaleString("en-US");
    }
    return num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function beijingDateStr(ms) {
    return new Date(ms + BEIJING_MS).toISOString().slice(0, 10);
  }

  function fmtDayLabel(dateStr) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || "-";
    const todayStr = beijingDateStr(Date.now());
    const tomorrowStr = beijingDateStr(Date.now() + DAY_MS);
    const dayAfterStr = beijingDateStr(Date.now() + 2 * DAY_MS);
    const [, m, d] = dateStr.split("-");
    const md = `${Number(m)}月${Number(d)}日`;
    if (dateStr === todayStr) return `今天（${md}）`;
    if (dateStr === tomorrowStr) return `明天（${md}）`;
    if (dateStr === dayAfterStr) return `后天（${md}）`;
    return md;
  }

  function fmtTimeUtc8(iso) {
    if (!iso) return "-";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "-";
    return new Date(ms + BEIJING_MS).toISOString().slice(0, 19).replace("T", " ");
  }

  function fmtShortTime(iso) {
    if (!iso) return "-";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "-";
    return new Date(ms + BEIJING_MS).toISOString().slice(5, 16).replace("T", " ");
  }

  function fmtCountdown(iso) {
    if (!iso) return { text: "长期有效", cls: "" };
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return { text: "-", cls: "" };
    const diff = ms - Date.now();
    if (diff <= 0) return { text: "已到期", cls: "urgent" };
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return { text: `${mins} 分钟后`, cls: "urgent" };
    const hours = Math.floor(diff / HOUR_MS);
    const remMins = Math.floor((diff % HOUR_MS) / 60_000);
    if (hours < 24) return { text: `${hours} 小时 ${remMins} 分后`, cls: "urgent" };
    const days = Math.floor(diff / DAY_MS);
    const remHours = Math.floor((diff % DAY_MS) / HOUR_MS);
    if (days < 3) return { text: `${days} 天 ${remHours} 小时后`, cls: "soon" };
    return { text: `${days} 天后`, cls: "" };
  }

  function fmtAge(iso) {
    if (!iso) return "未知";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "未知";
    const diff = Date.now() - ms;
    if (diff < 60_000) return "刚刚";
    if (diff < HOUR_MS) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)} 小时前`;
    return `${Math.floor(diff / DAY_MS)} 天前`;
  }

  function renderDayKindPill(day, permanentOnly) {
    if (permanentOnly) {
      return `<span class="pill pill-expire">永久过期</span>`;
    }
    if (day.kind === "mixed") {
      return `<span class="pill pill-expire">永久 ${fmtNum(day.expire)}</span> <span class="pill pill-reset">重置 ${fmtNum(day.reset)}</span>`;
    }
    if (day.kind === "expire") {
      return `<span class="pill pill-expire">永久过期</span>`;
    }
    return `<span class="pill pill-reset">周期重置</span>`;
  }

  function setSyncIndicator(mode, label) {
    const dot = $("live-dot");
    const txt = $("updated-text");
    if (dot) {
      dot.classList.toggle("syncing", mode === "syncing");
      dot.classList.toggle("offline", mode === "offline");
    }
    if (txt && label) txt.textContent = label;
  }

  function showToast(msg, { undo = null, duration = 3400 } = {}) {
    const el = $("toast");
    clearTimeout(state.toastTimer);
    el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button type="button" class="btn btn-sm" id="toast-undo">撤销</button>' : ""}`;
    el.hidden = false;
    if (undo) {
      $("toast-undo")?.addEventListener("click", () => {
        el.hidden = true;
        undo();
      });
    }
    state.toastTimer = setTimeout(() => {
      el.hidden = true;
    }, duration);
  }

  async function apiGet(path) {
    const res = await fetch(path, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  async function savePrefsPatch(patch, silent = false) {
    try {
      const data = await apiPost("./api/prefs", patch);
      if (data.prefs) state.prefs = data.prefs;
      if (data.snapshot) state.snapshot = data.snapshot;
      // Clear active provider filter if user just disabled that provider
      if (state.providerFilter && (state.prefs.hiddenProviders || []).includes(state.providerFilter)) {
        state.providerFilter = "";
      }
      renderAll();
      if (!silent) showToast("设置已保存");
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  }

  async function loadSnapshot({ forceRemotes = false, live = false } = {}) {
    if (live) setSyncIndicator("syncing", "正在拉取最新上游数据...");
    try {
      const params = new URLSearchParams();
      if (forceRemotes) params.set("forceRemotes", "1");
      if (live) params.set("live", "1");
      const qs = params.toString();
      const data = await apiGet(`./api/snapshot${qs ? `?${qs}` : ""}`);
      if (UI_VERSION && data?.version && data.version !== UI_VERSION) {
        location.reload();
        return;
      }
      state.snapshot = data;
      if (data.prefs) {
        state.prefs = data.prefs;
        if (!state._initializedTab && data.prefs.defaultTab) {
          state.activeTab = data.prefs.defaultTab;
          state._initializedTab = true;
        }
      }
      renderAll();
    } catch (err) {
      setSyncIndicator("offline", "连接断开");
      if (!state.snapshot) {
        $("main-content").innerHTML = `<div class="empty-state">读取本地服务失败：${esc(err.message)}</div>`;
      }
    }
  }

  async function refreshAccount(key) {
    if (state.refreshingKeys.has(key)) return;
    state.refreshingKeys.add(key);
    renderMain();
    try {
      const data = await apiPost("./api/refresh", { key, includeRemotes: false });
      if (data.snapshot) state.snapshot = data.snapshot;
      const r = data.results?.[0];
      if (r?.ok) {
        showToast(r.skipped ? `${key}：${r.reason}` : `已刷新 ${key}（剩余 ${fmtNum(r.remain)}）`);
      } else {
        showToast(`刷新 ${key} 失败：${r?.error || "未知错误"}`, { duration: 4800 });
      }
    } catch (err) {
      showToast(`刷新失败：${err.message}`);
    } finally {
      state.refreshingKeys.delete(key);
      renderAll();
    }
  }

  async function refreshAllAccounts() {
    if (state.refreshingAll) return;
    state.refreshingAll = true;
    syncRefreshAllBtn();
    setSyncIndicator("syncing", "正在全量拉取最新数据...");
    try {
      const data = await apiPost("./api/refresh", { all: true, includeRemotes: true });
      if (data.snapshot) state.snapshot = data.snapshot;
      const msg = data.failed
        ? `刷新完成：成功 ${data.refreshed} 个，失败 ${data.failed} 个`
        : `刷新完成：已更新 ${data.refreshed} 个账号最新余额`;
      showToast(msg, { duration: 3600 });
    } catch (err) {
      showToast(`全量刷新失败：${err.message}`);
    } finally {
      state.refreshingAll = false;
      syncRefreshAllBtn();
      renderAll();
    }
  }

  function syncRefreshAllBtn() {
    const btn = $("btn-refresh-all");
    btn.disabled = state.refreshingAll;
    btn.querySelector(".spin-dot").hidden = !state.refreshingAll;
    btn.querySelector(".btn-text").textContent = state.refreshingAll ? "刷新中..." : "立即刷新";
  }

  function getSoonestForAccount(acc) {
    if (state.prefs.permanentOnly) return acc.soonestPermanent;
    return acc.soonest;
  }

  function getVisibleSchedule(acc) {
    const raw = Array.isArray(acc.dailySchedule) ? acc.dailySchedule : [];
    if (!state.prefs.permanentOnly) return raw;
    return raw.filter((d) => d.expire > 0);
  }

  function getVisibleAccounts(categoryFilter) {
    const snap = state.snapshot;
    if (!snap) return { visible: [], filteredOut: [] };

    const q = state.search.trim().toLowerCase();
    const visible = [];
    const filteredOut = [];

    for (const acc of snap.accounts || []) {
      const hideByPref =
        acc.hidden ||
        (state.prefs.hideStale && acc.isStale) ||
        (state.prefs.hideLapsed && acc.lapsed) ||
        (state.prefs.hideDisabled && !acc.enabled);

      if (hideByPref) {
        filteredOut.push(acc);
        continue;
      }

      if (categoryFilter && acc.category !== categoryFilter) continue;
      if (state.providerFilter && acc.provider !== state.providerFilter) continue;

      if (q) {
        const hay = `${acc.provider} ${acc.providerName} ${acc.user} ${acc.nodeName} ${acc.plan || ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      if (state.prefs.permanentOnly && categoryFilter === "credits") {
        const hasPerm = getVisibleSchedule(acc).length > 0;
        if (!hasPerm) continue;
      }

      visible.push(acc);
    }

    const sortBy = state.prefs.sortBy || "soonest";
    visible.sort((a, b) => {
      if (sortBy === "provider") {
        return a.providerName.localeCompare(b.providerName, "zh") || a.user.localeCompare(b.user);
      }
      if (sortBy === "remaining") {
        return (b.summary?.remain ?? -1) - (a.summary?.remain ?? -1);
      }
      if (sortBy === "expiringAmount") {
        const sa = getSoonestForAccount(a);
        const sb = getSoonestForAccount(b);
        return (sb?.amount ?? -1) - (sa?.amount ?? -1);
      }
      const ta = getSoonestForAccount(a)?.at ? Date.parse(getSoonestForAccount(a).at) : Infinity;
      const tb = getSoonestForAccount(b)?.at ? Date.parse(getSoonestForAccount(b).at) : Infinity;
      if (ta !== tb) return ta - tb;
      return (b.summary?.remain ?? -1) - (a.summary?.remain ?? -1);
    });

    return { visible, filteredOut };
  }

  function getVisibleEvents() {
    const snap = state.snapshot;
    if (!snap) return [];
    const q = state.search.trim().toLowerCase();
    return (snap.expiringEvents || []).filter((e) => {
      if (state.prefs.permanentOnly && !(e.expire > 0)) return false;
      if (state.providerFilter && e.provider !== state.providerFilter) return false;
      if (q) {
        const hay = `${e.provider} ${e.providerName} ${e.user} ${e.nodeName} ${e.date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderProviderCards() {
    const row = $("provider-cards-row");
    const snap = state.snapshot;
    const allObserved = Array.isArray(snap?.observedProviders) ? snap.observedProviders : [];
    // Only render top cards for providers that are BOTH enabled in our observed list AND active in Magpie
    const enabledList = allObserved.filter((p) => p.enabled && p.hasActiveAccount);

    $("observed-count").textContent = `${enabledList.length}/${allObserved.length}`;

    if (!enabledList.length) {
      row.innerHTML = "";
      return;
    }

    const now = Date.now();
    row.innerHTML = enabledList
      .map((p) => {
        const soon = state.prefs.permanentOnly ? p.soonestPermanent : p.soonest;
        const delta = soon?.at ? Date.parse(soon.at) - now : Infinity;
        const isUrgent = soon && soon.kind !== "reset" && delta > 0 && delta <= DAY_MS;
        const isWarn = !isUrgent && soon && soon.kind !== "reset" && delta > 0 && delta <= 3 * DAY_MS;
        const active = state.providerFilter === p.id;

        let badge = "";
        if (isUrgent) {
          badge = `<span class="bucket-tag tag-danger">24h 内到期</span>`;
        } else if (isWarn) {
          badge = `<span class="bucket-tag tag-warn">3 天内到期</span>`;
        } else if (p.canRefresh) {
          badge = `<span class="bucket-tag tag-ok">实时同步</span>`;
        } else {
          badge = `<span class="bucket-tag">已启用</span>`;
        }

        const mainNum = p.totalRemain !== null ? fmtNum(p.totalRemain) : "-";
        let subLine = "";
        if (soon) {
          const action = soon.kind === "reset" ? "重置" : "到期";
          subLine = `${fmtDayLabel(soon.date)} ${action} ${fmtNum(soon.amount)}`;
        } else if (p.permanentRemain > 0) {
          subLine = `长期有效 ${fmtNum(p.permanentRemain)}`;
        } else if (p.totalRemain !== null) {
          subLine = "暂无近期到期积分";
        } else {
          subLine = "等待 Magpie 同步额度";
        }

        const cls = [
          "provider-card",
          active ? "active" : "",
          isUrgent ? "urgent" : isWarn ? "warn" : "",
        ]
          .filter(Boolean)
          .join(" ");

        return `
          <button type="button" class="${cls}" data-provider-card="${esc(p.id)}" title="点击仅看 ${esc(p.name)}">
            <div class="pcard-head">
              <span class="pcard-name">${esc(p.name)}</span>
              ${badge}
            </div>
            <div class="pcard-main num">${mainNum}</div>
            <div class="pcard-sub">${esc(subLine)}</div>
          </button>
        `;
      })
      .join("");
  }

  function renderHeaderAndControls() {
    const snap = state.snapshot;
    if (!snap) return;

    const verText = snap.version ? ` · v${snap.version}` : "";
    const nodeText = snap.node?.magpieVersion
      ? `${snap.node.name} · Magpie ${snap.node.magpieVersion}${verText}`
      : `${snap.node?.name || "本机"}${verText}`;
    $("node-badge").textContent = nodeText;

    const anySyncing = state.refreshingAll || (snap.accounts || []).some((a) => a.reconciled);
    setSyncIndicator(
      anySyncing ? "syncing" : state.sseConnected ? "live" : "offline",
      `${anySyncing ? "正在同步" : "最新同步"} · ${fmtTimeUtc8(snap.generatedAt).slice(11)}`
    );

    const hiddenTotal = (state.prefs.hiddenAccounts?.length || 0) + (state.prefs.hiddenProviders?.length || 0);
    $("hidden-count").textContent = String(hiddenTotal);

    const enabledRemotes = (state.prefs.remoteNodes || []).filter((n) => n.enabled !== false);
    const rc = $("remote-count");
    rc.textContent = String(enabledRemotes.length);
    rc.hidden = enabledRemotes.length === 0;

    renderProviderCards();

    $("btn-clear-provider").hidden = !state.providerFilter;

    $("chk-permanent-only").checked = Boolean(state.prefs.permanentOnly);
    $("chk-hide-stale").checked = Boolean(state.prefs.hideStale);
    $("chk-hide-lapsed").checked = Boolean(state.prefs.hideLapsed);
    $("lbl-hide-stale").textContent = `过滤陈旧缓存 (${state.prefs.staleDays}天)`;
    $("sort-select").value = state.prefs.sortBy || "soonest";

    for (const btn of document.querySelectorAll(".tab")) {
      btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
    }
    $("cnt-credits").textContent = String(getVisibleAccounts("credits").visible.length);
    $("cnt-timeline").textContent = String(getVisibleEvents().length);
    $("cnt-cycle").textContent = String(getVisibleAccounts("cycle").visible.length);
    $("cnt-balance").textContent = String(getVisibleAccounts("balance").visible.length);

    const provMap = new Map();
    for (const acc of snap.accounts || []) {
      if (acc.hidden) continue;
      if (!provMap.has(acc.provider)) provMap.set(acc.provider, acc.providerName);
    }
    const sel = $("provider-filter");
    const prev = state.providerFilter;
    const opts = ['<option value="">全部已启用供应商</option>'];
    for (const [id, name] of [...provMap.entries()].sort((a, b) => a[1].localeCompare(b[1], "zh"))) {
      opts.push(`<option value="${esc(id)}"${id === prev ? " selected" : ""}>${esc(name)}</option>`);
    }
    sel.innerHTML = opts.join("");

    const rb = $("remote-banner");
    const rs = snap.remoteStatuses || [];
    if (rs.length > 0) {
      rb.hidden = false;
      rb.innerHTML =
        `<strong>多机节点：</strong>` +
        rs
          .map(
            (r) =>
              `<span class="pill ${r.ok ? "pill-perm" : "pill-expire"}">${esc(r.name)}: ${
                r.ok ? `${r.count} 账号` : esc(r.error || "离线")
              }</span>`
          )
          .join("");
    } else {
      rb.hidden = true;
    }
  }

  function renderCreditsTab() {
    const { visible, filteredOut } = getVisibleAccounts("credits");
    const hasMultiNode = (state.snapshot?.remoteStatuses?.length || 0) > 0;

    if (!visible.length) {
      return {
        html: `<div class="empty-state">当前筛选条件下没有积分账号。<br>可在顶部「观测供应商」中启用需要观测的平台，或取消当前筛选。</div>`,
        filteredOut,
      };
    }

    const rows = visible.map((acc) => {
      const expanded = state.expanded.has(acc.id);
      const refreshing = state.refreshingKeys.has(acc.key);
      const soon = getSoonestForAccount(acc);
      const days = getVisibleSchedule(acc);
      const cd = soon?.at ? fmtCountdown(soon.at) : null;

      const statusPill = acc.lapsed
        ? `<span class="pill pill-warn" title="${esc(acc.lapsedReason || "本机登录已失效")}">本机已退出</span>`
        : !acc.enabled
          ? `<span class="pill pill-muted">本机已关闭</span>`
          : acc.status === "error"
            ? `<span class="pill pill-expire" title="${esc(acc.error || "")}">异常</span>`
            : "";

      const sourceTag =
        acc.detailSource === "quotas-reconciled"
          ? `<span class="pill pill-warn" title="已按最新 quotas.json 扣减，后台正在自动拉取精确明细">同步中</span>`
          : acc.detailSource === "live-adapter"
            ? `<span class="pill pill-perm">实时</span>`
            : acc.detailSource === "wbplus-cache"
              ? `<span class="pill pill-reset">Plus明细</span>`
              : "";

      const kindPill = soon
        ? renderDayKindPill(soon, state.prefs.permanentOnly)
        : acc.summary?.permanentRemain > 0
          ? `<span class="pill pill-perm">长期有效</span>`
          : `<span class="pill pill-muted">暂无到期</span>`;

      const remainCell =
        acc.summary?.remain !== null && acc.summary?.remain !== undefined
          ? `<strong>${fmtNum(acc.summary.remain)}</strong>${
              acc.summary.total ? `<span style="color:var(--muted)"> / ${fmtNum(acc.summary.total)}</span>` : ""
            }${
              acc.summary.todayUsed
                ? `<div style="font-size:11px;color:var(--muted)">今日 -${fmtNum(acc.summary.todayUsed)}</div>`
                : ""
            }${
              acc.summary.permanentRemain > 0 && days.length > 0
                ? `<div style="font-size:11px;color:var(--muted)">含长期 ${fmtNum(acc.summary.permanentRemain)}</div>`
                : ""
            }`
          : `<span style="color:var(--muted)">-</span>`;

      const mainRow = `
        <tr class="main-row${acc.lapsed ? " dimmed" : ""}" data-acc-id="${esc(acc.id)}">
          <td>
            <button type="button" class="expand-btn" data-expand="${esc(acc.id)}" aria-label="展开每日到期表">${expanded ? "▼" : "▶"}</button>
          </td>
          <td>
            <div class="acc-cell">
              <div class="acc-name">
                <span>${esc(acc.user)}</span>
                ${hasMultiNode ? `<span class="pill pill-muted">${esc(acc.nodeName)}</span>` : ""}
                ${statusPill}
              </div>
              <div class="acc-meta">
                <span>${esc(acc.providerName)}</span>
                ${acc.plan ? `<span>· ${esc(acc.plan)}</span>` : ""}
                ${sourceTag}
                ${days.length > 0 ? `<span>· ${days.length} 天有到期</span>` : ""}
              </div>
            </div>
          </td>
          <td class="r num">${remainCell}</td>
          <td>
            <div class="expiry-cell">
              <span class="expiry-time">${soon?.date ? esc(fmtDayLabel(soon.date)) : "-"}</span>
              <span class="expiry-rel ${cd?.cls || ""}">${cd ? esc(cd.text) : acc.lapsed ? "其他 Magpie 可用" : "无近期到期"}</span>
            </div>
          </td>
          <td class="r num">
            ${soon ? `<strong>${fmtNum(soon.amount)}</strong>` : "-"}
          </td>
          <td>${kindPill}</td>
          <td class="r">
            <div class="row-actions">
              ${
                acc.canRefresh && !acc.lapsed
                  ? `<button type="button" class="btn btn-sm" data-refresh-key="${esc(acc.key)}"${refreshing ? " disabled" : ""}>${refreshing ? "刷新中..." : "刷新"}</button>`
                  : `<span class="pill pill-muted" title="跟随 Magpie quotas.json 自动同步">跟随Magpie</span>`
              }
              <button type="button" class="btn btn-sm btn-ghost" data-hide-id="${esc(acc.key)}" data-hide-name="${esc(acc.user)}">隐藏</button>
            </div>
          </td>
        </tr>
      `;

      if (!expanded) return mainRow;

      const dayRows = days.length
        ? days
            .map((d) => {
              const dcd = fmtCountdown(d.earliestAt);
              const amt = state.prefs.permanentOnly ? d.expire : d.total;
              return `
                <tr>
                  <td><strong>${esc(fmtDayLabel(d.date))}</strong> <span class="num" style="color:var(--muted);font-size:11px">${esc(d.date)}</span></td>
                  <td class="r num"><strong>${fmtNum(amt)}</strong></td>
                  <td><span class="expiry-rel ${dcd.cls}">${esc(dcd.text)}</span></td>
                  <td>${renderDayKindPill(d, state.prefs.permanentOnly)}</td>
                </tr>
              `;
            })
            .join("")
        : `<tr><td colspan="4" style="color:var(--muted);text-align:center;">${
            acc.lapsed
              ? "本机登录已退出；在其他已登录该账号的 Magpie 中安装或接入多机汇总后将自动显示每日到期明细。"
              : "暂无按日到期积分"
          }</td></tr>`;

      const footLeft =
        acc.summary?.permanentRemain > 0
          ? `另有长期不过期积分：${fmtNum(acc.summary.permanentRemain)}`
          : `共 ${days.length} 天有积分到期`;

      const detailRow = `
        <tr class="detail-row">
          <td colspan="7">
            <div class="lots-box">
              <table class="lots-table">
                <thead>
                  <tr>
                    <th>到期日期</th>
                    <th class="r">到期积分</th>
                    <th>倒计时</th>
                    <th>性质</th>
                  </tr>
                </thead>
                <tbody>${dayRows}</tbody>
              </table>
              <div class="lots-foot">
                <span>${esc(footLeft)}</span>
                <span>更新于 ${fmtAge(acc.detailAt || acc.readAt)}（${esc(fmtTimeUtc8(acc.detailAt || acc.readAt).slice(11))}）</span>
              </div>
            </div>
          </td>
        </tr>
      `;

      return mainRow + detailRow;
    });

    const html = `
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th style="width:32px"></th>
                <th>账号 / 供应商</th>
                <th class="r">剩余 / 总额</th>
                <th>最近到期</th>
                <th class="r">当日到期</th>
                <th>性质</th>
                <th class="r">操作</th>
              </tr>
            </thead>
            <tbody>${rows.join("")}</tbody>
          </table>
        </div>
      </div>
    `;
    return { html, filteredOut };
  }

  function renderTimelineTab() {
    const events = getVisibleEvents();
    const { filteredOut } = getVisibleAccounts(null);
    const hasMultiNode = (state.snapshot?.remoteStatuses?.length || 0) > 0;

    if (!events.length) {
      return {
        html: `<div class="empty-state">当前条件下没有即将到期的积分。</div>`,
        filteredOut,
      };
    }

    const rows = events
      .map((e) => {
        const cd = fmtCountdown(e.expiresAt);
        const amt = state.prefs.permanentOnly ? e.expire : e.remain;
        return `
          <tr class="main-row">
            <td>
              <div class="expiry-cell">
                <span class="expiry-time">${esc(fmtDayLabel(e.date))} <span class="num" style="color:var(--muted);font-size:11px">${esc(e.date)}</span></span>
                <span class="expiry-rel ${cd.cls}">${esc(cd.text)}</span>
              </div>
            </td>
            <td>
              <strong>${esc(e.user)}</strong>
              <div class="acc-meta">${esc(e.providerName)}${hasMultiNode ? ` · ${esc(e.nodeName)}` : ""}</div>
            </td>
            <td class="r num"><strong>${fmtNum(amt)}</strong></td>
            <td>${renderDayKindPill(e, state.prefs.permanentOnly)}</td>
          </tr>
        `;
      })
      .join("");

    const html = `
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>到期日期</th>
                <th>账号 / 供应商</th>
                <th class="r">当日到期积分</th>
                <th>性质</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="lots-foot">
          <span>共 ${events.length} 条每日到期记录</span>
          <span>按日期先后排列</span>
        </div>
      </div>
    `;
    return { html, filteredOut };
  }

  function renderCycleTab() {
    const { visible, filteredOut } = getVisibleAccounts("cycle");
    const hasMultiNode = (state.snapshot?.remoteStatuses?.length || 0) > 0;

    if (!visible.length) {
      return {
        html: `<div class="empty-state">当前条件下没有周期限额账号。</div>`,
        filteredOut,
      };
    }

    const rows = visible
      .map((acc) => {
        const winHtml = (acc.windows || [])
          .map((w) => {
            const pct = w.used !== null ? Math.max(0, Math.min(100, w.used)) : null;
            const fillCls = pct >= 90 ? "crit" : pct >= 70 ? "high" : "";
            const cd = w.resetsAt ? fmtCountdown(w.resetsAt) : null;
            return `
              <div class="win-item">
                <div class="win-top">
                  <span>${esc(w.name)}</span>
                  <span class="num">${esc(w.display || (pct !== null ? `已用 ${fmtNum(pct)}%` : "-"))} ${cd ? `· ${esc(cd.text)}` : ""}</span>
                </div>
                ${
                  pct !== null
                    ? `<div class="bar-track"><div class="bar-fill ${fillCls}" style="width:${pct}%"></div></div>`
                    : ""
                }
              </div>
            `;
          })
          .join("");

        return `
          <tr class="main-row">
            <td>
              <div class="acc-cell">
                <div class="acc-name">
                  <span>${esc(acc.user)}</span>
                  ${hasMultiNode ? `<span class="pill pill-muted">${esc(acc.nodeName)}</span>` : ""}
                  ${acc.summary?.balanceText ? `<span class="pill pill-perm">${esc(acc.summary.balanceText)}</span>` : ""}
                </div>
                <div class="acc-meta">
                  <span>${esc(acc.providerName)}</span>
                  ${acc.plan ? `<span>· ${esc(acc.plan)}</span>` : ""}
                  <span>· 更新于 ${fmtAge(acc.readAt)}</span>
                </div>
              </div>
            </td>
            <td><div class="win-list">${winHtml || '<span style="color:var(--muted)">无窗口数据</span>'}</div></td>
            <td class="r">
              <button type="button" class="btn btn-sm btn-ghost" data-hide-id="${esc(acc.key)}" data-hide-name="${esc(acc.user)}">隐藏</button>
            </td>
          </tr>
        `;
      })
      .join("");

    const html = `
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>账号 / 供应商</th>
                <th>周期窗口与重置倒计时</th>
                <th class="r">操作</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    `;
    return { html, filteredOut };
  }

  function renderBalanceTab() {
    const { visible, filteredOut } = getVisibleAccounts("balance");
    const hasMultiNode = (state.snapshot?.remoteStatuses?.length || 0) > 0;
    const totals = {};
    for (const acc of visible) {
      const c = acc.summary?.balanceCurrency;
      const v = acc.summary?.balanceValue;
      if (c && Number.isFinite(v) && v < 1e8) {
        totals[c] = (totals[c] || 0) + v;
      }
    }

    const walletCards = Object.entries(totals)
      .map(
        ([cur, val]) => `
        <div class="wallet-card">
          <div class="wallet-label">${esc(cur)} 可见余额合计（不含异常超大占位值）</div>
          <div class="wallet-val num">${cur === "CNY" ? "¥" : cur === "USD" ? "$" : `${esc(cur)} `}${fmtNum(val)}</div>
        </div>
      `
      )
      .join("");

    if (!visible.length) {
      return {
        html: `<div class="empty-state">当前条件下没有活跃的余额钱包账号。</div>`,
        filteredOut,
      };
    }

    const rows = visible
      .map(
        (acc) => `
        <tr class="main-row">
          <td>
            <div class="acc-cell">
              <div class="acc-name">
                <span>${esc(acc.providerName)}</span>
                ${hasMultiNode ? `<span class="pill pill-muted">${esc(acc.nodeName)}</span>` : ""}
              </div>
              <div class="acc-meta">${esc(acc.user)}</div>
            </div>
          </td>
          <td class="r num"><strong>${esc(acc.summary?.balanceText || "-")}</strong></td>
          <td style="color:var(--muted)">${fmtAge(acc.readAt)}（${esc(acc.readAt ? fmtShortTime(acc.readAt) : "-")}）</td>
          <td class="r">
            <button type="button" class="btn btn-sm btn-ghost" data-hide-id="${esc(acc.key)}" data-hide-name="${esc(acc.providerName)}">隐藏</button>
          </td>
        </tr>
      `
      )
      .join("");

    const html = `
      ${walletCards ? `<div class="wallet-grid">${walletCards}</div>` : ""}
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>供应商 / 标识</th>
                <th class="r">当前余额</th>
                <th>最近刷新</th>
                <th class="r">操作</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    `;
    return { html, filteredOut };
  }

  function renderMain() {
    if (!state.snapshot) return;
    let res;
    if (state.activeTab === "timeline") res = renderTimelineTab();
    else if (state.activeTab === "cycle") res = renderCycleTab();
    else if (state.activeTab === "balance") res = renderBalanceTab();
    else res = renderCreditsTab();

    $("main-content").innerHTML = res.html;

    const foot = $("filtered-footer");
    const filtered = res.filteredOut || [];
    if (filtered.length > 0) {
      const nHidden = filtered.filter((a) => a.hidden).length;
      const nLapsed = filtered.filter((a) => !a.hidden && (a.lapsed || !a.enabled)).length;
      const nStale = filtered.filter((a) => !a.hidden && !a.lapsed && a.enabled && a.isStale).length;
      foot.hidden = false;
      foot.innerHTML = `
        <span>已折叠 <strong>${filtered.length}</strong> 条非活跃条目（手动隐藏/停用供应商 ${nHidden} · 失效/停用 ${nLapsed} · 超 ${state.prefs.staleDays} 天陈旧缓存 ${nStale}）</span>
        <div class="inline-group">
          <button type="button" class="btn btn-sm" id="btn-toggle-filtered">${state.showFilteredSection ? "收起" : "展开查看"}</button>
          <button type="button" class="btn btn-sm" id="btn-open-providers-from-foot">观测供应商开关</button>
        </div>
      `;
      if (state.showFilteredSection) {
        const listHtml = filtered
          .map((a) => {
            const reason = a.hidden
              ? "已手动隐藏 / 停用观测"
              : a.lapsed
                ? "本机登录已失效"
                : !a.enabled
                  ? "已关闭"
                  : `陈旧缓存 (${a.ageDays ?? "?"}天前)`;
            return `
              <tr class="main-row dimmed">
                <td><strong>${esc(a.user)}</strong> <span class="acc-meta">(${esc(a.providerName)})</span></td>
                <td><span class="pill pill-muted">${esc(reason)}</span></td>
                <td class="num">${esc(a.summary?.balanceText || (a.summary?.remain !== null ? fmtNum(a.summary.remain) : "-"))}</td>
                <td style="color:var(--muted)">${fmtAge(a.readAt)}</td>
                <td class="r">${
                  (state.prefs.hiddenAccounts || []).includes(a.key)
                    ? `<button type="button" class="btn btn-sm" data-unhide-id="${esc(a.key)}">恢复</button>`
                    : ""
                }</td>
              </tr>
            `;
          })
          .join("");
        foot.innerHTML += `
          <div class="table-wrap" style="margin-top:8px;width:100%">
            <table>
              <tbody>${listHtml}</tbody>
            </table>
          </div>
        `;
      }
    } else {
      foot.hidden = true;
    }
  }

  function renderProvidersModal() {
    const list = $("observed-providers-list");
    const observed = state.snapshot?.observedProviders || [];
    if (!observed.length) {
      list.innerHTML = `<span class="hint">当前 Magpie 中未检测到可观测的积分供应商。</span>`;
      return;
    }
    list.innerHTML = observed
      .map((p) => {
        const sub = !p.hasActiveAccount
          ? "本机未激活（已退出或停用，顶部不渲染；其他 Magpie 若已登录将自动出现）"
          : p.totalRemain !== null
            ? `当前总剩余 ${fmtNum(p.totalRemain)}${p.soonest ? ` · 最近到期 ${fmtDayLabel(p.soonest.date)} (${fmtNum(p.soonest.amount)})` : ""}`
            : "等待同步额度";
        const btnLabel = !p.enabled ? "已停用" : p.hasActiveAccount ? "已启用" : "待激活";
        return `
          <div class="remote-item">
            <div class="remote-item-info">
              <strong>${esc(p.name)} <span style="color:var(--muted);font-weight:400;font-size:11px">(${esc(p.id)})</span></strong>
              <span class="remote-item-url">${esc(sub)}</span>
            </div>
            <button type="button" class="btn btn-sm ${p.enabled && p.hasActiveAccount ? "btn-primary" : ""}" data-toggle-observed="${esc(p.id)}">
              ${btnLabel}
            </button>
          </div>
        `;
      })
      .join("");
  }

  function renderHiddenModal() {
    $("input-stale-days").value = String(state.prefs.staleDays ?? 7);

    const accList = $("hidden-accounts-list");
    const ha = state.prefs.hiddenAccounts || [];
    accList.innerHTML = ha.length
      ? ha
          .map(
            (k) => `<span class="tag-removable">${esc(k)} <button type="button" data-unhide-id="${esc(k)}">恢复</button></span>`
          )
          .join("")
      : `<span class="hint">暂无隐藏账号</span>`;

    const provList = $("hidden-providers-list");
    const hp = state.prefs.hiddenProviders || [];
    provList.innerHTML = hp.length
      ? hp
          .map(
            (p) => `<span class="tag-removable">${esc(p)} <button type="button" data-unhide-prov="${esc(p)}">恢复</button></span>`
          )
          .join("")
      : `<span class="hint">暂无停用供应商</span>`;
  }

  function renderRemotesModal() {
    $("local-snapshot-url").value = `${location.origin}${location.pathname.replace(/\/+$/, "")}/api/public-snapshot`;
    const list = $("remote-nodes-list");
    const nodes = state.prefs.remoteNodes || [];
    if (!nodes.length) {
      list.innerHTML = `<span class="hint">尚未配置远端 Magpie 节点</span>`;
      return;
    }
    list.innerHTML = nodes
      .map(
        (n) => `
        <div class="remote-item">
          <div class="remote-item-info">
            <strong>${esc(n.name)}</strong>
            <span class="remote-item-url">${esc(n.url)}</span>
          </div>
          <div class="inline-group">
            <button type="button" class="btn btn-sm" data-toggle-remote="${esc(n.id)}">${n.enabled !== false ? "已启用" : "已停用"}</button>
            <button type="button" class="btn btn-sm btn-ghost" data-del-remote="${esc(n.id)}">移除</button>
          </div>
        </div>
      `
      )
      .join("");
  }

  function renderAll() {
    renderHeaderAndControls();
    renderMain();
    if (!$("modal-providers").hidden) renderProvidersModal();
    if (!$("modal-hidden").hidden) renderHiddenModal();
    if (!$("modal-remotes").hidden) renderRemotesModal();
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  $("btn-refresh-all").addEventListener("click", refreshAllAccounts);

  $("btn-providers-mgr").addEventListener("click", () => {
    renderProvidersModal();
    $("modal-providers").hidden = false;
  });

  $("btn-copy-md").addEventListener("click", async () => {
    try {
      const q = state.prefs.permanentOnly ? "&permanentOnly=1" : "";
      const res = await fetch(`./api/export?format=md${q}`, { cache: "no-store" });
      const md = await res.text();
      $("export-textarea").value = md;
      $("btn-download-csv").href = `./api/export?format=csv${q}`;
      const copied = await copyText(md);
      if (copied) {
        showToast("已复制每日到期 Markdown 到剪贴板");
      } else {
        $("modal-export").hidden = false;
      }
    } catch (err) {
      showToast(`导出失败：${err.message}`);
    }
  });

  $("btn-copy-export-box").addEventListener("click", async () => {
    const ok = await copyText($("export-textarea").value);
    showToast(ok ? "已复制到剪贴板" : "请手动全选 Ctrl+C 复制");
  });

  $("btn-hidden-mgr").addEventListener("click", () => {
    renderHiddenModal();
    $("modal-hidden").hidden = false;
  });

  $("btn-remotes").addEventListener("click", () => {
    renderRemotesModal();
    $("modal-remotes").hidden = false;
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $(btn.dataset.closeModal).hidden = true;
    });
  });

  document.querySelectorAll(".modal-backdrop").forEach((el) => {
    el.addEventListener("click", (ev) => {
      if (ev.target === el) el.hidden = true;
    });
  });

  $("btn-clear-provider").addEventListener("click", () => {
    state.providerFilter = "";
    renderAll();
  });

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.activeTab = tab.dataset.tab;
      renderAll();
    });
  });

  $("search-input").addEventListener("input", (ev) => {
    state.search = ev.target.value;
    renderAll();
  });

  $("provider-filter").addEventListener("change", (ev) => {
    state.providerFilter = ev.target.value;
    renderAll();
  });

  $("sort-select").addEventListener("change", (ev) => {
    savePrefsPatch({ sortBy: ev.target.value }, true);
  });

  $("chk-permanent-only").addEventListener("change", (ev) => {
    savePrefsPatch({ permanentOnly: ev.target.checked }, true);
  });

  $("chk-hide-stale").addEventListener("change", (ev) => {
    savePrefsPatch({ hideStale: ev.target.checked }, true);
  });

  $("chk-hide-lapsed").addEventListener("change", (ev) => {
    savePrefsPatch({ hideLapsed: ev.target.checked }, true);
  });

  $("btn-save-stale").addEventListener("click", () => {
    const days = Math.max(0, Math.min(365, Math.round(Number($("input-stale-days").value) || 0)));
    savePrefsPatch({ staleDays: days });
  });

  $("btn-copy-local-url").addEventListener("click", async () => {
    const ok = await copyText($("local-snapshot-url").value);
    showToast(ok ? "已复制本机快照地址" : "复制失败，请手动复制");
  });

  $("btn-test-remote").addEventListener("click", async () => {
    const url = $("remote-url").value.trim();
    const msg = $("remote-test-msg");
    if (!url) {
      msg.textContent = "请先填写节点地址";
      return;
    }
    msg.textContent = "正在检测连通性...";
    try {
      const r = await apiPost("./api/remote-test", { url });
      msg.textContent = r.ok ? `连接成功，读取到 ${r.count} 个账号快照` : `连接失败：${r.error}`;
    } catch (err) {
      msg.textContent = `连接失败：${err.message}`;
    }
  });

  $("btn-add-remote").addEventListener("click", async () => {
    const name = $("remote-name").value.trim();
    const url = $("remote-url").value.trim();
    if (!url) {
      $("remote-test-msg").textContent = "请填写节点地址";
      return;
    }
    const id = `node-${Date.now().toString(36)}`;
    const next = [...(state.prefs.remoteNodes || []), { id, name: name || url, url, enabled: true }];
    $("remote-name").value = "";
    $("remote-url").value = "";
    $("remote-test-msg").textContent = "";
    await savePrefsPatch({ remoteNodes: next });
    loadSnapshot({ forceRemotes: true });
  });

  document.addEventListener("click", (ev) => {
    const provCard = ev.target.closest("[data-provider-card]");
    if (provCard) {
      const pid = provCard.dataset.providerCard;
      state.providerFilter = state.providerFilter === pid ? "" : pid;
      if (state.providerFilter && state.activeTab !== "credits" && state.activeTab !== "timeline") {
        state.activeTab = "credits";
      }
      renderAll();
      return;
    }

    const togObs = ev.target.closest("[data-toggle-observed]");
    if (togObs) {
      const pid = togObs.dataset.toggleObserved;
      const cur = new Set(state.prefs.hiddenProviders || []);
      if (cur.has(pid)) cur.delete(pid);
      else cur.add(pid);
      savePrefsPatch({ hiddenProviders: [...cur] }, true);
      return;
    }

    const expBtn = ev.target.closest("[data-expand]");
    if (expBtn) {
      const id = expBtn.dataset.expand;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderMain();
      return;
    }

    const refBtn = ev.target.closest("[data-refresh-key]");
    if (refBtn) {
      refreshAccount(refBtn.dataset.refreshKey);
      return;
    }

    const hideBtn = ev.target.closest("[data-hide-id]");
    if (hideBtn) {
      const key = hideBtn.dataset.hideId;
      const name = hideBtn.dataset.hideName || key;
      const prev = [...(state.prefs.hiddenAccounts || [])];
      const next = [...new Set([...prev, key])];
      savePrefsPatch({ hiddenAccounts: next }, true).then(() => {
        showToast(`已隐藏 ${name}`, {
          undo: () => savePrefsPatch({ hiddenAccounts: prev }, true),
        });
      });
      return;
    }

    const unhideBtn = ev.target.closest("[data-unhide-id]");
    if (unhideBtn) {
      const key = unhideBtn.dataset.unhideId;
      const next = (state.prefs.hiddenAccounts || []).filter((x) => x !== key);
      savePrefsPatch({ hiddenAccounts: next });
      return;
    }

    const unhideProv = ev.target.closest("[data-unhide-prov]");
    if (unhideProv) {
      const prov = unhideProv.dataset.unhideProv;
      const next = (state.prefs.hiddenProviders || []).filter((x) => x !== prov);
      savePrefsPatch({ hiddenProviders: next });
      return;
    }

    if (ev.target.id === "btn-toggle-filtered") {
      state.showFilteredSection = !state.showFilteredSection;
      renderMain();
      return;
    }

    if (ev.target.id === "btn-open-providers-from-foot") {
      renderProvidersModal();
      $("modal-providers").hidden = false;
      return;
    }

    const togRemote = ev.target.closest("[data-toggle-remote]");
    if (togRemote) {
      const id = togRemote.dataset.toggleRemote;
      const next = (state.prefs.remoteNodes || []).map((n) => (n.id === id ? { ...n, enabled: n.enabled === false } : n));
      savePrefsPatch({ remoteNodes: next });
      return;
    }

    const delRemote = ev.target.closest("[data-del-remote]");
    if (delRemote) {
      const id = delRemote.dataset.delRemote;
      const next = (state.prefs.remoteNodes || []).filter((n) => n.id !== id);
      savePrefsPatch({ remoteNodes: next });
      return;
    }
  });

  let sse = null;
  let sseReconnectTimer = null;
  let loadQueued = false;

  function triggerLiveReload() {
    if (loadQueued) return;
    loadQueued = true;
    setTimeout(() => {
      loadQueued = false;
      if (!state.refreshingAll && state.refreshingKeys.size === 0) {
        loadSnapshot();
      }
    }, 150);
  }

  function connectEvents() {
    if (typeof EventSource !== "function") return;
    try {
      sse?.close();
      sse = new EventSource("./api/events");
      sse.addEventListener("hello", () => {
        state.sseConnected = true;
        renderHeaderAndControls();
      });
      sse.addEventListener("change", triggerLiveReload);
      sse.onerror = () => {
        state.sseConnected = false;
        sse?.close();
        sse = null;
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = setTimeout(connectEvents, 5_000);
      };
    } catch {}
  }

  // Always fetch live fresh upstream data on initial open & when returning to this tab
  loadSnapshot({ live: true });
  connectEvents();

  setInterval(() => {
    if (!document.hidden && !state.refreshingAll && state.refreshingKeys.size === 0) {
      loadSnapshot();
    }
  }, 5_000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.refreshingAll && state.refreshingKeys.size === 0) {
      loadSnapshot({ live: true });
    }
  });
})();
