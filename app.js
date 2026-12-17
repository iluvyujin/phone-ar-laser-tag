'use strict';
const $ = id => document.getElementById(id);
const stage = $('stage'), cam = $('cam'), scene = $('scene');
const crosshair = $('crosshair'), targetBox = $('targetBox'), targetTag = $('targetTag');
const resultEl = $('result'), statsEl = $('stats');
const fireBtn = $('fireBtn'), reloadBtn = $('reloadBtn'), registerBtn = $('registerBtn');

const MAX_AMMO = 7;
const RELOAD_MS = 1500;
const RESPAWN_MS = 5000;
const LOCK_INTERVAL_MS = 500;
const PERSON_SCORE_MIN = 0.35;
const COLOR_THRESHOLD = 0.32;

const TFJS_URLS = [
  'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.17.0/dist/tf.min.js',
  'https://unpkg.com/@tensorflow/tfjs@4.17.0/dist/tf.min.js'
];
const COCO_URLS = [
  'https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js',
  'https://unpkg.com/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js'
];

let model = null;
let mode = null;              // 'image' | 'cam'
let registeredColor = null;   // {r,g,b}
let ammo = MAX_AMMO, targetHp = 100;
let shots = 0, hits = 0, detectMsTotal = 0, detectCount = 0;
let startedAt = null;
let batteryStart = null, batteryNow = null;

// Concurrency & state locks
let detectPromise = null;
let shootPending = false;
let shooting = false;
let reloading = false;
let respawning = false;
let lockTimer = null;
let reloadTimer = null, reloadBeepTimer = null;
let respawnTimer = null;
let lastTargetBbox = null;

// Scene transform state
let drag = null;
let sceneX = 0, sceneY = 0, sceneW = 0, sceneH = 0;
let lastStageW = 0, lastStageH = 0;

// ---------- audio (synthesized, no files) ----------
let audioCtx = null;
function ensureAudio() {
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function beep(freq, dur, type, gain) {
  try {
    const ctx = ensureAudio();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type || 'square'; o.frequency.value = freq;
    g.gain.setValueAtTime(gain || 0.12, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
    o.connect(g).connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + dur);
  } catch (e) { /* silent */ }
}
function shotSound(gainScale, cutoff) {
  // Layered synthesis approximating a Colt M1911A1 .45 ACP report:
  // sharp crack + deep boom + slide click + short room echo.
  try {
    const ctx = ensureAudio();
    const t = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.value = gainScale || 1;
    master.connect(ctx.destination);
    function noiseBurst(start, dur, filterType, freq, gain) {
      const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 1.6);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = filterType; f.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(gain, start);
      g.gain.exponentialRampToValueAtTime(0.001, start + dur);
      src.connect(f).connect(g).connect(master);
      src.start(start);
    }
    noiseBurst(t, 0.09, 'highpass', 1400, 0.9);            // crack
    noiseBurst(t, 0.42, 'lowpass', cutoff || 750, 1.0);    // .45 boom
    noiseBurst(t + 0.055, 0.05, 'bandpass', 2600, 0.35);   // slide cycling
    noiseBurst(t + 0.16, 0.3, 'lowpass', 500, 0.22);       // room echo
    const osc = ctx.createOscillator(), og = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(42, t + 0.28);
    og.gain.setValueAtTime(0.65, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.32);
    osc.connect(og).connect(master);
    osc.start(t); osc.stop(t + 0.35);
  } catch (e) { /* silent */ }
}

// ---------- helpers ----------
function showResult(text, ms) {
  resultEl.textContent = text;
  resultEl.classList.add('show');
  clearTimeout(showResult._t);
  showResult._t = setTimeout(() => resultEl.classList.remove('show'), ms || 1800);
}
function sourceEl() { return mode === 'cam' ? cam : scene; }
function sourceSize() {
  return mode === 'cam'
    ? { w: cam.videoWidth || 0, h: cam.videoHeight || 0 }
    : { w: scene.naturalWidth || 0, h: scene.naturalHeight || 0 };
}
function isSourceReady() {
  if (mode === 'cam') {
    return cam.readyState >= 2 && cam.videoWidth > 0 && cam.videoHeight > 0;
  }
  if (mode === 'image') {
    return scene.complete && scene.naturalWidth > 0 && scene.naturalHeight > 0 &&
           sceneW > 0 && sceneH > 0;
  }
  return false;
}

// Screen centre -> source pixel coordinates
function aimPoint() {
  const { w, h } = sourceSize();
  if (!w || !h) return null;
  if (mode === 'cam') return { x: w / 2, y: h / 2 };
  const stageRect = stage.getBoundingClientRect();
  const rect = scene.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const sx = stageRect.left + stageRect.width / 2;
  const sy = stageRect.top + stageRect.height / 2;
  return {
    x: ((sx - rect.left) / rect.width) * w,
    y: ((sy - rect.top) / rect.height) * h
  };
}

// Source bbox -> screen rect relative to #stage
function bboxToScreen(bbox) {
  const { w, h } = sourceSize();
  if (!w || !h) return null;
  const stageRect = stage.getBoundingClientRect();
  if (mode === 'cam') {
    const scale = Math.max(stageRect.width / w, stageRect.height / h);
    const ox = (stageRect.width - w * scale) / 2;
    const oy = (stageRect.height - h * scale) / 2;
    return {
      left: ox + bbox[0] * scale,
      top: oy + bbox[1] * scale,
      width: bbox[2] * scale,
      height: bbox[3] * scale
    };
  }
  const rect = scene.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    left: (rect.left - stageRect.left) + (bbox[0] / w) * rect.width,
    top: (rect.top - stageRect.top) + (bbox[1] / h) * rect.height,
    width: (bbox[2] / w) * rect.width,
    height: (bbox[3] / h) * rect.height
  };
}

function renderTargetBox(bbox) {
  if (!bbox) {
    targetBox.style.display = 'none';
    return;
  }
  const r = bboxToScreen(bbox);
  if (!r) {
    targetBox.style.display = 'none';
    return;
  }
  targetBox.style.display = 'block';
  targetBox.style.left = r.left + 'px';
  targetBox.style.top = r.top + 'px';
  targetBox.style.width = r.width + 'px';
  targetBox.style.height = r.height + 'px';
  targetTag.classList.toggle('inside', r.top < 42);
  $('targetHp').textContent = targetHp;
}

// ---------- color sampling & comparison ----------
const sampleCanvas = document.createElement('canvas');
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

function median(arr) {
  arr.sort((a, b) => a - b);
  const mid = arr.length >> 1;
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) * 0.5;
}

function sampleColorAt(x, y) {
  if (!isSourceReady() || !sampleCtx) return null;
  const el = sourceEl(), { w, h } = sourceSize();
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= w || y < 0 || y >= h) return null;

  const r = Math.max(4, Math.min(24, Math.round(Math.min(w, h) * 0.015)));
  const x0 = Math.max(0, Math.min(w - 1, Math.round(x - r)));
  const y0 = Math.max(0, Math.min(h - 1, Math.round(y - r)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.round(x + r)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.round(y + r)));
  const sw = x1 - x0, sh = y1 - y0;
  if (sw <= 0 || sh <= 0) return null;

  try {
    sampleCanvas.width = sw;
    sampleCanvas.height = sh;
    sampleCtx.drawImage(el, x0, y0, sw, sh, 0, 0, sw, sh);
    const data = sampleCtx.getImageData(0, 0, sw, sh).data;
    const totalPixels = sw * sh;
    const step = totalPixels > 256 ? Math.ceil(totalPixels / 200) * 4 : 4;
    const rs = [], gs = [], bs = [];
    for (let i = 0; i < data.length; i += step) {
      rs.push(data[i]);
      gs.push(data[i + 1]);
      bs.push(data[i + 2]);
    }
    if (!rs.length) return null;
    return { r: median(rs), g: median(gs), b: median(bs) };
  } catch (e) {
    return null;
  }
}

function rgbToHsv(c) {
  const r = c.r / 255, g = c.g / 255, b = c.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  const s = max > 1e-6 ? d / max : 0;
  return { h, s, v: max };
}

function colorDistance(a, b) {
  if (!a || !b) return 1;
  const ha = rgbToHsv(a), hb = rgbToHsv(b);
  const maxS = Math.max(ha.s, hb.s);
  let dh = Math.abs(ha.h - hb.h);
  if (dh > 180) dh = 360 - dh;
  const dhNorm = dh / 180;
  const ds = Math.abs(ha.s - hb.s);
  const dv = Math.abs(ha.v - hb.v);

  if (maxS < 0.20) {
    // Low-saturation shirts (white / gray / black): compare brightness & saturation
    return Math.min(1, Math.hypot(ds * 0.85, dv * 0.78));
  }
  const hueTerm = dhNorm * 1.6 * Math.sqrt(ha.s * hb.s);
  return Math.min(1, Math.hypot(hueTerm, ds * 0.75, dv * 0.45));
}

// ---------- detection (serialized, shoot-priority) ----------
function runDetectionOnce() {
  if (!model || !isSourceReady()) return Promise.resolve([]);
  const t0 = performance.now();
  const p = model.detect(sourceEl()).then(preds => {
    detectMsTotal += performance.now() - t0;
    detectCount++;
    return preds.filter(item => item.class === 'person' && item.score >= PERSON_SCORE_MIN);
  }).finally(() => {
    if (detectPromise === p) detectPromise = null;
  });
  detectPromise = p;
  return p;
}

function personAtAim(persons, a) {
  if (!a || !persons.length) return null;
  const matches = persons.filter(p =>
    a.x >= p.bbox[0] && a.x <= p.bbox[0] + p.bbox[2] &&
    a.y >= p.bbox[1] && a.y <= p.bbox[1] + p.bbox[3]
  );
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  // Prefer the person whose centre is closest to the aim point
  matches.sort((p1, p2) => {
    const d1 = Math.hypot(a.x - (p1.bbox[0] + p1.bbox[2] / 2), a.y - (p1.bbox[1] + p1.bbox[3] / 2));
    const d2 = Math.hypot(a.x - (p2.bbox[0] + p2.bbox[2] / 2), a.y - (p2.bbox[1] + p2.bbox[3] / 2));
    return d1 - d2;
  });
  return matches[0];
}

function updateStats() {
  if (mode === 'solo' && typeof soloState !== 'undefined') {
    const acc = shots ? '・命中率 ' + Math.round((hits / shots) * 100) + '%' : '';
    statsEl.innerHTML =
      '敵人血量 ' + soloState.enemyHp + ' / 100<br>' +
      '射擊 ' + shots + ' 發・命中 ' + hits + ' 發' + acc;
    return;
  }
  const mins = startedAt ? ((Date.now() - startedAt) / 60000).toFixed(1) : '0.0';
  const avgMs = detectCount ? Math.round(detectMsTotal / detectCount) : 0;
  let batt = '電量：此瀏覽器不提供';
  if (batteryStart !== null && batteryNow !== null) {
    batt = '電量：' + Math.round(batteryStart * 100) + '% → ' + Math.round(batteryNow * 100) + '%';
  }
  statsEl.innerHTML =
    '射擊 ' + shots + ' 發・命中 ' + hits + ' 發<br>' +
    '平均判定 ' + avgMs + ' ms・已測 ' + mins + ' 分鐘<br>' + batt;
}

function scheduleLockCheck() {
  clearTimeout(lockTimer);
  lockTimer = null;
  if (mode !== 'image' && mode !== 'cam') return;
  lockTimer = setTimeout(lockCheck, LOCK_INTERVAL_MS);
}

// Low-frequency lock-on check (~2x/sec) to save battery
async function lockCheck() {
  lockTimer = null;
  if (mode !== 'image' && mode !== 'cam') return;
  if (document.hidden || !model || detectPromise || shootPending || shooting || !isSourceReady()) {
    scheduleLockCheck();
    return;
  }
  try {
    const persons = await runDetectionOnce();
    if (!mode || shootPending) return;
    const a = aimPoint();
    const p = personAtAim(persons, a);
    let locked = false;
    if (p) {
      lastTargetBbox = p.bbox;
      if (registeredColor) {
        const c = sampleColorAt(a.x, a.y);
        locked = c ? colorDistance(c, registeredColor) < COLOR_THRESHOLD : false;
      } else {
        locked = true;
      }
      renderTargetBox(p.bbox);
    } else {
      lastTargetBbox = null;
      renderTargetBox(null);
    }
    crosshair.classList.toggle('locked', locked);
  } catch (e) {
    /* keep background lock-on resilient */
  } finally {
    scheduleLockCheck();
  }
}

// ---------- actions ----------
function resetWeaponState() {
  clearTimeout(reloadTimer); reloadTimer = null;
  clearTimeout(reloadBeepTimer); reloadBeepTimer = null;
  clearTimeout(respawnTimer); respawnTimer = null;
  clearTimeout(registerColor._pulseTimer); registerColor._pulseTimer = null;
  reloading = false;
  shooting = false;
  shootPending = false;
  respawning = false;
  ammo = MAX_AMMO;
  $('ammo').textContent = ammo;
  fireBtn.disabled = false;
  reloadBtn.disabled = false;
  reloadBtn.textContent = '換彈';
  fireBtn.classList.remove('pulse');
}

async function shoot() {
  fireBtn.classList.remove('pulse');
  if (mode === 'solo') { soloShoot(); return; }
  if (!model || !mode || shooting) return;
  if (reloading) { showResult('換彈中，請稍候…', 900); return; }
  if (ammo <= 0) { showResult('沒子彈了，按換彈'); beep(220, 0.12); return; }
  if (!isSourceReady()) { showResult('畫面還沒準備好，請稍候'); return; }

  shooting = true;
  shootPending = true;
  fireBtn.disabled = true;

  ammo--; $('ammo').textContent = ammo; shots++;
  shotSound();
  showMuzzleFlash();
  const pistol = $('pistol');
  pistol.classList.remove('recoil'); void pistol.offsetWidth; pistol.classList.add('recoil');
  if (navigator.vibrate) navigator.vibrate(35);

  try {
    // Wait for any in-flight background detection so model.detect() never overlaps
    if (detectPromise) {
      try { await detectPromise; } catch (_) { /* ignore background error */ }
    }
    const persons = await runDetectionOnce();
    const a = aimPoint();
    const p = personAtAim(persons, a);
    if (p) {
      lastTargetBbox = p.bbox;
      renderTargetBox(p.bbox);
    } else {
      lastTargetBbox = null;
      renderTargetBox(null);
    }

    if (!p) {
      showResult('未命中：準星下沒有人');
      beep(330, 0.1, 'sine', 0.08);
    } else if (registeredColor) {
      const c = a ? sampleColorAt(a.x, a.y) : null;
      if (!c) {
        showResult('取色失敗，請把準星移回畫面內再射');
        beep(330, 0.1, 'sine', 0.08);
      } else {
        const dist = colorDistance(c, registeredColor);
        if (dist < COLOR_THRESHOLD) {
          registerHit('命中！顏色相符（差距 ' + dist.toFixed(2) + '）');
        } else {
          showResult('未命中：是人，但衣服顏色不對（差距 ' + dist.toFixed(2) + '）');
          beep(330, 0.1, 'sine', 0.08);
        }
      }
    } else {
      registerHit('命中！（還沒登記顏色，只認人）');
    }
  } catch (e) {
    showResult('判定發生錯誤，請再試一次');
    beep(240, 0.12, 'sine', 0.08);
  } finally {
    shootPending = false;
    shooting = false;
    fireBtn.disabled = reloading;
    updateStats();
  }
}

function registerHit(msg) {
  if (respawning) {
    showResult('目標已倒下，等待重生中…', 1400);
    beep(660, 0.07, 'sine', 0.08);
    return;
  }
  hits++;
  targetHp = Math.max(0, targetHp - 20);
  $('targetHp').textContent = targetHp;
  const hm = $('hitmarker');
  hm.classList.remove('show'); void hm.offsetWidth; hm.classList.add('show');
  beep(1320, 0.09, 'square', 0.1);
  if (navigator.vibrate) navigator.vibrate([30, 40, 30]);
  if (targetHp <= 0) {
    respawning = true;
    showResult('目標倒下！5 秒後重生', 2600);
    clearTimeout(respawnTimer);
    respawnTimer = setTimeout(() => {
      targetHp = 100;
      respawning = false;
      $('targetHp').textContent = targetHp;
      showResult('目標已重生，血量 100');
    }, RESPAWN_MS);
  } else {
    showResult(msg + '　目標血量 ' + targetHp);
  }
}

function reload() {
  if (!mode || reloading || ammo >= MAX_AMMO) return;
  if (mode === 'solo' && (typeof soloState === 'undefined' || !soloState.playing)) return;
  reloading = true;
  reloadBtn.disabled = true;
  fireBtn.disabled = true;
  reloadBtn.textContent = '換彈中';
  showResult('換彈匣中…', RELOAD_MS);
  beep(520, 0.08);
  clearTimeout(reloadBeepTimer);
  clearTimeout(reloadTimer);
  reloadBeepTimer = setTimeout(() => beep(780, 0.08), 500);
  reloadTimer = setTimeout(() => {
    ammo = MAX_AMMO;
    $('ammo').textContent = ammo;
    reloading = false;
    reloadBtn.disabled = false;
    fireBtn.disabled = shooting;
    reloadBtn.textContent = '換彈';
    showResult('換好了，' + MAX_AMMO + ' 發');
  }, RELOAD_MS);
}

function registerColor() {
  if (!mode || !isSourceReady()) {
    showResult('畫面還沒準備好，請稍候再登記');
    return;
  }
  const a = aimPoint();
  const c = a ? sampleColorAt(a.x, a.y) : null;
  if (!c) {
    showResult('取色失敗，請把準星對準畫面內的衣服');
    return;
  }
  registeredColor = c;
  const chip = $('colorChip');
  chip.style.display = 'block';
  chip.style.background = 'rgb(' + Math.round(c.r) + ',' + Math.round(c.g) + ',' + Math.round(c.b) + ')';
  registerBtn.textContent = '重新登記顏色';
  showResult('校正完成！直接按右下角「射擊」開始', 3200);
  fireBtn.classList.add('pulse');
  clearTimeout(registerColor._pulseTimer);
  registerColor._pulseTimer = setTimeout(() => fireBtn.classList.remove('pulse'), 4000);
  beep(990, 0.1, 'sine', 0.1);
}

// ---------- test scene layout & clamped drag ----------
function clampScene() {
  if (!sceneW || !sceneH) return;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  // Keep the screen centre (crosshair) strictly inside the test image with a small margin
  const marginX = Math.min(20, sceneW * 0.04);
  const marginY = Math.min(20, sceneH * 0.04);
  const minX = sw / 2 - sceneW + marginX;
  const maxX = sw / 2 - marginX;
  const minY = sh / 2 - sceneH + marginY;
  const maxY = sh / 2 - marginY;
  sceneX = Math.max(minX, Math.min(maxX, sceneX));
  sceneY = Math.max(minY, Math.min(maxY, sceneY));
}

function placeScene() {
  clampScene();
  scene.style.transform = 'translate3d(' + sceneX + 'px,' + sceneY + 'px,0)';
  if (lastTargetBbox && mode === 'image') renderTargetBox(lastTargetBbox);
}

function layoutScene(preserveAim) {
  const natW = scene.naturalWidth, natH = scene.naturalHeight;
  if (!natW || !natH) return;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  if (!sw || !sh) return;

  let prevFracX = 0.5, prevFracY = 0.5;
  if (preserveAim && sceneW > 0 && sceneH > 0 && lastStageW > 0 && lastStageH > 0) {
    prevFracX = (lastStageW / 2 - sceneX) / sceneW;
    prevFracY = (lastStageH / 2 - sceneY) / sceneH;
  }

  // Ensure the test scene is comfortably larger than the viewport in both axes
  const scale = Math.max(sw / natW, sh / natH) * 1.6;
  sceneW = Math.round(natW * scale);
  sceneH = Math.round(natH * scale);
  lastStageW = sw;
  lastStageH = sh;
  scene.style.width = sceneW + 'px';
  scene.style.height = sceneH + 'px';

  if (preserveAim) {
    sceneX = sw / 2 - prevFracX * sceneW;
    sceneY = sh / 2 - prevFracY * sceneH;
  } else {
    // Start with the person slightly off-centre so the player has to drag & aim
    sceneX = sw / 2 - sceneW * 0.68;
    sceneY = sh / 2 - sceneH * 0.58;
  }
  placeScene();
}

stage.addEventListener('pointerdown', e => {
  if (mode !== 'image') return;
  if (e.target && e.target.closest && e.target.closest('button')) return;
  if (drag) return;
  drag = { id: e.pointerId, x: e.clientX - sceneX, y: e.clientY - sceneY };
  scene.classList.add('dragging');
  try { stage.setPointerCapture(e.pointerId); } catch (_) {}
});
stage.addEventListener('pointermove', e => {
  if (!drag || e.pointerId !== drag.id) return;
  sceneX = e.clientX - drag.x;
  sceneY = e.clientY - drag.y;
  placeScene();
});
function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  drag = null;
  scene.classList.remove('dragging');
  try { stage.releasePointerCapture(e.pointerId); } catch (_) {}
}
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);

window.addEventListener('resize', () => {
  if (mode === 'image' && scene.naturalWidth > 0) {
    layoutScene(true);
  } else if (mode === 'cam' && lastTargetBbox) {
    renderTargetBox(lastTargetBbox);
  }
});

// ---------- CDN dynamic loader & media readiness ----------
function loadScript(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url + (url.includes('?') ? '&' : '?') + 't=' + Date.now();
    s.async = true;
    const timer = setTimeout(() => {
      s.remove();
      reject(new Error('timeout'));
    }, timeoutMs || 20000);
    s.onload = () => { clearTimeout(timer); resolve(); };
    s.onerror = () => { clearTimeout(timer); s.remove(); reject(new Error('load error')); };
    document.head.appendChild(s);
  });
}

async function loadFromFallbackList(urls, checkFn) {
  if (checkFn()) return true;
  for (const url of urls) {
    try {
      await loadScript(url, 20000);
      if (checkFn()) return true;
    } catch (_) { /* try next CDN */ }
  }
  return checkFn();
}

async function ensureLibraries() {
  const status = $('loadStatus');
  if (typeof window.tf === 'undefined') {
    status.textContent = '正在重新載入運算元件（TensorFlow.js）…';
    const ok = await loadFromFallbackList(TFJS_URLS, () => typeof window.tf !== 'undefined');
    if (!ok) throw new Error('tf_load_failed');
  }
  if (typeof window.cocoSsd === 'undefined') {
    status.textContent = '正在重新載入人體辨識元件（COCO-SSD）…';
    const ok = await loadFromFallbackList(COCO_URLS, () => typeof window.cocoSsd !== 'undefined');
    if (!ok) throw new Error('coco_load_failed');
  }
}

function waitForImageReady(img, timeoutMs) {
  if (img.complete && img.naturalWidth > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('img_timeout')); }, timeoutMs || 10000);
    function onLoad() {
      cleanup();
      if (img.naturalWidth > 0) resolve();
      else reject(new Error('img_empty'));
    }
    function onErr() { cleanup(); reject(new Error('img_error')); }
    function cleanup() {
      clearTimeout(timer);
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onErr);
    }
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onErr);
    if (img.complete && img.naturalWidth === 0) {
      // Retry loading the image once if it previously failed
      img.src = 'test-scene.webp?t=' + Date.now();
    }
  });
}

function waitForVideoReady(video, timeoutMs) {
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('video_timeout')); }, timeoutMs || 6000);
    function check() {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        cleanup();
        resolve();
      }
    }
    function cleanup() {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', check);
      video.removeEventListener('loadedmetadata', check);
      video.removeEventListener('playing', check);
    }
    video.addEventListener('loadeddata', check);
    video.addEventListener('loadedmetadata', check);
    video.addEventListener('playing', check);
    check();
  });
}

function stopCameraStream() {
  if (cam.srcObject) {
    try { cam.srcObject.getTracks().forEach(t => t.stop()); } catch (_) {}
    cam.srcObject = null;
  }
}

// ---------- start ----------
async function loadModel() {
  if (model) return true;
  const status = $('loadStatus');
  try {
    await ensureLibraries();
    status.textContent = '辨識模型下載中，第一次會等比較久…';
    model = await window.cocoSsd.load({ base: 'lite_mobilenet_v2' });
    status.textContent = '模型準備好了！';
    return true;
  } catch (e) {
    if (e && (e.message === 'tf_load_failed' || e.message === 'coco_load_failed')) {
      status.textContent = '辨識元件載入失敗，請確認網路連線後再按一次重試，或重新整理頁面。';
    } else {
      status.textContent = '辨識模型下載失敗，請檢查網路連線後再試一次。';
    }
    return false;
  }
}

function setStartButtonsDisabled(disabled) {
  const sSolo = $('startSolo');
  if (sSolo) sSolo.disabled = disabled;
  $('startImage').disabled = disabled;
  $('startCam').disabled = disabled;
}

async function begin(selectedMode) {
  ensureAudio();
  setStartButtonsDisabled(true);
  if (!(await loadModel())) {
    setStartButtonsDisabled(false);
    return;
  }

  if (selectedMode === 'cam') {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('loadStatus').textContent = '目前瀏覽器環境無法開啟相機（需使用 https 網址開啟）。先用「內建測試圖」也可以。';
      setStartButtonsDisabled(false);
      return;
    }
    try {
      $('loadStatus').textContent = '正在開啟相機…';
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
      cam.srcObject = stream;
      cam.style.display = 'block';
      scene.style.display = 'none';
      await cam.play();
      await waitForVideoReady(cam, 6000);
      $('modeBox').textContent = '相機測試';
    } catch (e) {
      cam.style.display = 'none';
      stopCameraStream();
      if (e && (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError')) {
        $('loadStatus').textContent = '沒有相機權限，請在瀏覽器設定允許使用相機，或先用「內建測試圖」。';
      } else if (e && (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError')) {
        $('loadStatus').textContent = '找不到可用的相機鏡頭，請先用「內建測試圖」。';
      } else {
        $('loadStatus').textContent = '相機無法啟動（需使用 https 連結並允許權限）。先用「內建測試圖」也可以。';
      }
      setStartButtonsDisabled(false);
      return;
    }
  } else {
    try {
      $('loadStatus').textContent = '正在載入測試圖…';
      await waitForImageReady(scene, 10000);
      cam.style.display = 'none';
      scene.style.display = 'block';
      layoutScene(false);
      $('modeBox').textContent = '內建測試圖・拖動瞄準';
    } catch (e) {
      $('loadStatus').textContent = '內建測試圖載入失敗，請重新整理頁面再試。';
      setStartButtonsDisabled(false);
      return;
    }
  }

  mode = selectedMode;
  $('startScreen').style.display = 'none';
  const rBg = $('roomBg'), en = $('enemy'), go = $('gameOver'), cd = $('countdown');
  if (rBg) rBg.style.display = 'none';
  if (en) en.style.display = 'none';
  if (go) go.style.display = 'none';
  if (cd) cd.style.display = 'none';
  registerBtn.style.display = '';
  resetWeaponState();
  shots = 0; hits = 0; detectMsTotal = 0; detectCount = 0;
  targetHp = 100; lastTargetBbox = null;
  renderTargetBox(null);
  crosshair.classList.remove('locked');
  $('myHp').textContent = 100;
  $('hpBar').style.width = '100%';
  $('hpBar').style.background = '#35e065';
  statsEl.style.display = 'block';
  startedAt = Date.now();
  if (navigator.getBattery) {
    navigator.getBattery().then(b => {
      batteryStart = b.level; batteryNow = b.level;
      b.addEventListener('levelchange', () => { batteryNow = b.level; updateStats(); });
      updateStats();
    }).catch(() => {});
  }
  updateStats();
  scheduleLockCheck();
  if (mode === 'image' && !registeredColor) {
    registeredColor = { r: 115, g: 16, b: 14 };
    const chip = $('colorChip');
    chip.style.display = 'block';
    chip.style.background = 'rgb(115,16,14)';
    registerBtn.textContent = '重新登記顏色';
  } else if (registeredColor) {
    const chip = $('colorChip');
    chip.style.display = 'block';
    chip.style.background = 'rgb(' + Math.round(registeredColor.r) + ',' + Math.round(registeredColor.g) + ',' + Math.round(registeredColor.b) + ')';
    registerBtn.textContent = '重新登記顏色';
  } else {
    $('colorChip').style.display = 'none';
    registerBtn.textContent = '登記衣服顏色';
  }
  if (mode === 'image') {
    fireBtn.classList.add('pulse');
    clearTimeout(registerColor._pulseTimer);
    registerColor._pulseTimer = setTimeout(() => fireBtn.classList.remove('pulse'), 3500);
  }
  showResult(mode === 'image' ? '已預設登記紅色：準星對準紅衣人，直接按右下「射擊」' : '把準星對準一個人，按右下「射擊」', 3200);
}

document.addEventListener('visibilitychange', () => {
  if (mode !== 'image' && mode !== 'cam') return;
  if (document.hidden) {
    clearTimeout(lockTimer);
    lockTimer = null;
  } else {
    scheduleLockCheck();
  }
});

window.addEventListener('pagehide', stopCameraStream);

$('startImage').addEventListener('click', () => begin('image'));
$('startCam').addEventListener('click', () => begin('cam'));
fireBtn.addEventListener('click', shoot);
reloadBtn.addEventListener('click', reload);
registerBtn.addEventListener('click', registerColor);

// ---------- fullscreen + installable (PWA) ----------
const fullscreenBtn = document.getElementById('fullscreenBtn');
if (fullscreenBtn) {
  fullscreenBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      if (screen.orientation && screen.orientation.lock) {
        try { await screen.orientation.lock('landscape'); } catch (e) { /* not supported */ }
      }
    } catch (e) { /* fullscreen not available; game still works */ }
  });
}
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !mode) location.reload();
  });
}

function showMuzzleFlash() {
  const f = document.getElementById('muzzleFlash');
  if (!f) return;
  f.classList.remove('show'); void f.offsetWidth; f.classList.add('show');
}
