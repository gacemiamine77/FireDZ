/* Simulateur de drones : vol, batterie, envoi de positions, photos à la demande, flux vidéo (images successives). */
(function () {
  const $ = (id) => document.getElementById(id);
  const M_LAT = 110574;
  const mLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);
  const toRad = (d) => (d * Math.PI) / 180;

  // ------------------------------------------------------------------ journal
  function log(msg, kind = '') {
    const el = document.createElement('div');
    el.className = kind;
    el.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
    $('log').prepend(el);
    while ($('log').children.length > 300) $('log').lastChild.remove();
  }

  // ------------------------------------------------------------------ état
  const store = {
    load() { try { return JSON.parse(localStorage.getItem('simdrones') || '{}'); } catch { return {}; } },
    save() { try { localStorage.setItem('simdrones', JSON.stringify({ drones: drones.map(({ code, lat, lon, home, alt, speed, endurance, interval, fps }) => ({ code, lat, lon, home, alt, speed, endurance, interval, fps })), fires })); } catch { /* stockage indisponible */ } },
  };
  const saved = store.load();
  let drones = [];
  let fires = (saved.fires || []).map((f) => ({ ...f, born: Date.now() }));
  let selected = null;
  let mode = 'aucun';

  function newDrone(code, lat = 36.70, lon = 4.40, extra = {}) {
    return {
      code, lat, lon, home: { lat, lon }, alt: 150, speed: 12, endurance: 45, interval: 2, fps: 1,
      heading: 0, battery: 100, state: 'au_sol', target: null, orbit: null, path: [], pathIdx: 0,
      sending: false, video: false, lastSend: 0, lastFrame: 0, lastPoll: 0, buffer: [], sent: 0, frames: 0, photos: 0, busy: false,
      ...extra,
    };
  }

  // ------------------------------------------------------------------ carte
  const fmt = new ol.format.GeoJSON();
  const S = ol.style;
  const realSrc = new ol.source.Vector();
  const droneSrc = new ol.source.Vector(), trailSrc = new ol.source.Vector(), planSrc = new ol.source.Vector(), fireSrc = new ol.source.Vector();
  const map = new ol.Map({
    target: 'map',
    layers: [
      new ol.layer.Tile({ source: new ol.source.OSM() }),
      new ol.layer.Vector({ source: realSrc, style: (f) => {
        const k = f.get('k');
        if (k === 'territoire') return new S.Style({ stroke: new S.Stroke({ color: '#2563eb', width: 2, lineDash: [8, 6] }) });
        if (k === 'zone') return new S.Style({ fill: new S.Fill({ color: 'rgba(250,204,21,0.15)' }), stroke: new S.Stroke({ color: '#ca8a04', width: 2, lineDash: [4, 4] }) });
        const lab = new S.Text({ text: f.get('label'), offsetY: 16, font: '11px sans-serif', fill: new S.Fill({ color: '#fff' }), stroke: new S.Stroke({ color: '#000', width: 3 }) });
        if (k === 'incendie') return new S.Style({ fill: new S.Fill({ color: 'rgba(234,88,12,0.35)' }), stroke: new S.Stroke({ color: '#c2410c', width: 2 }), image: new S.Circle({ radius: 7, fill: new S.Fill({ color: '#ea580c' }), stroke: new S.Stroke({ color: '#fff', width: 2 }) }), text: lab });
        return new S.Style({ image: new S.RegularShape({ points: 4, radius: 8, angle: Math.PI / 4, fill: new S.Fill({ color: '#facc15' }), stroke: new S.Stroke({ color: '#000', width: 1 }) }), text: lab });
      } }),
      new ol.layer.Vector({ source: fireSrc, style: (f) => new S.Style({ fill: new S.Fill({ color: 'rgba(239,68,68,0.35)' }), stroke: new S.Stroke({ color: '#b91c1c', width: 2 }) }) }),
      new ol.layer.Vector({ source: planSrc, style: new S.Style({ stroke: new S.Stroke({ color: '#a21caf', width: 2, lineDash: [6, 4] }), image: new S.Circle({ radius: 5, fill: new S.Fill({ color: '#a21caf' }) }) }) }),
      new ol.layer.Vector({ source: trailSrc, style: new S.Style({ stroke: new S.Stroke({ color: '#0ea5e9', width: 2 }) }) }),
      new ol.layer.Vector({ source: droneSrc, style: (f) => new S.Style({
        image: new S.RegularShape({ points: 3, radius: 11, rotation: toRad(f.get('heading')), fill: new S.Fill({ color: f.get('sel') ? '#e879f9' : '#a21caf' }), stroke: new S.Stroke({ color: '#fff', width: 2 }) }),
        text: new S.Text({ text: f.get('code'), offsetY: -20, font: 'bold 12px sans-serif', fill: new S.Fill({ color: '#fff' }), stroke: new S.Stroke({ color: '#000', width: 3 }) }),
      }) }),
    ],
    view: new ol.View({ center: ol.proj.fromLonLat([4.40, 36.70]), zoom: 13 }),
  });
  const trails = new Map();

  function redraw() {
    droneSrc.clear(); planSrc.clear(); fireSrc.clear();
    for (const d of drones) {
      const f = new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat([d.lon, d.lat])));
      f.setProperties({ code: d.code, heading: d.heading, sel: d === selected });
      droneSrc.addFeature(f);
      if (d === selected && d.path.length) {
        planSrc.addFeature(new ol.Feature(new ol.geom.LineString(d.path.map((p) => ol.proj.fromLonLat([p.lon, p.lat])))));
        d.path.forEach((p) => planSrc.addFeature(new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat([p.lon, p.lat])))));
      }
      if (d.orbit && d === selected) planSrc.addFeature(new ol.Feature(new ol.geom.Point(ol.proj.fromLonLat([d.orbit.lon, d.orbit.lat]))));
    }
    for (const fi of fires) {
      const c = ol.proj.fromLonLat([fi.lon, fi.lat]);
      const k = 1 / Math.cos(toRad(fi.lat));
      fireSrc.addFeature(new ol.Feature(new ol.geom.Circle(c, fi.radius_m * k)));
    }
  }
  function addTrail(d) {
    let t = trails.get(d.code);
    if (!t) { t = new ol.Feature(new ol.geom.LineString([])); trailSrc.addFeature(t); trails.set(d.code, t); }
    const g = t.getGeometry(), c = g.getCoordinates();
    c.push(ol.proj.fromLonLat([d.lon, d.lat]));
    if (c.length > 2000) c.shift();
    g.setCoordinates(c);
  }

  // ------------------------------------------------------------------ interface : liste des drones
  function renderList() {
    const box = $('drones');
    box.innerHTML = '';
    for (const d of drones) {
      const el = document.createElement('div');
      el.className = `card${d === selected ? ' sel' : ''}`;
      const col = d.battery > 40 ? '#16a34a' : d.battery > 20 ? '#d97706' : '#dc2626';
      el.innerHTML = `
        <div class="row" style="justify-content:space-between"><b style="flex:0 0 auto">${d.code}</b>
          <span class="mut" style="flex:0 0 auto">${({ au_sol: 'au sol', vol: 'en vol', orbite: 'orbite', trajet: 'trajet', retour: 'retour base', stationnaire: 'stationnaire' })[d.state] || d.state}${d.mission ? ` · ordre ${d.mission.phase}` : ''}</span></div>
        <div class="bat" title="batterie"><div style="width:${d.battery}%;background:${col}"></div></div>
        <div class="mut">${d.lat.toFixed(5)}, ${d.lon.toFixed(5)} · ${Math.round(d.alt)} m · ${Math.round(d.battery)} % · ${d.sent} pos. · ${d.photos} photo(s) · ${d.frames} image(s) vidéo</div>
        <div class="row" style="margin-top:6px">
          <button data-a="sel">${d === selected ? 'Sélectionné' : 'Sélectionner'}</button>
          <button data-a="send" class="${d.sending ? 'on' : ''}">${d.sending ? '■ Arrêter l\'envoi' : '▶ Envoyer'}</button>
          <button data-a="video" class="${d.video ? 'on' : ''}">${d.video ? '■ Vidéo' : '🎥 Vidéo'}</button>
          <button data-a="del" title="Retirer" style="flex:0 0 auto">✕</button>
        </div>`;
      el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
        const a = b.dataset.a;
        if (a === 'sel') select(d);
        if (a === 'send') { d.sending = !d.sending; log(`${d.code} : envoi des positions ${d.sending ? 'démarré' : 'arrêté'}`); }
        if (a === 'video') { d.video = !d.video; log(`${d.code} : flux vidéo ${d.video ? 'démarré' : 'arrêté'}`); if (d.video && !d.sending) log(`${d.code} : pensez à activer aussi l'envoi des positions`, 'mut'); }
        if (a === 'del') { drones = drones.filter((x) => x !== d); if (selected === d) selected = drones[0] || null; const t = trails.get(d.code); if (t) trailSrc.removeFeature(t); trails.delete(d.code); }
        store.save(); renderList(); redraw();
      }));
      box.appendChild(el);
    }
  }
  function select(d) {
    selected = d;
    if (d) { $('pSpeed').value = d.speed; $('pAlt').value = d.alt; $('pEnd').value = d.endurance; $('pInt').value = d.interval; $('pFps').value = d.fps; }
    renderList(); redraw();
  }
  for (const [id, k] of [['pSpeed', 'speed'], ['pAlt', 'alt'], ['pEnd', 'endurance'], ['pInt', 'interval'], ['pFps', 'fps']])
    $(id).addEventListener('change', (e) => { if (selected) { selected[k] = Number(e.target.value); store.save(); } });

  $('addDrone').addEventListener('click', () => {
    const code = $('newCode').value.trim();
    if (!code) return;
    if (drones.some((d) => d.code === code)) { log(`${code} existe déjà dans le simulateur`, 'ko'); return; }
    const c = ol.proj.toLonLat(map.getView().getCenter());
    const d = newDrone(code, c[1], c[0]);
    drones.push(d); select(d); store.save();
    $('newCode').value = '';
    log(`Drone ${code} ajouté au centre de la carte. Mode « Placer » pour choisir sa base.`);
  });

  // ------------------------------------------------------------------ actions sur la carte
  const MSG = {
    placer: 'Cliquez pour placer le drone (au sol) et définir sa base.', aller: 'Cliquez la destination : le drone décolle et s\'y rend.',
    orbite: 'Cliquez le centre de l\'orbite (rayon 300 m).', trajet: 'Cliquez pour ajouter des points de trajet, puis « Suivre le trajet ».',
    feu: 'Cliquez pour allumer un feu SIMULÉ (visible par la caméra du simulateur).', aucun: 'Aucune action : faites glisser la carte.',
  };
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    mode = b.dataset.mode;
    document.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('on', x === b && mode !== 'aucun'));
    $('modeMsg').textContent = MSG[mode];
  }));
  map.on('singleclick', (e) => {
    const [lon, lat] = ol.proj.toLonLat(e.coordinate);
    if (mode === 'feu') {
      fires.push({ lat, lon, radius_m: 25, born: Date.now() });
      log(`Feu simulé allumé à ${lat.toFixed(5)}, ${lon.toFixed(5)}`);
      renderFires(); store.save(); redraw(); return;
    }
    const d = selected;
    if (!d) { log('Sélectionnez d\'abord un drone', 'ko'); return; }
    if (mode === 'placer') { Object.assign(d, { lat, lon, home: { lat, lon }, state: 'au_sol', target: null, orbit: null }); log(`${d.code} placé (base) à ${lat.toFixed(5)}, ${lon.toFixed(5)}`); }
    if (mode === 'aller') { d.target = { lat, lon }; d.orbit = null; d.state = 'vol'; log(`${d.code} → ${lat.toFixed(5)}, ${lon.toFixed(5)}`); }
    if (mode === 'orbite') { d.orbit = { lat, lon, r: 300 }; d.target = null; d.state = 'orbite'; log(`${d.code} : orbite autour de ${lat.toFixed(5)}, ${lon.toFixed(5)}`); }
    if (mode === 'trajet') { d.path.push({ lat, lon }); }
    store.save(); renderList(); redraw();
  });
  $('rtb').onclick = () => { if (selected) { selected.target = { ...selected.home }; selected.orbit = null; selected.state = 'retour'; log(`${selected.code} : retour base`); } };
  $('hover').onclick = () => { if (selected && selected.state !== 'au_sol') { selected.target = null; selected.orbit = null; selected.state = 'stationnaire'; } };
  $('startPath').onclick = () => { if (selected?.path.length) { selected.pathIdx = 0; selected.target = selected.path[0]; selected.orbit = null; selected.state = 'trajet'; log(`${selected.code} : suit un trajet de ${selected.path.length} point(s)`); } };
  $('clearPath').onclick = () => { if (selected) { selected.path = []; redraw(); } };

  function renderFires() {
    const box = $('fires');
    if (!fires.length) { box.textContent = 'Aucun. Mode « 🔥 Feu simulé » puis clic sur la carte.'; return; }
    box.innerHTML = fires.map((f, i) => `<div class="row"><span>🔥 ${f.lat.toFixed(4)}, ${f.lon.toFixed(4)} – rayon ${Math.round(f.radius_m)} m</span><button data-i="${i}" style="flex:0 0 auto">Éteindre</button></div>`).join('');
    box.querySelectorAll('button').forEach((b) => b.onclick = () => { fires.splice(Number(b.dataset.i), 1); renderFires(); store.save(); redraw(); });
  }

  // ------------------------------------------------------------------ dynamique de vol (10 Hz)
  let lastTick = performance.now();
  function step(d, dt) {
    if (d.state === 'au_sol') return;
    const drain = 100 / (d.endurance * 60);
    d.battery = Math.max(0, d.battery - drain * dt);
    if (d.battery <= 20 && d.state !== 'retour') { d.target = { ...d.home }; d.orbit = null; d.state = 'retour'; log(`${d.code} : batterie ${Math.round(d.battery)} % → retour automatique à la base`, 'ko'); }
    let goal = d.target;
    if (d.state === 'orbite' && d.orbit) {
      const kx = mLon(d.orbit.lat);
      const ang = Math.atan2((d.lat - d.orbit.lat) * M_LAT, (d.lon - d.orbit.lon) * kx) + (d.speed * dt) / d.orbit.r * 3;
      goal = { lat: d.orbit.lat + (Math.sin(ang) * d.orbit.r) / M_LAT, lon: d.orbit.lon + (Math.cos(ang) * d.orbit.r) / kx };
    }
    if (!goal) return; // stationnaire
    const kx = mLon(d.lat);
    const dx = (goal.lon - d.lon) * kx, dy = (goal.lat - d.lat) * M_LAT, dist = Math.hypot(dx, dy);
    const want = (Math.atan2(dx, dy) * 180) / Math.PI;
    const diff = ((want - d.heading + 540) % 360) - 180;
    d.heading = (d.heading + Math.max(-90 * dt, Math.min(90 * dt, diff)) + 360) % 360;
    const move = Math.min(dist, d.speed * dt);
    if (dist > 0.5) { d.lon += (dx / dist) * move / kx; d.lat += (dy / dist) * move / M_LAT; }
    if (dist < 3 && d.state !== 'orbite') {
      if (d.state === 'trajet' && d.pathIdx < d.path.length - 1) { d.pathIdx++; d.target = d.path[d.pathIdx]; }
      else if (d.state === 'retour') { d.state = 'au_sol'; d.target = null; log(`${d.code} : posé à la base (${Math.round(d.battery)} %)`); }
      else { d.state = 'stationnaire'; d.target = null; }
    }
  }

  // ------------------------------------------------------------------ communication avec la plateforme (via le serveur local)
  async function post(path, body, headers = {}) {
    const r = await fetch(`/proxy/${path}`, { method: 'POST', body, headers });
    const t = await r.text();
    let j = null; try { j = t ? JSON.parse(t) : null; } catch { /* corps non JSON */ }
    if (!r.ok) throw new Error(j?.error || `HTTP ${r.status} ${t.slice(0, 120)}`);
    return j;
  }
  async function sendPositions(d) {
    if (!d.buffer.length) return;
    const points = d.buffer.splice(0, d.buffer.length);
    try {
      const r = await post(`drones/${encodeURIComponent(d.code)}/positions`, JSON.stringify({ points, simulated: true }), { 'Content-Type': 'application/json' });
      d.sent += r?.inseres ?? points.length;
    } catch (e) {
      d.buffer.unshift(...points.slice(-500));
      log(`${d.code} : positions non envoyées (${e.message})`, 'ko');
      if (/401|403|404/.test(e.message)) { d.sending = false; renderList(); }
    }
  }
  /** En orbite, la caméra (nacelle) reste pointée vers le centre de l'orbite ; sinon elle regarde sous le drone. */
  const aimOf = (d) => (d.state === 'orbite' && d.orbit ? { lat: d.orbit.lat, lon: d.orbit.lon } : null);
  const camCanvas = $('cam');
  const off = document.createElement('canvas');
  const wind = () => ({ fromDeg: Number($('windDir').value) || 0, kmh: Number($('windKmh').value) || 0 });

  async function takePhoto(d, thermal, requestId, note) {
    const info = SimCamera.render(off, d, camFires(), wind(), { thermal, w: 1280, h: 720, time: Date.now(), aim: aimOf(d) });
    const blob = await new Promise((res) => off.toBlob(res, 'image/jpeg', 0.85));
    const fd = new FormData();
    fd.append('file', blob, `${d.code}_${Date.now()}.jpg`);
    fd.append('ts', new Date().toISOString()); fd.append('lat', d.lat); fd.append('lon', d.lon); fd.append('alt', d.alt);
    fd.append('heading', d.heading); fd.append('thermal', String(thermal)); fd.append('simulated', 'true');
    if (requestId) fd.append('request_id', requestId);
    if (note) fd.append('note', note);
    try {
      const r = await post(`drones/${encodeURIComponent(d.code)}/media`, fd);
      d.photos++;
      log(`${d.code} : photo ${thermal ? 'thermique' : 'visible'} envoyée (n° ${r.id}${requestId ? `, demande #${requestId}` : ''}, emprise ${info.footprint_m} m)`, 'ok');
    } catch (e) { log(`${d.code} : photo non envoyée (${e.message})`, 'ko'); }
  }
  async function pollRequests(d) {
    try {
      const r = await fetch(`/proxy/drones/${encodeURIComponent(d.code)}/requests`);
      if (!r.ok) return;
      const j = await r.json();
      for (const q of j.demandes || []) {
        if (d.done?.has(q.id)) continue;
        (d.done ??= new Set()).add(q.id);
        log(`${d.code} : demande de photo ${q.thermal ? 'thermique' : 'visible'} #${q.id} reçue de la plateforme`);
        await takePhoto(d, q.thermal, q.id);
      }
    } catch { /* plateforme momentanément injoignable */ }
  }
  async function sendFrame(d) {
    SimCamera.render(off, d, camFires(), wind(), { thermal: false, w: 640, h: 360, time: Date.now(), aim: aimOf(d) });
    const blob = await new Promise((res) => off.toBlob(res, 'image/jpeg', 0.7));
    try {
      await post(`drones/${encodeURIComponent(d.code)}/frame`, blob, { 'Content-Type': 'image/jpeg', 'X-Timestamp': new Date().toISOString(), 'X-Simulated': 'true' });
      d.frames++;
    } catch (e) { log(`${d.code} : image vidéo refusée (${e.message})`, 'ko'); d.video = false; renderList(); }
  }

  $('photoNow').onclick = () => selected && takePhoto(selected, false);
  $('photoIR').onclick = () => selected && takePhoto(selected, true);


  // ------------------------------------------------------------------ flotte du territoire et ordres de mission de la plateforme
  let platformFires = [];
  const camFires = () => fires.concat(platformFires);
  const orders = new Map(); // id -> dernier ordre reçu
  const handled = new Map(); // id -> phase locale
  const waiting = new Set();
  async function getJson(path) {
    const r = await fetch(`/proxy/${path}`);
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch { /* non JSON */ }
    if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
    return j;
  }
  const geo = (g) => fmt.readGeometry(g, { dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' });
  let fleetFitted = false;
  async function loadFleet(addDrones) {
    let j;
    try { j = await getJson('fleet'); } catch (e) { log(`Flotte non chargée (${e.message})`, 'ko'); return; }
    realSrc.clear();
    if (j.territoire?.contour) realSrc.addFeature(new ol.Feature({ geometry: geo(j.territoire.contour), k: 'territoire' }));
    platformFires = [];
    for (const f of j.incendies) {
      realSrc.addFeature(new ol.Feature({ geometry: new ol.geom.Point(ol.proj.fromLonLat([f.lon, f.lat])), k: 'incendie', label: `${f.code}${f.is_demo ? ' (démo)' : ''}` }));
      let r = 150, c = { lat: f.lat, lon: f.lon };
      if (f.perimetre) {
        const g = geo(f.perimetre);
        realSrc.addFeature(new ol.Feature({ geometry: g, k: 'incendie', label: '' }));
        const e = ol.proj.transformExtent(g.getExtent(), 'EPSG:3857', 'EPSG:4326');
        c = { lon: (e[0] + e[2]) / 2, lat: (e[1] + e[3]) / 2 };
        const k = Math.cos(toRad(c.lat));
        const area = typeof g.getArea === 'function' ? g.getArea() * k * k : 0; // m² (correction Mercator)
        r = Math.max(60, Math.min(3000, area ? Math.sqrt(area / Math.PI) : ((e[2] - e[0]) * mLon(c.lat) + (e[3] - e[1]) * M_LAT) / 4));
      }
      platformFires.push({ ...c, radius_m: r, born: Date.now() - 600000 });
    }
    for (const a of j.alertes) realSrc.addFeature(new ol.Feature({ geometry: new ol.geom.Point(ol.proj.fromLonLat([a.lon, a.lat])), k: 'alerte', label: a.code }));
    if (addDrones) {
      let n = 0;
      for (const x of j.drones) {
        if (drones.some((d) => d.code === x.code)) continue;
        const lat = x.lat ?? x.home_lat, lon = x.lon ?? x.home_lon;
        if (lat == null) { log(`${x.code} : pas de position ni de base dans la plateforme, ignoré`, 'ko'); continue; }
        drones.push(newDrone(x.code, lat, lon, { home: { lat: x.home_lat ?? lat, lon: x.home_lon ?? lon }, speed: x.cruise_speed_kmh ? Math.round(x.cruise_speed_kmh / 3.6) : 12, endurance: x.endurance_min ?? 45, sending: true }));
        n++;
      }
      // les drones hors territoire de la clé ne sont plus gérés
      const allowed = new Set(j.drones.map((x) => x.code));
      const out = drones.filter((d) => !allowed.has(d.code));
      if (out.length) { drones = drones.filter((d) => allowed.has(d.code)); log(`Retirés (hors du territoire de la clé) : ${out.map((d) => d.code).join(', ')}`, 'mut'); }
      if (!drones.includes(selected)) selected = drones[0] || null;
      const terr = j.territoire ? j.territoire.wilayas.map((w) => `${String(w.code).padStart(2, '0')} ${w.nom}`).join(', ') : 'national';
      log(`Flotte « ${j.cle} » – territoire : ${terr} – ${j.drones.length} drone(s), ${n} ajouté(s), ${j.incendies.length} incendie(s), ${j.alertes.length} alerte(s)`, 'ok');
      store.save(); renderList();
    }
    if (!fleetFitted || addDrones) {
      fleetFitted = true;
      if (j.territoire?.bbox) map.getView().fit(ol.proj.transformExtent(j.territoire.bbox, 'EPSG:4326', 'EPSG:3857'), { padding: [30, 30, 30, 30] });
    }
  }
  $('loadFleet').onclick = () => loadFleet(true);

  async function report(o, statut, message) {
    try { await post(`missions/${o.id}/execution`, JSON.stringify({ statut, message, simulated: true }), { 'Content-Type': 'application/json' }); log(`Ordre ${o.objet} : « ${statut} » transmis à la plateforme`, 'ok'); }
    catch (e) { log(`Ordre ${o.objet} : statut « ${statut} » non transmis (${e.message})`, 'ko'); }
  }
  function startOrder(o) {
    const d = drones.find((x) => x.code === o.drone);
    if (!d) { log(`Ordre ${o.objet} : drone ${o.drone} absent du simulateur (cliquez « Charger la flotte »)`, 'ko'); return; }
    if (d.mission) { log(`Ordre ${o.objet} : ${d.code} déjà occupé`, 'ko'); return; }
    handled.set(o.id, 'en_route');
    const p = o.parametres;
    // en suivi, l'orbite reste à l'extérieur du dernier périmètre connu (marge 200 m)
    let r = Math.max(150, p.rayon_m ?? 0);
    // reconnaissance de zone : orbite qui couvre l'essentiel de la zone (le balayage réel est décidé par le télépilote)
    if (o.type === 'reconnaissance' && o.zone) {
      const e = geo(o.zone).getExtent(), kk = Math.cos(toRad(o.cible.lat));
      r = Math.max(300, Math.round((Math.max(e[2] - e[0], e[3] - e[1]) * kk) / 2.5));
    }
    if (o.type === 'suivi_incendie' && o.perimetre) {
      const g = geo(o.perimetre), e = g.getExtent(), kk = Math.cos(toRad(o.cible.lat));
      const half = (Math.max(e[2] - e[0], e[3] - e[1]) * kk) / 2;
      if (half + 200 > r) { r = Math.round(half + 200); log(`${d.code} : orbite portée à ${r} m pour rester hors du périmètre`, 'mut'); }
    }
    d.mission = { id: o.id, o, phase: 'transit', r, until: 0, nextPhoto: 0 };
    d.alt = p.altitude_m; d.sending = true;
    d.target = { lat: o.cible.lat, lon: o.cible.lon }; d.orbit = null; d.state = 'vol';
    if (o.zone) realSrc.addFeature(new ol.Feature({ geometry: geo(o.zone), k: 'zone' }));
    log(`${d.code} : décollage SIMULÉ – ${o.objet} (orbite ${r} m, ${p.duree_min} min, photo thermique toutes les ${p.intervalle_photo_s} s)`, 'ok');
    report(o, 'recue').then(() => report(o, 'en_route'));
    select(d);
  }
  function abortMission(d, why) {
    if (!d.mission) return;
    const o = d.mission.o;
    d.mission.phase = 'retour'; d.target = { ...d.home }; d.orbit = null; d.state = 'retour';
    log(`${d.code} : ${why} → retour base`, 'ko');
    report(o, 'retour', why);
  }
  function missionTick(d) {
    const m = d.mission;
    if (!m) return;
    const now = simClock, o = m.o;
    if (m.phase === 'transit') {
      const dist = Math.hypot((d.lon - o.cible.lon) * mLon(d.lat), (d.lat - o.cible.lat) * M_LAT);
      if (dist <= m.r + 30) {
        m.phase = 'sur_zone'; m.until = now + o.parametres.duree_min * 60000; m.nextPhoto = now;
        d.orbit = { lat: o.cible.lat, lon: o.cible.lon, r: m.r }; d.target = null; d.state = 'orbite';
        handled.set(o.id, 'sur_zone');
        log(`${d.code} : sur zone, orbite de ${m.r} m autour de la cible`, 'ok');
        report(o, 'sur_zone');
      }
    } else if (m.phase === 'sur_zone') {
      if (now >= m.nextPhoto && !m.busy) {
        m.nextPhoto = now + o.parametres.intervalle_photo_s * 1000; m.busy = true;
        takePhoto(d, true, null, `SIMULATION – ${o.objet}`).finally(() => { m.busy = false; });
      }
      if (now >= m.until) { m.phase = 'retour'; d.target = { ...d.home }; d.orbit = null; d.state = 'retour'; handled.set(o.id, 'retour'); log(`${d.code} : durée de mission écoulée → retour base`); report(o, 'retour'); }
      else if (d.state === 'retour') { m.phase = 'retour'; handled.set(o.id, 'retour'); report(o, 'retour', 'Batterie basse : retour automatique'); }
    } else if (m.phase === 'retour' && d.state === 'au_sol') {
      handled.set(o.id, 'terminee_drone');
      log(`${d.code} : mission terminée, posé à la base`, 'ok');
      report(o, 'terminee_drone');
      d.mission = null;
    }
  }
  function renderOrders() {
    const box = $('orders');
    const list = [...orders.values()];
    if (!list.length) { box.textContent = 'Aucun ordre validé pour ce territoire.'; return; }
    box.innerHTML = '';
    for (const o of list) {
      const el = document.createElement('div');
      el.className = 'card';
      const loc = handled.get(o.id);
      el.innerHTML = `<div><b>${o.objet}</b>${o.demo ? ' <span class="tag">démo</span>' : ''}</div>
        <div class="mut">${o.drone} · ${o.action.replace(/_/g, ' ')} · plateforme : ${o.statut}${o.statut_execution ? ` / ${o.statut_execution}` : ''}${loc ? ` · local : ${loc}` : ''}</div>
        <div class="row" style="margin-top:4px"></div>`;
      const row = el.querySelector('.row');
      const canStart = o.action !== 'interrompre_et_rentrer' && !loc && !['terminee_drone', 'refusee'].includes(o.statut_execution);
      if (canStart) {
        const b1 = document.createElement('button'); b1.className = 'pri'; b1.textContent = '▶ Exécuter (simulé)'; b1.onclick = () => startOrder(o); row.appendChild(b1);
        const b2 = document.createElement('button'); b2.textContent = 'Refuser'; b2.onclick = () => { handled.set(o.id, 'refusee'); report(o, 'refusee', 'Refusé au poste (simulateur)'); renderOrders(); }; row.appendChild(b2);
      }
      const d = drones.find((x) => x.mission?.id === o.id);
      if (d && d.mission.phase === 'sur_zone') { const b3 = document.createElement('button'); b3.textContent = '⌂ Abréger et rentrer'; b3.onclick = () => abortMission(d, 'Mission abrégée au poste'); row.appendChild(b3); }
      box.appendChild(el);
    }
  }
  async function pollCommands() {
    let j;
    try { j = await getJson('commands'); } catch { return; }
    const seen = new Set();
    for (const o of j.ordres) {
      seen.add(o.id);
      const isNew = !orders.has(o.id);
      orders.set(o.id, o);
      if (isNew && o.action !== 'interrompre_et_rentrer') log(`Nouvel ordre VALIDÉ reçu : ${o.objet} – drone ${o.drone}`, 'ok');
      if (o.action === 'interrompre_et_rentrer') {
        const d = drones.find((x) => x.mission?.id === o.id);
        if (d && d.mission.phase !== 'retour') abortMission(d, `Mission ${o.statut} par la plateforme`);
      } else if ($('autoExec').checked && !handled.has(o.id) && !['terminee_drone', 'refusee', 'retour'].includes(o.statut_execution ?? '')) {
        if (o.statut_execution && o.statut_execution !== 'recue') handled.set(o.id, o.statut_execution); // déjà en cours (rechargement de la page)
        else if (drones.some((d) => d.code === o.drone && !d.mission)) startOrder(o);
        else if (!waiting.has(o.id)) { waiting.add(o.id); log(`Ordre ${o.objet} : en attente du drone ${o.drone} (absent du simulateur ou occupé)`, 'mut'); }
      }
    }
    for (const id of [...orders.keys()]) if (!seen.has(id)) orders.delete(id);
    renderOrders();
  }
  let lastCmd = 0, lastFleet = 0;
  let simClock = Date.now(); // horloge de simulation (avance plus vite si accélération)
  // ------------------------------------------------------------------ boucle principale
  let lastList = 0, lastCam = 0;
  setInterval(() => {
    const now = performance.now(), dt = Math.min(0.5, (now - lastTick) / 1000) * (Number($('timeScale').value) || 1);
    simClock += dt * 1000;
    lastTick = now;
    const wall = Date.now();
    for (const f of fires) f.radius_m = Math.min(1500, f.radius_m + dt * (0.3 + wind().kmh / 40)); // le feu grandit
    if (wall - lastCmd > 5000) { lastCmd = wall; pollCommands(); }
    if (wall - lastFleet > 30000) { lastFleet = wall; loadFleet(false); }
    for (const d of drones) {
      step(d, dt);
      missionTick(d);
      if (!d.sending) continue;
      if (wall - d.lastSample >= 1000 || !d.lastSample) {
        d.lastSample = wall;
        if (d.state !== 'au_sol' || !d.buffer.length) {
          d.buffer.push({ ts: new Date().toISOString(), lat: +d.lat.toFixed(7), lon: +d.lon.toFixed(7), alt: Math.round(d.state === 'au_sol' ? 0 : d.alt), battery: Math.round(d.battery), speed: d.state === 'au_sol' || d.state === 'stationnaire' ? 0 : d.speed, heading: Math.round(d.heading) });
          addTrail(d);
        }
      }
      if (wall - d.lastSend >= d.interval * 1000) { d.lastSend = wall; sendPositions(d); }
      if (wall - d.lastPoll >= 3000) { d.lastPoll = wall; pollRequests(d); }
      if (d.video && d.fps > 0 && wall - d.lastFrame >= 1000 / d.fps && !d.busyFrame) {
        d.lastFrame = wall; d.busyFrame = true; sendFrame(d).finally(() => { d.busyFrame = false; });
      }
    }
    if (wall - lastCam > 500 && selected) { lastCam = wall; SimCamera.render(camCanvas, selected, camFires(), wind(), { thermal: false, w: 640, h: 360, time: wall, aim: aimOf(selected) }); }
    if (wall - lastList > 1000) { lastList = wall; renderList(); renderFires(); store.save(); }
    redraw();
  }, 100);

  // ------------------------------------------------------------------ configuration
  async function loadCfg() {
    const c = await (await fetch('/config')).json();
    $('api').value = c.api;
    $('key').placeholder = c.cle_configuree ? `clé enregistrée (${c.indice})` : 'fdz_…';
    $('cfgMsg').textContent = c.cle_configuree ? 'Clé enregistrée sur ce PC (fichier config.json).' : 'Saisissez la clé d\'API créée dans la plateforme.';
  }
  $('saveCfg').onclick = async () => {
    const body = { api: $('api').value.trim() };
    if ($('key').value.trim()) body.key = $('key').value.trim();
    await fetch('/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    $('key').value = '';
    await loadCfg(); log('Configuration enregistrée'); loadFleet(true);
  };
  $('testCfg').onclick = async () => {
    const code = selected?.code || drones[0]?.code || 'DEMO-DRN-01';
    const r = await (await fetch(`/test?code=${encodeURIComponent(code)}`)).json();
    $('cfgMsg').innerHTML = `<span class="${r.ok ? 'ok' : 'ko'}">${r.message}</span>`;
    log(r.message, r.ok ? 'ok' : 'ko');
  };

  // restauration
  for (const s of saved.drones || []) drones.push(newDrone(s.code, s.lat, s.lon, { home: s.home, alt: s.alt, speed: s.speed, endurance: s.endurance, interval: s.interval, fps: s.fps }));
  if (drones[0]) select(drones[0]);
  if (drones[0]) map.getView().setCenter(ol.proj.fromLonLat([drones[0].lon, drones[0].lat]));
  renderFires();
  log('Simulateur prêt. 1) Adresse et clé (de préférence limitée à la wilaya), Tester  2) ⟳ Charger la flotte du territoire  3) Les ordres VALIDÉS dans la plateforme s\'exécutent ici en simulation ; pilotage manuel toujours possible.');
  loadCfg().then(() => loadFleet(true)); // tous les drones du territoire de la clé, à leur position connue
})();
