// 智拍 · 拍照指导（真实版 Beta）
// 真实链路：模板静态姿态检测 → 相机预览 → 实时姿态匹配 → 稳定快门 → 参数建议。
// 依赖：@mediapipe/tasks-vision（PoseLandmarker）。所有匹配/提示均由真实关键点与画面亮度计算，无假数据。
// 集中可调参数（阈值、稳定窗口、权重等）见 CONFIG。
const VISION_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/vision_bundle.mjs";
const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/wasm";
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

const CONFIG = {
  READY_SCORE: 80,        // 可拍门槛（0-100）
  NEAR_SCORE: 70,         // 接近门槛
  STABLE_MS: 800,         // 连续稳定时长，满足才变绿
  DETECT_FPS: 15,         // 姿态检测节流帧率
  EMA_ALPHA: 0.4,         // 总分平滑系数
  WEIGHTS_PERSON: { pose: 40, composition: 30, position: 15, lighting: 15 },
  WEIGHTS_NO_POSE: { pose: 0, composition: 50, position: 25, lighting: 25 },
  BRIGHT_DARK: 88,        // 平均亮度低于此偏暗（0-255）
  BRIGHT_BRIGHT: 178,     // 高于此偏亮
  MIN_VISIBILITY: 0.4,    // 关键点平均可见度低于此不可评估
  COMP_CENTER_TOL: 0.08,  // 构图居中容差（归一化）
};

// MediaPipe Pose 关键点索引
const P = {
  NOSE: 0, L_SHOULDER: 11, R_SHOULDER: 12, L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16, L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26,
  L_ANKLE: 27, R_ANKLE: 28,
};
const POSE_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28],
  [0, 11], [0, 12],
];
// 关节角度三元组：[名称, 端点A, 中间点B, 端点C]
const ANGLE_JOINTS = [
  { key: "L_elbow", label: "左肘", tri: [P.L_SHOULDER, P.L_ELBOW, P.L_WRIST] },
  { key: "R_elbow", label: "右肘", tri: [P.R_SHOULDER, P.R_ELBOW, P.R_WRIST] },
  { key: "L_knee", label: "左膝", tri: [P.L_HIP, P.L_KNEE, P.L_ANKLE] },
  { key: "R_knee", label: "右膝", tri: [P.R_HIP, P.R_KNEE, P.R_ANKLE] },
  { key: "L_shoulder", label: "左肩", tri: [P.L_HIP, P.L_SHOULDER, P.L_ELBOW] },
  { key: "R_shoulder", label: "右肩", tri: [P.R_HIP, P.R_SHOULDER, P.R_ELBOW] },
  { key: "L_hip", label: "左髋", tri: [P.L_SHOULDER, P.L_HIP, P.L_KNEE] },
  { key: "R_hip", label: "右髋", tri: [P.R_SHOULDER, P.R_HIP, P.R_KNEE] },
];
const BODY_IDX = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

// ---- DOM ----
const $ = (id) => document.getElementById(id);
const stagePill = $("stagePill");
const tplInput = $("tplInput");
const tplPreview = $("tplPreview");
const tplImg = $("tplImg");
const tplCanvas = $("tplCanvas");
const tplResult = $("tplResult");
const paramEmpty = $("paramEmpty");
const paramList = $("paramList");
const paramNote = $("paramNote");
const video = $("pgVideo");
const overlay = $("overlay");
const camStatus = $("camStatus");
const guideText = $("guideText");
const matchRing = $("matchRing");
const matchVal = $("matchVal");
const camLoading = $("camLoading");
const camError = $("camError");
const camErrorTitle = $("camErrorTitle");
const camErrorMsg = $("camErrorMsg");
const retryBtn = $("retryBtn");
const shutterHint = $("shutterHint");
const shutterBtn = $("shutterBtn");
const shotModal = $("shotModal");
const shotImg = $("shotImg");
const shotNote = $("shotNote");
const shotDownload = $("shotDownload");
const shotRetake = $("shotRetake");
const toastEl = $("toast");

// ---- 运行状态 ----
let FilesetResolver = null;
let PoseLandmarker = null;
let imageLandmarker = null;
let videoLandmarker = null;
let stream = null;
let track = null;
let rafId = 0;
let lastDetect = 0;
let emaScore = null;
let stableSince = null;
let lastReady = false;
let vibrated = false;
let shotUrl = null;

const tpl = { hasPerson: false, landmarks: null, brightness: null, tone: "neutral", bodyRatio: null };
const brightnessCanvas = document.createElement("canvas");
brightnessCanvas.width = 32;
brightnessCanvas.height = 32;
const bctx = brightnessCanvas.getContext("2d", { willReadFrequently: true });
const overlayCtx = overlay.getContext("2d");

// ---- 工具 ----
function setStage(kind, text) {
  stagePill.className = "stage-pill " + kind;
  stagePill.textContent = text;
}
function toast(msg, ms = 2200) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toastEl.classList.remove("show"), ms);
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function dist2d(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function angleAt(a, b, c) {
  const abx = a.x - b.x, aby = a.y - b.y, cbx = c.x - b.x, cby = c.y - b.y;
  const dot = abx * cbx + aby * cby;
  const mag = Math.hypot(abx, aby) * Math.hypot(cbx, cby);
  if (!mag) return 0;
  return Math.acos(clamp(dot / mag, -1, 1)) * 180 / Math.PI;
}
function visibilityOf(lm) {
  let sum = 0;
  for (const i of BODY_IDX) sum += lm[i] && lm[i].visibility != null ? lm[i].visibility : 1;
  return sum / BODY_IDX.length;
}

// ---- 模型加载 ----
async function loadLib() {
  const mod = await import(VISION_URL);
  FilesetResolver = mod.FilesetResolver;
  PoseLandmarker = mod.PoseLandmarker;
}
async function loadModels() {
  const vision = await FilesetResolver.forVisionTasks(WASM_URL);
  const base = { modelAssetPath: MODEL_URL, delegate: "CPU" };
  const common = {
    baseOptions: base, numPoses: 1,
    minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  };
  imageLandmarker = await PoseLandmarker.createFromOptions(vision, { ...common, runningMode: "IMAGE" });
  videoLandmarker = await PoseLandmarker.createFromOptions(vision, { ...common, runningMode: "VIDEO" });
}

// ---- 相机 ----
async function startCamera() {
  const constraints = {
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
  };
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    if (err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
    } else {
      throw err;
    }
  }
  track = stream.getVideoTracks()[0];
  video.srcObject = stream;
  await video.play().catch(() => {});
  await new Promise((resolve) => {
    if (video.videoWidth) return resolve();
    const done = () => resolve();
    video.addEventListener("loadedmetadata", done, { once: true });
    setTimeout(done, 2500);
  });
  overlay.width = video.videoWidth || 1280;
  overlay.height = video.videoHeight || 720;
}
function stopCamera() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; track = null; }
  if (video) video.srcObject = null;
}
function cameraErrorText(err) {
  const name = err && err.name;
  if (name === "NotAllowedError" || name === "SecurityError") {
    return { title: "没有相机权限", msg: "请在浏览器地址栏允许使用相机，然后点重试。" };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return { title: "没找到相机", msg: "这台设备上没检测到可用的相机。" };
  }
  if (name === "NotReadableError") {
    return { title: "相机被占用", msg: "相机可能被其他程序占用，关掉后再点重试。" };
  }
  return { title: "相机打不开", msg: "请检查设备后点重试。" };
}

// ---- 模板分析 ----
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve({ img, url }); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image-decode")); };
    img.src = url;
  });
}
function imageStats(img) {
  const c = document.createElement("canvas");
  const w = 40, h = Math.max(1, Math.round(40 * img.naturalHeight / img.naturalWidth));
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  let lum = 0, rs = 0, bs = 0, n = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    lum += 0.299 * r + 0.587 * g + 0.114 * b;
    rs += r; bs += b; n++;
  }
  return { lum: lum / n, r: rs / n, b: bs / n };
}
function drawSkeleton(canvas, ctx, lm, color) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!lm) return;
  const W = canvas.width, H = canvas.height;
  ctx.lineWidth = Math.max(2, W / 220);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  for (const [a, b] of POSE_CONNECTIONS) {
    const pa = lm[a], pb = lm[b];
    if (!pa || !pb) continue;
    if ((pa.visibility ?? 1) < 0.3 || (pb.visibility ?? 1) < 0.3) continue;
    ctx.beginPath();
    ctx.moveTo(pa.x * W, pa.y * H);
    ctx.lineTo(pb.x * W, pb.y * H);
    ctx.stroke();
  }
  for (const i of BODY_IDX) {
    const p = lm[i];
    if (!p || (p.visibility ?? 1) < 0.3) continue;
    ctx.beginPath();
    ctx.arc(p.x * W, p.y * H, Math.max(2, W / 180), 0, Math.PI * 2);
    ctx.fill();
  }
}
function bodyRatioOf(lm) {
  let minY = 1, maxY = 0, minX = 1, maxX = 0;
  for (const i of BODY_IDX) {
    const p = lm[i];
    if (!p || (p.visibility ?? 1) < 0.3) continue;
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
  }
  if (maxY <= minY) return null;
  return { hRatio: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

async function analyzeTemplate(img) {
  resetTiming();
  emaScore = null;
  tplImg.src = img.src;
  tplPreview.classList.remove("hidden");
  tplResult.innerHTML = "正在分析模板…";
  // 亮度与色调
  const stats = imageStats(img);
  tpl.brightness = stats.lum;
  tpl.tone = stats.r > stats.b + 6 ? "warm" : (stats.b > stats.r + 6 ? "cool" : "neutral");
  // 姿态检测
  let lm = null;
  let detectFailed = false;
  if (imageLandmarker) {
    try {
      const res = imageLandmarker.detect(img);
      lm = res && res.landmarks && res.landmarks[0] ? res.landmarks[0] : null;
    } catch (_) { detectFailed = true; lm = null; }
  }
  if (detectFailed) {
    tpl.hasPerson = false;
    tpl.landmarks = null;
    tplResult.innerHTML = `<b class="warn">模板分析没成功</b><br>请换一张更清晰、人物完整的照片再试。`;
    buildParamAdvice();
    return;
  }
  tpl.landmarks = lm;
  tpl.hasPerson = !!lm;
  const ratio = lm ? bodyRatioOf(lm) : null;
  tpl.bodyRatio = ratio ? ratio.hRatio : null;
  // 画模板骨架
  const cw = Math.min(img.naturalWidth || 360, 720);
  const ch = Math.round(cw * (img.naturalHeight || 480) / (img.naturalWidth || 360));
  tplCanvas.width = cw; tplCanvas.height = ch;
  drawSkeleton(tplCanvas, tplCanvas.getContext("2d"), lm, "rgba(53,208,127,0.95)");
  updateTemplateResult();
  buildParamAdvice();
  await startLoopIfPossible();
}

function updateTemplateResult() {
  const toneText = tpl.tone === "warm" ? "偏暖" : tpl.tone === "cool" ? "偏冷" : "中性";
  const brightText = tpl.brightness == null ? "未知"
    : tpl.brightness >= 165 ? "偏亮" : tpl.brightness <= 95 ? "偏暗" : "适中";
  if (tpl.hasPerson) {
    tplResult.innerHTML = `<b>已识别到人物</b><br>色调${toneText} · 明暗${brightText}<br>` +
      `右侧画面会对照这张模板的姿势给提示。`;
  } else {
    tplResult.innerHTML = `<b class="warn">模板未检测到人物</b><br>只能提供构图 / 光线建议，不做姿势对照。<br>` +
      `色调${toneText} · 明暗${brightText}`;
  }
}

// ---- 参数建议 ----
function pickFocusMode(caps) {
  const list = caps.focusMode || [];
  if (list.includes("continuous")) return "continuous";
  if (list.includes("single-shot")) return "single-shot";
  return null;
}
function pickWhiteBalanceMode(caps) {
  const list = caps.whiteBalanceMode || [];
  if (list.includes("continuous")) return "continuous";
  return null;
}
function buildParamAdvice() {
  paramEmpty.classList.add("hidden");
  paramList.classList.remove("hidden");
  paramNote.classList.remove("hidden");
  const caps = track && typeof track.getCapabilities === "function" ? track.getCapabilities() : {};
  const b = tpl.brightness;
  let evRec = 0, evBasis = "模板明暗适中，保持默认曝光";
  if (b != null && b >= 165) { evRec = -0.7; evBasis = "模板偏亮，稍降曝光避免高光过曝"; }
  else if (b != null && b <= 95) { evRec = 0.5; evBasis = "模板偏暗，稍加曝光让人脸更亮"; }

  const items = [];

  // 曝光补偿
  const evCap = caps.exposureCompensation;
  if (evCap && typeof evCap.min === "number") {
    const val = clamp(evRec, evCap.min, evCap.max);
    items.push({
      key: "exposureCompensation", name: "曝光补偿",
      rec: `${val > 0 ? "+" : ""}${val.toFixed(1)} EV`, basis: evBasis,
      writable: true, applyValue: val, verifyKey: "exposureCompensation", unit: "EV",
    });
  } else {
    items.push({
      key: "exposureCompensation", name: "曝光补偿",
      rec: `${evRec > 0 ? "+" : ""}${evRec.toFixed(1)} EV`, basis: evBasis,
      writable: false,
    });
  }

  // ISO
  const isoCap = caps.iso;
  const isoRec = (b != null && b <= 95) || tpl.tone === "cool" ? "400–800" : "100–200";
  if (isoCap && typeof isoCap.min === "number" && isoCap.max <= 6400) {
    const iv = clamp((b != null && b <= 95) ? 400 : 200, isoCap.min, isoCap.max);
    items.push({ key: "iso", name: "ISO", rec: String(Math.round(iv)), basis: "暗处适当提高 ISO 保证亮度", writable: false });
  } else {
    items.push({ key: "iso", name: "ISO", rec: isoRec, basis: "暗处适当提高 ISO，亮处用低 ISO 更干净", writable: false });
  }

  // 快门
  items.push({
    key: "exposureTime", name: "快门", rec: tpl.hasPerson ? "1/125 秒" : "1/60 秒",
    basis: tpl.hasPerson ? "拍人像用较快快门，减少走动糊片" : "手持稳定用不低于 1/60 秒", writable: false,
  });

  // 光圈
  items.push({
    key: "aperture", name: "光圈", rec: tpl.hasPerson ? "f/1.8（虚化背景）" : "f/4 以上（都清晰）",
    basis: tpl.hasPerson ? "大光圈突出人物" : "收小光圈让前后景都清楚", writable: false,
  });

  // 白平衡
  const wbModes = caps.whiteBalanceMode || [];
  const wbMode = pickWhiteBalanceMode(caps);
  const wbRec = tpl.tone === "warm" ? "偏暖（约 5000K）" : tpl.tone === "cool" ? "偏冷（约 6500K）" : "自动";
  if (wbMode) {
    items.push({ key: "whiteBalanceMode", name: "白平衡", rec: wbRec, basis: "跟着模板色调走，画面更接近", writable: true, applyValue: wbMode, verifyKey: "whiteBalanceMode" });
  } else {
    items.push({ key: "whiteBalanceMode", name: "白平衡", rec: wbRec, basis: "跟着模板色调走，画面更接近", writable: false });
  }

  // 对焦
  const fModes = caps.focusMode || [];
  const fMode = pickFocusMode(caps);
  if (fMode) {
    items.push({ key: "focusMode", name: "对焦", rec: tpl.hasPerson ? "连续对焦 · 对准人脸" : "单次对焦", basis: "人物会动，连续对焦更稳", writable: true, applyValue: fMode, verifyKey: "focusMode" });
  } else {
    items.push({ key: "focusMode", name: "对焦", rec: tpl.hasPerson ? "对准人脸，轻点屏幕" : "对准主体，轻点屏幕", basis: "拍人像优先把焦点放在脸上", writable: false });
  }

  renderParamList(items, wbModes, fModes);
}
function renderParamList(items) {
  paramList.innerHTML = "";
  for (const it of items) {
    const el = document.createElement("div");
    el.className = "param-item";
    const head = document.createElement("div");
    head.className = "pi-head";
    head.innerHTML = `<span class="pi-name">${it.name}</span><span class="pi-rec">${it.rec}</span>`;
    const basis = document.createElement("div");
    basis.className = "pi-basis";
    basis.textContent = it.basis;
    const state = document.createElement("span");
    state.className = "pi-state " + (it.writable ? "write" : "manual");
    state.textContent = it.writable ? "可一键写入" : "本设备/浏览器不支持自动写入，按建议手动设置";
    el.appendChild(head);
    el.appendChild(basis);
    el.appendChild(state);
    if (it.writable) {
      const btn = document.createElement("button");
      btn.className = "pi-apply";
      btn.textContent = "应用建议";
      btn.addEventListener("click", () => applyAdvice(it, btn));
      el.appendChild(btn);
    }
    paramList.appendChild(el);
  }
}
async function applyAdvice(item, btn) {
  if (!track) { toast("相机还没准备好，稍后再试"); return; }
  btn.disabled = true;
  btn.textContent = "正在设置…";
  const constraints = { advanced: [{}] };
  constraints.advanced[0][item.key] = item.applyValue;
  try {
    await track.applyConstraints(constraints);
    const settings = typeof track.getSettings === "function" ? track.getSettings() : {};
    const actual = settings[item.verifyKey];
    const ok = item.verifyKey === "exposureCompensation"
      ? (typeof actual === "number" && Math.abs(actual - item.applyValue) <= 0.34)
      : actual === item.applyValue;
    if (ok) {
      toast(`${item.name}已写入：${formatSetting(item, actual)}`);
      btn.textContent = "已写入";
    } else {
      toast(`${item.name}没写成，按建议手动设置`);
      btn.textContent = "未生效，请手动设置";
      btn.disabled = false;
    }
  } catch (err) {
    toast(`${item.name}没写成，按建议手动设置`);
    btn.textContent = "未生效，请手动设置";
    btn.disabled = false;
  }
}
function formatSetting(item, actual) {
  if (item.verifyKey === "exposureCompensation" && typeof actual === "number") {
    return `${actual > 0 ? "+" : ""}${actual.toFixed(1)} EV`;
  }
  return String(actual);
}

// ---- 实时循环 ----
function startLoopIfPossible() {
  if (rafId) return;
  if (!videoLandmarker || !video.videoWidth) return;
  camLoading.classList.add("hidden");
  camError.classList.add("hidden");
  setStage("ready", "相机就绪");
  rafId = requestAnimationFrame(loop);
}
function loop() {
  rafId = requestAnimationFrame(loop);
  if (!videoLandmarker || video.readyState < 2) return;
  const now = performance.now();
  if (now - lastDetect < 1000 / CONFIG.DETECT_FPS) return;
  lastDetect = now;
  let res;
  try { res = videoLandmarker.detectForVideo(video, now); } catch (_) { return; }
  const lm = res && res.landmarks && res.landmarks[0] ? res.landmarks[0] : null;
  const light = liveBrightness();
  if (lm) processLive(lm, light);
  else noPersonState(light);
}

function liveBrightness() {
  try {
    bctx.drawImage(video, 0, 0, brightnessCanvas.width, brightnessCanvas.height);
    const d = bctx.getImageData(0, 0, brightnessCanvas.width, brightnessCanvas.height).data;
    let sum = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; }
    return sum / n;
  } catch (_) { return null; }
}

function comparePose(target, live) {
  const vis = visibilityOf(live);
  if (vis < CONFIG.MIN_VISIBILITY) return { valid: false, vis };
  let sum = 0, count = 0, max = null;
  for (const j of ANGLE_JOINTS) {
    const [a, b, c] = j.tri;
    if (!live[a] || !live[b] || !live[c] || !target[a] || !target[b] || !target[c]) continue;
    const al = angleAt(live[a], live[b], live[c]);
    const at = angleAt(target[a], target[b], target[c]);
    const diff = Math.abs(al - at);
    const s = clamp(100 - diff * 1.6, 0, 100);
    sum += s; count++;
    if (!max || diff > max.diff) max = { key: j.key, label: j.label, diff, liveAngle: al, tplAngle: at };
  }
  if (!count) return { valid: false, vis };
  return { valid: true, score: sum / count, max, vis };
}

function compositionScore(cx, cy) {
  const dx = cx - 0.5, dy = cy - 0.5;
  const s = clamp(100 - (Math.abs(dx) + Math.abs(dy)) * 250, 0, 100);
  return { score: s, dx, dy };
}
function positionScore(hRatio) {
  if (tpl.bodyRatio == null) return { score: 80, drift: 0 };
  const drift = hRatio - tpl.bodyRatio;
  const s = clamp(100 - Math.abs(drift) / Math.max(tpl.bodyRatio, 0.25) * 110, 0, 100);
  return { score: s, drift };
}
function lightingScore(lum) {
  if (lum == null) return { score: 70, text: "" };
  if (lum < CONFIG.BRIGHT_DARK) {
    return { score: clamp(100 - (CONFIG.BRIGHT_DARK - lum) * 2, 20, 100), text: "光线偏暗，找个亮一点的地方" };
  }
  if (lum > CONFIG.BRIGHT_BRIGHT) {
    return { score: clamp(100 - (lum - CONFIG.BRIGHT_BRIGHT) * 2, 20, 100), text: "光线偏亮，往里躲一点光" };
  }
  return { score: 100, text: "光线合适" };
}

function processLive(lm, lum) {
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  drawSkeleton(overlay, overlayCtx, lm, "rgba(91,140,255,0.95)");
  const ratio = bodyRatioOf(lm);
  const comp = ratio ? compositionScore(ratio.cx, ratio.cy) : { score: 60, dx: 0, dy: 0 };
  const pos = ratio ? positionScore(ratio.hRatio) : { score: 70, drift: 0 };
  const light = lightingScore(lum);

  let total = null;
  let poseValid = false;
  let poseResult = null;
  let weights;
  if (tpl.hasPerson && tpl.landmarks) {
    poseResult = comparePose(tpl.landmarks, lm);
    poseValid = poseResult.valid;
    weights = CONFIG.WEIGHTS_PERSON;
    if (poseValid) {
      total = (poseResult.score * weights.pose + comp.score * weights.composition +
        pos.score * weights.position + light.score * weights.lighting) / 100;
    }
  } else {
    weights = CONFIG.WEIGHTS_NO_POSE;
    total = (comp.score * weights.composition + pos.score * weights.position + light.score * weights.lighting) / 100;
    poseValid = true;
  }

  updateMatchRing(total, poseValid);
  setGuide(buildGuidance({ comp, pos, light, poseResult, poseValid, total }));

  if (total != null && poseValid) {
    emaScore = emaScore == null ? total : emaScore + CONFIG.EMA_ALPHA * (total - emaScore);
    judgeTiming(emaScore);
  } else {
    resetTiming();
    camStatus.textContent = poseResult && !poseValid ? "没法稳定识别，靠近或改善光线" : "画面移动中";
    shutterHint.textContent = "再等等";
  }
}

function buildGuidance({ comp, pos, light, poseResult, poseValid, total }) {
  const tips = [];
  // 构图
  if (comp.dx < -CONFIG.COMP_CENTER_TOL) tips.push("人偏左了，往右挪一点");
  else if (comp.dx > CONFIG.COMP_CENTER_TOL) tips.push("人偏右了，往左挪一点");
  if (comp.dy < -CONFIG.COMP_CENTER_TOL) tips.push("人偏上，镜头稍微下压");
  else if (comp.dy > CONFIG.COMP_CENTER_TOL) tips.push("人偏下，镜头稍微抬高");
  // 机位（远近）
  if (pos.drift < -0.12) tips.push("离远了些，靠近一点");
  else if (pos.drift > 0.12) tips.push("太近了，后退半步");
  // 姿态（最大差异驱动）
  if (tpl.hasPerson && poseResult && poseValid && poseResult.max && poseResult.max.diff > 12) {
    tips.push(poseHint(poseResult.max));
  }
  // 光线（异常才提示）
  if (light.text && light.text !== "光线合适") tips.push(light.text);
  if (!tpl.hasPerson) {
    // 无人像模板只保留构图/光线类提示
    const filtered = tips.filter((t) => !t.startsWith("左") && !t.startsWith("右肩") && t.indexOf("肘") < 0 && t.indexOf("膝") < 0);
    if (filtered.length) return filtered.slice(0, 2).join(" · ");
    return "构图和光线都不错，可以拍了";
  }
  if (!tips.length) return "姿势和构图都很接近了";
  return tips.slice(0, 2).join(" · ");
}
function poseHint(max) {
  const more = max.liveAngle < max.tplAngle; // 角度更小 = 更收/更低
  let action;
  if (max.key.includes("shoulder")) action = more ? `${max.label}再抬高一点` : `${max.label}放低一点`;
  else if (max.key.includes("elbow")) action = more ? `${max.label}再弯一点` : `${max.label}向外打开`;
  else if (max.key.includes("knee")) action = more ? `${max.label}再弯一点` : `${max.label}伸直一点`;
  else action = more ? `${max.label}再抬高一点` : `${max.label}收一点`;
  const deg = max.diff > 30 ? "明显" : max.diff > 15 ? "再多一点" : "一点点";
  return `${action}（差约 ${Math.round(max.diff)}°）`;
}
function setGuide(text) { guideText.textContent = text; }

function updateMatchRing(total, valid) {
  if (total == null || !valid) {
    matchVal.textContent = "--";
    matchRing.classList.add("none");
    matchRing.classList.remove("low");
    matchRing.style.setProperty("--p", "0");
    return;
  }
  const rounded = Math.round(total);
  matchVal.textContent = String(rounded);
  matchRing.classList.remove("none");
  matchRing.classList.toggle("low", rounded < CONFIG.NEAR_SCORE);
  matchRing.style.setProperty("--p", String(rounded));
}

function judgeTiming(score) {
  const ready = score >= CONFIG.READY_SCORE;
  const now = performance.now();
  if (ready) {
    if (stableSince == null) stableSince = now;
    const heldMs = now - stableSince;
    if (heldMs >= CONFIG.STABLE_MS) {
      shutterBtn.classList.add("ready");
      camStatus.textContent = "可以拍了";
      shutterHint.textContent = "可以拍了";
      if (!lastReady) triggerHaptic();
      lastReady = true;
    } else {
      shutterBtn.classList.remove("ready");
      camStatus.textContent = "快好了，别动";
      shutterHint.textContent = "再稳一下";
      lastReady = false;
    }
  } else {
    stableSince = null;
    shutterBtn.classList.remove("ready");
    lastReady = false;
    camStatus.textContent = score >= CONFIG.NEAR_SCORE ? "快好了，再调一调" : "继续调整";
    shutterHint.textContent = "再等等";
  }
}
function resetTiming() {
  stableSince = null;
  lastReady = false;
  shutterBtn.classList.remove("ready");
}
function triggerHaptic() {
  if (vibrated) return;
  vibrated = true;
  if (navigator.vibrate) { try { navigator.vibrate(30); } catch (_) {} }
}
function noPersonState(lum) {
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  matchVal.textContent = "--";
  matchRing.classList.add("none");
  matchRing.style.setProperty("--p", "0");
  resetTiming();
  const light = lightingScore(lum);
  camStatus.textContent = "没看到人";
  if (tpl.hasPerson) {
    guideText.textContent = "画面里没检测到人。往里站一点，让全身进画面";
  } else {
    const extra = light.text && light.text !== "光线合适" ? " · " + light.text : "";
    guideText.textContent = "把想拍的画面对准这里" + extra;
  }
  shutterHint.textContent = "再等等";
}

// ---- 拍照 ----
function capture() {
  if (!video.videoWidth) { toast("相机还没准备好"); return; }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
  if (shotUrl) URL.revokeObjectURL(shotUrl);
  shotUrl = dataUrl;
  shotImg.src = dataUrl;
  shotDownload.href = dataUrl;
  const ready = shutterBtn.classList.contains("ready");
  shotNote.textContent = ready ? "在推荐时机拍的，可下载保存。" : "未达到推荐时机，已按你的要求拍下。";
  shotModal.hidden = false;
}

// ---- 事件 ----
tplInput.addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (!/^image\//.test(file.type)) { toast("请选一张图片"); return; }
  if (file.size > 20 * 1024 * 1024) { toast("图片太大了，换一张小一点的"); return; }
  let img;
  let objUrl = null;
  try { ({ img, url: objUrl } = await loadImage(file)); }
  catch (_) { toast("这张图片打不开，换一张试试"); return; }
  if (!imageLandmarker) { toast("姿势识别还在准备，稍等一下再传"); return; }
  const old = tplImg.dataset.objUrl;
  if (old) URL.revokeObjectURL(old);
  tplImg.dataset.objUrl = objUrl;
  await analyzeTemplate(img);
});

retryBtn.addEventListener("click", () => initCameraAndModel());
shutterBtn.addEventListener("click", () => {
  const ready = shutterBtn.classList.contains("ready");
  if (!ready) {
    if (confirm("现在还没达到推荐时机，仍然要拍吗？")) capture();
  } else {
    capture();
  }
});
shotRetake.addEventListener("click", () => { shotModal.hidden = true; });
shotModal.addEventListener("click", (e) => { if (e.target === shotModal) shotModal.hidden = true; });
window.addEventListener("pagehide", stopCamera);
window.addEventListener("beforeunload", stopCamera);
document.addEventListener("visibilitychange", () => {
  if (document.hidden && rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  else if (!document.hidden && videoLandmarker && video.videoWidth && !rafId) { rafId = requestAnimationFrame(loop); }
});

// ---- 启动 ----
async function initCameraAndModel() {
  camLoading.classList.remove("hidden");
  camError.classList.add("hidden");
  setStage("loading", "准备中…");
  camStatus.textContent = "正在打开相机…";
  stopCamera();
  try {
    await loadLib();
  } catch (_) {
    showModelError();
    return;
  }
  let modelErr = null;
  let camErr = null;
  await Promise.all([
    loadModels().catch((e) => { modelErr = e; }),
    startCamera().catch((e) => { camErr = e; }),
  ]);
  if (camErr) { showCameraError(camErr); return; }
  if (modelErr) { showModelError(); return; }
  overlay.width = video.videoWidth || 1280;
  overlay.height = video.videoHeight || 720;
  camLoading.classList.add("hidden");
  camError.classList.add("hidden");
  setStage("ready", "相机就绪");
  if (tpl.brightness != null) buildParamAdvice();
  startLoopIfPossible();
}

function showCameraError(err) {
  const info = cameraErrorText(err);
  camLoading.classList.add("hidden");
  camError.classList.remove("hidden");
  camErrorTitle.textContent = info.title;
  camErrorMsg.textContent = info.msg;
  setStage("error", "相机不可用");
}
function showModelError() {
  stopCamera();
  camLoading.classList.add("hidden");
  camError.classList.remove("hidden");
  camErrorTitle.textContent = "姿势识别暂时不可用";
  camErrorMsg.textContent = "没能准备好姿势识别，请检查网络后点重试。";
  setStage("error", "识别不可用");
}

initCameraAndModel();