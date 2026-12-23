(() => {
  "use strict";

  const MQTT_BROKER_URL = "wss://broker.hivemq.com:8884/mqtt";
  const TOPIC_SORT = "ecosort/iligan-group1/sort";
  const TOPIC_STATUS = "ecosort/iligan-group1/status";

  const MODEL_URL = "./model/model.json";
  const METADATA_URL = "./model/metadata.json";
  const INPUT_SIZE = 224;
  const MODEL_INPUT_WIDTH = 96;
  const MODEL_INPUT_HEIGHT = 96;
  const ROI_BOX_SCALE = 0.68;
  const CONFIDENCE_THRESHOLD = 0.75;
  const MIN_MARGIN = 0.20;
  const DETECTION_HOLD_MS = 2000;
  const SERVO_OPEN_HOLD_MS = 3000;
  const SERVO_RESET_BUFFER_MS = 500;
  const COOLDOWN_MS = SERVO_OPEN_HOLD_MS + SERVO_RESET_BUFFER_MS;
  const REARM_BG_FRAMES = 2;
  const INFERENCE_INTERVAL_MS = 200;
  const DIAG_LOG_INTERVAL_MS = 1000;
  const DEFAULT_LABELS = ["background", "non_recyclable", "recyclable"];

  const dom = {
    cam: document.getElementById("cam"),
    espOverlay: document.getElementById("espOverlay"),
    camOverlay: document.getElementById("camOverlay"),
    camMessage: document.getElementById("camMessage"),
    snapCanvas: document.getElementById("snapCanvas"),
    binAlertBanner: document.getElementById("binAlertBanner"),
    binAlertText: document.getElementById("binAlertText"),
    btnDismissAlert: document.getElementById("btnDismissAlert"),
    btnEnableAlerts: document.getElementById("btnEnableAlerts"),
    alertsText: document.getElementById("alertsText"),
    mqttStatus: document.getElementById("mqttStatus"),
    mqttText: document.getElementById("mqttText"),
    tabBtns: document.querySelectorAll(".tab-btn"),
    panelScanner: document.getElementById("panelScanner"),
    panelDataset: document.getElementById("panelDataset"),
    predLabel: document.getElementById("predLabel"),
    predSub: document.getElementById("predSub"),
    btnToggleAutoSort: document.getElementById("btnToggleAutoSort"),
    confirmBanner: document.getElementById("confirmBanner"),
    confirmTitle: document.getElementById("confirmTitle"),
    confirmMeta: document.getElementById("confirmMeta"),
    confirmProgressFill: document.getElementById("confirmProgressFill"),
    dispatchBadge: document.getElementById("dispatchBadge"),
    dispatchLog: document.getElementById("dispatchLog"),
    btnToggleScores: document.getElementById("btnToggleScores"),
    rawScoresPanel: document.getElementById("rawScoresPanel"),
    rawBgBar: document.getElementById("rawBgBar"),
    rawBgPct: document.getElementById("rawBgPct"),
    rawNonRecBar: document.getElementById("rawNonRecBar"),
    rawNonRecPct: document.getElementById("rawNonRecPct"),
    rawRecBar: document.getElementById("rawRecBar"),
    rawRecPct: document.getElementById("rawRecPct"),
    btnRecyclable: document.getElementById("btnRecyclable"),
    btnNonRecyclable: document.getElementById("btnNonRecyclable"),
    bin1Card: document.getElementById("bin1Card"),
    bin1Status: document.getElementById("bin1Status"),
    bin2Card: document.getElementById("bin2Card"),
    bin2Status: document.getElementById("bin2Status"),
    labelSelect: document.getElementById("labelSelect"),
    btnCapture: document.getElementById("btnCapture"),
    countRecyclable: document.getElementById("countRecyclable"),
    countNonRecyclable: document.getElementById("countNonRecyclable"),
    countBackground: document.getElementById("countBackground"),
    totalCount: document.getElementById("totalCount"),
    btnClear: document.getElementById("btnClear"),
    btnExport: document.getElementById("btnExport"),
  };

  const state = {
    activeTab: "scanner",
    cameraReady: false,
    mqttClient: null,
    mqttConnected: false,
    model: null,
    inputName: null,
    outputName: null,
    useAsyncExecute: false,
    isInferring: false,
    labels: [...DEFAULT_LABELS],
    inputWidth: MODEL_INPUT_WIDTH,
    inputHeight: MODEL_INPUT_HEIGHT,
    autoSortEnabled: true,
    showRawScores: true,
    activeCandidateLabel: null,
    detectionStartTime: 0,
    confirmedCmd: null,
    confirmedSource: null,
    confirmedPct: null,
    servoHoldUntil: 0,
    cooldownUntil: 0,
    confirmTickTimer: null,
    lastSortTime: 0,
    lockedSortCmd: null,
    bgRearmCount: 0,
    lastDispatchSummary: "",
    inferTimer: null,
    overlayWidth: 0,
    overlayHeight: 0,
    espBox: null,
    espStreakLabel: null,
    espStreakCount: 0,
    motionCanvas: null,
    inferCanvas: null,
    prevMotionFrame: null,
    lastDiagTime: 0,
    lastDiagRawTop: null,
    lastDiagGatedLabel: null,
    warnedTwoClass: false,
    audioCtx: null,
    pendingChime: false,
    alertPlayed: { bin1: false, bin2: false },
    activeAlerts: { bin1: false, bin2: false },
    dataset: {
      recyclable: [],
      non_recyclable: [],
      background: [],
    },
  };

  // --- Tabs ---
  function switchTab(tab) {
    state.activeTab = tab;
    const isScanner = tab === "scanner";

    dom.tabBtns.forEach((btn) => {
      const selected = btn.dataset.tab === tab;
      btn.classList.toggle("active", selected);
      btn.setAttribute("aria-selected", String(selected));
    });

    dom.panelScanner.hidden = !isScanner;
    dom.panelDataset.hidden = isScanner;

    if (!isScanner) {
      clearEspOverlay();
    } else {
      syncOverlaySize();
      drawEspOverlay("background", 0);
    }
  }

  dom.tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // --- Camera ---
  async function initCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showCameraError("Camera API unavailable in this browser.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });

      dom.cam.srcObject = stream;
      await dom.cam.play();
      state.cameraReady = true;
      dom.camOverlay.classList.add("hidden");
      drawEspOverlay("background", 0);
    } catch (err) {
      showCameraError(`Camera unavailable: ${err.message || "Permission denied"}`);
    }
  }

  function showCameraError(msg) {
    state.cameraReady = false;
    dom.camMessage.textContent = msg;
    dom.camOverlay.classList.remove("hidden");
  }

  function drawSquareFrameToCanvas() {
    const video = dom.cam;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return false;

    const side = Math.min(vw, vh);
    const sx = (vw - side) / 2;
    const sy = (vh - side) / 2;

    const ctx = dom.snapCanvas.getContext("2d");
    ctx.drawImage(video, sx, sy, side, side, 0, 0, INPUT_SIZE, INPUT_SIZE);
    return true;
  }

  // --- ESP Bounding Box Overlay ---
  const MOTION_SAMPLE_W = 80;
  const MOTION_SAMPLE_H = 60;
  const MOTION_PIXEL_DIFF_THRESHOLD = 24;
  const MOTION_MIN_CHANGED_PIXELS = 18;

  function syncOverlaySize() {
    if (!dom.espOverlay) return;
    const rect = dom.espOverlay.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);

    if (
      state.overlayWidth !== w ||
      state.overlayHeight !== h ||
      dom.espOverlay.width !== targetW ||
      dom.espOverlay.height !== targetH
    ) {
      state.overlayWidth = w;
      state.overlayHeight = h;
      dom.espOverlay.width = targetW;
      dom.espOverlay.height = targetH;
    }
  }

  function clearEspOverlay() {
    state.espBox = null;
    state.espStreakLabel = null;
    state.espStreakCount = 0;
    state.prevMotionFrame = null;
    if (!dom.espOverlay) return;
    syncOverlaySize();
    const ctx = dom.espOverlay.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, dom.espOverlay.width, dom.espOverlay.height);
  }

  function getCenteredScanBox(ow, oh) {
    const side = Math.round(Math.min(ow, oh) * ROI_BOX_SCALE);
    return {
      x: Math.round((ow - side) / 2),
      y: Math.round((oh - side) / 2),
      w: side,
      h: side,
    };
  }

  const ESP_SMOOTH_ALPHA = 0.22;

  function clampAndPadBox(box, ow, oh) {
    const padX = box.w * 0.14;
    const padY = box.h * 0.14;
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;

    const minW = ow * 0.26;
    const maxW = ow * 0.72;
    const minH = oh * 0.30;
    const maxH = oh * 0.74;

    let w = Math.min(maxW, Math.max(minW, box.w + padX * 2));
    let h = Math.min(maxH, Math.max(minH, box.h + padY * 2));

    // Clamp aspect ratio to sensible held-object proportions
    const minAspect = 0.65;
    const maxAspect = 1.55;
    if (w / h > maxAspect) {
      w = Math.min(maxW, Math.max(minW, h * maxAspect));
    } else if (w / h < minAspect) {
      h = Math.min(maxH, Math.max(minH, w / minAspect));
    }

    const margin = 8;
    const x = Math.min(ow - w - margin, Math.max(margin, cx - w / 2));
    const y = Math.min(oh - h - margin, Math.max(margin, cy - h / 2));

    return { x, y, w, h };
  }

  function detectMotionTargetBox(ow, oh) {
    const video = dom.cam;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return getCenteredScanBox(ow, oh);

    if (!state.motionCanvas) {
      state.motionCanvas = document.createElement("canvas");
      state.motionCanvas.width = MOTION_SAMPLE_W;
      state.motionCanvas.height = MOTION_SAMPLE_H;
    }

    const mCtx = state.motionCanvas.getContext("2d", { willReadFrequently: true });
    const videoAspect = vw / vh;
    const boxAspect = ow / oh;

    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;

    if (videoAspect > boxAspect) {
      sw = vh * boxAspect;
      sx = (vw - sw) / 2;
    } else {
      sh = vw / boxAspect;
      sy = (vh - sh) / 2;
    }

    mCtx.drawImage(video, sx, sy, sw, sh, 0, 0, MOTION_SAMPLE_W, MOTION_SAMPLE_H);
    const curr = mCtx.getImageData(0, 0, MOTION_SAMPLE_W, MOTION_SAMPLE_H).data;

    let target = null;
    const prev = state.prevMotionFrame;

    if (prev && prev.length === curr.length) {
      const wristCutoffY = Math.floor(MOTION_SAMPLE_H * 0.82);
      let changedTotal = 0;
      let upperChanged = 0;
      let weightSum = 0;
      let weightedSumX = 0;
      let weightedSumY = 0;
      const pts = [];

      for (let y = 1; y < MOTION_SAMPLE_H - 1; y++) {
        const ny = y / MOTION_SAMPLE_H;
        // Favor upper/central object zone and suppress lower-edge arm/wrist intrusion
        const wy = ny <= 0.72 ? 1.0 : Math.max(0.12, 1.0 - ((ny - 0.72) / 0.28) * 0.88);

        for (let x = 1; x < MOTION_SAMPLE_W - 1; x++) {
          const i = (y * MOTION_SAMPLE_W + x) * 4;
          const diff =
            (Math.abs(curr[i] - prev[i]) +
              Math.abs(curr[i + 1] - prev[i + 1]) +
              Math.abs(curr[i + 2] - prev[i + 2])) /
            3;

          if (diff > MOTION_PIXEL_DIFF_THRESHOLD) {
            changedTotal += 1;
            if (y <= wristCutoffY) upperChanged += 1;

            const nx = x / MOTION_SAMPLE_W;
            const wx = 1.0 - 0.45 * Math.min(1, Math.abs(nx - 0.5) * 2);
            const w = wx * wy * (diff / 32);

            weightSum += w;
            weightedSumX += x * w;
            weightedSumY += y * w;
            pts.push({ x, y, w });
          }
        }
      }

      if (changedTotal >= MOTION_MIN_CHANGED_PIXELS && weightSum > 0) {
        const cx = weightedSumX / weightSum;
        const cy = weightedSumY / weightSum;
        const trimLowerWrist = upperChanged >= Math.max(12, changedTotal * 0.45) && cy < wristCutoffY;

        let varX = 0;
        let varY = 0;
        let activeWeight = 0;
        let minY = MOTION_SAMPLE_H;
        let maxY = 0;

        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          if (trimLowerWrist && p.y > wristCutoffY) continue;
          activeWeight += p.w;
          varX += p.w * (p.x - cx) * (p.x - cx);
          varY += p.w * (p.y - cy) * (p.y - cy);
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }

        if (activeWeight > 0) {
          const stdX = Math.sqrt(varX / activeWeight);
          const stdY = Math.sqrt(varY / activeWeight);
          const halfW = Math.max(6, stdX * 1.9);
          const halfH = Math.max(6, stdY * 1.9);
          const topY = Math.max(minY, cy - halfH);
          const botY = Math.min(trimLowerWrist ? wristCutoffY : maxY, cy + halfH);

          const scaleX = ow / MOTION_SAMPLE_W;
          const scaleY = oh / MOTION_SAMPLE_H;

          target = clampAndPadBox(
            {
              x: (cx - halfW) * scaleX,
              y: topY * scaleY,
              w: halfW * 2 * scaleX,
              h: Math.max(8, botY - topY) * scaleY,
            },
            ow,
            oh
          );
        }
      }
    }

    if (!state.prevMotionFrame || state.prevMotionFrame.length !== curr.length) {
      state.prevMotionFrame = new Uint8ClampedArray(curr.length);
    }
    state.prevMotionFrame.set(curr);

    return target || getCenteredScanBox(ow, oh);
  }

  function updateEspBox(ow, oh) {
    const target = detectMotionTargetBox(ow, oh);
    if (!state.espBox) {
      state.espBox = { ...target };
    } else {
      state.espBox.x += (target.x - state.espBox.x) * ESP_SMOOTH_ALPHA;
      state.espBox.y += (target.y - state.espBox.y) * ESP_SMOOTH_ALPHA;
      state.espBox.w += (target.w - state.espBox.w) * ESP_SMOOTH_ALPHA;
      state.espBox.h += (target.h - state.espBox.h) * ESP_SMOOTH_ALPHA;
    }
    return state.espBox;
  }

  function drawCornerBrackets(ctx, x, y, w, h, len) {
    ctx.beginPath();
    // Top-left
    ctx.moveTo(x, y + len);
    ctx.lineTo(x, y);
    ctx.lineTo(x + len, y);
    // Top-right
    ctx.moveTo(x + w - len, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + len);
    // Bottom-right
    ctx.moveTo(x + w, y + h - len);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x + w - len, y + h);
    // Bottom-left
    ctx.moveTo(x + len, y + h);
    ctx.lineTo(x, y + h);
    ctx.lineTo(x, y + h - len);
    ctx.stroke();
  }

  function formatDisplayClass(commandOrLabel) {
    const u = String(commandOrLabel || "").trim().toUpperCase();
    if (u === "RECYCLABLE") return "RECYCLABLE";
    if (u === "NON_RECYCLABLE" || u === "NON-RECYCLABLE") return "NON-RECYCLABLE";
    return u;
  }

  function drawEspOverlay(label, confidence, hudOverride = null) {
    if (!dom.espOverlay) return;
    syncOverlaySize();

    const ow = state.overlayWidth;
    const oh = state.overlayHeight;
    if (!ow || !oh) return;

    const ctx = dom.espOverlay.getContext("2d");
    const dpr = dom.espOverlay.width / ow;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, ow, oh);

    if (state.activeTab !== "scanner" || !state.cameraReady) return;

    const guideBox = getCenteredScanBox(ow, oh);
    const now = Date.now();
    const isConfirmedActive = state.confirmedCmd && now < state.cooldownUntil;

    let activeCmd = null;
    let tagText = "";

    if (isConfirmedActive) {
      activeCmd = state.confirmedCmd;
      tagText = `CONFIRMED: ${formatDisplayClass(activeCmd)}`;
    } else if (hudOverride && hudOverride.cmd) {
      activeCmd = hudOverride.cmd;
      tagText = hudOverride.tagText;
    } else {
      const normalized = String(label || "").trim().toLowerCase();
      if (normalized === "recyclable" || normalized === "non_recyclable") {
        activeCmd = normalized === "recyclable" ? "RECYCLABLE" : "NON_RECYCLABLE";
        const pct = (confidence * 100).toFixed(1);
        tagText = `${formatDisplayClass(activeCmd)} (${pct}%)`;
      }
    }

    // Draw idle green square ROI scanner guide box when background / idle
    if (!activeCmd) {
      ctx.strokeStyle = "rgba(74, 222, 128, 0.22)";
      ctx.lineWidth = 1;
      ctx.strokeRect(guideBox.x, guideBox.y, guideBox.w, guideBox.h);

      ctx.strokeStyle = "rgba(74, 222, 128, 0.65)";
      ctx.lineWidth = 2;
      ctx.lineCap = "square";
      drawCornerBrackets(
        ctx,
        guideBox.x,
        guideBox.y,
        guideBox.w,
        guideBox.h,
        Math.min(18, guideBox.w * 0.14)
      );
      return;
    }

    const x = guideBox.x;
    const y = guideBox.y;
    const w = guideBox.w;
    const h = guideBox.h;

    const isRecyclable = activeCmd === "RECYCLABLE";
    const accent = isRecyclable ? "#4ade80" : "#fb923c";
    const frameTint = isRecyclable ? "rgba(74, 222, 128, 0.35)" : "rgba(251, 146, 60, 0.35)";

    // Flat bounding frame + crisp corner brackets
    ctx.strokeStyle = frameTint;
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, w, h);

    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.5;
    ctx.lineCap = "square";
    drawCornerBrackets(ctx, x, y, w, h, Math.min(20, w * 0.22, h * 0.22));

    // Flat high-contrast label tag
    ctx.font = '700 12px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const textWidth = ctx.measureText(tagText).width;
    const tagW = Math.ceil(textWidth) + 14;
    const tagH = 22;
    const tagX = Math.min(ow - tagW - 4, Math.max(4, x));
    const tagY = y >= tagH + 6 ? y - tagH - 4 : Math.min(oh - tagH - 4, y + 4);

    ctx.fillStyle = accent;
    ctx.fillRect(tagX, tagY, tagW, tagH);

    ctx.fillStyle = "#0d1b14";
    ctx.textBaseline = "middle";
    ctx.fillText(tagText, tagX + 7, tagY + tagH / 2);
  }

  if (dom.espOverlay) {
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => syncOverlaySize()).observe(dom.espOverlay);
    }
    window.addEventListener("resize", syncOverlaySize);
  }

  // --- MQTT ---
  function setMqttBadge(status, label) {
    dom.mqttStatus.classList.remove(
      "status-connected",
      "status-connecting",
      "status-disconnected"
    );
    dom.mqttStatus.classList.add(`status-${status}`);
    dom.mqttText.textContent = `MQTT: ${label}`;
  }

  function updateBinCard(binNumber, isFull, text) {
    const card = binNumber === 1 ? dom.bin1Card : dom.bin2Card;
    const label = binNumber === 1 ? dom.bin1Status : dom.bin2Status;
    card.classList.toggle("bin-full", isFull);
    card.classList.toggle("bin-ok", !isFull);
    label.textContent = text;
  }

  // --- Passive Full-Bin Alerts, Web Audio Buzz & System Notifications ---
  const BIN_ALERT_MESSAGES = {
    bin1: "Bin 1 (Recyclable) is Full!",
    bin2: "Bin 2 (Non-Recyclable) is Full!",
  };

  function updateAlertPill() {
    if (!dom.btnEnableAlerts || !dom.alertsText) return;
    const audioReady = state.audioCtx && state.audioCtx.state === "running";
    const notifState =
      "Notification" in window ? Notification.permission : "unsupported";

    dom.btnEnableAlerts.classList.remove("alerts-on", "alerts-warn");

    if (audioReady && notifState === "granted") {
      dom.btnEnableAlerts.classList.add("alerts-on");
      dom.alertsText.textContent = "Alerts: On";
    } else if (notifState === "denied") {
      dom.btnEnableAlerts.classList.add("alerts-warn");
      dom.alertsText.textContent = audioReady ? "Alerts: Sound Only" : "Alerts: Blocked";
    } else if (audioReady) {
      dom.btnEnableAlerts.classList.add("alerts-warn");
      dom.alertsText.textContent = "Alerts: Enable Notif";
    } else {
      dom.alertsText.textContent = "Alerts: Enable";
    }
  }

  function scheduleBuzz(ctx) {
    const now = ctx.currentTime;
    [0, 0.5].forEach((offsetSec) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + offsetSec;
      const stop = start + 0.18;

      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(740, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.25, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, stop);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(stop);
    });
  }

  function unlockAudio() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!state.audioCtx) {
      state.audioCtx = new AudioCtx();
    }

    if (state.audioCtx.state === "suspended") {
      state.audioCtx
        .resume()
        .then(() => {
          updateAlertPill();
          if (state.pendingChime && state.audioCtx.state === "running") {
            state.pendingChime = false;
            scheduleBuzz(state.audioCtx);
          }
        })
        .catch(() => {});
    } else {
      updateAlertPill();
      if (state.pendingChime) {
        state.pendingChime = false;
        scheduleBuzz(state.audioCtx);
      }
    }

    return state.audioCtx;
  }

  async function requestNotificationPermission() {
    if (!("Notification" in window)) {
      updateAlertPill();
      return "unsupported";
    }
    if (Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // Ignore permission prompt errors
      }
    }
    updateAlertPill();
    return Notification.permission;
  }

  ["pointerdown", "touchstart", "keydown"].forEach((evt) => {
    document.addEventListener(
      evt,
      () => {
        unlockAudio();
      },
      { passive: true }
    );
  });

  document.addEventListener("click", () => {
    unlockAudio();
    if ("Notification" in window && Notification.permission === "default") {
      requestNotificationPermission();
    }
  });

  if (dom.btnEnableAlerts) {
    dom.btnEnableAlerts.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ctx = unlockAudio();
      await requestNotificationPermission();
      if (ctx && ctx.state === "running" && !state.pendingChime) {
        // Short confirmation blip so user verifies sound works
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const start = ctx.currentTime;
        osc.type = "triangle";
        osc.frequency.setValueAtTime(880, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.15, start + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.1);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.1);
      }
    });
  }

  function playBinAlertChime() {
    const ctx = unlockAudio();
    if (!ctx) return;

    if (ctx.state === "running") {
      state.pendingChime = false;
      scheduleBuzz(ctx);
    } else {
      // Autoplay blocked before user gesture; play as soon as user unlocks audio
      state.pendingChime = true;
    }
  }

  function sendSystemNotification(binKey, message) {
    if (!("Notification" in window) || Notification.permission !== "granted") {
      return;
    }
    try {
      new Notification("EcoSort AIoT — Bin Full Alert", {
        body: message,
        tag: `ecosort-${binKey}`,
        renotify: true,
      });
    } catch {
      // Ignore platforms that disallow direct Notification constructor
    }
  }

  function renderAlertBanner() {
    const messages = [];
    if (state.activeAlerts.bin1) messages.push(BIN_ALERT_MESSAGES.bin1);
    if (state.activeAlerts.bin2) messages.push(BIN_ALERT_MESSAGES.bin2);

    if (messages.length === 0) {
      dom.binAlertBanner.classList.add("hidden");
      dom.binAlertText.textContent = "";
    } else {
      dom.binAlertText.textContent = messages.join(" · ");
      dom.binAlertBanner.classList.remove("hidden");
    }
  }

  function triggerBinAlert(binKey) {
    if (state.alertPlayed[binKey]) return;
    state.alertPlayed[binKey] = true;
    state.activeAlerts[binKey] = true;
    renderAlertBanner();
    playBinAlertChime();
    sendSystemNotification(binKey, BIN_ALERT_MESSAGES[binKey]);
  }

  function clearBinAlert(binKey) {
    state.alertPlayed[binKey] = false;
    state.activeAlerts[binKey] = false;
    renderAlertBanner();
  }

  dom.btnDismissAlert.addEventListener("click", () => {
    state.activeAlerts.bin1 = false;
    state.activeAlerts.bin2 = false;
    renderAlertBanner();
  });

  function handleStatusMessage(payload) {
    const msg = payload.trim().toUpperCase();
    if (msg === "BIN1_FULL") {
      updateBinCard(1, true, "BIN1_FULL");
      triggerBinAlert("bin1");
    } else if (msg === "BIN1_OK") {
      updateBinCard(1, false, "BIN1_OK");
      clearBinAlert("bin1");
    } else if (msg === "BIN2_FULL") {
      updateBinCard(2, true, "BIN2_FULL");
      triggerBinAlert("bin2");
    } else if (msg === "BIN2_OK") {
      updateBinCard(2, false, "BIN2_OK");
      clearBinAlert("bin2");
    } else if (msg === "BIN1_ALERT") {
      triggerBinAlert("bin1");
    } else if (msg === "BIN2_ALERT") {
      triggerBinAlert("bin2");
    }
  }

  function initMqtt() {
    if (typeof mqtt === "undefined") {
      setMqttBadge("disconnected", "Client Unavailable");
      return;
    }

    const clientId = `ecosort_ui_${Math.random().toString(16).slice(2, 10)}`;
    const client = mqtt.connect(MQTT_BROKER_URL, {
      clientId,
      clean: true,
      reconnectPeriod: 3000,
      connectTimeout: 10000,
    });

    state.mqttClient = client;
    setMqttBadge("connecting", "Connecting...");

    client.on("connect", () => {
      state.mqttConnected = true;
      setMqttBadge("connected", "Connected");
      client.subscribe(TOPIC_STATUS);
    });

    client.on("reconnect", () => {
      state.mqttConnected = false;
      setMqttBadge("connecting", "Reconnecting...");
    });

    client.on("offline", () => {
      state.mqttConnected = false;
      setMqttBadge("disconnected", "Offline");
    });

    client.on("close", () => {
      state.mqttConnected = false;
      setMqttBadge("disconnected", "Disconnected");
    });

    client.on("error", () => {
      state.mqttConnected = false;
      setMqttBadge("disconnected", "Error");
    });

    client.on("message", (topic, message) => {
      if (topic === TOPIC_STATUS) {
        handleStatusMessage(message.toString());
      }
    });
  }

  function setDispatchStatus(variant, badgeText, logText) {
    if (!dom.dispatchBadge || !dom.dispatchLog) return;
    dom.dispatchBadge.className = `dispatch-badge badge-${variant}`;
    dom.dispatchBadge.textContent = badgeText;
    if (typeof logText === "string") {
      dom.dispatchLog.textContent = logText;
    }
  }

  function formatTimeNow() {
    return new Date().toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function setConfirmBanner(mode, cmd, titleText, metaText, progressPct) {
    if (!dom.confirmBanner) return;
    if (!mode) {
      dom.confirmBanner.className = "confirm-banner hidden";
      dom.confirmProgressFill.style.width = "0%";
      return;
    }

    const suffix = cmd === "RECYCLABLE" ? "rec" : "nonrec";
    dom.confirmBanner.className = `confirm-banner state-${mode}-${suffix}`;
    dom.confirmTitle.textContent = titleText;
    dom.confirmMeta.textContent = metaText;
    dom.confirmProgressFill.style.width = `${Math.max(0, Math.min(100, progressPct)).toFixed(1)}%`;
  }

  function refreshActiveConfirmationBanner() {
    if (!state.confirmedCmd) return false;
    const now = Date.now();
    if (now >= state.cooldownUntil) {
      state.confirmedCmd = null;
      state.confirmedSource = null;
      state.confirmedPct = null;
      if (state.confirmTickTimer) {
        clearInterval(state.confirmTickTimer);
        state.confirmTickTimer = null;
      }
      setConfirmBanner(null);
      if (!state.lockedSortCmd) {
        if (state.autoSortEnabled) {
          setDispatchStatus(
            "armed",
            "AUTO ARMED",
            state.lastDispatchSummary
              ? `Ready · Last: ${state.lastDispatchSummary}`
              : "Waiting for item in 96×96 scanner box"
          );
        } else {
          setDispatchStatus("paused", "AUTO PAUSED", "Manual sort buttons remain active");
        }
      }
      return false;
    }

    const displayClass = formatDisplayClass(state.confirmedCmd);
    const badgeVariant = state.confirmedCmd === "RECYCLABLE" ? "rec" : "nonrec";
    const servoRemMs = Math.max(0, state.servoHoldUntil - now);
    const metaText =
      servoRemMs > 0
        ? `Servo open ${(servoRemMs / 1000).toFixed(1)}s / ${(SERVO_OPEN_HOLD_MS / 1000).toFixed(1)}s`
        : "Closing flap to neutral (90°)...";

    setConfirmBanner(
      "confirmed",
      state.confirmedCmd,
      `CONFIRMED: ${displayClass}`,
      metaText,
      100
    );
    setDispatchStatus(
      badgeVariant,
      `CONFIRMED: ${displayClass}`,
      `${state.lastDispatchSummary} · ${metaText}`
    );
    return true;
  }

  function startConfirmationTimer() {
    if (state.confirmTickTimer) clearInterval(state.confirmTickTimer);
    state.confirmTickTimer = setInterval(() => {
      refreshActiveConfirmationBanner();
    }, 150);
  }

  function publishSort(command, source = "Manual", confidencePct = null) {
    const stamp = formatTimeNow();
    const displayClass = formatDisplayClass(command);
    const confSuffix = confidencePct !== null ? ` (${confidencePct}%)` : "";

    if (!state.mqttClient || !state.mqttConnected) {
      const offlineMsg = `MQTT offline — could not dispatch ${displayClass} at ${stamp}`;
      dom.predSub.textContent = offlineMsg;
      setDispatchStatus("locked", "MQTT OFFLINE", offlineMsg);
      return false;
    }

    state.mqttClient.publish(TOPIC_SORT, command, { qos: 0, retain: false });

    const now = Date.now();
    state.lastSortTime = now;
    state.activeCandidateLabel = null;
    state.detectionStartTime = 0;
    state.confirmedCmd = command;
    state.confirmedSource = source;
    state.confirmedPct = confidencePct;
    state.servoHoldUntil = now + SERVO_OPEN_HOLD_MS;
    state.cooldownUntil = now + COOLDOWN_MS;
    state.lastDispatchSummary = `${source} → ${TOPIC_SORT}: ${command}${confSuffix} at ${stamp}`;

    refreshActiveConfirmationBanner();
    startConfirmationTimer();

    dom.predSub.textContent = `CONFIRMED: ${displayClass}${confSuffix} — ESP32 servo open for 3.0s`;
    console.info(
      `[EcoSort MQTT] CONFIRMED (${source}) -> ${TOPIC_SORT}: ${command}${confSuffix} (3.0s servo hold)`
    );
    return true;
  }

  dom.btnRecyclable.addEventListener("click", () => {
    publishSort("RECYCLABLE", "Manual");
  });

  dom.btnNonRecyclable.addEventListener("click", () => {
    publishSort("NON_RECYCLABLE", "Manual");
  });

  if (dom.btnToggleAutoSort) {
    dom.btnToggleAutoSort.addEventListener("click", () => {
      state.autoSortEnabled = !state.autoSortEnabled;
      state.activeCandidateLabel = null;
      state.detectionStartTime = 0;
      state.lockedSortCmd = null;
      state.bgRearmCount = 0;

      dom.btnToggleAutoSort.classList.toggle("toggle-active", state.autoSortEnabled);
      dom.btnToggleAutoSort.setAttribute("aria-pressed", String(state.autoSortEnabled));
      dom.btnToggleAutoSort.textContent = state.autoSortEnabled
        ? "Auto-Sort: On"
        : "Auto-Sort: Off";

      if (!state.confirmedCmd) {
        setConfirmBanner(null);
        if (state.autoSortEnabled) {
          setDispatchStatus(
            "armed",
            "AUTO ARMED",
            state.lastDispatchSummary
              ? `Last: ${state.lastDispatchSummary}`
              : "Waiting for item in 96×96 scanner box"
          );
        } else {
          setDispatchStatus("paused", "AUTO PAUSED", "Manual sort buttons remain active");
        }
      }
    });
  }

  // --- Model & Inference ---
  if (dom.btnToggleScores && dom.rawScoresPanel) {
    dom.btnToggleScores.addEventListener("click", () => {
      state.showRawScores = !state.showRawScores;
      dom.rawScoresPanel.classList.toggle("hidden", !state.showRawScores);
      dom.btnToggleScores.setAttribute("aria-expanded", String(state.showRawScores));
      dom.btnToggleScores.textContent = state.showRawScores ? "Scores: On" : "Scores: Off";
    });
  }

  function updateRawScoreUI(bgScore, nonRecScore, recScore) {
    if (!dom.rawBgPct) return;
    const bgPct = Math.max(0, Math.min(100, bgScore * 100));
    const nonRecPct = Math.max(0, Math.min(100, nonRecScore * 100));
    const recPct = Math.max(0, Math.min(100, recScore * 100));

    dom.rawBgBar.style.width = `${bgPct.toFixed(1)}%`;
    dom.rawBgPct.textContent = `${bgPct.toFixed(1)}%`;
    dom.rawNonRecBar.style.width = `${nonRecPct.toFixed(1)}%`;
    dom.rawNonRecPct.textContent = `${nonRecPct.toFixed(1)}%`;
    dom.rawRecBar.style.width = `${recPct.toFixed(1)}%`;
    dom.rawRecPct.textContent = `${recPct.toFixed(1)}%`;
  }

  function resolveClassIndices() {
    const norm = state.labels.map((l) => String(l || "").trim().toLowerCase());
    const bgIdx = norm.indexOf("background");
    const nonRecIdx = norm.indexOf("non_recyclable");
    const recIdx = norm.indexOf("recyclable");
    return {
      bgIdx: bgIdx >= 0 ? bgIdx : 0,
      nonRecIdx: nonRecIdx >= 0 ? nonRecIdx : 1,
      recIdx: recIdx >= 0 ? recIdx : 2,
    };
  }

  async function loadMetadata() {
    try {
      const res = await fetch(METADATA_URL, { cache: "no-store" });
      if (!res.ok) return;
      const meta = await res.json();
      const rawList = Array.isArray(meta.labels)
        ? meta.labels
        : Array.isArray(meta.classes)
        ? meta.classes
        : null;

      if (rawList && rawList.length === 3) {
        state.labels = rawList.map((c) => String(c).trim().toLowerCase());
      }

      const metaWidth = meta.imageSize?.width ?? meta.inputWidth;
      const metaHeight = meta.imageSize?.height ?? meta.inputHeight;

      if (Number.isFinite(metaWidth) && metaWidth > 0) {
        state.inputWidth = metaWidth;
      }
      if (Number.isFinite(metaHeight) && metaHeight > 0) {
        state.inputHeight = metaHeight;
      }
    } catch {
      // Optional metadata.json; defaults match ["background", "non_recyclable", "recyclable"] & 160x96
    }
  }

  async function initModel() {
    if (typeof tf === "undefined") {
      dom.predLabel.textContent = "TF.js Unavailable";
      dom.predSub.textContent = "Manual sort remains active.";
      return;
    }

    try {
      await loadMetadata();
      try {
        state.model = await tf.loadGraphModel(MODEL_URL);
      } catch {
        await new Promise((r) => setTimeout(r, 300));
        state.model = await tf.loadGraphModel(MODEL_URL);
      }

      const inputInfo = state.model.inputs?.[0];
      state.inputName = inputInfo?.name || state.model.inputNodes?.[0] || "input_image";
      if (Array.isArray(inputInfo?.shape) && inputInfo.shape.length === 4) {
        const modelH = inputInfo.shape[1];
        const modelW = inputInfo.shape[2];
        if (Number.isFinite(modelH) && modelH > 0) {
          state.inputHeight = modelH;
        }
        if (Number.isFinite(modelW) && modelW > 0) {
          state.inputWidth = modelW;
        }
        if (
          (Number.isFinite(modelH) && modelH > 0 && modelH !== MODEL_INPUT_HEIGHT) ||
          (Number.isFinite(modelW) && modelW > 0 && modelW !== MODEL_INPUT_WIDTH)
        ) {
          console.warn(
            `[EcoSort Diag] Note: Loaded ./model/model.json expects input shape [${inputInfo.shape.join(", ")}] rather than [1, ${MODEL_INPUT_HEIGHT}, ${MODEL_INPUT_WIDTH}, 3]. Replace ./model/model.json with the 96x96 export to run [1, 96, 96, 3].`
          );
        }
      }

      const outputInfo = state.model.outputs?.[0];
      state.outputName = outputInfo?.name || state.model.outputNodes?.[0] || null;
      state.useAsyncExecute = false;
      state.warnedTwoClass = false;

      const declaredOutDim = Array.isArray(outputInfo?.shape)
        ? outputInfo.shape[outputInfo.shape.length - 1]
        : null;

      console.info("[EcoSort Diag] Model & Metadata Loaded:", {
        labels: state.labels,
        classIndexMap: resolveClassIndices(),
        imageSize: { width: state.inputWidth, height: state.inputHeight },
        modelInputs: state.model.inputs?.map((i) => ({
          name: i.name,
          shape: i.shape,
          dtype: i.dtype,
        })),
        modelOutputs: state.model.outputs?.map((o) => ({
          name: o.name,
          shape: o.shape,
          dtype: o.dtype,
        })),
      });

      if (declaredOutDim === 2) {
        console.warn(
          "[EcoSort Diag] WARNING: model.json declares 2 output units (shape",
          outputInfo.shape,
          ") instead of [1, 3] for ['background', 'non_recyclable', 'recyclable']."
        );
      }

      dom.predLabel.textContent = "Model Ready";
      dom.predSub.textContent = "Point camera at item to classify.";
      scheduleInference();
    } catch (err) {
      console.warn("[EcoSort Diag] Model load fallback:", err);
      state.model = null;
      dom.predLabel.textContent = "No Model Loaded";
      dom.predSub.textContent = "Add ./model/model.json to enable auto-sort. Manual sort active.";
    }
  }

  function mapLabelToSortCommand(label) {
    const normalized = String(label || "").trim().toLowerCase();
    if (normalized === "recyclable") return "RECYCLABLE";
    if (normalized === "non_recyclable") return "NON_RECYCLABLE";
    return null;
  }

  function getSquareRoiSourceCrop(vw, vh, ow, oh) {
    const boxAspect = ow > 0 && oh > 0 ? ow / oh : 4 / 3;
    const videoAspect = vw / vh;

    // Visible video region under CSS object-fit: cover
    let visW = vw;
    let visH = vh;
    if (videoAspect > boxAspect) {
      visW = vh * boxAspect;
    } else {
      visH = vw / boxAspect;
    }

    // Centered square matching the green scanner guide box (ROI_BOX_SCALE of visible min side)
    const side = Math.max(1, Math.min(vw, vh, Math.round(Math.min(visW, visH) * ROI_BOX_SCALE)));
    const sx = Math.max(0, Math.min(vw - side, Math.floor((vw - side) / 2)));
    const sy = Math.max(0, Math.min(vh - side, Math.floor((vh - side) / 2)));

    return { sx, sy, sw: side, sh: side, side };
  }

  function buildInputTensor() {
    const vw = dom.cam.videoWidth;
    const vh = dom.cam.videoHeight;
    syncOverlaySize();
    const crop = getSquareRoiSourceCrop(vw, vh, state.overlayWidth, state.overlayHeight);
    const targetH = state.inputHeight; // 96
    const targetW = state.inputWidth; // 96

    // Extract square ROI matching green scanner box inside tf.tidy, resize to [96, 96],
    // expand to [1, 96, 96, 3] float32 with raw [0..255] RGB pixels (Rescaling is inside GraphModel)
    const tensor = tf.tidy(() => {
      const frame = tf.browser.fromPixels(dom.cam, 3);
      const squareRoi = frame.slice([crop.sy, crop.sx, 0], [crop.side, crop.side, 3]);
      return tf.image
        .resizeBilinear(squareRoi.toFloat(), [targetH, targetW])
        .expandDims(0);
    });

    return { tensor, crop };
  }

  async function inspectInputStatsAsync(inputTensor) {
    const scalars = tf.tidy(() => ({
      minT: inputTensor.min(),
      maxT: inputTensor.max(),
      meanT: inputTensor.mean(),
    }));
    try {
      const [minArr, maxArr, meanArr] = await Promise.all([
        scalars.minT.data(),
        scalars.maxT.data(),
        scalars.meanT.data(),
      ]);
      return {
        shape: [...inputTensor.shape],
        dtype: inputTensor.dtype,
        min: minArr[0],
        max: maxArr[0],
        mean: meanArr[0],
      };
    } finally {
      scalars.minT.dispose();
      scalars.maxT.dispose();
      scalars.meanT.dispose();
    }
  }

  function unwrapOutputTensor(out) {
    if (!out) return null;
    if (typeof out.data === "function") return out;
    if (Array.isArray(out)) return out[0] || null;
    if (typeof out === "object") {
      if (state.outputName && typeof out[state.outputName]?.data === "function") {
        return out[state.outputName];
      }
      const firstKey = Object.keys(out)[0];
      return firstKey && typeof out[firstKey]?.data === "function" ? out[firstKey] : null;
    }
    return null;
  }

  async function extractOutputScoresAsync(outputTensor) {
    const outShape = [...outputTensor.shape];
    const rawTyped = await outputTensor.data();
    const raw = Array.from(rawTyped);

    if (!raw.length) {
      return {
        outShape,
        rawValues: [],
        probs: [],
        softmaxApplied: false,
      };
    }

    let sum = 0;
    let inUnitRange = true;
    for (let i = 0; i < raw.length; i++) {
      const v = raw[i];
      if (!Number.isFinite(v) || v < -1e-4 || v > 1 + 1e-4) {
        inUnitRange = false;
      }
      sum += v;
    }

    const isAlreadyProbabilities = inUnitRange && Math.abs(sum - 1) <= 1e-2;
    if (isAlreadyProbabilities) {
      return {
        outShape,
        rawValues: raw,
        probs: raw,
        softmaxApplied: false,
      };
    }

    const softmaxTensor = tf.tidy(() => tf.softmax(outputTensor.reshape([-1])));
    try {
      const probs = Array.from(await softmaxTensor.data());
      return {
        outShape,
        rawValues: raw,
        probs,
        softmaxApplied: true,
      };
    } finally {
      softmaxTensor.dispose();
    }
  }

  async function runInferenceStep() {
    if (
      !state.model ||
      state.isInferring ||
      state.activeTab !== "scanner" ||
      !state.cameraReady
    ) {
      return;
    }

    const vw = dom.cam.videoWidth;
    const vh = dom.cam.videoHeight;
    if (!vw || !vh) return;

    state.isInferring = true;
    let inputTensor = null;
    let execOutput = null;
    let result = null;
    let inputStats = null;
    let cropInfo = null;

    const nowMs = Date.now();
    const dueForPeriodicDiag = nowMs - state.lastDiagTime >= DIAG_LOG_INTERVAL_MS;

    try {
      const built = buildInputTensor();
      inputTensor = built.tensor;
      cropInfo = built.crop;

      const feed = state.inputName ? { [state.inputName]: inputTensor } : inputTensor;

      if (!state.useAsyncExecute) {
        try {
          execOutput = state.model.execute(feed);
        } catch {
          state.useAsyncExecute = true;
        }
      }

      if (state.useAsyncExecute) {
        execOutput = await state.model.executeAsync(feed);
      }

      const outputTensor = unwrapOutputTensor(execOutput);
      if (!outputTensor) return;

      result = await extractOutputScoresAsync(outputTensor);

      if (dueForPeriodicDiag) {
        inputStats = await inspectInputStatsAsync(inputTensor);
      }
    } catch (err) {
      console.error("[EcoSort Diag] Inference error:", err);
      return;
    } finally {
      if (inputTensor) inputTensor.dispose();
      if (execOutput) tf.dispose(execOutput);
      state.isInferring = false;
    }

    const scores = result?.probs;
    if (!scores || !scores.length) return;

    const isTwoClassShape =
      (result.outShape.length > 0 &&
        result.outShape[result.outShape.length - 1] === 2) ||
      scores.length === 2;

    if (isTwoClassShape) {
      if (!state.warnedTwoClass || dueForPeriodicDiag) {
        state.warnedTwoClass = true;
        state.lastDiagTime = nowMs;
        console.warn(
          "[EcoSort Diag] WARNING: GraphModel output tensor.shape is",
          result.outShape,
          "with raw tensor.data() =",
          result.rawValues,
          "— exported GraphModel only has 2 outputs instead of [1, 3] for ['background', 'non_recyclable', 'recyclable']."
        );
      }

      dom.predLabel.textContent = `2-Class Output [${result.outShape.join(", ")}]`;
      dom.predSub.textContent =
        "Exported GraphModel only has 2 outputs instead of [1, 3]. Check console.";
      if (dom.rawBgPct) {
        dom.rawBgBar.style.width = "0%";
        dom.rawBgPct.textContent = "N/A";
        dom.rawNonRecBar.style.width = `${(scores[0] * 100).toFixed(1)}%`;
        dom.rawNonRecPct.textContent = `${(scores[0] * 100).toFixed(1)}%`;
        dom.rawRecBar.style.width = `${(scores[1] * 100).toFixed(1)}%`;
        dom.rawRecPct.textContent = `${(scores[1] * 100).toFixed(1)}%`;
      }
      drawEspOverlay("background", 0);
      return;
    }

    if (scores.length < 3) {
      if (dueForPeriodicDiag) {
        state.lastDiagTime = nowMs;
        console.warn(
          "[EcoSort Diag] Unexpected output tensor.shape:",
          result.outShape,
          "raw tensor.data():",
          result.rawValues
        );
      }
      return;
    }

    // Read all 3 indices directly from the [1, 3] output tensor (no slicing, no hardcoded 0)
    const { bgIdx, nonRecIdx, recIdx } = resolveClassIndices();
    const bgScore = scores[bgIdx];
    const nonRecScore = scores[nonRecIdx];
    const recScore = scores[recIdx];

    updateRawScoreUI(bgScore, nonRecScore, recScore);

    const ranked = [
      { label: "background", score: bgScore },
      { label: "non_recyclable", score: nonRecScore },
      { label: "recyclable", score: recScore },
    ].sort((a, b) => b.score - a.score);

    const top = ranked[0];
    const second = ranked[1];
    const margin = top.score - second.score;
    const isCandidateItem = top.label === "recyclable" || top.label === "non_recyclable";

    let label = "background";
    let confidence = bgScore;

    if (isCandidateItem && top.score >= CONFIDENCE_THRESHOLD && margin >= MIN_MARGIN) {
      label = top.label;
      confidence = top.score;
    }

    const labelChanged =
      top.label !== state.lastDiagRawTop || label !== state.lastDiagGatedLabel;

    if (dueForPeriodicDiag || labelChanged) {
      if (!inputStats) {
        const snap = buildInputTensor();
        try {
          inputStats = await inspectInputStatsAsync(snap.tensor);
          cropInfo = snap.crop;
        } finally {
          snap.tensor.dispose();
        }
      }

      state.lastDiagTime = nowMs;
      state.lastDiagRawTop = top.label;
      state.lastDiagGatedLabel = label;

      console.info("[EcoSort Diag]", {
        inputShape: inputStats.shape,
        inputDtype: inputStats.dtype,
        pixelRange: {
          min: Number(inputStats.min.toFixed(1)),
          max: Number(inputStats.max.toFixed(1)),
          mean: Number(inputStats.mean.toFixed(1)),
        },
        outputTensorShape: result.outShape,
        rawTensorData: result.rawValues,
        softmaxApplied: result.softmaxApplied,
        probs: {
          p0_bg: bgScore,
          p1_non_recyclable: nonRecScore,
          p2_recyclable: recScore,
        },
        rawTop: top.label,
        gatedLabel: label,
        crop: `${vw}x${vh} -> (${cropInfo.sx},${cropInfo.sy} ${cropInfo.sw}x${cropInfo.sh}) -> ${state.inputWidth}x${state.inputHeight}`,
        numTensors: tf.memory().numTensors,
      });
    }

    const pct = (confidence * 100).toFixed(1);
    const sortCmd = mapLabelToSortCommand(label);
    const now = Date.now();

    // 1. Keep CONFIRMED state & lock out duplicate triggers during 3.0s servo hold + reset buffer
    if (refreshActiveConfirmationBanner()) {
      state.activeCandidateLabel = null;
      state.detectionStartTime = 0;
      const confirmedDisplay = formatDisplayClass(state.confirmedCmd);
      const servoRem = Math.max(0, (state.servoHoldUntil - now) / 1000).toFixed(1);
      dom.predLabel.textContent = `CONFIRMED: ${confirmedDisplay}`;
      dom.predSub.textContent =
        now < state.servoHoldUntil
          ? `ESP32 servo open (${servoRem}s / 3.0s) — duplicate triggers locked`
          : "ESP32 servo returning to neutral (90°)...";
      drawEspOverlay(label, confidence);
      return;
    }

    dom.predLabel.textContent = label;

    // 2. Background / below threshold: reset 2.0s hold timer immediately
    if (!sortCmd) {
      state.activeCandidateLabel = null;
      state.detectionStartTime = 0;
      setConfirmBanner(null);
      drawEspOverlay("background", confidence);

      // Re-arm same-item lock once camera returns to background for REARM_BG_FRAMES
      if (state.lockedSortCmd) {
        state.bgRearmCount += 1;
        if (state.bgRearmCount >= REARM_BG_FRAMES) {
          state.lockedSortCmd = null;
          state.bgRearmCount = 0;
          if (state.autoSortEnabled) {
            setDispatchStatus(
              "armed",
              "AUTO ARMED",
              state.lastDispatchSummary
                ? `Ready · Last: ${state.lastDispatchSummary}`
                : "Ready for next item in 96×96 scanner box"
            );
          }
        }
      }

      dom.predSub.textContent = isCandidateItem
        ? `Gated to background (${top.label} ${(top.score * 100).toFixed(1)}%, margin ${(margin * 100).toFixed(1)}%)`
        : `Confidence: ${pct}% (background)`;
      return;
    }

    // 3. Valid item inside 96x96 ROI
    state.bgRearmCount = 0;
    const displayClass = formatDisplayClass(sortCmd);

    if (!state.autoSortEnabled) {
      state.activeCandidateLabel = null;
      state.detectionStartTime = 0;
      setConfirmBanner(null);
      drawEspOverlay(label, confidence);
      dom.predSub.textContent = `Confidence: ${pct}% · Auto-Sort paused (Manual active)`;
      return;
    }

    // Prevent re-firing while the already-sorted bottle/sachet remains in the 96x96 box
    if (state.lockedSortCmd === sortCmd) {
      state.activeCandidateLabel = null;
      state.detectionStartTime = 0;
      setConfirmBanner(null);
      setDispatchStatus(
        "locked",
        "REMOVE ITEM",
        `Confirmed ${displayClass} — clear 96×96 box (background) to re-arm`
      );
      drawEspOverlay(label, confidence, {
        cmd: sortCmd,
        tagText: `CONFIRMED: ${displayClass} (REMOVE ITEM)`,
      });
      dom.predSub.textContent = `Confirmed ${displayClass} (${pct}%) — remove item to re-arm`;
      return;
    }

    // 4. Continuous 2.0-second detection hold (resets immediately if class flips)
    if (state.activeCandidateLabel !== sortCmd) {
      state.activeCandidateLabel = sortCmd;
      state.detectionStartTime = now;
    }

    const heldMs = now - state.detectionStartTime;

    if (heldMs < DETECTION_HOLD_MS) {
      const heldSecStr = (heldMs / 1000).toFixed(1);
      const totalSecStr = (DETECTION_HOLD_MS / 1000).toFixed(1);
      const progressPct = (heldMs / DETECTION_HOLD_MS) * 100;
      const holdTitle = `HOLDING: ${displayClass} (${heldSecStr}s / ${totalSecStr}s)`;

      setConfirmBanner(
        "holding",
        sortCmd,
        holdTitle,
        `Conf ${pct}% · Keep steady`,
        progressPct
      );
      setDispatchStatus(
        "armed",
        `HOLD ${heldSecStr}S / ${totalSecStr}S`,
        `${holdTitle} · Conf ${pct}%`
      );
      dom.predSub.textContent = `${holdTitle} · Confidence: ${pct}%`;
      drawEspOverlay(label, confidence, {
        cmd: sortCmd,
        tagText: holdTitle,
      });
      return;
    }

    // 5. Full 2.0-second continuous hold completed -> Confirm & Dispatch to ESP32!
    state.activeCandidateLabel = null;
    state.detectionStartTime = 0;
    const sent = publishSort(sortCmd, "Auto", pct);
    if (sent) {
      state.lockedSortCmd = sortCmd;
      state.bgRearmCount = 0;
      dom.predLabel.textContent = `CONFIRMED: ${displayClass}`;
    }
    drawEspOverlay(label, confidence);
  }

  function scheduleInference() {
    if (state.inferTimer) clearInterval(state.inferTimer);
    state.inferTimer = setInterval(runInferenceStep, INFERENCE_INTERVAL_MS);
  }

  // --- Dataset Capture & Export ---
  function updateDatasetCounts() {
    const r = state.dataset.recyclable.length;
    const n = state.dataset.non_recyclable.length;
    const b = state.dataset.background.length;
    const total = r + n + b;

    dom.countRecyclable.textContent = String(r);
    dom.countNonRecyclable.textContent = String(n);
    dom.countBackground.textContent = String(b);
    dom.totalCount.textContent = `${total} total`;

    dom.btnClear.disabled = total === 0;
    dom.btnExport.disabled = total === 0;
  }

  function captureDatasetPhoto() {
    if (!state.cameraReady) {
      showCameraError("Camera must be active to capture dataset photos.");
      return;
    }

    if (!drawSquareFrameToCanvas()) return;

    const label = dom.labelSelect.value;
    dom.snapCanvas.toBlob(
      (blob) => {
        if (!blob) return;
        const idx = state.dataset[label].length + 1;
        const filename = `${label}_${idx}.jpg`;
        state.dataset[label].push({ filename, blob });
        updateDatasetCounts();
      },
      "image/jpeg",
      0.92
    );
  }

  function clearDataset() {
    state.dataset.recyclable = [];
    state.dataset.non_recyclable = [];
    state.dataset.background = [];
    updateDatasetCounts();
  }

  async function exportDatasetZip() {
    if (typeof JSZip === "undefined") {
      alert("JSZip library failed to load.");
      return;
    }

    const zip = new JSZip();
    const labels = Object.keys(state.dataset);

    for (const label of labels) {
      const items = state.dataset[label];
      if (!items.length) continue;
      const folder = zip.folder(label);
      for (const item of items) {
        folder.file(item.filename, item.blob);
      }
    }

    dom.btnExport.disabled = true;
    dom.btnExport.textContent = "Exporting...";

    try {
      const zipBlob = await zip.generateAsync({ type: "blob" });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "ecosort-dataset.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      dom.btnExport.textContent = "Export ZIP";
      updateDatasetCounts();
    }
  }

  dom.btnCapture.addEventListener("click", captureDatasetPhoto);
  dom.btnClear.addEventListener("click", clearDataset);
  dom.btnExport.addEventListener("click", exportDatasetZip);

  // --- Bootstrap ---
  updateAlertPill();
  updateDatasetCounts();
  initCamera();
  initMqtt();
  initModel();
})();
