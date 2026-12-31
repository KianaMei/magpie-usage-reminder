// Boot bridge for Magpie sandboxed iframe:
// Passes theme tokens & language to the plugin's local HTTP service
// (or Magpie Web's /_magpie/service/ reverse proxy when accessed remotely).
(async () => {
  const DEFAULT_PORT = 3477;
  let port = DEFAULT_PORT;
  let theme = "";
  let lang = "";
  let wall = false;
  let tokens = null;
  let service = "";

  try {
    const t = await window.magpie?.ready;
    if (t) {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (typeof t.lang === "string" && t.lang) lang = t.lang;
      if (t.wall) wall = true;
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
    }
  } catch {}

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch {}

  try {
    const o = await window.magpie?.options?.get?.();
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) {
      port = Number(o.port);
    }
  } catch {}

  const isZh = !lang || /^zh/i.test(lang);
  const titleEl = document.getElementById("title");
  const saidEl = document.getElementById("said");
  if (!isZh && titleEl && saidEl) {
    titleEl.textContent = "Usage Reminder";
    saidEl.textContent = "Connecting to Usage Reminder service...";
  }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  if (lang) q.set("lang", lang);
  if (wall) q.set("wall", "1");

  const slim = {};
  for (const [k, v] of Object.entries(tokens || {})) {
    const s = String(v ?? "").trim();
    if (s) slim[k] = s;
  }
  if (Object.keys(slim).length) {
    try {
      q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
    } catch {}
  }

  function armTimeout(p) {
    setTimeout(() => {
      const said = document.getElementById("said");
      if (!said) return;
      said.textContent = isZh
        ? `积分到期本地服务未响应（127.0.0.1:${p}），请确认插件已开启`
        : `Usage Reminder service is not answering (127.0.0.1:${p})`;
      if (document.getElementById("boot-retry")) return;
      const btn = document.createElement("button");
      btn.id = "boot-retry";
      btn.type = "button";
      btn.textContent = isZh ? "重试连接" : "Retry";
      btn.addEventListener("click", () => location.reload());
      said.parentNode.appendChild(btn);
    }, 5000);
  }

  if (service) {
    armTimeout(port);
    const sep = service.endsWith("/") ? "" : "/";
    location.replace(`${service}${sep}?${q.toString()}`);
    return;
  }

  armTimeout(port);
  location.replace(`http://127.0.0.1:${port}/?${q.toString()}`);
})();
