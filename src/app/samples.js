// Procedurally generated sample images (drawn on Canvas in the browser).
// Each sample targets a different tracing strength: text, flat UI,
// gradients, and a heavy stress scene.

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function textSample() {
  const c = makeCanvas(880, 440);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 880, 440);
  ctx.fillStyle = '#111827';
  ctx.font = '700 92px Arial, sans-serif';
  ctx.fillText('Vectorize me!', 48, 150);
  ctx.fillStyle = '#dc2626';
  ctx.font = '700 64px Arial, sans-serif';
  ctx.fillText('Clean letters,', 48, 250);
  ctx.fillStyle = '#2563eb';
  ctx.fillText('no garbage.', 48, 330);
  ctx.fillStyle = '#6b7280';
  ctx.font = '400 30px Arial, sans-serif';
  ctx.fillText('Anti-aliased edges snap to true solid colors · straight stems stay straight', 48, 395);
  return c;
}

export function hudSample() {
  const c = makeCanvas(880, 520);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#0b1220'; ctx.fillRect(0, 0, 880, 520);
  roundRectPath(ctx, 30, 30, 820, 460, 24);
  ctx.fillStyle = '#111c30'; ctx.fill();
  ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 3; ctx.stroke();
  // Avatar circle
  ctx.beginPath(); ctx.arc(120, 130, 62, 0, Math.PI * 2);
  ctx.fillStyle = '#38bdf8'; ctx.fill();
  ctx.beginPath(); ctx.arc(120, 130, 38, 0, Math.PI * 2);
  ctx.fillStyle = '#a78bfa'; ctx.fill();
  // Health / mana bars
  const bar = (x, y, w, frac, color) => {
    roundRectPath(ctx, x, y, w, 22, 11);
    ctx.fillStyle = '#1e293b'; ctx.fill();
    roundRectPath(ctx, x, y, Math.max(22, w * frac), 22, 11);
    ctx.fillStyle = color; ctx.fill();
  };
  bar(220, 70, 420, 0.82, '#34d399');
  bar(220, 106, 420, 0.46, '#38bdf8');
  bar(220, 142, 300, 0.97, '#f59e0b');
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '700 34px Arial, sans-serif';
  ctx.fillText('PLAYER 1', 220, 222);
  ctx.font = '400 26px Arial, sans-serif';
  ctx.fillStyle = '#94a3b8';
  ctx.fillText('Level 42 · Score 128,500', 220, 258);
  // Icon buttons row
  const icons = ['#f87171', '#fbbf24', '#34d399', '#a78bfa', '#f472b6'];
  icons.forEach((col, i) => {
    const x = 60 + i * 96;
    roundRectPath(ctx, x, 330, 72, 72, 14);
    ctx.fillStyle = col; ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.85)';
    ctx.beginPath(); ctx.arc(x + 36, 366, 14, 0, Math.PI * 2); ctx.fill();
  });
  ctx.fillStyle = '#64748b';
  ctx.font = '400 22px Arial, sans-serif';
  ctx.fillText('Flat UI shapes trace to native rects and circles.', 60, 452);
  return c;
}

export function sunsetSample() {
  const c = makeCanvas(880, 520);
  const ctx = c.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, 520);
  sky.addColorStop(0, '#1e295c');
  sky.addColorStop(0.45, '#b45a78');
  sky.addColorStop(0.72, '#f59e0b');
  sky.addColorStop(1, '#fde68a');
  ctx.fillStyle = sky; ctx.fillRect(0, 0, 880, 520);
  // Sun with glow
  const glow = ctx.createRadialGradient(600, 380, 10, 600, 380, 150);
  glow.addColorStop(0, 'rgba(253,224,130,0.95)');
  glow.addColorStop(1, 'rgba(253,224,130,0)');
  ctx.fillStyle = glow; ctx.fillRect(430, 210, 340, 340);
  ctx.beginPath(); ctx.arc(600, 380, 52, 0, Math.PI * 2);
  ctx.fillStyle = '#fde082'; ctx.fill();
  // Mountain silhouettes
  const ridge = (base, amp, phase, color) => {
    ctx.beginPath();
    ctx.moveTo(0, 520);
    for (let x = 0; x <= 880; x += 8) {
      const y = base + Math.sin(x * 0.012 + phase) * amp + Math.sin(x * 0.004 + phase * 2) * amp * 0.7;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(880, 520);
    ctx.closePath();
    ctx.fillStyle = color; ctx.fill();
  };
  ridge(360, 62, 0.0, '#40305c');
  ridge(410, 46, 2.1, '#261c42');
  ridge(458, 32, 4.0, '#120e26');
  return c;
}

export function stressSample() {
  const c = makeCanvas(900, 600);
  const ctx = c.getContext('2d');
  const rnd = seededRandom(4242);
  ctx.fillStyle = '#dbe4ef'; ctx.fillRect(0, 0, 900, 600);
  // Checkerboard band
  for (let gx = 0; gx < 15; gx++) {
    for (let gy = 0; gy < 4; gy++) {
      ctx.fillStyle = (gx + gy) % 2 ? '#cbd5e1' : '#e2e8f0';
      ctx.fillRect(gx * 60, gy * 60, 60, 60);
    }
  }
  // Gradient lower band
  const g = ctx.createLinearGradient(0, 360, 900, 600);
  g.addColorStop(0, '#334155');
  g.addColorStop(1, '#0284c7');
  ctx.fillStyle = g; ctx.fillRect(0, 360, 900, 240);
  // Random circles and rects
  for (let i = 0; i < 90; i++) {
    const col = `rgb(${Math.floor(rnd() * 255)},${Math.floor(rnd() * 255)},${Math.floor(rnd() * 255)})`;
    ctx.fillStyle = col;
    if (rnd() < 0.55) {
      ctx.beginPath();
      ctx.arc(rnd() * 900, rnd() * 600, 5 + rnd() * 28, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillRect(rnd() * 900, rnd() * 600, 8 + rnd() * 44, 8 + rnd() * 30);
    }
  }
  // Salt speckles
  ctx.fillStyle = '#0a0a0a';
  for (let i = 0; i < 1600; i++) ctx.fillRect(rnd() * 900, rnd() * 600, 2, 2);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 54px Arial, sans-serif';
  ctx.fillText('STRESS 2048', 36, 330);
  return c;
}

export const SAMPLES = { text: textSample, hud: hudSample, sunset: sunsetSample, stress: stressSample };
