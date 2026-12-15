/**
 * Caméra de synthèse : vue verticale du sol sous le drone, générée de façon procédurale à partir des
 * coordonnées (le paysage défile quand le drone avance), avec feux et fumées simulés.
 * Mode visible ou thermique. Filigrane « IMAGE SIMULÉE » systématique.
 */
(function () {
  // ---- bruit de valeur déterministe (même paysage au même endroit)
  function hash(x, y) {
    let h = (x * 374761393 + y * 668265263) | 0;
    h = (h ^ (h >>> 13)) * 1274126177;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }
  const smooth = (t) => t * t * (3 - 2 * t);
  function noise(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    const u = smooth(xf), v = smooth(yf);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  function fbm(x, y) { return 0.55 * noise(x, y) + 0.28 * noise(x * 2.1, y * 2.1) + 0.17 * noise(x * 4.3, y * 4.3); }

  const M_LAT = 110574;
  const mLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);
  const IRON = [[0, 0, 10], [40, 0, 90], [120, 0, 140], [190, 30, 110], [235, 90, 40], [255, 160, 0], [255, 225, 80], [255, 255, 230]];
  function ironbow(t) {
    t = Math.max(0, Math.min(1, t)) * (IRON.length - 1);
    const i = Math.floor(t), f = t - i, a = IRON[i], b = IRON[Math.min(i + 1, IRON.length - 1)];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }

  /**
   * drone : { code, lat, lon, alt, heading, battery }   fires : [{ lat, lon, radius_m }]
   * wind : { fromDeg, kmh }   opts : { thermal, w, h, time }
   */
  function render(canvas, drone, fires, wind, opts) {
    const w = opts.w, h = opts.h;
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, h);
    const fov = (75 * Math.PI) / 180;
    const range = opts.aim ? Math.hypot(Math.max(drone.alt, 10), Math.hypot(((opts.aim.lon - drone.lon) * 111320 * Math.cos((drone.lat * Math.PI) / 180)), (opts.aim.lat - drone.lat) * 110574)) : Math.max(drone.alt, 10);
    const mpp = (2 * range * Math.tan(fov / 2)) / w; // mètres par pixel (distance de visée)
    const hd = (drone.heading * Math.PI) / 180, ch = Math.cos(hd), sh = Math.sin(hd);
    const kx = mLon(drone.lat);
    // repère local (m) du centre de l'image : sous le drone, ou point visé (orbite : caméra pointée vers le centre)
    const aim = opts.aim ?? drone;
    const slant = opts.aim ? Math.hypot((aim.lon - drone.lon) * kx, (aim.lat - drone.lat) * M_LAT) : 0;
    const cx0 = aim.lon * kx, cy0 = aim.lat * M_LAT;
    // feux en mètres locaux + fumée (direction sous le vent)
    const toward = (((wind.fromDeg + 180) % 360) * Math.PI) / 180;
    const wx = Math.sin(toward), wy = Math.cos(toward);
    const plumeLen = 150 + wind.kmh * 25;
    const F = fires.map((f) => ({ x: f.lon * kx - cx0, y: f.lat * M_LAT - cy0, r: f.radius_m }));
    const t = opts.time / 1000;
    const S = 1 / 90; // échelle du paysage (m → bruit)
    let p = 0;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++, p += 4) {
        // pixel → mètres (image orientée selon le cap du drone, haut = avant)
        const ix = (px - w / 2) * mpp, iy = (h / 2 - py) * mpp;
        const ex = ix * ch + iy * sh, ny = -ix * sh + iy * ch;
        const gx = cx0 + ex, gy = cy0 + ny;
        const n = fbm(gx * S, gy * S), d = noise(gx / 9, gy / 9), road = Math.abs(noise(gx / 700, gy / 700) - 0.5);
        // chaleur et fumée
        let heat = 0, smoke = 0, burnt = 0;
        for (const f of F) {
          const dx = ex - f.x, dy = ny - f.y, dist = Math.hypot(dx, dy);
          // contour irrégulier du feu
          const rr = f.r * (0.85 + 0.3 * noise(Math.atan2(dy, dx) * 3 + f.x / 50, f.y / 50));
          if (dist < rr * 0.78) { burnt = 1; const e = noise(gx / 4, gy / 4 + t * 0.5); if (e > 0.82) heat = Math.max(heat, 0.5 + (e - 0.82) * 2); else heat = Math.max(heat, 0.3); }
          else if (dist < rr) heat = Math.max(heat, 0.75 + 0.25 * noise(gx / 5 + t * 2, gy / 5));      // front de flammes
          else if (dist < rr * 1.25) heat = Math.max(heat, 0.18 * (1 - (dist - rr) / (rr * 0.25)));
          const along = dx * wx + dy * wy, across = Math.abs(-dx * wy + dy * wx);
          if (along > -f.r && along < plumeLen + f.r * 3) {
            const width = f.r + along * 0.35;
            if (across < width) smoke = Math.max(smoke, (1 - across / width) * Math.max(0, 1 - along / (plumeLen + f.r * 3)) * (0.6 + 0.4 * noise((along - t * 8) / 40, across / 40)));
          }
        }
        let r, g, b;
        if (opts.thermal) {
          const base = 0.18 + 0.12 * n + (road < 0.005 ? 0.08 : 0);
          [r, g, b] = ironbow(Math.max(base, heat > 0 ? 0.55 + heat * 0.45 : 0));
          if (smoke > 0) { const k = smoke * 0.15; r += (110 - r) * k; g += (60 - g) * k; b += (120 - b) * k; }
        } else {
          if (n > 0.55) { r = 34 + 30 * d; g = 72 + 40 * d; b = 30 + 15 * d; }        // forêt
          else if (n > 0.43) { r = 92 + 40 * d; g = 104 + 35 * d; b = 52 + 20 * d; }  // maquis
          else { r = 150 + 50 * d; g = 128 + 40 * d; b = 92 + 30 * d; }               // sol nu, cultures
          if (road < 0.005) { r = 196 + 15 * d; g = 178 + 12 * d; b = 140 + 10 * d; }   // piste
          if (burnt) { r = 38 + 20 * d; g = 34 + 16 * d; b = 30 + 14 * d; }        // zone brûlée
          if (heat >= 0.5) { const fl = 0.6 + 0.4 * noise(gx / 6 + t * 3, gy / 6); r = 255; g = 90 + 140 * fl * (heat - 0.3); b = 10 + 50 * fl; } // flammes, braises
          else if (heat > 0.05 && !burnt) { r *= 0.8; g *= 0.75; b *= 0.7; }         // végétation desséchée en lisière
          if (smoke > 0) { const k = Math.min(0.8, smoke * 1.2); const sg = 150 + 60 * noise(gx / 30 - t, gy / 30); r += (sg - r) * k; g += (sg - g) * k; b += (sg + 6 - b) * k; }
        }
        img.data[p] = r; img.data[p + 1] = g; img.data[p + 2] = b; img.data[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    // ---- surimpressions
    const fs = Math.max(11, Math.round(w / 55));
    ctx.save();
    ctx.translate(w / 2, h / 2); ctx.rotate(-0.35);
    ctx.font = `bold ${Math.round(w / 16)}px sans-serif`; ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(255,255,255,0.22)'; ctx.fillText('IMAGE SIMULÉE – NON RÉELLE', 0, 0);
    ctx.restore();
    ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(0, 0, w, fs * 1.8); ctx.fillRect(0, h - fs * 1.8, w, fs * 1.8);
    ctx.font = `${fs}px monospace`; ctx.fillStyle = '#fff'; ctx.textAlign = 'left';
    const ts = new Date(opts.time).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    ctx.fillText(`${drone.code}  ${opts.thermal ? 'THERMIQUE' : 'VISIBLE'}  ${ts}`, fs * 0.6, fs * 1.25);
    ctx.fillText(`${drone.lat.toFixed(5)}, ${drone.lon.toFixed(5)}  ALT ${Math.round(drone.alt)} m  CAP ${Math.round(drone.heading)}°  BATT ${Math.round(drone.battery)} %`, fs * 0.6, h - fs * 0.55);
    ctx.fillStyle = '#e879f9'; ctx.textAlign = 'right'; ctx.fillText('SIMULATEUR', w - fs * 0.6, fs * 1.25);
    if (opts.aim) { ctx.fillStyle = '#fff'; ctx.fillText(`VISÉE ${aim.lat.toFixed(5)}, ${aim.lon.toFixed(5)} (${Math.round(slant)} m)`, w - fs * 0.6, h - fs * 0.55); }
    // réticule
    ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(w / 2 - 14, h / 2); ctx.lineTo(w / 2 + 14, h / 2); ctx.moveTo(w / 2, h / 2 - 14); ctx.lineTo(w / 2, h / 2 + 14); ctx.stroke();
    return { mpp, footprint_m: Math.round(mpp * w) };
  }

  window.SimCamera = { render };
})();
