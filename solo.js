'use strict';
// ===== Single-player mode: virtual enemy in the living room =====
const roomBg = document.getElementById('roomBg');
const enemyEl = document.getElementById('enemy');
const enemyFlash = document.getElementById('enemyFlash');
const countdownEl = document.getElementById('countdown');
const gameOverEl = document.getElementById('gameOver');

const soloState = {
  playing: false,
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
  raf: null,
  lastAimMoveAt: 0
};

function soloLayout() {
  const sw = stage.clientWidth, sh = stage.clientHeight;
  roomBg.style.width = (sw * 1.18) + 'px';
  roomBg.style.height = (sh * 1.18) + 'px';
  roomBg.style.left = (-sw * 0.09 + soloState.viewX * 0.35) + 'px';
  roomBg.style.top = (-sh * 0.09 + soloState.viewY * 0.35) + 'px';
  const h = sh * 0.86 * soloState.enemyScale;
  const ducking = performance.now() < soloState.duckUntil;
  const yOff = ducking ? h * 0.34 : 0;
  enemyEl.style.height = h + 'px';
  enemyEl.style.left = (soloState.enemyX * sw + soloState.viewX - enemyEl.offsetWidth / 2) + 'px';
  enemyEl.style.top = (sh - h + sh * 0.04 + soloState.viewY + yOff) + 'px';
  enemyEl.style.filter = ducking ? 'brightness(.92)' : '';
}

function soloLoop(now) {
  if (!soloState.playing) return;
  // enemy strafes to a new spot every 1.2-2.4s, sometimes ducks
  if (now > soloState.nextMoveAt) {
    soloState.enemyTargetX = 0.22 + Math.random() * 0.56;
    soloState.enemyScale = 0.88 + Math.random() * 0.3;
    if (Math.random() < 0.35) soloState.duckUntil = now + 650 + Math.random() * 700;
    soloState.nextMoveAt = now + 1200 + Math.random() * 1200;
  }
  soloState.enemyX += (soloState.enemyTargetX - soloState.enemyX) * 0.045;
  // enemy shoots back
  if (now > soloState.nextShotAt && now > soloState.duckUntil) {
    enemyShoot(now);
    soloState.nextShotAt = now + 1900 + Math.random() * 1500;
  }
  soloLayout();
  // crosshair lock feedback (geometry, no AI needed)
  const r = enemyEl.getBoundingClientRect();
  const cx = stage.clientWidth / 2, cy = stage.clientHeight / 2;
  const locked = cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
  crosshair.classList.toggle('locked', locked);
  soloState.raf = requestAnimationFrame(soloLoop);
}

function enemyShoot(now) {
  if (!soloState.playing) return;
  const r = enemyEl.getBoundingClientRect();
  enemyFlash.style.left = (r.left + r.width * 0.56) + 'px';
  enemyFlash.style.top = (r.top + r.height * 0.17) + 'px';
  enemyFlash.classList.remove('show'); void enemyFlash.offsetWidth; enemyFlash.classList.add('show');
  shotSound(0.32, 850);
  // harder to hit the player right after they moved their aim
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
  if (!soloState.playing || reloading) {
    if (reloading) showResult('換彈中，請稍候…', 900);
    return;
  }
  if (ammo <= 0) { showResult('沒子彈了，按換彈'); beep(220, 0.12); return; }
  ammo--; document.getElementById('ammo').textContent = ammo; shots++;
  shotSound(1, 750);
  showMuzzleFlash();
  const pistol = document.getElementById('pistol');
  pistol.classList.remove('recoil'); void pistol.offsetWidth; pistol.classList.add('recoil');
  if (navigator.vibrate) navigator.vibrate(45);

  const r = enemyEl.getBoundingClientRect();
  const cx = stage.clientWidth / 2, cy = stage.clientHeight / 2;
  const ducking = performance.now() < soloState.duckUntil;
  const inX = cx >= r.left + r.width * 0.18 && cx <= r.right - r.width * 0.18;
  const inY = cy >= r.top && cy <= r.bottom;
  if (inX && inY && !ducking) {
    const headshot = cy <= r.top + r.height * 0.13;
    const dmg = headshot ? 50 : 20;
    hits++;
    soloState.enemyHp = Math.max(0, soloState.enemyHp - dmg);
    targetHp = soloState.enemyHp;
    const hm = document.getElementById('hitmarker');
    hm.classList.remove('show'); void hm.offsetWidth; hm.classList.add('show');
    beep(headshot ? 1760 : 1320, 0.09, 'square', 0.1);
    enemyEl.classList.remove('hit'); void enemyEl.offsetWidth; enemyEl.classList.add('hit');
    // enemy dodges after being hit
    soloState.enemyTargetX = 0.2 + Math.random() * 0.6;
    if (Math.random() < 0.5) soloState.duckUntil = performance.now() + 700;
    showResult((headshot ? '爆頭！' : '命中！') + '敵人血量 ' + soloState.enemyHp, 1300);
    if (soloState.enemyHp <= 0) endSolo(true);
  } else {
    showResult(ducking && inX ? '他躲下去了，沒打中！' : '未命中', 900);
  }
  updateStats();
}

function endSolo(won) {
  soloState.playing = false;
  cancelAnimationFrame(soloState.raf);
  const secs = Math.round((Date.now() - soloState.startedAt) / 1000);
  document.getElementById('gameOverTitle').textContent = won ? '你贏了！' : '你倒下了';
  document.getElementById('gameOverText').textContent =
    '用時 ' + secs + ' 秒・射擊 ' + shots + ' 發・命中 ' + hits + ' 發' +
    (shots ? '・命中率 ' + Math.round(hits / shots * 100) + '%' : '');
  gameOverEl.style.display = 'flex';
  beep(won ? 1046 : 262, 0.35, 'sine', 0.12);
}

async function startSolo() {
  document.getElementById('startScreen').style.display = 'none';
  gameOverEl.style.display = 'none';
  mode = 'solo';
  cam.style.display = 'none';
  scene.style.display = 'none';
  roomBg.style.display = 'block';
  enemyEl.style.display = 'block';
  registerBtn.style.display = 'none';
  document.getElementById('colorChip').style.display = 'none';
  document.getElementById('modeBox').textContent = '單人對戰・M1911A1';
  statsEl.style.display = 'block';
  // reset state
  soloState.playerHp = 100; soloState.enemyHp = 100; targetHp = 100;
  soloState.viewX = 0; soloState.viewY = 0;
  soloState.enemyX = 0.55; soloState.enemyTargetX = 0.55; soloState.enemyScale = 1;
  ammo = MAX_AMMO; shots = 0; hits = 0;
  document.getElementById('ammo').textContent = ammo;
  document.getElementById('myHp').textContent = 100;
  document.getElementById('hpBar').style.width = '100%';
  document.getElementById('hpBar').style.background = '#35e065';
  startedAt = Date.now();
  updateStats();
  soloLayout();
  // countdown, then fight
  countdownEl.style.display = 'flex';
  for (const n of ['3', '2', '1', '開始！']) {
    countdownEl.textContent = n;
    beep(n === '開始！' ? 1046 : 660, 0.15, 'sine', 0.1);
    await new Promise(r => setTimeout(r, n === '開始！' ? 450 : 650));
  }
  countdownEl.style.display = 'none';
  soloState.playing = true;
  soloState.startedAt = Date.now();
  const now = performance.now();
  soloState.nextMoveAt = now + 900;
  soloState.nextShotAt = now + 2400;
  soloState.duckUntil = 0;
  soloState.raf = requestAnimationFrame(soloLoop);
  showResult('拖動畫面瞄準，準星變紅就開槍！', 2200);
}

// drag to look around in solo mode
let soloDrag = null;
stage.addEventListener('pointerdown', e => {
  if (mode !== 'solo') return;
  if (e.target && e.target.closest && e.target.closest('button')) return;
  soloDrag = { id: e.pointerId, x: e.clientX - soloState.viewX, y: e.clientY - soloState.viewY };
});
stage.addEventListener('pointermove', e => {
  if (mode !== 'solo' || !soloDrag || e.pointerId !== soloDrag.id) return;
  const maxX = stage.clientWidth * 0.28, maxY = stage.clientHeight * 0.16;
  soloState.viewX = Math.max(-maxX, Math.min(maxX, e.clientX - soloDrag.x));
  soloState.viewY = Math.max(-maxY, Math.min(maxY, e.clientY - soloDrag.y));
  soloState.lastAimMoveAt = performance.now();
  if (!soloState.playing) soloLayout();
});
function endSoloDrag(e) { if (soloDrag && e.pointerId === soloDrag.id) soloDrag = null; }
stage.addEventListener('pointerup', endSoloDrag);
stage.addEventListener('pointercancel', endSoloDrag);
window.addEventListener('resize', () => { if (mode === 'solo') soloLayout(); });

document.getElementById('startSolo').addEventListener('click', startSolo);
document.getElementById('restartBtn').addEventListener('click', startSolo);
document.getElementById('backBtn').addEventListener('click', () => location.reload());
