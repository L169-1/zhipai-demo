/* 智拍 · 网页轻剪编辑器（纯前端，无第三方依赖）
 * 挂载：window.WorkbenchEditor.mount({ container, videoUrl, duration, onExported, onDirtyChange })
 * 返回：{ destroy(), getState(), exportVideo() }
 *
 * 能做：预览播放 + 时间线、裁剪起止、手动字幕、撤销/重做、本地导出 .webm。
 * 全程在用户本机完成，不产生任何积分或计费。
 */
(function () {
  "use strict";

  var VERSION = "1.0.0";
  var MAX_UNDO = 50;          // 撤销栈上限（要求 ≥ 20）
  var MIN_TRIM = 0.3;         // 裁剪区间最短时长（秒）
  var MIN_CAP = 0.3;          // 单条字幕最短时长（秒）
  var MAX_EXPORT_W = 960;     // 导出画布最大宽度，控制体积
  var EXPORT_FPS = 30;

  var uidSeq = 0;
  function nextId(prefix) {
    uidSeq += 1;
    return prefix + "_" + Date.now().toString(36) + "_" + uidSeq;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = sec - m * 60;
    var ss = s.toFixed(1);
    if (s < 10) ss = "0" + ss;
    return (m < 10 ? "0" + m : "" + m) + ":" + ss;
  }

  function num(v, def) {
    var n = parseFloat(v);
    return isFinite(n) ? n : def;
  }

  function cloneCaptions(list) {
    return list.map(function (c) {
      return { id: c.id, text: c.text, start: c.start, end: c.end };
    });
  }

  // 探测浏览器能否在网页里录制视频
  function probeExportSupport() {
    if (typeof window.MediaRecorder === "undefined") {
      return { ok: false, reason: "当前浏览器不支持在网页里导出视频，换用最新版 Chrome / Edge / Safari 打开，或先用手机相册剪一下。" };
    }
    var probeCanvas = document.createElement("canvas");
    if (typeof probeCanvas.captureStream !== "function") {
      return { ok: false, reason: "当前浏览器不支持在网页里导出视频，换用最新版 Chrome / Edge / Safari 打开，或先用手机相册剪一下。" };
    }
    return { ok: true, reason: "" };
  }

  function pickMime() {
    var list = [
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm",
      "video/mp4"
    ];
    if (window.MediaRecorder && typeof MediaRecorder.isTypeSupported === "function") {
      for (var i = 0; i < list.length; i++) {
        if (MediaRecorder.isTypeSupported(list[i])) return list[i];
      }
    }
    return "";
  }

  var TEMPLATE = [
    '<div class="wbe-stage">',
    '  <video class="wbe-video" playsinline preload="metadata"></video>',
    '  <div class="wbe-caption-layer"></div>',
    '  <div class="wbe-mask wbe-loading">正在准备视频…</div>',
    '  <div class="wbe-mask wbe-empty" hidden>',
    '    <div class="wbe-mask-ico">🎞️</div>',
    '    <p class="wbe-mask-title">还没有视频</p>',
    '    <p class="wbe-mask-sub">先选一段视频，再来裁剪加字幕。</p>',
    '  </div>',
    '  <div class="wbe-mask wbe-error" hidden>',
    '    <div class="wbe-mask-ico">⚠️</div>',
    '    <p class="wbe-mask-title">视频没能加载</p>',
    '    <p class="wbe-mask-sub">换个视频，或点下面重试一次。</p>',
    '    <button type="button" class="wbe-retry">重试</button>',
    '  </div>',
    '  <span class="wbe-badge">本地导出 · 不消耗积分</span>',
    '</div>',

    '<div class="wbe-controls">',
    '  <button type="button" class="wbe-play">▶ 播放</button>',
    '  <div class="wbe-clock"><b class="wbe-cur">00:00.0</b> / <span class="wbe-dur">00:00.0</span></div>',
    '  <span class="wbe-loop-hint">只在裁剪区间内循环</span>',
    '</div>',

    '<div class="wbe-section">',
    '  <div class="wbe-section-head"><span>裁剪区间</span></div>',
    '  <div class="wbe-track">',
    '    <div class="wbe-sel"></div>',
    '    <div class="wbe-playhead"></div>',
    '  </div>',
    '  <div class="wbe-ranges">',
    '    <input type="range" class="wbe-range wbe-range-in" min="0" max="1" step="0.1" value="0" aria-label="裁剪起点">',
    '    <input type="range" class="wbe-range wbe-range-out" min="0" max="1" step="0.1" value="1" aria-label="裁剪终点">',
    '  </div>',
    '  <div class="wbe-trim-times">',
    '    <span>起点 <b class="wbe-in-val">00:00.0</b></span>',
    '    <span>终点 <b class="wbe-out-val">00:00.0</b></span>',
    '    <span class="wbe-len">时长 <b class="wbe-len-val">0.0s</b></span>',
    '  </div>',
    '</div>',

    '<div class="wbe-section">',
    '  <div class="wbe-section-head"><span>字幕</span><button type="button" class="wbe-cap-add">＋ 加一条</button></div>',
    '  <div class="wbe-cap-list"></div>',
    '  <p class="wbe-cap-empty">还没有字幕。点「加一条」在当前画面加一条。</p>',
    '</div>',

    '<div class="wbe-actions">',
    '  <button type="button" class="wbe-undo" disabled>↶ 撤销</button>',
    '  <button type="button" class="wbe-redo" disabled>↷ 重做</button>',
    '  <button type="button" class="wbe-export">导出视频</button>',
    '</div>',

    '<div class="wbe-export-bar" hidden>',
    '  <div class="wbe-export-track"><i></i></div>',
    '  <div class="wbe-export-text">正在导出 0%</div>',
    '</div>',

    '<div class="wbe-note">字幕和裁剪都在你手机上完成，导出是 .webm 文件，全程不消耗积分。</div>'
  ].join("\n");

  function mount(options) {
    options = options || {};
    var container = options.container;
    if (typeof container === "string") container = document.querySelector(container);
    if (!container || !container.appendChild) {
      throw new Error("WorkbenchEditor.mount 需要一个可挂载的容器元素。");
    }

    var onExported = typeof options.onExported === "function" ? options.onExported : null;
    var onDirtyChange = typeof options.onDirtyChange === "function" ? options.onDirtyChange : null;
    var videoUrl = typeof options.videoUrl === "string" ? options.videoUrl : "";
    var seedDuration = num(options.duration, 0);

    // ---------- 状态 ----------
    var state = {
      trimStart: 0,
      trimEnd: seedDuration > 0 ? seedDuration : 0,
      captions: [],
      exported: false
    };
    var duration = seedDuration > 0 ? seedDuration : 0;
    var trimTouched = false;
    var dirty = false;
    var exporting = false;

    var undoStack = [];
    var redoStack = [];

    var destroyed = false;
    var hasVideo = !!videoUrl;
    var videoReady = false;
    var playing = false;
    var rafId = 0;
    var recorder = null;
    var createdUrls = [];
    var listeners = [];

    // ---------- DOM ----------
    container.innerHTML = "";
    var root = document.createElement("div");
    root.className = "wbe";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "视频剪辑");
    root.innerHTML = TEMPLATE;
    container.appendChild(root);

    function q(sel) { return root.querySelector(sel); }
    var video = q(".wbe-video");
    var capLayer = q(".wbe-caption-layer");
    var maskLoading = q(".wbe-loading");
    var maskEmpty = q(".wbe-empty");
    var maskError = q(".wbe-error");
    var btnRetry = q(".wbe-retry");
    var btnPlay = q(".wbe-play");
    var elCur = q(".wbe-cur");
    var elDur = q(".wbe-dur");
    var elTrack = q(".wbe-track");
    var elSel = q(".wbe-sel");
    var elPlayhead = q(".wbe-playhead");
    var rangeIn = q(".wbe-range-in");
    var rangeOut = q(".wbe-range-out");
    var elInVal = q(".wbe-in-val");
    var elOutVal = q(".wbe-out-val");
    var elLenVal = q(".wbe-len-val");
    var capList = q(".wbe-cap-list");
    var capEmpty = q(".wbe-cap-empty");
    var btnCapAdd = q(".wbe-cap-add");
    var btnUndo = q(".wbe-undo");
    var btnRedo = q(".wbe-redo");
    var btnExport = q(".wbe-export");
    var exportBar = q(".wbe-export-bar");
    var exportFill = q(".wbe-export-track i");
    var exportText = q(".wbe-export-text");

    function on(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      listeners.push({ target: target, type: type, fn: fn, opts: opts });
    }
    function offAll() {
      for (var i = 0; i < listeners.length; i++) {
        var L = listeners[i];
        try { L.target.removeEventListener(L.type, L.fn, L.opts); } catch (e) { /* 忽略 */ }
      }
      listeners.length = 0;
    }

    // ---------- 历史 ----------
    function snapshot() {
      return {
        trimStart: state.trimStart,
        trimEnd: state.trimEnd,
        captions: cloneCaptions(state.captions),
        exported: state.exported
      };
    }
    function restore(snap) {
      state.trimStart = snap.trimStart;
      state.trimEnd = snap.trimEnd;
      state.captions = cloneCaptions(snap.captions);
      state.exported = snap.exported;
    }
    function pushHistory() {
      undoStack.push(snapshot());
      if (undoStack.length > MAX_UNDO) undoStack.shift();
      redoStack.length = 0;
    }
    function undo() {
      if (!undoStack.length) return;
      redoStack.push(snapshot());
      restore(undoStack.pop());
      afterHistoryChange();
    }
    function redo() {
      if (!redoStack.length) return;
      undoStack.push(snapshot());
      restore(redoStack.pop());
      afterHistoryChange();
    }
    function afterHistoryChange() {
      setDirty(true);
      renderAll();
      syncPlaybackWindow();
    }

    // ---------- dirty ----------
    function setDirty(v) {
      if (dirty === v) return;
      dirty = v;
      if (onDirtyChange) {
        try { onDirtyChange(v); } catch (e) { /* 宿主异常不打断编辑器 */ }
      }
    }

    // ---------- 渲染 ----------
    function updateUndoRedo() {
      btnUndo.disabled = undoStack.length === 0;
      btnRedo.disabled = redoStack.length === 0;
    }

    function renderTrimVisual(startT, endT) {
      var d = duration > 0 ? duration : 1;
      var left = clamp(startT / d, 0, 1) * 100;
      var right = clamp(endT / d, 0, 1) * 100;
      elSel.style.left = left + "%";
      elSel.style.width = Math.max(0, right - left) + "%";
      elInVal.textContent = fmtTime(startT);
      elOutVal.textContent = fmtTime(endT);
      elLenVal.textContent = Math.max(0, endT - startT).toFixed(1) + "s";
    }

    function renderTrim() {
      var d = duration > 0 ? duration : 1;
      rangeIn.min = 0; rangeIn.max = d;
      rangeOut.min = 0; rangeOut.max = d;
      rangeIn.value = state.trimStart;
      rangeOut.value = state.trimEnd;
      rangeIn.step = d > 60 ? 0.1 : 0.1;
      rangeOut.step = 0.1;
      renderTrimVisual(state.trimStart, state.trimEnd);
      elDur.textContent = fmtTime(d);
    }

    function renderCaptions() {
      capList.innerHTML = "";
      if (!state.captions.length) {
        capEmpty.hidden = false;
        return;
      }
      capEmpty.hidden = true;
      for (var i = 0; i < state.captions.length; i++) {
        capList.appendChild(buildCaptionRow(state.captions[i], i));
      }
    }

    function buildCaptionRow(cap, index) {
      var row = document.createElement("div");
      row.className = "wbe-cap";
      row.setAttribute("data-id", cap.id);

      var head = document.createElement("div");
      head.className = "wbe-cap-head";
      var idx = document.createElement("span");
      idx.className = "wbe-cap-idx";
      idx.textContent = "#" + (index + 1);
      var del = document.createElement("button");
      del.type = "button";
      del.className = "wbe-cap-del";
      del.textContent = "删除";
      head.appendChild(idx);
      head.appendChild(del);

      var text = document.createElement("input");
      text.type = "text";
      text.className = "wbe-cap-text";
      text.placeholder = "字幕内容";
      text.maxLength = 200;
      text.value = cap.text;

      var times = document.createElement("div");
      times.className = "wbe-cap-times";
      var labelS = document.createElement("label");
      labelS.className = "wbe-cap-field";
      labelS.appendChild(document.createTextNode("开始"));
      var start = document.createElement("input");
      start.type = "number";
      start.className = "wbe-cap-start";
      start.step = "0.1";
      start.min = "0";
      start.value = cap.start.toFixed(1);
      labelS.appendChild(start);
      labelS.appendChild(document.createTextNode("秒"));

      var labelE = document.createElement("label");
      labelE.className = "wbe-cap-field";
      labelE.appendChild(document.createTextNode("结束"));
      var end = document.createElement("input");
      end.type = "number";
      end.className = "wbe-cap-end";
      end.step = "0.1";
      end.min = "0";
      end.value = cap.end.toFixed(1);
      labelE.appendChild(end);
      labelE.appendChild(document.createTextNode("秒"));

      times.appendChild(labelS);
      times.appendChild(labelE);

      row.appendChild(head);
      row.appendChild(text);
      row.appendChild(times);

      del.addEventListener("click", function () {
        removeCaption(cap.id);
      });
      text.addEventListener("change", function () {
        var v = text.value.slice(0, 200);
        if (v === findCap(cap.id).text) return;
        pushHistory();
        findCap(cap.id).text = v;
        setDirty(true);
        refreshOverlay();
      });
      start.addEventListener("change", function () {
        applyCaptionRange(cap.id, num(start.value, cap.start), null, start, end);
      });
      end.addEventListener("change", function () {
        applyCaptionRange(cap.id, null, num(end.value, cap.end), start, end);
      });

      return row;
    }

    function findCap(id) {
      for (var i = 0; i < state.captions.length; i++) {
        if (state.captions[i].id === id) return state.captions[i];
      }
      return null;
    }

    function applyCaptionRange(id, newStart, newEnd, startInput, endInput) {
      var cap = findCap(id);
      if (!cap) return;
      var d = duration > 0 ? duration : cap.end;
      var s = newStart == null ? cap.start : clamp(newStart, 0, d);
      var e = newEnd == null ? cap.end : clamp(newEnd, 0, d);
      if (e - s < MIN_CAP) {
        if (newStart != null) s = clamp(e - MIN_CAP, 0, d); // 拖起点太小 → 卡住终点
        else e = clamp(s + MIN_CAP, 0, d);                  // 拖终点太小 → 往后推
      }
      if (e > d) { e = d; if (e - s < MIN_CAP) s = Math.max(0, e - MIN_CAP); }
      if (s < 0) { s = 0; if (e - s < MIN_CAP) e = Math.min(d, s + MIN_CAP); }
      // 写回输入框（处理越界/非法输入）
      startInput.value = s.toFixed(1);
      endInput.value = e.toFixed(1);
      if (Math.abs(s - cap.start) < 1e-6 && Math.abs(e - cap.end) < 1e-6) return;
      pushHistory();
      cap.start = s;
      cap.end = e;
      setDirty(true);
      refreshOverlay();
    }

    function renderAll() {
      renderTrim();
      renderCaptions();
      updateUndoRedo();
    }

    // ---------- 播放窗口 ----------
    function syncPlaybackWindow() {
      if (!videoReady || exporting) return;
      var t = video.currentTime;
      if (t < state.trimStart - 0.05) video.currentTime = state.trimStart;
      else if (t > state.trimEnd + 0.05) video.currentTime = state.trimStart;
    }

    function startLoop() {
      if (rafId) return;
      rafId = requestAnimationFrame(tick);
    }
    function stopLoop() {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }
    function tick() {
      if (destroyed) return;
      if (exporting) { rafId = 0; return; }
      var t = video.currentTime;
      if (playing && videoReady) {
        if (state.trimEnd > state.trimStart && t >= state.trimEnd - 0.03) {
          video.currentTime = state.trimStart;
          t = state.trimStart;
        } else if (t < state.trimStart - 0.05) {
          video.currentTime = state.trimStart;
          t = state.trimStart;
        }
      }
      updatePlayhead(t);
      refreshOverlay();
      rafId = requestAnimationFrame(tick);
    }

    function updatePlayhead(t) {
      var d = duration > 0 ? duration : 1;
      elPlayhead.style.left = (clamp(t / d, 0, 1) * 100) + "%";
      elCur.textContent = fmtTime(t);
    }

    function activeCaption(t) {
      for (var i = 0; i < state.captions.length; i++) {
        var c = state.captions[i];
        if (c.text && t >= c.start && t < c.end) return c;
      }
      return null;
    }
    function refreshOverlay() {
      var c = activeCaption(video.currentTime);
      if (c) {
        capLayer.textContent = c.text;
        capLayer.hidden = false;
      } else {
        capLayer.textContent = "";
        capLayer.hidden = true;
      }
    }

    // ---------- 控制 ----------
    function togglePlay() {
      if (!videoReady) return;
      if (video.paused) {
        if (video.currentTime < state.trimStart || video.currentTime >= state.trimEnd) {
          video.currentTime = state.trimStart;
        }
        var p = video.play();
        if (p && typeof p.catch === "function") p.catch(function () { /* 被拦截则忽略 */ });
      } else {
        video.pause();
      }
    }

    on(btnPlay, "click", togglePlay);
    on(video, "play", function () {
      playing = true;
      btnPlay.textContent = "⏸ 暂停";
      startLoop();
    });
    on(video, "pause", function () {
      playing = false;
      btnPlay.textContent = "▶ 播放";
      stopLoop();
      updatePlayhead(video.currentTime);
      refreshOverlay();
    });

    // 裁剪滑杆：input 只动视觉，change 才入栈
    function onRangeInput(isStart) {
      var s = num(isStart ? rangeIn.value : state.trimStart, state.trimStart);
      var e = num(isStart ? state.trimEnd : rangeOut.value, state.trimEnd);
      if (isStart) s = Math.min(s, e - MIN_TRIM);
      else e = Math.max(e, s + MIN_TRIM);
      s = clamp(s, 0, duration);
      e = clamp(e, 0, duration);
      renderTrimVisual(s, e);
    }
    function onRangeCommit(isStart) {
      var s = num(isStart ? rangeIn.value : state.trimStart, state.trimStart);
      var e = num(isStart ? state.trimEnd : rangeOut.value, state.trimEnd);
      if (isStart) s = Math.min(s, e - MIN_TRIM);
      else e = Math.max(e, s + MIN_TRIM);
      s = clamp(s, 0, duration);
      e = clamp(e, 0, duration);
      if (Math.abs(s - state.trimStart) < 1e-6 && Math.abs(e - state.trimEnd) < 1e-6) {
        renderTrim();
        return;
      }
      pushHistory();
      state.trimStart = s;
      state.trimEnd = e;
      trimTouched = true;
      setDirty(true);
      renderTrim();
      syncPlaybackWindow();
    }
    on(rangeIn, "input", function () { onRangeInput(true); });
    on(rangeOut, "input", function () { onRangeInput(false); });
    on(rangeIn, "change", function () { onRangeCommit(true); });
    on(rangeOut, "change", function () { onRangeCommit(false); });

    // 点时间线跳转
    on(elTrack, "click", function (ev) {
      if (!videoReady || duration <= 0) return;
      var rect = elTrack.getBoundingClientRect();
      var ratio = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      var t = ratio * duration;
      video.currentTime = t;
      updatePlayhead(t);
      refreshOverlay();
    });

    // 字幕增删
    on(btnCapAdd, "click", function () {
      if (!videoReady) return;
      var base = clamp(video.currentTime, 0, Math.max(0, duration - MIN_CAP));
      var startT = base;
      var endT = Math.min(duration, base + 2);
      if (endT - startT < MIN_CAP) { endT = Math.min(duration, startT + MIN_CAP); }
      pushHistory();
      state.captions.push({
        id: nextId("cap"),
        text: "",
        start: startT,
        end: endT
      });
      setDirty(true);
      renderCaptions();
      updateUndoRedo();
      // 聚焦到新字幕文本框
      var rows = capList.querySelectorAll(".wbe-cap");
      var last = rows[rows.length - 1];
      if (last) {
        var input = last.querySelector(".wbe-cap-text");
        if (input) input.focus();
      }
    });

    function removeCaption(id) {
      var idx = -1;
      for (var i = 0; i < state.captions.length; i++) {
        if (state.captions[i].id === id) { idx = i; break; }
      }
      if (idx < 0) return;
      pushHistory();
      state.captions.splice(idx, 1);
      setDirty(true);
      renderCaptions();
      updateUndoRedo();
    }

    on(btnUndo, "click", undo);
    on(btnRedo, "click", redo);

    // ---------- 视频加载 ----------
    function showMask(which) {
      maskLoading.hidden = which !== "loading";
      maskEmpty.hidden = which !== "empty";
      maskError.hidden = which !== "error";
    }

    function loadVideo() {
      if (!hasVideo) {
        showMask("empty");
        videoReady = false;
        return;
      }
      showMask("loading");
      videoReady = false;
      try {
        video.src = videoUrl;
        video.load();
      } catch (e) {
        showMask("error");
      }
    }

    on(video, "loadedmetadata", function () {
      if (destroyed) return;
      var d = num(video.duration, 0);
      if (d > 0) {
        duration = d;
        if (!trimTouched) { state.trimStart = 0; state.trimEnd = d; }
        else {
          state.trimStart = clamp(state.trimStart, 0, d);
          state.trimEnd = clamp(state.trimEnd, state.trimStart + MIN_TRIM, d);
        }
      }
      videoReady = true;
      showMask("none");
      renderAll();
      updatePlayhead(video.currentTime);
      refreshOverlay();
    });
    on(video, "error", function () {
      if (destroyed) return;
      videoReady = false;
      showMask("error");
    });
    on(btnRetry, "click", function () {
      // 先回到错误态之外，再重新加载
      try { video.removeAttribute("src"); video.load(); } catch (e) { /* 忽略 */ }
      loadVideo();
    });

    // ---------- 导出 ----------
    function setExportProgress(ratio, label) {
      exportBar.hidden = false;
      var pct = clamp(Math.round(ratio * 100), 0, 100);
      exportFill.style.width = pct + "%";
      exportText.textContent = label || ("正在导出 " + pct + "%");
    }
    function resetExportBar() {
      exportBar.hidden = true;
      exportFill.style.width = "0%";
      exportText.textContent = "正在导出 0%";
    }

    function failExport(message) {
      exporting = false;
      resetExportBar();
      showMask("error");
      // 让错误态展示可读提示
      var sub = maskError.querySelector(".wbe-mask-sub");
      if (sub) sub.textContent = message;
      var title = maskError.querySelector(".wbe-mask-title");
      if (title) title.textContent = "这次没能导出";
      if (btnRetry) btnRetry.textContent = "知道了";
      return Promise.reject(new Error(message));
    }

    function exportVideo() {
      if (exporting) return Promise.resolve();
      if (!hasVideo) {
        return failExport("还没有视频，先选一段视频再来导出。");
      }
      if (!videoReady || duration <= 0) {
        return failExport("视频还没准备好，等它加载完再导出。");
      }
      var support = probeExportSupport();
      if (!support.ok) {
        return failExport(support.reason);
      }

      var startT = state.trimStart;
      var endT = Math.max(state.trimEnd, state.trimStart + MIN_TRIM);
      var span = endT - startT;
      if (span <= 0) {
        return failExport("裁剪区间太短了，把起点和终点拉开一点再导出。");
      }

      var wasPlaying = !video.paused;
      if (wasPlaying) video.pause();
      stopLoop();

      var vw = video.videoWidth || 640;
      var vh = video.videoHeight || 360;
      var scale = Math.min(1, MAX_EXPORT_W / vw);
      var cw = Math.max(2, Math.round((vw * scale) / 2) * 2);
      var ch = Math.max(2, Math.round((vh * scale) / 2) * 2);
      var canvas = document.createElement("canvas");
      canvas.width = cw;
      canvas.height = ch;
      var ctx = canvas.getContext("2d");

      var mime = pickMime();
      var stream;
      try {
        stream = canvas.captureStream(EXPORT_FPS);
      } catch (e) {
        return failExport("当前浏览器不支持在网页里导出视频，换用最新版 Chrome / Edge / Safari 打开，或先用手机相册剪一下。");
      }

      // 合并原始音轨（浏览器支持 video.captureStream 时）
      try {
        if (typeof video.captureStream === "function") {
          var vStream = video.captureStream();
          if (vStream && vStream.getAudioTracks) {
            var ats = vStream.getAudioTracks();
            for (var i = 0; i < ats.length; i++) stream.addTrack(ats[i]);
          }
        }
      } catch (e) { /* 拿不到音轨就只导出画面 */ }

      var chunks = [];
      try {
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (e) {
        return failExport("当前浏览器不支持在网页里导出视频，换用最新版 Chrome / Edge / Safari 打开，或先用手机相册剪一下。");
      }

      exporting = true;
      setExportProgress(0);

      var finished = false;
      var drawRaf = 0;

      function drawCaption(t) {
        var c = activeCaption(t);
        if (!c || !c.text) return;
        var fontSize = Math.round(ch * 0.06) || 20;
        ctx.font = "600 " + fontSize + "px -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        var pad = Math.round(ch * 0.05);
        var maxTextW = cw - pad * 2;
        var text = c.text;
        // 超宽则缩小字号
        var w = ctx.measureText(text).width;
        if (w > maxTextW) {
          var f2 = Math.max(12, Math.floor(fontSize * (maxTextW / w)));
          ctx.font = "600 " + f2 + "px -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
          fontSize = f2;
        }
        var x = cw / 2;
        var y = ch - pad;
        var tw = ctx.measureText(text).width;
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fillRect(x - tw / 2 - 8, y - fontSize - 6, tw + 16, fontSize + 12);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(text, x, y);
      }

      function drawLoop() {
        if (!exporting) return;
        try { ctx.drawImage(video, 0, 0, cw, ch); } catch (e) { /* 帧未就绪时跳过 */ }
        drawCaption(video.currentTime);
        var ratio = clamp((video.currentTime - startT) / span, 0, 1);
        setExportProgress(ratio);
        if (!finished) drawRaf = requestAnimationFrame(drawLoop);
      }

      function finalize() {
        if (finished) return;
        finished = true;
        exporting = false;
        if (drawRaf) { cancelAnimationFrame(drawRaf); drawRaf = 0; }
        try { video.pause(); } catch (e) { /* 忽略 */ }
        try { stream.getTracks().forEach(function (tr) { tr.stop(); }); } catch (e) { /* 忽略 */ }
        setExportProgress(1, "导出完成，正在下载…");
        setTimeout(function () {
          resetExportBar();
          renderAll();
          startLoopIfNeeded();
        }, 900);
      }

      function startLoopIfNeeded() {
        if (!destroyed && !video.paused) startLoop();
      }

      recorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onerror = function () {
        if (recorder && recorder.state !== "inactive") { try { recorder.stop(); } catch (e) { /* 忽略 */ } }
        failExport("导出时出了点问题，请再试一次。");
      };
      recorder.onstop = function () {
        finalize();
        if (!chunks.length) { failExport("这次没有录到内容，请再试一次。"); return; }
        var blob = new Blob(chunks, { type: mime || "video/webm" });
        var url = URL.createObjectURL(blob);
        createdUrls.push(url);
        var ext = (mime && mime.indexOf("mp4") >= 0) ? "mp4" : "webm";
        var a = document.createElement("a");
        a.href = url;
        a.download = "zhipai-clip-" + Date.now() + "." + ext;
        document.body.appendChild(a);
        try { a.click(); } catch (e) { /* 忽略 */ }
        document.body.removeChild(a);
        // 延迟释放，避免下载还没接手就失效
        setTimeout(function () { revokeUrl(url); }, 8000);

        state.exported = true;
        setDirty(false);
        if (onExported) {
          try {
            onExported({ url: url, size: blob.size, type: blob.type, durationSec: span });
          } catch (e) { /* 宿主异常不打断 */ }
        }
      };

      // 播放裁剪区间并绘制
      try {
        video.currentTime = startT;
      } catch (e) { /* 忽略 */ }

      var playPromise = video.play();
      var begin = function () {
        if (destroyed || !exporting) return;
        drawLoop();
        try { recorder.start(); } catch (e) {
          failExport("当前浏览器不支持在网页里导出视频，换用最新版 Chrome / Edge / Safari 打开，或先用手机相册剪一下。");
        }
      };

      function watchEnd() {
        if (!exporting) return;
        if (finished) return;
        if (video.currentTime >= endT - 0.02 || video.ended) {
          if (recorder && recorder.state === "recording") {
            try { recorder.stop(); } catch (e) { /* 忽略 */ }
          }
          return;
        }
        requestAnimationFrame(watchEnd);
      }

      if (playPromise && typeof playPromise.then === "function") {
        playPromise.then(function () { begin(); watchEnd(); }).catch(function () {
          failExport("导出需要播放视频，请在页面里点一下再试。");
        });
      } else {
        begin();
        watchEnd();
      }

      return new Promise(function (resolve, reject) {
        var checkDone = function () {
          if (destroyed) { reject(new Error("编辑器已关闭")); return; }
          if (!exporting && finished) { resolve(); return; }
          setTimeout(checkDone, 200);
        };
        checkDone();
      });
    }

    function revokeUrl(url) {
      for (var i = 0; i < createdUrls.length; i++) {
        if (createdUrls[i] === url) {
          try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
          createdUrls.splice(i, 1);
          return;
        }
      }
    }

    on(btnExport, "click", function () {
      exportVideo().catch(function () { /* 已显示人话，吞掉避免未捕获 */ });
    });

    // ---------- 对外 API ----------
    function getState() {
      return {
        trimStart: state.trimStart,
        trimEnd: state.trimEnd,
        captions: cloneCaptions(state.captions),
        exported: state.exported
      };
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      try { video.pause(); } catch (e) { /* 忽略 */ }
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch (e) { /* 忽略 */ }
      }
      recorder = null;
      offAll();
      try { video.removeAttribute("src"); video.load(); } catch (e) { /* 忽略 */ }
      for (var i = 0; i < createdUrls.length; i++) {
        try { URL.revokeObjectURL(createdUrls[i]); } catch (e) { /* 忽略 */ }
      }
      createdUrls.length = 0;
      container.innerHTML = "";
    }

    // ---------- 启动 ----------
    loadVideo();
    renderAll();

    return {
      destroy: destroy,
      getState: getState,
      exportVideo: exportVideo
    };
  }

  window.WorkbenchEditor = {
    mount: mount,
    version: VERSION
  };
})();