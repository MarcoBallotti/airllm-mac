/* AirLLM — frontend logic. Talks to Python through window.pywebview.api. */
(() => {
  "use strict";

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const api = () => window.pywebview.api;

  // DOM helper: h("div.cls", {attrs}, ...children)
  function h(sel, attrs, ...kids) {
    const [tag, ...cls] = sel.split(".");
    const el = document.createElement(tag || "div");
    if (cls.length) el.className = cls.join(" ");
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === "text") el.textContent = v;
      else if (k === "html") el.innerHTML = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
    return el;
  }
  const icon = (id) => {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const u = document.createElementNS("http://www.w3.org/2000/svg", "use");
    u.setAttribute("href", "#i-" + id);
    s.append(u);
    return s;
  };

  const fmtBytes = (b) => b == null ? "—" : b >= 1e9 ? (b / 1e9).toFixed(b >= 1e10 ? 0 : 1) + " GB" : b >= 1e6 ? Math.round(b / 1e6) + " MB" : Math.max(1, Math.round(b / 1e3)) + " KB";
  const fmtNum = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K" : String(n);
  const fmtParams = (p) => p == null ? null : p >= 1e9 ? (p / 1e9).toFixed(p >= 1e10 ? 0 : 1) + "B" : Math.round(p / 1e6) + "M";
  const fmtAgo = (iso) => {
    if (!iso) return "—";
    const d = (Date.now() - new Date(iso)) / 864e5;
    return d < 1 ? "today" : d < 30 ? Math.round(d) + "d ago" : d < 365 ? Math.round(d / 30) + "mo ago" : Math.round(d / 365) + "y ago";
  };
  const DISK_FACTOR = 2.1;   // download + prepared layer files (matches the Python check)
  const shortName = (id) => id.split("/").pop();
  const orgOf = (id) => id.includes("/") ? id.split("/")[0] : "Local folder";

  const S = {
    settings: null, engine: { state: "idle", model: null },
    installed: [], messages: [], view: "chat",
    search: { query: "", sort: "downloads", items: [], seq: 0, loaded: false },
    compat: {}, detail: null, dl: null, generating: false, cacheDir: "", logFile: "",
  };

  // ------------------------------------------------------------------ init
  async function init() {
    const st = await api().get_state();
    applyState(st);
    bindUI();
    renderAll();
    if (S.settings.autoload_last && S.settings.last_model && S.engine.state === "idle") {
      const m = S.installed.find((x) => x.id === S.settings.last_model);
      if (m && m.compat !== "no") loadModel(m.id, true);
    }
  }

  function applyState(st) {
    S.settings = st.settings;
    S.engine = st.engine;
    S.installed = st.installed;
    S.cacheDir = st.cache_dir;
    S.logFile = st.log_file;
    S.freeBytes = st.free_bytes;
    S.version = st.airllm_version;
    S.appVersion = st.app_version;
    if (st.download && !S.dl) S.dl = { repo: st.download, phase: "downloading", done: 0, total: 0 };
    document.body.classList.toggle("solid", !!S.settings.reduce_transparency);
    renderLimitNote();
  }

  // the user's download cap in bytes, or null when downloads aren't limited
  const limitBytes = () => (S.settings.limit_downloads ? S.settings.size_limit_gb * 1e9 : null);

  function renderLimitNote() {
    $("#limitNote").textContent = S.settings.limit_downloads
      ? `your ${S.settings.size_limit_gb} GB download limit and your free disk space`
      : "your free disk space";
  }

  async function refreshInstalled() {
    S.installed = await api().list_installed();
    renderSidebar();
    renderEmpty();
    if ($("#settingsScrim").classList.contains("open")) renderInstalledSettings();
  }

  // ---------------------------------------------------------------- events
  const app = window.app = {
    onEvent(e) {
      switch (e.type) {
        case "engine":
          S.engine = { state: e.state, model: e.model };
          renderEngine();
          renderSidebar();
          renderEmpty();
          if (e.state === "ready" && S.pendingToast) { toast("ok", "Model ready", shortName(e.model)); S.pendingToast = false; }
          break;
        case "partial": onPartial(e); break;
        case "gen_done": onGenDone(e); break;
        case "gen_error": onGenError(e.message); break;
        case "error": toast("bad", e.title || "Error", e.message); break;
        case "compat": onCompat(e); break;
        case "dl": onDownload(e); break;
      }
    },
    openSettings,
    newChat,
    show,
  };

  // ------------------------------------------------------------------ views
  function show(view) {
    S.view = view;
    $$(".nav-item[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
    if (view === "discover" && !S.search.loaded) runSearch();
    if (view === "chat") setTimeout(() => $("#input").focus(), 50);
    if (view === "discover") setTimeout(() => $("#searchInput").focus(), 50);
  }

  function renderAll() {
    renderEngine();
    renderSidebar();
    renderChat();
    renderEmpty();
  }

  // ---------------------------------------------------------------- sidebar
  function renderSidebar() {
    const list = $("#modelList");
    list.replaceChildren();
    if (!S.installed.length) {
      list.append(h("div.hint", { text: "No models yet. Open Discover Models to download one." }));
    }
    for (const m of S.installed) {
      const isCur = S.engine.model === m.id && S.engine.state !== "idle";
      const isLoading = isCur && S.engine.state === "loading";
      const cls = ["model-item", isCur && "current", isLoading && "loading", m.compat === "no" && "incompatible"].filter(Boolean).join(".");
      const item = h("button." + cls, {
        title: m.compat === "no" ? m.reason : (isCur ? "Loaded" : "Click to load " + m.id),
        on: { click: () => (!isCur ? loadModel(m.id) : show("chat")) },
      },
        h("span.dot"),
        h("div", null,
          h("div.mi-name", { text: shortName(m.id) }),
          h("div.mi-sub", { text: (m.kind === "local" ? "Local" : orgOf(m.id)) + " · " + fmtBytes(m.size) })),
        isLoading ? h("span.spinner") : h("span.mi-tag", { text: m.compat === "no" ? "Unsupported" : "" }),
      );
      list.append(item);
    }
    const line = $("#engineLine");
    line.textContent = S.engine.state === "idle" ? "No model loaded"
      : S.engine.state === "loading" ? "Loading…" : S.engine.state === "generating" ? "Generating…" : "Ready";
  }

  function renderEngine() {
    const pill = $("#modelPill");
    pill.className = "pill " + S.engine.state;
    const name = S.engine.model ? shortName(S.engine.model) : null;
    $("#modelPillText").textContent =
      S.engine.state === "idle" ? "No model loaded"
        : S.engine.state === "loading" ? `Loading ${name}…`
          : S.engine.state === "generating" ? `${name} · Writing…` : name;
    pill.title = S.engine.model || "";
    $("#ejectBtn").disabled = !(S.engine.state === "ready");
    renderComposer();
  }

  async function loadModel(id, quiet) {
    if (S.engine.state === "loading" || S.engine.state === "generating") {
      toast("bad", "Busy", "Wait for the current task to finish.");
      return;
    }
    const r = await api().load_model(id);
    if (!r.ok) { toast("bad", "Can't load model", r.error); return; }
    S.pendingToast = !quiet;
    S.engine = { state: "loading", model: id };
    renderEngine();
    renderSidebar();
    renderEmpty();
    show("chat");
  }

  // ------------------------------------------------------------------- chat
  function newChat() {
    if (S.generating) api().stop();
    S.messages = [];
    renderChat();
    renderEmpty();
    show("chat");
  }

  function renderChat() {
    const chat = $("#chat");
    chat.replaceChildren(...S.messages.map(msgEl));
    scrollChat(true);
  }

  function msgEl(m) {
    if (m.role === "user") return h("div.msg.user", null, h("div.bubble", { text: m.content }));
    const body = m.pending && !m.content
      ? h("div.bubble", null, h("span.typing", null, h("i"), h("i"), h("i")))
      : h("div.bubble", { text: m.content || "" });
    return h("div.msg.assistant" + (m.error ? ".error" : ""), null,
      h("img.avatar", { src: "icon.png", alt: "" }),
      h("div", null, body, m.meta ? h("div.meta", { text: m.meta }) : null));
  }

  function renderLastMessage() {
    const chat = $("#chat");
    const last = S.messages[S.messages.length - 1];
    if (!last) return;
    const el = msgEl(last);
    el.style.animation = "none";
    if (chat.lastElementChild) chat.lastElementChild.replaceWith(el); else chat.append(el);
    scrollChat();
  }

  function scrollChat(force) {
    const sc = $("#chatScroll");
    const near = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
    if (force || near) requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
  }

  function renderEmpty() {
    const empty = $("#chatEmpty");
    empty.hidden = S.messages.length > 0;
    if (empty.hidden) return;
    const acts = $("#emptyActions");
    acts.replaceChildren();
    const text = $("#emptyText");
    if (S.engine.state === "ready") {
      text.innerHTML = "";
      text.append(h("b", { text: shortName(S.engine.model) }), " is ready. Ask anything.");
      for (const q of ["Explain how a rocket works", "Write a haiku about the ocean", "Give me three fun facts about Mars"]) {
        acts.append(h("button.btn.glass-btn", { text: q, on: { click: () => { $("#input").value = q; send(); } } }));
      }
    } else if (S.engine.state === "loading") {
      text.innerHTML = "";
      text.append("Loading ", h("b", { text: shortName(S.engine.model) }), ". The first load splits the model into layers, which can take a few minutes.");
      acts.append(h("div.loading-row", null, h("span.spinner"), "Preparing model…"));
    } else {
      text.innerHTML = "";
      const usable = S.installed.filter((m) => m.compat !== "no");
      text.append(usable.length ? "Load one of your models to start chatting, or find a new one." : "Download a model to get started. Small ones like TinyLlama are a good first try.");
      for (const m of usable.slice(0, 3)) {
        acts.append(h("button.btn.primary", { on: { click: () => loadModel(m.id) } }, icon("cpu"), "Load " + shortName(m.id)));
      }
      acts.append(h("button.btn.glass-btn", { on: { click: () => show("discover") } }, icon("compass"), "Discover Models"));
    }
  }

  function renderComposer() {
    const btn = $("#sendBtn");
    const gen = S.generating;
    btn.classList.toggle("stop", gen);
    btn.replaceChildren(icon(gen ? "stop" : "up"));
    btn.title = gen ? "Stop" : "Send";
    btn.disabled = !gen && (S.engine.state !== "ready" || !$("#input").value.trim());
    const ph = S.engine.state === "ready" ? `Message ${shortName(S.engine.model)}…`
      : S.engine.state === "loading" ? "Loading model…" : "Load a model to start chatting";
    $("#input").placeholder = ph;
    const hintKey = S.settings && S.settings.send_key === "cmd-enter" ? "⌘↩ to send" : "↩ to send · ⇧↩ for a new line";
    $("#composerHint").textContent = gen
      ? "Streaming layers from disk. Stop finishes after the current word."
      : `${hintKey} · Each word takes a moment while AirLLM streams the model from disk.`;
  }

  async function send() {
    const input = $("#input");
    const text = input.value.trim();
    if (!text || S.generating) return;
    if (S.engine.state !== "ready") { toast("bad", "No model loaded", "Load a model from the sidebar first."); return; }
    input.value = "";
    autoGrow();
    S.messages.push({ role: "user", content: text });
    const history = S.messages.map(({ role, content }) => ({ role, content }));
    S.messages.push({ role: "assistant", content: "", pending: true });
    S.generating = true;
    S.genStart = Date.now();
    renderChat();
    renderEmpty();
    renderComposer();
    const r = await api().send(history);
    if (!r.ok) onGenError(r.error);
  }

  function onPartial(e) {
    const last = S.messages[S.messages.length - 1];
    if (!last || last.role !== "assistant") return;
    last.content = e.text;
    last.meta = `${e.tokens} / ${e.limit} tokens`;
    renderLastMessage();
  }

  function onGenDone(e) {
    const last = S.messages[S.messages.length - 1];
    if (last && last.role === "assistant") {
      last.pending = false;
      if (!last.content) last.content = "(no reply)";
      last.meta = `${e.tokens} tokens · ${e.seconds}s${e.tps ? ` · ${e.tps} tok/s` : ""}${e.stopped ? " · stopped" : ""}`;
    }
    S.generating = false;
    renderLastMessage();
    renderComposer();
  }

  function onGenError(msg) {
    const last = S.messages[S.messages.length - 1];
    if (last && last.role === "assistant") {
      Object.assign(last, { pending: false, error: true, content: "Something went wrong: " + msg, meta: null });
    }
    S.generating = false;
    renderLastMessage();
    renderComposer();
  }

  function autoGrow() {
    const t = $("#input");
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight, 180) + "px";
    renderComposer();
  }

  // --------------------------------------------------------------- discover
  let searchTimer;
  async function runSearch() {
    const seq = ++S.search.seq;
    S.search.loaded = true;
    $("#resultsLoading").hidden = false;
    $("#results").replaceChildren();
    const r = await api().search_models(S.search.query, S.search.sort);
    if (seq !== S.search.seq) return;
    $("#resultsLoading").hidden = true;
    if (!r.ok) {
      $("#results").replaceChildren(h("div.empty-results", { text: "Couldn't reach Hugging Face: " + r.error }));
      return;
    }
    S.search.items = r.items;
    S.freeBytes = r.free_bytes;
    for (const it of r.items) if (it.compat) S.compat[it.id] = it.compat;
    renderResults();
  }

  // null if this Mac can take the download, otherwise "limit" or "disk"
  function fitProblem(bytes) {
    if (bytes == null) return null;   // size unknown until the detail view checks exactly
    const cap = limitBytes();
    if (cap != null && bytes > cap) return "limit";
    if (S.freeBytes != null && bytes * DISK_FACTOR > S.freeBytes) return "disk";
    return null;
  }

  // what "Compatible only" keeps: runs on AirLLM for Mac, under the limit, fits on disk
  function passesFilter(it) {
    if (!$("#compatOnly").checked) return true;
    const c = S.compat[it.id];
    if (c && c.status !== "yes" && c.status !== "maybe") return false;   // no, unknown, gated-unverified
    if (/tiny-random|random-tiny|-random$/i.test(it.id) || (it.params != null && it.params < 20e6)) return false;
    return !fitProblem(it.bytes);
  }

  function compatBadge(id, gated) {
    const c = S.compat[id];
    if (!c) return h("span.badge", null, h("span.spinner"), "Checking");
    if (c.status === "yes") return h("span.badge.ok", { title: c.reason }, icon("check"), "Compatible");
    if (c.status === "maybe") return h("span.badge.warn", { title: c.reason }, "Might work");
    if (c.status === "gated") return h("span.badge.warn", { title: c.reason }, icon("lock"), "Gated");
    if (c.status === "no") return h("span.badge.bad", { title: c.reason }, "Not supported");
    return h("span.badge", { title: c.reason }, "Unknown");
  }

  function cardEl(it) {
    const c = S.compat[it.id];
    const fit = fitProblem(it.bytes);
    const p = fmtParams(it.params);
    return h("button.card" + (c && c.status === "no" ? ".dim" : ""), { "data-id": it.id, on: { click: () => openDetail(it.id) } },
      h("div", null, h("div.card-org", { text: orgOf(it.id) }), h("div.card-name", { text: shortName(it.id) })),
      h("div.card-stats", null,
        p ? h("span", { title: "Parameters" }, icon("cpu"), p) : null,
        h("span", { title: "Approximate download size" }, fmtBytes(it.bytes)),
        h("span", { title: "Downloads" }, icon("download"), fmtNum(it.downloads)),
        h("span", { title: "Likes" }, icon("heart"), fmtNum(it.likes))),
      h("div.badges", null,
        compatBadge(it.id, it.gated),
        it.gated && !(c && c.status === "gated") ? h("span.badge", null, icon("lock"), "Gated") : null,
        fit === "limit" ? h("span.badge.bad", { title: "Over your download size limit" }, "Over " + S.settings.size_limit_gb + " GB") : null,
        fit === "disk" ? h("span.badge.bad", { title: `Needs about ${fmtBytes(it.bytes * DISK_FACTOR)} free; ${fmtBytes(S.freeBytes)} available` }, "Not enough space") : null,
        it.installed ? h("span.badge.accent", null, icon("check"), "Installed") : null));
  }

  function renderResults() {
    const grid = $("#results");
    const items = S.search.items.filter(passesFilter);
    grid.replaceChildren(...items.map(cardEl));
    if (!items.length) {
      grid.append(h("div.empty-results", {
        text: S.search.items.length
          ? "None of these results run on this Mac (compatibility, your size limit, or free disk space). Try searching for “llama-2”, “tinyllama”, or “vicuna”."
          : "No models found.",
      }));
    }
  }

  function onCompat(e) {
    S.compat[e.repo] = { status: e.status, reason: e.reason };
    const card = $(`.card[data-id="${CSS.escape(e.repo)}"]`);
    if (card) {
      const it = S.search.items.find((x) => x.id === e.repo);
      if (it && !passesFilter(it)) {
        card.remove();
        if (!$("#results .card")) renderResults();
      } else if (it) card.replaceWith(cardEl(it));
    }
  }

  // ----------------------------------------------------------------- detail
  async function openDetail(repo) {
    S.detail = { repo, data: null };
    $("#dOrg").textContent = orgOf(repo);
    $("#dTitle").textContent = shortName(repo);
    $("#dStats").replaceChildren();
    $("#dCompat").className = "d-compat neutral";
    $("#dCompat").replaceChildren(h("span.spinner"), "Checking compatibility…");
    $("#dActions").replaceChildren();
    $("#dReadme").replaceChildren(h("div.readme-loading", null, h("span.spinner"), "Loading model card…"));
    $("#dProgress").hidden = true;
    openSheet("#detailScrim");
    const d = await api().model_details(repo);
    if (!S.detail || S.detail.repo !== repo) return;
    if (!d.ok) {
      $("#dCompat").className = "d-compat bad";
      $("#dCompat").replaceChildren(icon("x"), h("span", { text: "Couldn't load details: " + d.error }));
      $("#dReadme").replaceChildren();
      return;
    }
    S.detail.data = d;
    S.compat[repo] = d.compat;
    renderDetail();
    const rd = $("#dReadme");
    rd.innerHTML = d.readme_html || "";   // sanitized in Python (nh3) + CSP blocks scripts
    rd.scrollTop = 0;
  }

  function renderDetail() {
    const d = S.detail && S.detail.data;
    if (!d) return;
    const limit = S.settings.size_limit_gb;
    if (d.free_bytes != null) S.freeBytes = d.free_bytes;
    const fit = fitProblem(d.size);
    const over = fit === "limit";
    const noSpace = fit === "disk";
    const stat = (k, v, cls) => h("div.stat" + (cls ? "." + cls : ""), null, h("div.k", { text: k }), h("div.v", { text: v }));
    $("#dStats").replaceChildren(
      fmtParams(d.params) ? stat("Parameters", fmtParams(d.params)) : null,
      stat("Download", fmtBytes(d.size), over ? "over" : null),
      stat("Disk needed", "≈ " + fmtBytes(d.size * DISK_FACTOR), noSpace ? "over" : null),
      stat("Free on Mac", fmtBytes(S.freeBytes), noSpace ? "over" : null),
      stat("Format", d.format || "—"),
      stat("Downloads", fmtNum(d.downloads)),
      stat("Likes", fmtNum(d.likes)),
      d.license ? stat("License", String(d.license)) : null,
      stat("Updated", fmtAgo(d.updated)),
    );
    const c = d.compat;
    const cmap = { yes: ["ok", "check"], maybe: ["warn", "info"], gated: ["warn", "lock"], no: ["bad", "x"], unknown: ["neutral", "info"] };
    const [cls, ic] = cmap[c.status] || cmap.unknown;
    $("#dCompat").className = "d-compat " + cls;
    $("#dCompat").replaceChildren(icon(ic), h("span", { text: c.reason }));

    const acts = $("#dActions");
    acts.replaceChildren();
    const busyHere = S.dl && S.dl.repo === d.id && ["checking", "downloading"].includes(S.dl.phase);
    const installed = d.installed || S.installed.some((m) => m.id === d.id);
    if (installed) {
      const cur = S.engine.model === d.id && S.engine.state !== "idle";
      acts.append(h("button.btn.primary.lg", { disabled: cur || c.status === "no", on: { click: () => { closeSheets(); loadModel(d.id); } } },
        icon("cpu"), cur ? "Loaded" : "Load Model"));
      acts.append(h("button.btn.glass-btn.lg", { on: { click: () => removeModel(d.id) } }, icon("trash"), "Remove"));
    } else if (busyHere) {
      acts.append(h("button.btn.glass-btn.lg", { on: { click: () => api().cancel_download() } }, icon("x"), "Cancel Download"));
    } else {
      const otherDl = S.dl && ["checking", "downloading"].includes(S.dl.phase);
      const why = over ? `Over your ${limit} GB limit`
        : noSpace ? "Not enough disk space"
          : c.status === "no" ? "Not supported on Mac"
            : otherDl ? "Another download is running" : null;
      acts.append(h("button.btn.primary.lg", {
        disabled: !!why || !d.weight_files, title: why || "",
        on: { click: () => startDownload(d.id) },
      }, icon("download"), why ? why : `Download · ${fmtBytes(d.size)}`));
    }
    acts.append(h("button.btn.glass-btn.lg", { on: { click: () => api().open_external(d.url) } }, icon("external"), "Hugging Face"));
    renderProgress();
  }

  function renderProgress() {
    const d = S.detail;
    const box = $("#dProgress");
    if (!d || !S.dl || S.dl.repo !== d.repo || !["checking", "downloading"].includes(S.dl.phase)) { box.hidden = true; return; }
    box.hidden = false;
    const pct = S.dl.total ? Math.min(100, (S.dl.done / S.dl.total) * 100) : 0;
    $("#dProgressFill").style.width = pct.toFixed(1) + "%";
    if (S.dl.phase === "checking") { $("#dProgressText").textContent = "Checking files…"; return; }
    const eta = S.dl.rate > 0 ? Math.max(0, (S.dl.total - S.dl.done) / S.dl.rate) : null;
    $("#dProgressText").textContent = `${fmtBytes(S.dl.done)} of ${fmtBytes(S.dl.total)} · ${pct.toFixed(0)}%` +
      (S.dl.rate ? ` · ${fmtBytes(S.dl.rate)}/s` : "") + (eta != null ? ` · ${eta > 90 ? Math.round(eta / 60) + " min" : Math.round(eta) + " s"} left` : "");
  }

  async function startDownload(repo) {
    const r = await api().download_model(repo);
    if (!r.ok) { toast("bad", "Can't download", r.error); return; }
    S.dl = { repo, phase: "checking", done: 0, total: 0 };
    renderDetail();
  }

  function onDownload(e) {
    S.dl = Object.assign(S.dl && S.dl.repo === e.repo ? S.dl : { repo: e.repo }, e);
    if (e.phase === "done") {
      toast("ok", "Download complete", shortName(e.repo) + " is ready to load.");
      refreshInstalled().then(() => {
        if (S.detail && S.detail.repo === e.repo && S.detail.data) { S.detail.data.installed = true; renderDetail(); }
        markInstalled(e.repo);
      });
    } else if (e.phase === "error") {
      toast("bad", "Download failed", e.message);
    } else if (e.phase === "cancelled") {
      toast("bad", "Download cancelled", shortName(e.repo));
    }
    if (S.detail && S.detail.repo === e.repo) {
      if (["done", "error", "cancelled", "checking"].includes(e.phase) || $("#dActions").textContent.includes("Download ·")) renderDetail();
      else renderProgress();
    }
  }

  function markInstalled(repo) {
    const it = S.search.items.find((x) => x.id === repo);
    if (it) { it.installed = true; const card = $(`.card[data-id="${CSS.escape(repo)}"]`); if (card) card.replaceWith(cardEl(it)); }
  }

  async function removeModel(id) {
    const m = S.installed.find((x) => x.id === id);
    const local = m && m.kind === "local";
    const ok = await confirmDialog(
      local ? `Remove “${shortName(id)}” from AirLLM?` : `Delete “${shortName(id)}”?`,
      local ? "The folder on your Mac is not deleted." : `This frees ${fmtBytes(m ? m.size : null)}. You can download it again later.`,
      local ? "Remove" : "Delete");
    if (!ok) return;
    const r = await api().delete_model(id);
    if (!r.ok) { toast("bad", "Couldn't remove model", r.error); return; }
    toast("ok", local ? "Removed" : "Deleted", shortName(id));
    await refreshInstalled();
    const it = S.search.items.find((x) => x.id === id);
    if (it) { it.installed = false; const card = $(`.card[data-id="${CSS.escape(id)}"]`); if (card) card.replaceWith(cardEl(it)); }
    if (S.detail && S.detail.repo === id && S.detail.data) { S.detail.data.installed = false; renderDetail(); }
  }

  // --------------------------------------------------------------- settings
  async function openSettings() {
    applyState(await api().get_state());
    const s = S.settings;
    setSeg("#appearanceSeg", s.appearance);
    setSeg("#sendKeySeg", s.send_key);
    $("#setReduce").checked = s.reduce_transparency;
    $("#setMaxTokens").value = s.max_new_tokens;
    $("#setContext").value = s.context_tokens;
    $("#setAutoload").checked = s.autoload_last;
    $("#setSystem").value = s.system_prompt;
    $("#setLimitOn").checked = s.limit_downloads;
    $("#setLimit").value = s.size_limit_gb;
    $("#setLimit").disabled = !s.limit_downloads;
    $("#limitRow").classList.toggle("off", !s.limit_downloads);
    $("#cachePath").textContent = S.cacheDir;
    $("#freeSpace").textContent = fmtBytes(S.freeBytes);
    $("#logPath").textContent = S.logFile;
    $("#aboutVersion").textContent = `App ${S.appVersion} · AirLLM engine ${S.version}`;
    renderInstalledSettings();
    refreshHf();
    openSheet("#settingsScrim");
  }

  function setSeg(sel, v) { $$(sel + " button").forEach((b) => b.classList.toggle("on", b.dataset.v === v)); }

  async function saveSetting(patch) {
    S.settings = await api().save_settings(patch);
    document.body.classList.toggle("solid", !!S.settings.reduce_transparency);
    renderLimitNote();
    renderComposer();
    if (S.search.items.length) renderResults();
    if (S.detail && S.detail.data) renderDetail();
  }

  function renderInstalledSettings() {
    const box = $("#installedList");
    box.replaceChildren();
    if (!S.installed.length) box.append(h("div.row", null, h("div.row-sub", { text: "No models installed." })));
    for (const m of S.installed) {
      const cur = S.engine.model === m.id && S.engine.state !== "idle";
      box.append(h("div.row.inst-row", null,
        h("div.grow", null,
          h("div.row-title", { text: m.id, title: m.path }),
          h("div.row-sub", { text: `${fmtBytes(m.size)} · ${m.kind === "local" ? "Local folder" : "Hugging Face"}${m.prepared ? " · Layers prepared" : ""}${cur ? " · Loaded" : ""}${m.compat === "no" ? " · Not supported" : ""}` })),
        h("button.icon-btn.glass-btn", { title: "Show in Finder", on: { click: () => api().reveal(m.path) } }, icon("folder")),
        h("button.icon-btn.glass-btn", { title: m.kind === "local" ? "Remove from list" : "Delete", on: { click: () => removeModel(m.id) } }, icon("trash"))));
    }
  }

  async function refreshHf() {
    $("#hfStatus").textContent = "Checking…";
    const st = await api().hf_status();
    $("#hfSignOut").hidden = !st.signed_in;
    $("#hfTokenRow").hidden = st.signed_in;
    $("#hfStatus").textContent = st.signed_in
      ? (st.name ? `Signed in as ${st.name}${st.fullname ? " (" + st.fullname + ")" : ""}` : "Signed in (couldn't verify the token)")
      : "Not signed in. Public models work without an account.";
  }

  // ------------------------------------------------------------- sheets etc
  function openSheet(sel) { $(sel).classList.add("open"); }
  function closeSheets() {
    $$(".scrim.open").forEach((s) => { if (s.id !== "confirmScrim") s.classList.remove("open"); });
    S.detail = null;
  }
  function closeTop() {
    const open = $$(".scrim.open");
    if (!open.length) return false;
    const top = open[open.length - 1];
    if (top.id === "confirmScrim") { $("#cCancel").click(); return true; }
    top.classList.remove("open");
    if (top.id === "detailScrim") S.detail = null;
    return true;
  }

  function confirmDialog(title, text, okLabel) {
    return new Promise((resolve) => {
      $("#cTitle").textContent = title;
      $("#cText").textContent = text;
      $("#cOk").textContent = okLabel || "OK";
      const scrim = $("#confirmScrim");
      scrim.classList.add("open");
      const done = (v) => { scrim.classList.remove("open"); $("#cOk").onclick = $("#cCancel").onclick = null; resolve(v); };
      $("#cOk").onclick = () => done(true);
      $("#cCancel").onclick = () => done(false);
      setTimeout(() => $("#cCancel").focus(), 30);
    });
  }

  function toast(kind, title, text) {
    const t = h("div.toast." + kind, null, icon(kind === "ok" ? "check" : "info"), h("div", null, h("b", { text: title }), text ? h("span", { text }) : null));
    $("#toasts").append(t);
    setTimeout(() => { t.style.transition = "opacity .3s"; t.style.opacity = "0"; setTimeout(() => t.remove(), 320); }, kind === "bad" ? 7000 : 3500);
  }

  // ------------------------------------------------------------------- bind
  function bindUI() {
    $$(".nav-item[data-view]").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
    $("#settingsBtn").addEventListener("click", openSettings);
    $("#newChatBtn").addEventListener("click", newChat);
    $("#ejectBtn").addEventListener("click", async () => { const r = await api().unload_model(); if (!r.ok) toast("bad", "Can't unload", r.error); });
    $("#addLocalBtn").addEventListener("click", async () => {
      const r = await api().add_local_model();
      if (r.ok) { toast("ok", "Model folder added", r.path); refreshInstalled(); }
      else if (!r.cancelled) toast("bad", "Can't add folder", r.error);
    });

    const input = $("#input");
    input.addEventListener("input", autoGrow);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      const cmdMode = S.settings.send_key === "cmd-enter";
      if ((cmdMode && e.metaKey) || (!cmdMode && !e.shiftKey && !e.metaKey && !e.altKey)) { e.preventDefault(); send(); }
    });
    $("#sendBtn").addEventListener("click", () => (S.generating ? api().stop() : send()));

    $("#searchInput").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { S.search.query = e.target.value; runSearch(); }, 380);
    });
    $$("#sortSeg button").forEach((b) => b.addEventListener("click", () => {
      $$("#sortSeg button").forEach((x) => x.classList.toggle("on", x === b));
      S.search.sort = b.dataset.sort;
      runSearch();
    }));
    $("#compatOnly").addEventListener("change", renderResults);

    // sheets
    $$(".scrim").forEach((s) => s.addEventListener("mousedown", (e) => { if (e.target === s && s.id !== "confirmScrim") closeTop(); }));
    $$("[data-close]").forEach((b) => b.addEventListener("click", closeTop));
    $("#dReadme").addEventListener("click", (e) => {
      const a = e.target.closest("a");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href") || "";
      if (href.startsWith("#")) {
        const target = $("#dReadme").querySelector(`[id="${CSS.escape(href.slice(1))}"]`);
        if (target) target.scrollIntoView({ behavior: "smooth" });
      } else api().open_external(a.href);
    });

    // settings
    $$("#settingsTabs button").forEach((b) => b.addEventListener("click", () => {
      $$("#settingsTabs button").forEach((x) => x.classList.toggle("on", x === b));
      $$(".settings-pane").forEach((p) => p.classList.toggle("on", p.dataset.pane === b.dataset.tab));
      if (b.dataset.tab === "hf") refreshHf();
    }));
    $$("#appearanceSeg button").forEach((b) => b.addEventListener("click", () => { setSeg("#appearanceSeg", b.dataset.v); saveSetting({ appearance: b.dataset.v }); }));
    $$("#sendKeySeg button").forEach((b) => b.addEventListener("click", () => { setSeg("#sendKeySeg", b.dataset.v); saveSetting({ send_key: b.dataset.v }); }));
    $("#setReduce").addEventListener("change", (e) => saveSetting({ reduce_transparency: e.target.checked }));
    $("#setAutoload").addEventListener("change", (e) => saveSetting({ autoload_last: e.target.checked }));
    const numSetting = (sel, key) => $(sel).addEventListener("change", async (e) => {
      await saveSetting({ [key]: e.target.value });
      e.target.value = S.settings[key];
    });
    numSetting("#setMaxTokens", "max_new_tokens");
    numSetting("#setContext", "context_tokens");
    numSetting("#setLimit", "size_limit_gb");
    $("#setLimitOn").addEventListener("change", async (e) => {
      await saveSetting({ limit_downloads: e.target.checked });
      $("#setLimit").disabled = !S.settings.limit_downloads;
      $("#limitRow").classList.toggle("off", !S.settings.limit_downloads);
    });
    let sysTimer;
    $("#setSystem").addEventListener("input", (e) => { clearTimeout(sysTimer); sysTimer = setTimeout(() => saveSetting({ system_prompt: e.target.value }), 500); });
    $("#revealCache").addEventListener("click", () => api().reveal(S.cacheDir));
    $("#revealLog").addEventListener("click", () => api().reveal(S.logFile));
    $("#openProject").addEventListener("click", () => api().open_external("https://github.com/lyogavin/airllm"));
    $("#hfOpenTokens").addEventListener("click", () => api().open_external("https://huggingface.co/settings/tokens"));
    $("#hfSave").addEventListener("click", async () => {
      const btn = $("#hfSave");
      btn.disabled = true;
      const r = await api().hf_sign_in($("#hfToken").value);
      btn.disabled = false;
      if (r.ok) { $("#hfToken").value = ""; toast("ok", "Signed in", r.name || ""); refreshHf(); S.compat = {}; }
      else toast("bad", "Sign in failed", r.error);
    });
    $("#hfSignOut").addEventListener("click", async () => { await api().hf_sign_out(); refreshHf(); });

    // keyboard (the native menu also handles ⌘, ⌘N ⌘D)
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && closeTop()) { e.preventDefault(); return; }
      if (!e.metaKey) return;
      if (e.key === ",") { e.preventDefault(); openSettings(); }
      else if (e.key === "n") { e.preventDefault(); newChat(); }
      else if (e.key === "d") { e.preventDefault(); show("discover"); }
      else if (e.key === "f" && S.view === "discover") { e.preventDefault(); $("#searchInput").focus(); }
    });
  }

  if (window.pywebview && window.pywebview.api && window.pywebview.api.get_state) init();
  else window.addEventListener("pywebviewready", init, { once: true });
})();
