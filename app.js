/* 智拍 · 手机体验版（纯前端演示，零依赖）
 * 演示内容：拍照指导（免费次数/广告解锁/订阅免广告）、视频学习（订阅守卫/积分扣减/
 * 样例或手机选视频真实拆解）、我的学习（本地保存）。
 * 视频真实拆解调用本机服务：http://<当前主机>:8787/api/video/analyze
 */
(() => {
  "use strict";

  /* ---------- 存储 ---------- */
  const store = {
    get(key, def) {
      try {
        const v = localStorage.getItem(key);
        return v == null ? def : JSON.parse(v);
      } catch (e) {
        return def;
      }
    },
    set(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* 忽略隐私模式限制 */ }
    },
  };

  const today = () => new Date().toDateString();

  const S = {
    subscribed: store.get("zp_sub", false),
    credits: store.get("zp_credits", 0),
    photoDate: store.get("zp_photo_date", today()),
    photoUsed: store.get("zp_photo_used", 0),
    adCredits: store.get("zp_ad_credits", 0),
    records: store.get("zp_records", []),
    current: null, // 当前结果
  };
  // 跨天重置免费拍照次数
  if (S.photoDate !== today()) { S.photoDate = today(); S.photoUsed = 0; }

  const persist = () => {
    store.set("zp_sub", S.subscribed);
    store.set("zp_credits", S.credits);
    store.set("zp_photo_date", S.photoDate);
    store.set("zp_photo_used", S.photoUsed);
    store.set("zp_ad_credits", S.adCredits);
    store.set("zp_records", S.records);
  };

  const $ = (id) => document.getElementById(id);
  const viewNames = ["home", "photo", "video", "upload", "progress", "result", "saved", "mine"];
  const TAB_MAP = { home: "home", photo: "photo", video: "video", upload: "video", progress: "video", result: "video", saved: "video", mine: "mine" };
  let currentView = "home";

  let progressTimer = null;

  function showView(name) {
    currentView = name;
    viewNames.forEach((key) => {
      const el = $("v-" + key);
      if (el) el.classList.toggle("show", key === name);
    });
    document.querySelectorAll(".tabbar button").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === TAB_MAP[name]);
    });
    if (name !== "photo") stopCamera();
    onEnter(name);
    window.scrollTo({ top: 0, behavior: "instant" in window ? "instant" : "auto" });
  }

  function toast(text) {
    const node = $("toast");
    node.textContent = text;
    node.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => node.classList.remove("show"), 1700);
  }

  /* ---------- 状态刷新 ---------- */
  function photoRemaining() {
    if (S.subscribed) return "不限";
    return String(Math.max(0, 3 - S.photoUsed) + S.adCredits);
  }

  function refresh() {
    $("st-photo").textContent = photoRemaining();
    $("st-credits").textContent = S.credits;
    $("st-sub").textContent = S.subscribed ? "已订阅" : "未订阅";
    $("subBtn").textContent = "订阅：" + (S.subscribed ? "开" : "关");
    $("subBtn").classList.toggle("on", S.subscribed);
    $("photoQuota").textContent = "剩余 " + photoRemaining();
    $("videoCredit").textContent = "积分 " + S.credits;
    $("videoMainCredit").textContent = S.credits;
    $("mineSub").textContent = S.subscribed ? "已订阅" : "未订阅";
    $("mineCredits").textContent = S.credits;
    $("minePhotoUsed").textContent = S.photoUsed + " / 3";
    $("mineAd").textContent = S.adCredits;
    // 视频守卫/主区
    $("videoGuard").classList.toggle("hidden", S.subscribed);
    $("videoMain").classList.toggle("hidden", !S.subscribed);
  }

  function setSubscribed(on) {
    S.subscribed = on;
    if (on && S.credits <= 0) S.credits = 10; // 订阅赠送 10 积分（演示）
    persist();
    refresh();
    toast(on ? "已开通订阅（演示），赠送 10 积分" : "已关闭订阅（演示）");
  }

  /* ---------- 视图进入 ---------- */
  function onEnter(name) {
    if (name === "photo") startCamera();
    if (name === "video") refresh();
    if (name === "saved") renderSaved();
    if (name === "mine") refresh();
    if (name === "upload") $("fileInput").value = "";
  }

  /* ---------- 拍照：相机采集 ---------- */
  let camStream = null;
  let camState = "idle"; // idle | starting | ready | error
  let camToken = 0;
  let shot = null; // { url, blob, file, size, time, quality }

  const CAM_ERROR_TEXT = {
    nonsecure: {
      title: "这里打不开相机",
      msg: "当前浏览器或打开方式不能直接打开相机。可以用系统相机拍照，效果一样。",
    },
    denied: {
      title: "相机权限被拒绝",
      msg: "需要允许访问相机才能取景。在浏览器地址栏或设置里允许相机后，再点「重试相机」。",
    },
    notfound: {
      title: "没找到可用的相机",
      msg: "这台设备没有可用的相机。可以用系统相机拍照。",
    },
    busy: {
      title: "相机被占用",
      msg: "相机正被其它应用使用。关掉其它用到相机的应用，再点「重试相机」。",
    },
    ended: {
      title: "相机已断开",
      msg: "相机连接中断了。点「重试相机」重新打开，或用系统相机拍照。",
    },
    unknown: {
      title: "相机打不开",
      msg: "相机暂时没能启动。可以重试，或用系统相机拍照。",
    },
  };

  function mapCamError(err) {
    const name = err && err.name ? err.name : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "denied";
    if (name === "NotFoundError" || name === "DevicesNotFoundError") return "notfound";
    if (name === "NotReadableError" || name === "TrackStartError") return "busy";
    return "unknown";
  }

  function setVfState(state) {
    camState = state;
    const loading = $("vfLoading");
    const err = $("vfError");
    const dot = $("vfDot");
    if (loading) loading.classList.toggle("hidden", state !== "starting");
    if (err) err.classList.toggle("hidden", state !== "error");
    if (dot) {
      dot.classList.toggle("ok", state === "ready");
      dot.classList.toggle("err", state === "error");
    }
  }

  function showCamError(reason) {
    if (camStream) {
      camStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* 忽略 */ } });
      camStream = null;
    }
    const v = $("photoVideo");
    if (v) {
      try { v.pause(); } catch (e) { /* 忽略 */ }
      v.srcObject = null;
    }
    const info = CAM_ERROR_TEXT[reason] || CAM_ERROR_TEXT.unknown;
    $("vfErrorTitle").textContent = info.title;
    $("vfErrorMsg").textContent = info.msg;
    $("vfStatus").textContent = "相机不可用";
    setVfState("error");
  }

  function stopCamera() {
    camToken += 1;
    if (camStream) {
      camStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* 忽略 */ } });
      camStream = null;
    }
    const v = $("photoVideo");
    if (v) {
      try { v.pause(); } catch (e) { /* 忽略 */ }
      v.srcObject = null;
    }
    if (camState !== "error") setVfState("idle");
  }

  async function startCamera() {
    if (camState === "starting" || camState === "ready") return;
    const myToken = ++camToken;
    setVfState("starting");
    $("vfStatus").textContent = "正在打开相机…";
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) { showCamError("nonsecure"); return; }
    let stream = null;
    try {
      stream = await md.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    } catch (err) {
      if (myToken !== camToken) return;
      if (err && err.name === "OverconstrainedError") {
        try {
          stream = await md.getUserMedia({ video: true, audio: false });
        } catch (err2) {
          if (myToken !== camToken) return;
          showCamError(mapCamError(err2));
          return;
        }
      } else {
        showCamError(mapCamError(err));
        return;
      }
    }
    if (myToken !== camToken) {
      if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* 忽略 */ } });
      return;
    }
    camStream = stream;
    const v = $("photoVideo");
    v.srcObject = stream;
    try { await v.play(); } catch (e) { /* 自动播放被拦时保持黑屏，用户仍可点快门 */ }
    if (myToken !== camToken) { stopCamera(); return; }
    $("vfStatus").textContent = "实时画面 · 演示版不做实时姿态评分";
    setVfState("ready");
    const track = stream.getVideoTracks && stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener("ended", () => { if (camState === "ready") showCamError("ended"); });
    }
  }

  /* ---------- 拍照：额度与快门 ---------- */
  function canTakePhoto() {
    if (S.subscribed) return true;
    return S.photoUsed < 3 || S.adCredits > 0;
  }

  function consumeQuota() {
    if (S.subscribed) return;
    if (S.photoUsed < 3) S.photoUsed += 1;
    else if (S.adCredits > 0) S.adCredits -= 1;
    persist();
    refresh();
  }

  function onShutter() {
    if (!canTakePhoto()) { openAd(); return; }
    if (camState === "ready") capturePhoto();
    else triggerFallback();
  }

  function capturePhoto() {
    const v = $("photoVideo");
    if (!v || !v.videoWidth || !v.videoHeight) {
      toast("画面还没准备好，请稍等或改用系统相机");
      return;
    }
    let w = v.videoWidth;
    let h = v.videoHeight;
    const maxW = 1280;
    if (w > maxW) { h = Math.round((h * maxW) / w); w = maxW; }
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(v, 0, 0, w, h);
    const quality = analyzeCanvas(ctx, w, h);
    canvas.toBlob((blob) => {
      if (!blob) { toast("拍照失败，请再试一次"); return; }
      const url = URL.createObjectURL(blob);
      showShot({ url, blob, size: blob.size, time: Date.now(), quality });
    }, "image/jpeg", 0.9);
  }

  function onUseSystemCamera() {
    if (!canTakePhoto()) { openAd(); return; }
    triggerFallback();
  }

  function triggerFallback() {
    const input = $("fallbackInput");
    if (!input) return;
    input.value = "";
    input.click();
  }

  function onFallbackChange(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return; // 取消选择：不处理、不扣额度
    if (!/^image\//.test(file.type)) { toast("请选择一张图片"); e.target.value = ""; return; }
    if (!canTakePhoto()) { openAd(); e.target.value = ""; return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const maxW = 1280;
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      if (w > maxW) { h = Math.round((h * maxW) / w); w = maxW; }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, w, h);
      const quality = analyzeCanvas(ctx, w, h);
      showShot({ url, blob: null, file, size: file.size, time: Date.now(), quality });
    };
    img.onerror = () => { toast("这张照片读不出来，换一张试试"); URL.revokeObjectURL(url); };
    img.src = url;
    e.target.value = "";
  }

  // 演示评估：直接读像素，算平均亮度与相邻像素差作为清晰度参考
  function analyzeCanvas(ctx, w, h) {
    let brightness = 128;
    let sharpness = 12;
    try {
      const stepX = Math.max(1, Math.floor(w / 160));
      const stepY = Math.max(1, Math.floor(h / 160));
      const data = ctx.getImageData(0, 0, w, h).data;
      const lum = (i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      let sum = 0;
      let cnt = 0;
      let diff = 0;
      let dcnt = 0;
      for (let y = 0; y < h; y += stepY) {
        for (let x = 0; x < w; x += stepX) {
          const i = (y * w + x) * 4;
          const l0 = lum(i);
          sum += l0;
          cnt += 1;
          const ix = (y * w + Math.min(w - 1, x + stepX)) * 4;
          const iy = (Math.min(h - 1, y + stepY) * w + x) * 4;
          diff += Math.abs(l0 - lum(ix)) + Math.abs(l0 - lum(iy));
          dcnt += 2;
        }
      }
      if (cnt) brightness = sum / cnt;
      if (dcnt) sharpness = diff / dcnt;
    } catch (e) { /* 读不到像素就用默认值 */ }
    return { brightness, sharpness };
  }

  function brightnessLabel(v) {
    if (v < 70) return { label: "偏暗", tip: "靠近光源或打开补光再拍" };
    if (v > 200) return { label: "偏亮", tip: "避开强光直射，别让画面过曝" };
    return { label: "适中", tip: "光线合适" };
  }

  function sharpnessLabel(v) {
    if (v < 5) return { label: "偏模糊", tip: "拿稳手机，等对焦清楚再按快门" };
    if (v > 16) return { label: "清晰", tip: "画面清晰度不错" };
    return { label: "一般", tip: "手稳一点会更清楚" };
  }

  function formatBytes(n) {
    if (typeof n !== "number" || n <= 0) return "--";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function formatClock(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  function showShot(data) {
    if (shot && shot.blob && shot.url) URL.revokeObjectURL(shot.url);
    shot = data;
    $("shotImg").src = data.url;
    $("shotSize").textContent = formatBytes(data.size);
    $("shotTime").textContent = formatClock(data.time);
    const bl = brightnessLabel(data.quality.brightness);
    const sl = sharpnessLabel(data.quality.sharpness);
    $("shotBrightness").textContent = bl.label;
    $("shotBrightnessTip").textContent = bl.tip;
    $("shotSharpness").textContent = sl.label;
    $("shotSharpnessTip").textContent = sl.tip;
    $("shotModal").hidden = false;
    consumeQuota();
  }

  function retakeShot() {
    $("shotModal").hidden = true;
    if (shot && shot.blob && shot.url) URL.revokeObjectURL(shot.url);
    shot = null;
    if (currentView !== "photo") { showView("photo"); return; }
    if (camState !== "ready" && camState !== "starting") startCamera();
  }

  function finishShot() {
    $("shotModal").hidden = true;
    if (shot && shot.blob && shot.url) URL.revokeObjectURL(shot.url);
    shot = null;
    showView("home");
  }

  function downloadShot() {
    if (!shot || !shot.url) return;
    const a = document.createElement("a");
    a.href = shot.url;
    a.download = "zhipai-" + (shot.time || Date.now()) + ".jpg";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  /* ---------- 广告解锁 ---------- */
  let adTimer = null;
  function openAd() {
    $("adCount").textContent = "3";
    $("adStart").disabled = false;
    $("adStart").textContent = "播放广告";
    $("adModal").hidden = false;
  }
  function playAd() {
    let n = 3;
    $("adStart").disabled = true;
    $("adStart").textContent = "广告播放中…";
    adTimer = setInterval(() => {
      n -= 1;
      $("adCount").textContent = String(Math.max(0, n));
      if (n <= 0) {
        clearInterval(adTimer); adTimer = null;
        S.adCredits += 3; persist(); refresh();
        $("adModal").hidden = true;
        toast("已解锁 3 次拍照");
      }
    }, 1000);
  }

  /* ---------- 视频：进度 ---------- */
  const STAGES = [
    { key: "queued", label: "排队等待", hint: "正在准备视频", until: 8 },
    { key: "transcoding", label: "处理视频", hint: "正在读取画面", until: 30 },
    { key: "transcribing", label: "识别语音", hint: "正在识别讲解", until: 55 },
    { key: "analyzing", label: "拆解内容", hint: "正在提取动作", until: 82 },
    { key: "summarizing", label: "整理练习计划", hint: "正在生成练习计划", until: 96 },
  ];
  function updateRing(p) {
    $("ring").style.setProperty("--p", p);
    $("ringVal").textContent = String(Math.floor(p));
    const idx = Math.min(4, Math.floor(p / 20));
    document.querySelectorAll("#stageList li").forEach((li, i) => {
      li.classList.toggle("done", i < idx);
      li.classList.toggle("active", i === idx);
    });
    $("stageLabel").textContent = STAGES[idx].label;
    $("stageHint").textContent = STAGES[idx].hint;
  }
  function stopProgress() {
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
  }
  /** 进度动画到 cap 百分比；到达后若 cap>=100 则回调 done */
  function runProgress(cap, done) {
    stopProgress();
    let p = 0;
    updateRing(0);
    progressTimer = setInterval(() => {
      p = Math.min(cap, p + 2);
      updateRing(p);
      if (p >= cap) {
        stopProgress();
        if (cap >= 100 && done) setTimeout(done, 260);
      }
    }, 70);
  }

  /* ---------- 视频：拆解入口 ---------- */
  function deductCredit() {
    if (!S.subscribed) { showView("video"); toast("订阅后才能拆解视频"); return false; }
    if (S.credits < 1) { toast("积分不足，无法拆解（演示版可在「我的」重置）"); return false; }
    S.credits -= 1; persist(); refresh();
    return true;
  }

  const MOCK = {
    dance: {
      videoSummary: "这段视频是一段 30 秒的街舞入门动作示范：先分解脚步，再衔接转身，最后定格看镜头。",
      videoType: "action",
      productionBreakdown: "固定机位中景拍摄，先做一次完整示范，再按脚步、转身、定格三段分解讲解；背景为纯色墙面，光线从正面打亮人物。",
      difficulty: "beginner",
      difficultyBasis: "动作节奏较慢、幅度适中，但转身对协调性有要求，属于入门级。",
      riskNotes: ["高难度动作请先热身，量力而行", "如膝盖或腰部不适请停止练习"],
      confidence: 0.86,
      actionSteps: [
        { order: 1, name: "起步", keyPoints: ["双脚与肩同宽", "膝盖微屈", "手臂自然下垂"], confidence: 0.92 },
        { order: 2, name: "转身", keyPoints: ["重心移到前脚", "肩膀先转、胯跟上", "头部最后转"], confidence: 0.88 },
        { order: 3, name: "定格", keyPoints: ["双脚站稳", "胸口打开", "看镜头保持两拍"], confidence: 0.61 },
      ],
      keyPoints: null,
      practicePlan: [
        { order: 1, suggestion: "先不跟音乐，慢速把起步到转身的脚步走顺，注意膝盖方向与脚尖一致。", repeatHint: "8 次 × 3 组" },
        { order: 2, suggestion: "加上手臂动作，先分解再连贯，转身时头最后转。", repeatHint: "6 次 × 3 组" },
        { order: 3, suggestion: "跟原速音乐完整跳，最后两拍定格看镜头。", repeatHint: "3 遍" },
      ],
      _title: "街舞入门",
    },
    science: {
      videoSummary: "这段视频用 3 分钟讲解“为什么天空是蓝色的”，依次说明太阳光组成、空气分子散射和观察角度。",
      videoType: "explainer",
      productionBreakdown: "讲解人口播 + 白板示意 + 简单动画：先用棱镜演示白光分色，再用箭头表示空气分子散射，最后回到日常观察。",
      difficulty: "beginner",
      difficultyBasis: "概念较少、生活例子直观，适合零基础理解。",
      riskNotes: ["无特殊风险"],
      confidence: 0.82,
      actionSteps: null,
      keyPoints: [
        { segmentId: "S1", summary: "太阳光由多种颜色组成", relatedKeyPoint: "白光分色", confidence: 0.91 },
        { segmentId: "S2", summary: "空气分子对蓝光散射更强", relatedKeyPoint: "瑞利散射", confidence: 0.84 },
        { segmentId: "S3", summary: "观察角度与天空颜色变化", relatedKeyPoint: "观察角度", confidence: 0.7 },
      ],
      practicePlan: [
        { order: 1, suggestion: "先用自己的话复述「白光由多种颜色组成」，再对照视频检查是否漏掉关键词。", repeatHint: "2 遍" },
        { order: 2, suggestion: "用一张白纸和手电筒模拟白光，尝试解释为什么空气分子偏爱散射蓝光。", repeatHint: "1 次" },
      ],
      _title: "天空为什么是蓝的",
    },
  };

  function startMock(key) {
    if (!deductCredit()) return;
    const data = MOCK[key];
    showView("progress");
    runProgress(100, () => {
      renderResult(data, data._title);
      showView("result");
    });
  }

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
    if (!host || host === "localhost" || host === "127.0.0.1" || location.protocol === "file:") {
      return "http://127.0.0.1:8787";
    }
    return "http://" + host + ":8787";
  })();

  async function startReal(file) {
    if (!deductCredit()) return;
    showView("progress");
    runProgress(90); // 先跑到 90% 等待真实结果
    try {
      const fd = new FormData();
      fd.append("file", file, file.name || "video.mp4");
      fd.append("title", file.name || "手机上传视频");
      fd.append("type", "action");
      const resp = await fetch(API_BASE + "/api/video/analyze", { method: "POST", body: fd });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data || data.ok !== true || !data.result || !data.result.breakdown) {
        throw new Error((data && data.message) || ("分析服务返回 " + resp.status));
      }
      stopProgress();
      updateRing(100);
      setTimeout(() => {
        renderResult(data.result.breakdown, (file.name || "手机上传视频").replace(/\.[^.]+$/, ""));
        showView("result");
      }, 300);
    } catch (err) {
      stopProgress();
      // 失败退还积分；静态托管或服务不可达时用内置演示内容，保证页面仍可走完整流程。
      S.credits += 1; persist(); refresh();
      updateRing(100);
      setTimeout(() => {
        renderResult(MOCK.dance, (file.name || "手机上传视频").replace(/\.[^.]+$/, "") + "（演示数据）");
        showView("result");
        toast("视频服务暂未连接，先用演示内容（积分已退回）");
      }, 300);
    }
  }

  /* ---------- 结果渲染 ---------- */
  const TYPE_LABEL = { action: "动作类", explainer: "讲解类", other: "其它" };
  const DIFF_LABEL = { beginner: "入门", intermediate: "进阶", advanced: "高级", unknown: "待评估" };

  function renderResult(b, title) {
    S.current = { breakdown: b, title: title || "未命名视频" };
    $("rType").textContent = TYPE_LABEL[b.videoType] || "视频";
    $("rSummary").textContent = b.videoSummary || "（无摘要）";
    const conf = typeof b.confidence === "number" && b.confidence > 0 ? Math.round(b.confidence * 100) + "%" : "--";
    $("rConfidence").textContent = conf;
    $("rProduction").textContent = b.productionBreakdown || "—";
    $("rDifficulty").textContent = DIFF_LABEL[b.difficulty] || "待评估";
    $("rBasis").textContent = b.difficultyBasis || "";
    const risks = Array.isArray(b.riskNotes) && b.riskNotes.length ? b.riskNotes : ["暂无特别提示"];
    $("rRisks").innerHTML = risks.map((r) => "<li>" + escapeHtml(r) + "</li>").join("");

    // 步骤 / 要点
    const steps = [];
    if (Array.isArray(b.actionSteps) && b.actionSteps.length) {
      b.actionSteps.forEach((s) => steps.push([s.order, s.name, (s.keyPoints || []).join("，")]));
    } else if (Array.isArray(b.keyPoints) && b.keyPoints.length) {
      b.keyPoints.forEach((k) => steps.push([k.segmentId, "要点 " + k.segmentId, k.summary]));
    }
    $("rSteps").innerHTML = steps.length
      ? steps.map(([no, name, text]) =>
          "<li><b>" + escapeHtml(String(no)) + "</b><div><strong>" + escapeHtml(name) + "</strong><span>" + escapeHtml(text) + "</span></div></li>"
        ).join("")
      : "<li><span>这段视频没有可用的分步内容。</span></li>";

    const plan = Array.isArray(b.practicePlan) ? b.practicePlan : [];
    $("rPractice").innerHTML = plan.length
      ? plan.map((p) =>
          "<li><b>" + escapeHtml(String(p.order)) + "</b><div>" + escapeHtml(p.suggestion) + "<br><strong>" + escapeHtml(p.repeatHint || "") + "</strong></div></li>"
        ).join("")
      : "<li><span>暂无练习计划。</span></li>";
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ---------- 我的学习 ---------- */
  function saveCurrent() {
    if (!S.current) return;
    const b = S.current.breakdown;
    const rec = {
      id: "r" + Date.now(),
      title: S.current.title,
      type: TYPE_LABEL[b.videoType] || "视频",
      difficulty: DIFF_LABEL[b.difficulty] || "待评估",
      summary: b.videoSummary || "",
      ts: Date.now(),
      breakdown: b,
    };
    S.records.unshift(rec);
    persist();
    renderSaved();
    showView("saved");
    toast("已保存到我的学习");
  }

  function renderSaved() {
    const list = $("savedList");
    const empty = $("savedEmpty");
    if (!S.records.length) { list.innerHTML = ""; empty.classList.remove("hidden"); return; }
    empty.classList.add("hidden");
    list.innerHTML = S.records.map((r) => {
      const d = new Date(r.ts);
      const t = (d.getMonth() + 1) + "月" + d.getDate() + "日 " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      return '<div class="saved-row"><span class="thumb dance"></span><div><b>' + escapeHtml(r.title) + "</b><small>" + escapeHtml(r.type) + " · " + escapeHtml(r.difficulty) + " · " + t + "</small></div>" +
        '<button class="saved-del" data-del="' + r.id + '" aria-label="删除">✕</button></div>';
    }).join("");
  }

  function deleteRecord(id) {
    S.records = S.records.filter((r) => r.id !== id);
    persist();
    renderSaved();
    toast("已删除");
  }

  /* ---------- 事件绑定 ---------- */
  function bind() {
    document.querySelectorAll(".tabbar button").forEach((btn) => {
      btn.addEventListener("click", () => showView(btn.dataset.tab));
    });
    document.querySelectorAll("[data-back]").forEach((btn) => {
      btn.addEventListener("click", () => showView(btn.dataset.back));
    });
    $("goPhoto").addEventListener("click", () => showView("photo"));
    $("goVideo").addEventListener("click", () => showView("video"));
    $("subBtn").addEventListener("click", () => setSubscribed(!S.subscribed));
    $("guardSubscribe").addEventListener("click", () => setSubscribed(true));
    $("mineSubscribe").addEventListener("click", () => setSubscribed(!S.subscribed));

    $("shutterBtn").addEventListener("click", onShutter);
    $("adStart").addEventListener("click", playAd);
    $("retryCamera").addEventListener("click", startCamera);
    $("useSystemCamera").addEventListener("click", onUseSystemCamera);
    $("fallbackInput").addEventListener("change", onFallbackChange);
    $("shotRetake").addEventListener("click", retakeShot);
    $("shotDone").addEventListener("click", finishShot);
    $("shotDownload").addEventListener("click", downloadShot);

    $("goUpload").addEventListener("click", () => showView("upload"));
    $("goSaved").addEventListener("click", () => showView("saved"));
    $("cancelBtn").addEventListener("click", () => { stopProgress(); showView("upload"); toast("已取消拆解"); });
    document.querySelectorAll("[data-sample]").forEach((btn) => {
      btn.addEventListener("click", () => startMock(btn.dataset.sample));
    });
    $("fileInput").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) startReal(f);
    });
    $("saveBtn").addEventListener("click", saveCurrent);
    $("mineReset").addEventListener("click", () => {
      ["zp_sub", "zp_credits", "zp_photo_date", "zp_photo_used", "zp_ad_credits", "zp_records"].forEach((k) => localStorage.removeItem(k));
      location.reload();
    });
    $("savedList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-del]");
      if (btn) deleteRecord(btn.dataset.del);
    });
  }

  bind();
  window.addEventListener("pagehide", stopCamera);
  persist();
  refresh();

  // 支持 ?view= 深链直接打开某一屏（便于分享/预览；临时预览订阅态不写回存储）
  const startParam = new URLSearchParams(location.search).get("view");
  if (startParam && viewNames.includes(startParam)) {
    if (["video", "upload", "progress", "result", "saved"].includes(startParam)) {
      S.subscribed = true;
      S.credits = Math.max(S.credits, 10);
      refresh();
    }
    if (startParam === "result") renderResult(MOCK.dance, MOCK.dance._title);
    if (startParam === "progress") updateRing(52);
    showView(startParam);
  } else {
    showView("home");
  }
})();