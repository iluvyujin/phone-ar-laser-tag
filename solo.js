'use strict';
// ===== Single-player mode: virtual enemy in the living room =====
const roomBg = document.getElementById('roomBg');
const enemyEl = document.getElementById('enemy');
const enemyFlash = document.getElementById('enemyFlash');
const countdownEl = document.getElementById('countdown');
const gameOverEl = document.getElementById('gameOver');

const soloState = {
  playing: false,
  runId: 0,
  playerHp: 100,
  enemyHp: 100,
  viewX: 0, viewY: 0,          // look-around offset (px)
  enemyX: 0.55,                // fraction of stage width
  enemyTargetX: 0.55,
  enemyScale: 1,
  duckUntil: 0,
  nextMoveAt: 0,
  nextShotAt: 0,
  startedAt: 0,
  lastFrameAt: 0,
  raf: null,
  lastAimMoveAt: 0
};

let soloDrag = null;

function soloCenter() {
  const sr = stage.getBoundingClientRect();
  return { cx: sr.left + sr.width / 2, cy: sr.top + sr.height / 2 };
}

function getEnemyHitZone(cx, cy, now) {
  if (now < soloState.duckUntil) return null;
  const r = enemyEl.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  if (cy < r.top || cy > r.bottom) return null;
  const headBottom = r.top + r.height * 0.17;
  if (cy <= headBottom) {
    return (cx >= r.left + r.width * 0.32 && cx <= r.right - r.width * 0.32) ? 'head' : null;
  }
  return (cx >= r.left + r.width * 0.18 && cx <= r.right - r.width * 0.18) ? 'body' : null;
}

function soloLayout() {
  const sw = stage.clientWidth, sh = stage.clientHeight;
  if (!sw || !sh) return;
  roomBg.style.width = (sw * 1.18) + 'px';
  roomBg.style.height = (sh * 1.18) + 'px';
  roomBg.style.left = (-sw * 0.09 + soloState.viewX * 0.35) + 'px';
  roomBg.style.top = (-sh * 0.09 + soloState.viewY * 0.35) + 'px';

  const h = sh * 0.86 * soloState.enemyScale;
  const aspect = (enemyEl.naturalWidth && enemyEl.naturalHeight)
    ? (enemyEl.naturalWidth / enemyEl.naturalHeight)
    : (688 / 1851);
  const w = h * aspect;
  const ducking = performance.now() < soloState.duckUntil;
  const yOff = ducking ? h * 0.36 : 0;

  enemyEl.style.height = h + 'px';
  enemyEl.style.left = (soloState.enemyX * sw + soloState.viewX - w / 2) + 'px';
  enemyEl.style.top = (sh - h + sh * 0.04 + soloState.viewY + yOff) + 'px';
  enemyEl.classList.toggle('ducking', ducking);
}

function soloLoop(now) {
  if (!soloState.playing) {
    soloState.raf = null;
    return;
  }
  const dt = soloState.lastFrameAt ? Math.min(0.05, Math.max(0, (now - soloState.lastFrameAt) / 1000)) : 0.016;
  soloState.lastFrameAt = now;

  // Enemy strafes to a new spot every 1.2-2.4s, sometimes ducks
  if (now > soloState.nextMoveAt) {
    soloState.enemyTargetX = 0.22 + Math.random() * 0.56;
    soloState.enemyScale = 0.88 + Math.random() * 0.28;
    if (Math.random() < 0.35) soloState.duckUntil = now + 650 + Math.random() * 700;
    soloState.nextMoveAt = now + 1200 + Math.random() * 1200;
  }
  // Frame-rate independent smoothing (same speed on 60Hz/90Hz/120Hz)
  const alpha = 1 - Math.exp(-2.8 * dt);
  soloState.enemyX += (soloState.enemyTargetX - soloState.enemyX) * alpha;

  // Enemy shoots back when not ducking
  if (now > soloState.nextShotAt && now > soloState.duckUntil) {
    enemyShoot(now);
    if (!soloState.playing) return;
    soloState.nextShotAt = now + 1900 + Math.random() * 1500;
  }

  soloLayout();

  // Crosshair lock feedback uses the exact same hit geometry as soloShoot
  const { cx, cy } = soloCenter();
  crosshair.classList.toggle('locked', !!getEnemyHitZone(cx, cy, now));

  soloState.raf = requestAnimationFrame(soloLoop);
}

function enemyShoot(now) {
  if (!soloState.playing) return;
  const r = enemyEl.getBoundingClientRect();
  if (r.width > 0 && r.height > 0) {
    enemyFlash.style.left = (r.left + r.width * 0.58) + 'px';
    enemyFlash.style.top = (r.top + r.height * 0.155) + 'px';
    enemyFlash.classList.remove('show'); void enemyFlash.offsetWidth; enemyFlash.classList.add('show');
  }
  shotSound(0.32, 850);
  // Harder to hit the player right after they moved their aim
  const recentlyMoved = now - soloState.lastAimMoveAt < 450;
  const hitChance = recentlyMoved ? 0.22 : 0.48;
  if (Math.random() < hitChance) {
    soloState.playerHp = Math.max(0, soloState.playerHp - 12);
    document.getElementById('myHp').textContent = soloState.playerHp;
    document.getElementById('hpBar').style.width = soloState.playerHp + '%';
    document.getElementById('hpBar').style.background = soloState.playerHp <= 30 ? '#ff453a' : '#35e065';
    const df = document.getElementById('damageFlash');
    df.style.transition = 'none'; df.style.opacity = '1';
    requestAnimationFrame(() => { df.style.transition = 'opacity .5s'; df.style.opacity = '0'; });
    if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
    showResult('你中彈了！血量 ' + soloState.playerHp, 1200);
    if (soloState.playerHp <= 0) endSolo(false);
  } else {
    showResult('敵人開槍，沒打中你！', 900);
  }
}

function soloShoot() {
  if (!soloState.playing) return;
  if (reloading) { showResult('換彈中，請稍候…', 900); return; }
  if (ammo <= 0) { showResult('沒子彈了，按換彈'); beep(220, 0.12); return; }

  ammo--; document.getElementById('ammo').textContent = ammo; shots++;
  shotSound(1, 750);
  showMuzzleFlash();
  const pistol = document.getElementById('pistol');
  pistol.classList.remove('recoil'); void pistol.offsetWidth; pistol.classList.add('recoil');
  if (navigator.vibrate) navigator.vibrate(45);

  const now = performance.now();
  const { cx, cy } = soloCenter();
  const zone = getEnemyHitZone(cx, cy, now);
  if (zone) {
    const headshot = zone === 'head';
    const dmg = headshot ? 50 : 20;
    hits++;
    soloState.enemyHp = Math.max(0, soloState.enemyHp - dmg);
    targetHp = soloState.enemyHp;
    const hm = document.getElementById('hitmarker');
    hm.classList.remove('show'); void hm.offsetWidth; hm.classList.add('show');
    beep(headshot ? 1760 : 1320, 0.09, 'square', 0.1);
    enemyEl.classList.remove('hit'); void enemyEl.offsetWidth; enemyEl.classList.add('hit');
    // Enemy dodges after being hit
    soloState.enemyTargetX = 0.2 + Math.random() * 0.6;
    if (Math.random() < 0.5) soloState.duckUntil = now + 700;
    showResult((headshot ? '爆頭！' : '命中！') + '敵人血量 ' + soloState.enemyHp, 1300);
    updateStats();
    if (soloState.enemyHp <= 0) endSolo(true);
    return;
  }

  const r = enemyEl.getBoundingClientRect();
  const inX = r.width > 0 && cx >= r.left + r.width * 0.18 && cx <= r.right - r.width * 0.18;
  const ducking = now < soloState.duckUntil;
  showResult(ducking && inX ? '他躲下去了，等他探頭再射！' : '未命中', 900);
  updateStats();
}

function stopSoloLoop() {
  soloState.playing = false;
  if (soloState.raf !== null) {
    cancelAnimationFrame(soloState.raf);
    soloState.raf = null;
  }
  soloDrag = null;
  crosshair.classList.remove('locked');
}

function endSolo(won) {
  stopSoloLoop();
  resetWeaponState();
  const secs = Math.max(0, Math.round((Date.now() - soloState.startedAt) / 1000));
  document.getElementById('gameOverTitle').textContent = won ? '你贏了！' : '你倒下了';
  document.getElementById('gameOverText').textContent =
    '用時 ' + secs + ' 秒・射擊 ' + shots + ' 發・命中 ' + hits + ' 發' +
    (shots ? '・命中率 ' + Math.round((hits / shots) * 100) + '%' : '');
  gameOverEl.style.display = 'flex';
  beep(won ? 1046 : 262, 0.35, 'sine', 0.12);
}

function returnToMenu() {
  soloState.runId++;
  stopSoloLoop();
  resetWeaponState();
  mode = null;
  gameOverEl.style.display = 'none';
  countdownEl.style.display = 'none';
  roomBg.style.display = 'none';
  enemyEl.style.display = 'none';
  enemyEl.classList.remove('ducking', 'hit');
  targetBox.style.display = 'none';
  statsEl.style.display = 'none';
  registerBtn.style.display = '';
  setStartButtonsDisabled(false);
  document.getElementById('startScreen').style.display = 'flex';
}

async function startSolo() {
  ensureAudio();
  const myRunId = ++soloState.runId;
  stopSoloLoop();
  resetWeaponState();

  document.getElementById('startScreen').style.display = 'none';
  gameOverEl.style.display = 'none';
  mode = 'solo';
  cam.style.display = 'none';
  scene.style.display = 'none';
  targetBox.style.display = 'none';
  roomBg.style.display = 'block';
  enemyEl.style.display = 'block';
  enemyEl.classList.remove('ducking', 'hit');
  registerBtn.style.display = 'none';
  document.getElementById('colorChip').style.display = 'none';
  document.getElementById('modeBox').textContent = '單人對戰・M1911A1';
  statsEl.style.display = 'block';

  // Reset state
  soloState.playerHp = 100;
  soloState.enemyHp = 100;
  targetHp = 100;
  soloState.viewX = 0;
  soloState.viewY = 0;
  soloState.enemyX = 0.55;
  soloState.enemyTargetX = 0.55;
  soloState.enemyScale = 1;
  soloState.duckUntil = 0;
  soloState.lastAimMoveAt = 0;
  soloState.lastFrameAt = 0;
  shots = 0;
  hits = 0;
  document.getElementById('myHp').textContent = 100;
  document.getElementById('hpBar').style.width = '100%';
  document.getElementById('hpBar').style.background = '#35e065';
  startedAt = Date.now();
  updateStats();
  soloLayout();

  // Countdown, then fight
  countdownEl.style.display = 'flex';
  for (const n of ['3', '2', '1', '開始！']) {
    if (soloState.runId !== myRunId || mode !== 'solo') return;
    countdownEl.textContent = n;
    beep(n === '開始！' ? 1046 : 660, 0.15, 'sine', 0.1);
    await new Promise(r => setTimeout(r, n === '開始！' ? 450 : 650));
  }
  if (soloState.runId !== myRunId || mode !== 'solo') return;

  countdownEl.style.display = 'none';
  soloState.playing = true;
  soloState.startedAt = Date.now();
  const now = performance.now();
  soloState.lastFrameAt = now;
  soloState.nextMoveAt = now + 900;
  soloState.nextShotAt = now + 2400;
  soloState.duckUntil = 0;
  soloState.raf = requestAnimationFrame(soloLoop);
  showResult('拖動畫面瞄準，準星變紅就開槍！', 2200);
}

// Drag to look around in solo mode (supports simultaneous drag + fire button tap)
stage.addEventListener('pointerdown', e => {
  if (mode !== 'solo') return;
  if (gameOverEl.style.display === 'flex') return;
  if (e.target && e.target.closest && e.target.closest('button')) return;
  if (soloDrag) return;
  soloDrag = { id: e.pointerId, x: e.clientX - soloState.viewX, y: e.clientY - soloState.viewY };
  try { stage.setPointerCapture(e.pointerId); } catch (_) {}
});
stage.addEventListener('pointermove', e => {
  if (mode !== 'solo' || !soloDrag || e.pointerId !== soloDrag.id) return;
  const maxX = stage.clientWidth * 0.28, maxY = stage.clientHeight * 0.16;
  soloState.viewX = Math.max(-maxX, Math.min(maxX, e.clientX - soloDrag.x));
  soloState.viewY = Math.max(-maxY, Math.min(maxY, e.clientY - soloDrag.y));
  soloState.lastAimMoveAt = performance.now();
  if (!soloState.playing) soloLayout();
});
function endSoloDrag(e) {
  if (!soloDrag || e.pointerId !== soloDrag.id) return;
  soloDrag = null;
  try { stage.releasePointerCapture(e.pointerId); } catch (_) {}
}
stage.addEventListener('pointerup', endSoloDrag);
stage.addEventListener('pointercancel', endSoloDrag);

window.addEventListener('resize', () => { if (mode === 'solo') soloLayout(); });
enemyEl.addEventListener('load', () => { if (mode === 'solo') soloLayout(); });

document.addEventListener('visibilitychange', () => {
  if (mode !== 'solo' || !soloState.playing) return;
  if (!document.hidden) {
    const now = performance.now();
    soloState.lastFrameAt = now;
    if (soloState.nextShotAt < now + 900) soloState.nextShotAt = now + 900;
  }
});

document.getElementById('startSolo').addEventListener('click', startSolo);
document.getElementById('restartBtn').addEventListener('click', startSolo);
document.getElementById('backBtn').addEventListener('click', returnToMenu);
