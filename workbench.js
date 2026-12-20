/* 智拍 · 视频工作台（单页六阶段闭环，零依赖）
 * 阶段：拆解 → 对话 → 素材 → 模板 → 生成 → 剪辑 → 修改
 * 拆解走本机服务 /api/video/analyze；不可用时用内置演示内容并明示。
 */
(() => {
  "use strict";

  const STORE_KEY = "zp_workbench_v1";

  const STAGES = [
    { key: "breakdown", label: "拆解" },
    { key: "chat", label: "对话" },
    { key: "assets", label: "素材" },
    { key: "template", label: "模板" },
    { key: "generate", label: "生成" },
    { key: "edit", label: "剪辑" },
    { key: "revise", label: "修改" },
  ];

  const TEMPLATES = [
    { id: "beat", name: "轻快卡点", desc: "跟拍步伐，踩点切换", hue: "linear-gradient(135deg,#5b8cff,#8b6bff)" },
    { id: "tutorial", name: "教程讲解", desc: "分步演示，字幕说明", hue: "linear-gradient(135deg,#35d07f,#5bd0d0)" },
    { id: "warm", name: "温情记录", desc: "慢镜节奏，暖光质感", hue: "linear-gradient(135deg,#ffb35c,#ff8f6b)" },
    { id: "pro", name: "高级质感", desc: "干净构图，高级灰", hue: "linear-gradient(135deg,#a98bff,#6d7bff)" },
  ];

  const SUGGESTIONS = ["我该准备哪些素材？", "这个动作分几步？", "用什么风格合适？", "怎么安排练习？"];

  const API_BASE = (() => {
    // 部署时可在页面里设置 window.ZP_API_BASE（例如 https://example.com/api）
    if (typeof window.ZP_API_BASE === "string" && window.ZP_API_BASE) {
      return window.ZP_API_BASE.replace(/\/$/, "");
    }
    // 同源反向代理（serve.mjs / Nginx / 公网隧道）：/api 直接走当前站点
    if (location.protocol === "https:" || (location.port && location.port !== "8787")) {
      return "";
    }
    const host = location.hostname;
    const local = !host || host === "localhost" || host === "127.0.0.1" || location.protocol === "file:";
    if (local) return "http://127.0.0.1:8787";
    return "http://" + host + ":8787";
  })();

  const $ = (id) => document.getElementById(id);
  const escapeHtml = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ---------- 状态 ---------- */
  const ui = { analysis: { state: "idle", progress: 0, message: "" }, generating: false, editor: null };

  function defaultProject() {
    return {
      version: 1,
      title: "未命名项目",
      phase: "breakdown",
      video: null,
      breakdown: null,
      breakdownSource: null,
      chat: [],
      materials: [],
      templateId: null,
      candidates: [],
      selectedCandidateId: null,
      exported: false,
      revisions: [],
      credits: 12,
      updatedAt: Date.now(),
    };
  }

  function loadProject() {
    let p = defaultProject();
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && typeof saved === "object") p = Object.assign(p, saved);
      }
    } catch (e) {
      p = defaultProject();
    }
    if (!Array.isArray(p.chat)) p.chat = [];
    if (!Array.isArray(p.materials)) p.materials = [];
    if (!Array.isArray(p.candidates)) p.candidates = [];
    if (!Array.isArray(p.revisions)) p.revisions = [];
    if (typeof p.credits !== "number") p.credits = 12;
    // 刷新后旧的素材地址已失效，标记需要重新上传/添加
    if (p.video && p.video.objectUrl) p.video.stale = true;
    p.materials.forEach((m) => { if (m.objectUrl) m.stale = true; });
    return p;
  }

  const project = loadProject();

  function persist() {
    project.updatedAt = Date.now();
    try { localStorage.setItem(STORE_KEY, JSON.stringify(project)); } catch (e) { /* 隐私模式忽略 */ }
  }

  function toast(text) {
    const node = $("wbToast");
    node.textContent = text;
    node.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => node.classList.remove("show"), 1700);
  }

  /* ---------- 演示拆解内容 ---------- */
  function buildMockBreakdown() {
    return {
      videoSummary: "这段视频是一段 30 秒的入门动作示范：先分解脚步，再衔接转身，最后定格看镜头。",
      videoType: "action",
      productionBreakdown: "固定机位中景拍摄，先完整示范一遍，再按脚步、转身、定格三段分解讲解；背景为纯色墙面，正面补光。",
      difficulty: "beginner",
      difficultyBasis: "节奏较慢、幅度适中，但转身对协调性有要求，属于入门级。",
      riskNotes: ["动作前先热身，量力而行", "膝盖或腰部不适请停止练习"],
      confidence: 0.86,
      actionSteps: [
        { order: 1, name: "起步", keyPoints: ["双脚与肩同宽", "膝盖微屈", "手臂自然下垂"] },
        { order: 2, name: "转身", keyPoints: ["重心移到前脚", "肩膀先转、胯跟上", "头部最后转"] },
        { order: 3, name: "定格", keyPoints: ["双脚站稳", "胸口打开", "看镜头保持两拍"] },
      ],
      keyPoints: null,
      practicePlan: [
        { order: 1, suggestion: "不跟音乐，慢速把起步到转身的脚步走顺。", repeatHint: "8 次 × 3 组" },
        { order: 2, suggestion: "加上手臂动作，先分解再连贯。", repeatHint: "6 次 × 3 组" },
        { order: 3, suggestion: "跟原速完整跳，最后两拍定格看镜头。", repeatHint: "3 遍" },
      ],
    };
  }

  const TYPE_LABEL = { action: "动作类", explainer: "讲解类", other: "其它" };
  const DIFF_LABEL = { beginner: "入门", intermediate: "进阶", advanced: "高级", unknown: "待评估" };

  /* ---------- 解锁条件 ---------- */
  function canEnter(key) {
    switch (key) {
      case "breakdown": return true;
      case "chat": return !!project.breakdown;
      case "assets": return !!project.breakdown;
      case "template": return !!project.breakdown;
      case "generate": return !!project.templateId;
      case "edit": return !!project.selectedCandidateId;
      case "revise": return !!project.selectedCandidateId;
      default: return false;
    }
  }

  function go(stage) {
    if (!canEnter(stage)) { toast("先完成前面的步骤"); return; }
    project.phase = stage;
    persist();
    render();
  }

  /* ---------- 渲染 ---------- */
  function render() {
    renderHeader();
    const active = project.phase;
    document.querySelectorAll(".wb-stage").forEach((sec) => {
      sec.hidden = sec.dataset.stage !== active;
    });
    if (active === "breakdown") renderBreakdown();
    else if (active === "chat") renderChat();
    else if (active === "assets") renderAssets();
    else if (active === "template") renderTemplate();
    else if (active === "generate") renderGenerate();
    else if (active === "edit") renderEdit();
    else if (active === "revise") renderRevise();
  }

  function renderHeader() {
    $("wbCredits").textContent = String(project.credits);
    const nameEl = $("wbProjectName");
    if (document.activeElement !== nameEl) nameEl.value = project.title;
    const idx = STAGES.findIndex((s) => s.key === project.phase);
    $("wbProgressFill").style.width = (((idx + 1) / STAGES.length) * 100) + "%";
    $("wbProgressText").textContent = "阶段 " + (idx + 1) + " / " + STAGES.length;
    $("wbTabs").innerHTML = STAGES.map((s, i) => {
      const unlocked = canEnter(s.key);
      const cls = "wb-tab" + (s.key === project.phase ? " active" : "") + (unlocked ? "" : " locked");
      return '<button class="' + cls + '" data-stage="' + s.key + '"' + (unlocked ? "" : " disabled") + ">" + (i + 1) + ". " + s.label + "</button>";
    }).join("");
  }

  /* R1 */
  function renderBreakdown() {
    const vc = $("wbVideoCard");
    if (project.video) {
      vc.hidden = false;
      const dur = project.video.duration ? Math.round(project.video.duration) + " 秒" : "时长未知";
      const warn = project.video.stale;
      vc.className = "wb-videocard" + (warn ? " warn" : "");
      vc.innerHTML =
        '<span class="wb-thumb">▶</span>' +
        '<div class="wb-vc-txt"><b>' + escapeHtml(project.video.name || "视频") + "</b>" +
        "<small>" + (warn ? "已失效，请重新选择视频" : "源视频 · " + dur) + "</small></div>";
    } else {
      vc.hidden = true;
      vc.innerHTML = "";
    }

    const box = $("wbAnalyzeBox");
    const a = ui.analysis;
    if (a.state === "idle") {
      box.hidden = true;
    } else if (a.state === "loading") {
      box.hidden = false;
      box.className = "wb-analyze";
      box.innerHTML =
        '<div class="wb-an-row"><span>正在读取并拆解你的视频…</span><b>' + Math.floor(a.progress) + "%</b></div>" +
        '<div class="wb-anbar"><i style="width:' + a.progress + '%"></i></div>';
    } else if (a.state === "error") {
      box.hidden = false;
      box.className = "wb-analyze err";
      box.innerHTML =
        '<div class="wb-an-row"><b>暂时没读到结果</b><button class="wb-chip" data-action="retry">重试</button></div>' +
        "<p>" + escapeHtml(a.message || "视频分析服务暂不可用，请稍后重试。") + "</p>";
    } else {
      box.hidden = true;
    }

    const res = $("wbBreakdownResult");
    if (!project.breakdown) { res.innerHTML = ""; return; }
    res.innerHTML = renderBreakdownHtml(project.breakdown);
  }

  function renderBreakdownHtml(b) {
    let demo = "";
    if (project.breakdownSource === "mock") {
      demo = '<p class="wb-conf"><b>演示数据</b> · 未能连上拆解服务，下面用内置内容演示。</p>';
    } else {
      const conf = typeof b.confidence === "number" && b.confidence > 0 ? Math.round(b.confidence * 100) + "%" : "--";
      demo = '<p class="wb-conf">整体把握 <b>' + conf + "</b></p>";
    }

    let steps = "";
    if (Array.isArray(b.actionSteps) && b.actionSteps.length) {
      steps = b.actionSteps.map((s) =>
        "<li><b>" + escapeHtml(String(s.order)) + "</b><div><strong>" + escapeHtml(s.name) + "</strong><span>" +
        escapeHtml((s.keyPoints || []).join("，")) + "</span></div></li>").join("");
    } else if (Array.isArray(b.keyPoints) && b.keyPoints.length) {
      steps = b.keyPoints.map((k) =>
        "<li><b>" + escapeHtml(k.segmentId || "·") + "</b><div><span>" + escapeHtml(k.summary || "") + "</span></div></li>").join("");
    }
    if (!steps) steps = '<li><span class="wb-muted">这段视频没有可用的分步内容。</span></li>';

    let plan = "";
    if (Array.isArray(b.practicePlan) && b.practicePlan.length) {
      plan = b.practicePlan.map((p) =>
        "<li><b>" + escapeHtml(String(p.order)) + "</b><div>" + escapeHtml(p.suggestion) +
        "<br><strong>" + escapeHtml(p.repeatHint || "") + "</strong></div></li>").join("");
    }
    if (!plan) plan = '<li><span class="wb-muted">暂无练习安排。</span></li>';

    const risks = Array.isArray(b.riskNotes) && b.riskNotes.length ? b.riskNotes : ["暂无特别提示"];

    return (
      '<div class="wb-summary">' + escapeHtml(b.videoSummary || "（无摘要）") + "</div>" +
      demo +
      '<div class="wb-card"><h3>制作拆解</h3><p>' + escapeHtml(b.productionBreakdown || "—") + "</p></div>" +
      '<div class="wb-tworow">' +
      '<div class="wb-card"><h3>难度</h3><p><b>' + escapeHtml(DIFF_LABEL[b.difficulty] || "待评估") + "</b><br>" + escapeHtml(b.difficultyBasis || "") + "</p></div>" +
      '<div class="wb-card"><h3>风险提示</h3><ul class="wb-risk">' + risks.map((r) => "<li>" + escapeHtml(r) + "</li>").join("") + "</ul></div>" +
      "</div>" +
      '<div class="wb-card"><h3>动作步骤 / 要点</h3><ol class="wb-steps">' + steps + "</ol></div>" +
      '<div class="wb-card"><h3>练习安排</h3><ol class="wb-practice">' + plan + "</ol></div>" +
      '<button class="wb-primary" data-action="go-chat" type="button">继续：和 AI 聊怎么做</button>'
    );
  }

  /* R2 */
  function renderChat() {
    const log = $("wbChatLog");
    if (!project.chat.length) {
      log.innerHTML = '<p class="wb-chat-empty">问点什么吧，比如“这个动作分几步”。</p>';
    } else {
      log.innerHTML = project.chat.map((m) =>
        '<div class="wb-msg ' + (m.role === "user" ? "user" : "assistant") + '">' + escapeHtml(m.text) + "</div>").join("");
    }
    log.scrollTop = log.scrollHeight;
    $("wbChatChips").innerHTML = SUGGESTIONS.map((s) => '<button class="wb-chip" type="button" data-suggest="' + escapeHtml(s) + '">' + escapeHtml(s) + "</button>").join("");
  }

  function answerFor(text) {
    const b = project.breakdown || {};
    const q = String(text || "");
    const has = (re) => re.test(q);
    if (has(/素材|图片|视频|音频|准备|拍什么/)) {
      return "可以先放这几样：一段你自己的同类动作或场景片段、几张封面用的图片、一段背景音乐。放进来后在本页整理就行，不扣积分。";
    }
    if (has(/风格|模板|质感|卡点/)) {
      return "常见有轻快卡点、教程讲解、温情记录、高级质感几种风格。想跟拍动作选卡点，想讲清楚选教程。挑一个再生成就行。";
    }
    if (has(/练|练习|多久|重复|几组|次数/)) {
      const plan = Array.isArray(b.practicePlan) ? b.practicePlan : [];
      if (plan.length) {
        return "按视频的练习安排来：" + plan.map((p) => p.order + ". " + p.suggestion + "（" + (p.repeatHint || "") + "）").join(" ");
      }
      return "建议先慢速分解，再逐步连起来，最后跟原速完整走几遍。";
    }
    if (has(/难度|难不难|简单|基础/)) {
      return "这段视频难度是“" + (DIFF_LABEL[b.difficulty] || "待评估") + "”。" + (b.difficultyBasis || "");
    }
    if (has(/步骤|怎么做|动作|要点|流程|几步/)) {
      if (Array.isArray(b.actionSteps) && b.actionSteps.length) {
        return "拆成这几步：" + b.actionSteps.map((s) => s.order + ". " + s.name + "（" + (s.keyPoints || []).join("、") + "）").join("；") + "。想先练哪一步？";
      }
      if (Array.isArray(b.keyPoints) && b.keyPoints.length) {
        return "要点有：" + b.keyPoints.map((k) => k.summary).join("；") + "。";
      }
      return "先把动作拆成起、转、定三段分别练，再连起来。";
    }
    return "这段视频讲的是：" + (b.videoSummary || "一段参考视频") + "。你可以问我动作步骤、素材准备、风格选择或练习安排。";
  }

  function sendChat(text) {
    const t = String(text || "").trim();
    if (!t) return;
    project.chat.push({ role: "user", text: t });
    project.chat.push({ role: "assistant", text: answerFor(t) });
    persist();
    renderChat();
  }

  /* R3 */
  function renderAssets() {
    const src = $("wbSourceAsset");
    if (project.video) {
      const warn = project.video.stale;
      src.innerHTML =
        '<div class="wb-sourcecard"><span class="wb-thumb">▶</span><div><b>' + escapeHtml(project.video.name || "源视频") + "</b>" +
        "<small>源视频" + (warn ? " · 已失效，需重新上传" : "") + "</small></div></div>";
    } else {
      src.innerHTML = '<div class="wb-sourcecard"><span class="wb-thumb">▶</span><div><b>未上传源视频</b><small>回“拆解”可重新选择</small></div></div>';
    }

    const box = $("wbMaterials");
    if (!project.materials.length) {
      box.innerHTML = '<p class="wb-muted" style="grid-column:1 / -1">还没有自己的素材，可以加几张图片或一段音乐。</p>';
      return;
    }
    box.innerHTML = project.materials.map((m) => {
      let prev;
      if (!m.stale && m.kind === "image" && m.objectUrl) {
        prev = '<img class="wb-mat-prev" src="' + escapeHtml(m.objectUrl) + '" alt="">';
      } else {
        const ico = m.kind === "audio" ? "♪" : m.kind === "video" ? "▶" : "▦";
        prev = '<div class="wb-mat-prev">' + ico + "</div>";
      }
      return '<div class="wb-mat' + (m.stale ? " stale" : "") + '">' +
        '<button class="wb-mat-del" data-del="' + m.id + '" aria-label="移除">✕</button>' +
        prev + "<small>" + escapeHtml(m.name) + (m.stale ? "（需重新添加）" : "") + "</small></div>";
    }).join("");
  }

  function addMaterial(file, kind) {
    if (!file) return;
    project.materials.push({
      id: "m" + Date.now() + "_" + Math.floor(Math.random() * 1000),
      kind: kind,
      name: file.name || (kind + "素材"),
      objectUrl: URL.createObjectURL(file),
      stale: false,
    });
    persist();
    renderAssets();
    toast("已添加");
  }

  /* R4 */
  function renderTemplate() {
    $("wbTemplates").innerHTML = TEMPLATES.map((t) =>
      '<button class="wb-tpl' + (project.templateId === t.id ? " sel" : "") + '" type="button" data-tpl="' + t.id + '">' +
      '<span class="wb-swatch" style="background:' + t.hue + '"></span>' +
      "<b>" + escapeHtml(t.name) + "</b><small>" + escapeHtml(t.desc) + "</small></button>").join("");
  }

  /* R5 */
  function renderGenerate() {
    const box = $("wbCandidates");
    if (!project.candidates.length) {
      box.innerHTML = ui.generating ? "" : '<p class="wb-muted">点上方“开始生成”，会给你几条候选。</p>';
      return;
    }
    box.innerHTML = project.candidates.map((c, i) => {
      const label = c.status === "queued" ? "排队中" : c.status === "generating" ? "生成中" : "已完成";
      let btn = "";
      if (c.status === "done") {
        btn = project.selectedCandidateId === c.id
          ? '<button type="button" disabled style="background:rgba(53,208,127,0.25);color:#b8f2d0">已选用</button>'
          : '<button type="button" data-pick="' + c.id + '">选用这条</button>';
      }
      return '<div class="wb-cand' + (c.status === "done" ? " done" : "") + '">' +
        '<div class="wb-cand-top"><b>候选 ' + String.fromCharCode(65 + i) + "</b><span>" + label + "</span></div>" +
        '<div class="wb-candbar"><i style="width:' + c.progress + '%"></i></div>' + btn + "</div>";
    }).join("");
  }

  function startGenerate() {
    if (ui.generating) return;
    const n = 1 + Math.floor(Math.random() * 3);
    project.candidates = [];
    project.selectedCandidateId = null;
    project.exported = false;
    const base = Date.now();
    for (let i = 0; i < n; i++) project.candidates.push({ id: "c" + base + "_" + i, status: "queued", progress: 0 });
    ui.generating = true;
    persist();
    renderGenerate();
    project.candidates.forEach((c, idx) => runCandidate(c, idx * 400));
    toast("演示生成中（不扣真实积分）");
  }

  function runCandidate(c, delay) {
    setTimeout(() => {
      c.status = "generating";
      const tick = setInterval(() => {
        c.progress = Math.min(100, c.progress + 6 + Math.random() * 11);
        if (c.progress >= 100) {
          c.progress = 100;
          c.status = "done";
          clearInterval(tick);
          if (project.candidates.every((x) => x.status === "done")) ui.generating = false;
        }
        persist();
        if (project.phase === "generate") renderGenerate();
      }, 180);
    }, delay);
  }

  function pickCandidate(id) {
    project.selectedCandidateId = id;
    project.exported = false;
    persist();
    go("edit");
    toast("已选用，进入剪辑");
  }

  /* R6 */
  function renderEdit() {
    const mount = $("wbEditorMount");
    mount.innerHTML = "";
    if (ui.editor && typeof ui.editor.destroy === "function") {
      try { ui.editor.destroy(); } catch (e) { /* 忽略 */ }
    }
    ui.editor = null;

    const note = $("wbEditorNote");
    const cand = project.candidates.find((c) => c.id === project.selectedCandidateId);
    if (!cand) {
      note.innerHTML = '<p class="wb-muted">先在“生成”里选用一条候选。</p>';
      mount.innerHTML = '<div class="wb-fallback">还没有可剪辑的候选。</div>';
      return;
    }
    note.innerHTML = "";

    const videoUrl = project.video && !project.video.stale ? project.video.objectUrl : "";
    const hasEditor = typeof window.WorkbenchEditor !== "undefined" && window.WorkbenchEditor && typeof window.WorkbenchEditor.mount === "function";

    if (!hasEditor) {
      mount.innerHTML = '<div class="wb-fallback">剪辑工具暂不可用，你可以先去“修改”提意见，或返回重新生成。</div>';
      return;
    }
    if (!videoUrl) {
      mount.innerHTML = '<div class="wb-fallback">源视频已失效，回到“拆解”重新上传后就能剪了。</div>';
      return;
    }
    try {
      ui.editor = window.WorkbenchEditor.mount({
        container: mount,
        videoUrl: videoUrl,
        duration: project.video && project.video.duration ? project.video.duration : 0,
        onExported: onExported,
      });
    } catch (e) {
      mount.innerHTML = '<div class="wb-fallback">剪辑工具没打开成功，可以返回重新生成或去提修改。</div>';
    }
  }

  function onExported() {
    project.exported = true;
    persist();
    toast("已导出，可去下一步提修改");
  }

  /* R7 */
  function renderRevise() {
    const box = $("wbRevisions");
    if (!project.revisions.length) {
      box.innerHTML = '<p class="wb-muted">还没有修改意见。写下想法，或直接转去自己剪。</p>';
      return;
    }
    box.innerHTML = project.revisions.map((r) => {
      const d = new Date(r.ts);
      const t = (d.getMonth() + 1) + "月" + d.getDate() + "日 " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      return '<div class="wb-rev">' + escapeHtml(r.text) + "<small>" + t + "</small></div>";
    }).join("");
  }

  /* ---------- 拆解请求 ---------- */
  function setAnalysis(state, progress, message) {
    ui.analysis = { state: state, progress: progress == null ? ui.analysis.progress : progress, message: message || "" };
    if (project.phase === "breakdown") renderBreakdown();
  }

  function readDuration(url) {
    return new Promise((resolve) => {
      try {
        const v = document.createElement("video");
        v.preload = "metadata";
        v.onloadedmetadata = () => resolve(v.duration || 0);
        v.onerror = () => resolve(0);
        v.src = url;
      } catch (e) { resolve(0); }
    });
  }

  let lastFile = null;

  async function handleVideo(file) {
    if (!file) return;
    lastFile = file;
    const url = URL.createObjectURL(file);
    project.video = { name: file.name || "视频", objectUrl: url, duration: 0, stale: false };
    persist();
    render();
    const dur = await readDuration(url);
    if (project.video) { project.video.duration = dur; persist(); }
    await analyzeVideo(file);
  }

  /* 快速探测拆解服务是否可用（无服务 / 无 key 时尽快降级） */
  async function pingService() {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;
    try {
      const resp = await fetch(API_BASE + "/health", { signal: controller ? controller.signal : undefined });
      const data = await resp.json().catch(() => null);
      return !!(resp.ok && data && data.ok === true && data.deepseekConfigured === true);
    } catch (e) {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function analyzeVideo(file) {
    setAnalysis("loading", 0, "");
    let prog = 0;
    const anim = setInterval(() => {
      prog = Math.min(90, prog + 4 + Math.random() * 6);
      setAnalysis("loading", prog, "");
    }, 200);
    try {
      const ready = await pingService();
      if (!ready) throw new Error("service-unavailable");
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      // 真实拆解包含 FFmpeg + ASR + 视觉 + 汇总，3 分钟内视频可能接近 1 分钟，留足余量。
      const timer = controller ? setTimeout(() => controller.abort(), 180000) : null;
      try {
        const fd = new FormData();
        fd.append("file", file, file.name || "video.mp4");
        fd.append("title", file.name || "手机上传视频");
        // 不预设视频类型，交给服务端按真实音画内容判断。
        const resp = await fetch(API_BASE + "/api/video/analyze", { method: "POST", body: fd, signal: controller ? controller.signal : undefined });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data || data.ok !== true || !data.result || !data.result.breakdown) {
          throw new Error((data && data.message) || "no-result");
        }
        project.breakdown = data.result.breakdown;
        project.breakdownSource = "real";
        setAnalysis("done", 100, "");
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err) {
      // 不拿内置内容冒充上传视频的拆解结果；演示内容只能由用户主动点击“演示内容”加载。
      project.breakdown = null;
      project.breakdownSource = null;
      const msg = err && err.name === "AbortError"
        ? "读取超时，请检查视频分析服务后重试。"
        : "暂时没连上视频分析服务，请稍后重试。";
      setAnalysis("error", 0, msg);
    } finally {
      clearInterval(anim);
      persist();
      render();
    }
  }

  function useDemo() {
    project.video = null;
    project.breakdown = buildMockBreakdown();
    project.breakdownSource = "mock";
    ui.analysis = { state: "done", progress: 100, message: "" };
    persist();
    render();
    toast("已载入演示内容");
  }

  /* ---------- 事件绑定 ---------- */
  function bind() {
    $("wbTabs").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-stage]");
      if (!btn || btn.disabled) return;
      go(btn.dataset.stage);
    });

    $("wbProjectName").addEventListener("input", (e) => {
      project.title = e.target.value.trim() || "未命名项目";
      persist();
    });

    $("wbVideoInput").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handleVideo(f);
    });
    $("wbDemoShortcut").addEventListener("click", useDemo);

    $("wbBreakdownResult").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      if (btn.dataset.action === "go-chat") go("chat");
    });
    $("wbAnalyzeBox").addEventListener("click", (e) => {
      const btn = e.target.closest('[data-action="retry"]');
      if (!btn) return;
      if (lastFile) analyzeVideo(lastFile);
      else toast("请重新选择视频后再试");
    });

    $("wbChatForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("wbChatInput");
      const v = input.value;
      input.value = "";
      sendChat(v);
    });
    $("wbChatChips").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-suggest]");
      if (chip) sendChat(chip.dataset.suggest);
    });
    $("wbChatNext").addEventListener("click", () => go("assets"));

    $("wbAddImage").addEventListener("change", (e) => { const f = e.target.files && e.target.files[0]; if (f) addMaterial(f, "image"); e.target.value = ""; });
    $("wbAddVideo").addEventListener("change", (e) => { const f = e.target.files && e.target.files[0]; if (f) addMaterial(f, "video"); e.target.value = ""; });
    $("wbAddAudio").addEventListener("change", (e) => { const f = e.target.files && e.target.files[0]; if (f) addMaterial(f, "audio"); e.target.value = ""; });
    $("wbMaterials").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-del]");
      if (!btn) return;
      project.materials = project.materials.filter((m) => m.id !== btn.dataset.del);
      persist();
      renderAssets();
    });
    $("wbAssetsNext").addEventListener("click", () => go("template"));

    $("wbTemplates").addEventListener("click", (e) => {
      const card = e.target.closest("[data-tpl]");
      if (!card) return;
      project.templateId = card.dataset.tpl;
      persist();
      renderTemplate();
    });
    $("wbTemplateNext").addEventListener("click", () => {
      if (!project.templateId) { toast("先选一个风格"); return; }
      go("generate");
    });

    $("wbGenerateBtn").addEventListener("click", startGenerate);
    $("wbCandidates").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pick]");
      if (btn) pickCandidate(btn.dataset.pick);
    });

    $("wbEditToGenerate").addEventListener("click", () => go("generate"));
    $("wbEditToRevise").addEventListener("click", () => {
      if (!project.selectedCandidateId) { toast("先选用一条候选"); return; }
      go("revise");
    });

    $("wbReviseForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("wbReviseInput");
      const t = input.value.trim();
      if (!t) return;
      project.revisions.push({ text: t, ts: Date.now() });
      input.value = "";
      persist();
      renderRevise();
      toast("已记录修改意见");
    });
    $("wbReviseSelf").addEventListener("click", () => go("edit"));
    $("wbReviseRegen").addEventListener("click", () => { go("generate"); });

    window.addEventListener("beforeunload", () => {
      if (ui.editor && typeof ui.editor.destroy === "function") { try { ui.editor.destroy(); } catch (e) { /* 忽略 */ } }
    });
  }

  bind();
  persist();
  render();
})();