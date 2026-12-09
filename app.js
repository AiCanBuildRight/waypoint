// Waypoint: free maps, search and turn-by-turn directions.
// Map tiles: OpenFreeMap (OpenStreetMap data). Search: Photon. Routes: FOSSGIS OSRM servers.
"use strict";
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)) };
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.has("demo");           // simulated drive (for showing navigation without moving)
const ROUTERS = { drive: "routed-car", bike: "routed-bike", walk: "routed-foot" };
const MODE_LABEL = { drive: "🚗 Drive", bike: "🚲 Bike", walk: "🚶 Walk" };

// ---------- map ----------
const last = store.get("wp-view", { center: [-122.4194, 37.7749], zoom: 12 });
const map = new maplibregl.Map({ container: "map", style: "https://tiles.openfreemap.org/styles/liberty", center: last.center, zoom: last.zoom, attributionControl: { compact: true } });
map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: true }), "top-right");
map.on("moveend", () => { if (!state.nav) store.set("wp-view", { center: map.getCenter().toArray(), zoom: map.getZoom() }); });

const el = cls => Object.assign(document.createElement("div"), { className: cls });
const pinMarker = new maplibregl.Marker({ element: el("pin"), anchor: "bottom-left", offset: [-4, 4] });
const meMarker = new maplibregl.Marker({ element: el("me") });
const state = { me: null, place: null, mode: "drive", routes: [], sel: 0, nav: null, watch: null };

// ---------- helpers ----------
const fmtDist = m => m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(m < 9500 ? 1 : 0)} km`;
const fmtTime = s => { const m = Math.round(s / 60); return m < 60 ? `${Math.max(1, m)} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const clock = s => new Date(Date.now() + s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const hav = (a, b) => { const R = 6371000, r = Math.PI / 180, dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const bearing = (a, b) => { const r = Math.PI / 180, y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r),
  x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r); return (Math.atan2(y, x) / r + 360) % 360; };
async function getJSON(url, tries = 2, ms = 12000) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
    catch (e) { if (i >= tries) throw e; await new Promise(res => setTimeout(res, 600 * (i + 1))); }
  }
}
function placeFrom(f) {
  const p = f.properties, [lon, lat] = f.geometry.coordinates;
  const name = p.name || [p.housenumber, p.street].filter(Boolean).join(" ") || p.city || "Dropped pin";
  const addr = [p.name && p.housenumber ? `${p.housenumber} ${p.street}` : p.name ? p.street : null, p.city || p.district, p.state, p.country].filter(Boolean);
  const kind = (p.osm_value || p.type || "").replace(/_/g, " ");
  return { name, addr: [...new Set(addr)].join(", "), kind, lon, lat };
}
function placeFromNominatim(r) { // fallback search (Nominatim): same shape as placeFrom
  const a = r.address || {}, road = [a.house_number, a.road].filter(Boolean).join(" ");
  const name = r.name || road || r.display_name.split(",")[0];
  const addr = [r.name ? road : null, a.city || a.town || a.village || a.suburb, a.state, a.country].filter(Boolean);
  return { name, addr: [...new Set(addr)].join(", "), kind: (r.type || "").replace(/_/g, " "), lon: +r.lon, lat: +r.lat };
}

// ---------- search ----------
const q = $("#q"), results = $("#results");
let searchTimer, searchSeq = 0, items = [];
q.addEventListener("input", () => { $("#clear").hidden = !q.value; clearTimeout(searchTimer); searchTimer = setTimeout(search, 280); });
q.addEventListener("focus", () => { if (!q.value) showRecents(); });
$("#clear").onclick = () => { q.value = ""; $("#clear").hidden = true; results.hidden = true; q.focus(); };
$("#searchbar").onsubmit = e => { e.preventDefault(); if (photonDownUntil > Date.now()) fallbackSearch(); else if (items[0] && !items[0].recent) choose(items[0]); };
document.addEventListener("click", e => { if (!$("#top").contains(e.target)) results.hidden = true; });

function renderList(list, header) {
  items = list;
  results.innerHTML = (header ? `<li class="hd">${header}</li>` : "") + (list.length ? list.map((p, i) =>
    `<li data-i="${i}"><span class="ic">${p.recent ? "↺" : "⌖"}</span><div><b>${esc(p.name)}</b><small>${esc(p.addr || p.kind)}</small></div></li>`).join("")
    : `<li class="hd">No places found. Try a city or street name.</li>`);
  results.hidden = false;
  results.querySelectorAll("li[data-i]").forEach(li => li.onclick = () => choose(items[+li.dataset.i]));
}
function showRecents() { const r = store.get("wp-recent", []); if (r.length) renderList(r.map(p => ({ ...p, recent: true })), "RECENT"); }
// Search as you type uses Photon. If Photon is down, switch to Nominatim, which (by its rules) only searches when you press Enter.
let photonDownUntil = 0;
const hint = () => { items = []; results.innerHTML = `<li class="hd">Press Enter (or Search) to look up "${esc(q.value.trim())}"</li>`; results.hidden = false; };
async function search() {
  const text = q.value.trim(); if (text.length < 2) { results.hidden = true; return; }
  if (photonDownUntil > Date.now()) return hint();
  const seq = ++searchSeq, c = map.getCenter();
  try {
    const data = await getJSON(`https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&limit=7&lat=${c.lat.toFixed(4)}&lon=${c.lng.toFixed(4)}&lang=en`, 0, 4000);
    if (seq !== searchSeq) return;
    renderList(data.features.map(placeFrom));
  } catch { if (seq === searchSeq) { photonDownUntil = Date.now() + 120000; hint(); } }
}
async function fallbackSearch() {
  const text = q.value.trim(); if (text.length < 2) return;
  const seq = ++searchSeq, b = map.getBounds();
  results.innerHTML = `<li class="hd">Searching…</li>`; results.hidden = false;
  try {
    const data = await getJSON(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(text)}&format=jsonv2&addressdetails=1&limit=7&accept-language=en&viewbox=${[b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].map(v => v.toFixed(4))}`, 1);
    if (seq === searchSeq) renderList(data.map(placeFromNominatim));
  } catch { if (seq === searchSeq) { items = []; results.innerHTML = `<li class="hd">Search is not responding. Check your connection.</li>`; } }
}
function choose(p) {
  results.hidden = true; q.value = p.name; $("#clear").hidden = false; q.blur();
  const rec = store.get("wp-recent", []).filter(r => !(r.lat === p.lat && r.lon === p.lon));
  store.set("wp-recent", [{ name: p.name, addr: p.addr, kind: p.kind, lat: p.lat, lon: p.lon }, ...rec].slice(0, 8));
  showPlace(p, true);
}

// ---------- place sheet ----------
const sheet = $("#sheet"), body = $("#sheetBody");
function openSheet(html) {
  body.innerHTML = html; sheet.hidden = false; document.body.classList.add("sheet-open");
  requestAnimationFrame(() => document.documentElement.style.setProperty("--sheet-h", sheet.offsetHeight + "px"));
}
function closeSheet() { sheet.hidden = true; document.body.classList.remove("sheet-open"); }
const isSaved = p => store.get("wp-saved", []).some(s => s.lat === p.lat && s.lon === p.lon);

function showPlace(p, fly) {
  clearRoute(); state.place = p;
  pinMarker.setLngLat([p.lon, p.lat]).addTo(map);
  if (fly) map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 15), padding: { bottom: 260 }, duration: 1200 });
  const away = state.me ? ` · ${fmtDist(hav(state.me, [p.lon, p.lat]))} away` : "";
  openSheet(`<h2>${esc(p.name)}</h2><p class="sub">${esc([p.kind, p.addr].filter(Boolean).join(" · "))}${away}</p>
    <div class="row"><button class="btn pri" id="dirBtn">➜ Directions</button><button class="btn" id="saveBtn">${isSaved(p) ? "★ Saved" : "☆ Save"}</button><button class="btn" id="shareBtn">↗ Share</button><button class="btn" id="closeBtn">✕</button></div>`);
  $("#dirBtn").onclick = () => directions();
  $("#closeBtn").onclick = () => { closeSheet(); pinMarker.remove(); q.value = ""; $("#clear").hidden = true; history.replaceState(null, "", location.pathname + location.search); };
  $("#saveBtn").onclick = () => { const s = store.get("wp-saved", []); store.set("wp-saved", isSaved(p) ? s.filter(x => !(x.lat === p.lat && x.lon === p.lon)) : [p, ...s]); showPlace(p, false); };
  $("#shareBtn").onclick = async () => {
    const url = `${location.origin}${location.pathname}#to=${p.lat.toFixed(5)},${p.lon.toFixed(5)},${encodeURIComponent(p.name)}`;
    if (navigator.share) navigator.share({ title: p.name, url }).catch(() => {}); else { await navigator.clipboard?.writeText(url); $("#shareBtn").textContent = "✓ Link copied"; }
  };
  history.replaceState(null, "", `#to=${p.lat.toFixed(5)},${p.lon.toFixed(5)},${encodeURIComponent(p.name)}`);
}

// Long-press (or right-click) the map to drop a pin.
let pressTimer;
map.on("contextmenu", e => dropPin(e.lngLat));
map.on("touchstart", e => { if (e.originalEvent.touches.length === 1) pressTimer = setTimeout(() => dropPin(e.lngLat), 550); });
["touchend", "touchmove", "movestart"].forEach(ev => map.on(ev, () => clearTimeout(pressTimer)));
async function dropPin(ll) {
  if (state.nav) return;
  const p = { name: "Dropped pin", addr: `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}`, kind: "", lat: ll.lat, lon: ll.lng };
  showPlace(p, false);
  try {
    let r = null;
    try { const d = await getJSON(`https://photon.komoot.io/reverse?lat=${ll.lat}&lon=${ll.lng}&lang=en`, 0, 4000); if (d.features?.[0]) r = placeFrom(d.features[0]); }
    catch { const d = await getJSON(`https://nominatim.openstreetmap.org/reverse?lat=${ll.lat}&lon=${ll.lng}&format=jsonv2&addressdetails=1&accept-language=en`, 0); if (d.lat) r = placeFromNominatim(d); }
    if (r && state.place === p) { showPlace({ ...p, name: r.name, addr: r.addr, kind: r.kind }, false); }
  } catch {}
}

// ---------- my location ----------
function locate(fly = true) {
  if (!navigator.geolocation) return Promise.resolve(null);
  return new Promise(res => navigator.geolocation.getCurrentPosition(pos => {
    state.me = [pos.coords.longitude, pos.coords.latitude]; meMarker.setLngLat(state.me).addTo(map);
    if (fly) map.flyTo({ center: state.me, zoom: Math.max(map.getZoom(), 14) });
    res(state.me);
  }, () => res(null), { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }));
}
$("#locate").onclick = async () => { if (!(await locate())) openSheet(`<p class="err">Location is off. Allow location for this site to see where you are.</p><button class="btn" onclick="closeSheet()">OK</button>`); };

// ---------- directions ----------
function clearRoute() {
  for (const id of ["route-alt", "route-casing", "route"]) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of ["route-alt", "route"]) if (map.getSource(id)) map.removeSource(id);
  state.routes = [];
}
function drawRoutes() {
  clearLayersOnly();
  const alt = state.routes.filter((_, i) => i !== state.sel).map(r => ({ type: "Feature", geometry: r.geometry, properties: {} }));
  map.addSource("route-alt", { type: "geojson", data: { type: "FeatureCollection", features: alt } });
  map.addSource("route", { type: "geojson", data: { type: "Feature", geometry: state.routes[state.sel].geometry } });
  map.addLayer({ id: "route-alt", type: "line", source: "route-alt", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#98a2b3", "line-width": 7 } });
  map.addLayer({ id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#0a5c4c", "line-width": 11 } });
  map.addLayer({ id: "route", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#14b38f", "line-width": 7 } });
}
function clearLayersOnly() { const keep = state.routes; clearRoute(); state.routes = keep; }
map.on("click", "route-alt", e => { // tap a grey route to pick it
  const pt = [e.lngLat.lng, e.lngLat.lat];
  let best = state.sel, bd = Infinity;
  state.routes.forEach((r, i) => { if (i === state.sel) return; const d = Math.min(...r.geometry.coordinates.map(c => hav(c, pt))); if (d < bd) { bd = d; best = i; } });
  state.sel = best; drawRoutes(); renderDirections();
});

async function directions() {
  const p = state.place; if (!p) return;
  openSheet(`<h2>Directions</h2><p class="sub">Finding your location…</p>`);
  const from = state.me || await locate(false);
  if (!from) { openSheet(`<h2>Directions</h2><p class="err">Can't find your location. Allow location access, or long-press the map where you are and use that as a start.</p><div class="row" style="margin-top:12px"><button class="btn" id="backBtn">← Back</button></div>`); $("#backBtn").onclick = () => showPlace(p, false); return; }
  state.from = from; await route();
}
async function route() {
  const p = state.place, from = state.from, sum = body.querySelector(".summary b");
  if (state.routes.length && sum) { // switching mode: keep the panel, show it's working
    sum.textContent = "…"; body.querySelectorAll(".mode").forEach(b => b.classList.toggle("on", b.dataset.m === state.mode));
  } else openSheet(`<h2>Directions</h2><p class="sub">Finding the best route…</p>`);
  const url = `https://routing.openstreetmap.de/${ROUTERS[state.mode]}/route/v1/driving/${from[0]},${from[1]};${p.lon},${p.lat}?overview=full&geometries=geojson&steps=true&alternatives=true`;
  try {
    const d = await getJSON(url);
    if (d.code !== "Ok" || !d.routes.length) throw new Error(d.message || "No route");
    state.routes = d.routes; state.sel = 0;
  } catch (e) {
    clearRoute();
    openSheet(`<h2>Directions</h2><p class="err">No ${state.mode} route found${e.message === "No route" ? " between these places" : ". The route server didn't answer, try again"}.</p><div class="row" style="margin-top:12px"><button class="btn" id="retry">↻ Try again</button><button class="btn" id="backBtn">← Back</button></div>`);
    $("#retry").onclick = route; $("#backBtn").onclick = () => showPlace(p, false); return;
  }
  drawRoutes(); renderDirections();
  const b = new maplibregl.LngLatBounds(); state.routes[0].geometry.coordinates.forEach(c => b.extend(c));
  map.fitBounds(b, { padding: { top: 90, left: 40, right: 40, bottom: Math.min(innerHeight * .55, 420) }, duration: 900 });
}
const ARROWS = { uturn: "↶", "sharp right": "↱", right: "→", "slight right": "↗", straight: "↑", "slight left": "↖", left: "←", "sharp left": "↰" };
function instr(s) {
  const m = s.maneuver, mod = m.modifier || "straight", road = s.name || s.ref || "";
  const onto = road ? ` onto ${road}` : "", on = road ? ` on ${road}` : "";
  switch (m.type) {
    case "depart": return { a: "●", t: `Head ${["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(m.bearing_after / 45) % 8]}${on}` };
    case "arrive": return { a: "⚑", t: `Arrive at ${state.place.name}` };
    case "roundabout": case "rotary": return { a: "⟳", t: `At the roundabout, take exit ${m.exit || 1}${onto}` };
    case "exit roundabout": case "exit rotary": return { a: "⟳", t: `Exit the roundabout${onto}` };
    case "merge": return { a: ARROWS[mod] || "↑", t: `Merge${onto}` };
    case "on ramp": return { a: ARROWS[mod] || "↗", t: `Take the ramp${onto}` };
    case "off ramp": return { a: ARROWS[mod] || "↗", t: `Take the exit${onto}` };
    case "fork": return { a: ARROWS[mod] || "↑", t: `Keep ${mod.includes("left") ? "left" : "right"} at the fork${onto}` };
    case "end of road": return { a: ARROWS[mod] || "↑", t: `Turn ${mod.replace("slight ", "")} at the end of the road${onto}` };
    case "new name": case "continue": return { a: ARROWS[mod] || "↑", t: mod === "straight" ? `Continue${on}` : `Keep ${mod.replace("slight ", "")}${on}` };
    default: return { a: ARROWS[mod] || "↑", t: mod === "straight" ? `Continue${on}` : mod === "uturn" ? `Make a U-turn${onto}` : mod.startsWith("slight") ? `Bear ${mod.slice(7)}${onto}` : `Turn ${mod}${onto}` };
  }
}
function stepsOf(r) { return r.legs.flatMap(l => l.steps).filter((s, i, all) => s.distance > 0 || i === all.length - 1 || s.maneuver.type === "depart"); }
function renderDirections() {
  const r = state.routes[state.sel], p = state.place, steps = stepsOf(r);
  openSheet(`<div class="modes">${Object.keys(ROUTERS).map(m => `<button class="mode${m === state.mode ? " on" : ""}" data-m="${m}">${MODE_LABEL[m]}</button>`).join("")}</div>
    <div class="fromto"><div><span class="dot" style="background:#2f80ed"></span>Your location</div><div><span class="dot" style="background:var(--coral)"></span>${esc(p.name)}</div></div>
    <div class="summary"><b>${fmtTime(r.duration)}</b><span>${fmtDist(r.distance)} · arrive ${clock(r.duration)}</span></div>
    ${state.routes.length > 1 ? `<p class="sub">${state.routes.length - 1} other route${state.routes.length > 2 ? "s" : ""} in grey. Tap one to switch.</p>` : ""}
    <div class="row"><button class="btn go" id="startBtn">▶ Start</button><button class="btn" id="backBtn">← Back</button></div>
    <ul class="steps">${steps.map(s => { const x = instr(s); return `<li><span class="a">${x.a}</span><div>${esc(x.t)}${s.distance ? `<small>${fmtDist(s.distance)}</small>` : ""}</div></li>`; }).join("")}</ul>`);
  body.querySelectorAll(".mode").forEach(b => b.onclick = () => { state.mode = b.dataset.m; route(); });
  $("#backBtn").onclick = () => showPlace(p, false);
  $("#startBtn").onclick = startNav;
}

// ---------- navigation ----------
function lineIndex(coords) { const cum = [0]; for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1], coords[i])); return cum; }
function pointAt(coords, cum, d) {
  let i = cum.findIndex(c => c >= d); if (i <= 0) return { pt: coords[0], br: bearing(coords[0], coords[1] || coords[0]) };
  const f = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1), a = coords[i - 1], b = coords[i];
  return { pt: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], br: bearing(a, b) };
}
function project(coords, cum, pt) { // nearest point on the line: distance along it, and how far off we are
  let best = { off: Infinity, along: 0 };
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1], b = coords[i], k = Math.cos(a[1] * Math.PI / 180);
    const ax = (b[0] - a[0]) * k, ay = b[1] - a[1], px = (pt[0] - a[0]) * k, py = pt[1] - a[1];
    const t = Math.max(0, Math.min(1, (px * ax + py * ay) / ((ax * ax + ay * ay) || 1)));
    const q2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], off = hav(pt, q2);
    if (off < best.off) best = { off, along: cum[i - 1] + (cum[i] - cum[i - 1]) * t };
  }
  return best;
}
function say(text) { if (!("speechSynthesis" in window) || store.get("wp-mute", false)) return; speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(text)); }

function startNav() {
  const r = state.routes[state.sel], coords = r.geometry.coordinates, cum = lineIndex(coords);
  const steps = stepsOf(r); let acc = 0; const starts = steps.map(s => { const at = acc; acc += s.distance; return at; });
  state.nav = { r, coords, cum, steps, starts, along: 0, spoken: new Set(), t0: performance.now(), rerouting: false };
  // keep only the chosen route on the map
  state.routes = [r]; state.sel = 0; drawRoutes();
  document.body.classList.add("navigating"); $("#nav").hidden = false;
  openSheet(`<div class="summary"><b id="navEta"></b><span id="navLeft"></span></div><div class="row"><button class="btn" id="muteBtn">${store.get("wp-mute", false) ? "🔇 Muted" : "🔊 Voice on"}</button><button class="btn" id="endBtn" style="color:#b42318">✕ End</button></div>`);
  $("#endBtn").onclick = endNav;
  $("#muteBtn").onclick = () => { store.set("wp-mute", !store.get("wp-mute", false)); $("#muteBtn").textContent = store.get("wp-mute", false) ? "🔇 Muted" : "🔊 Voice on"; };
  if (DEMO || !navigator.geolocation) simulate();
  else state.watch = navigator.geolocation.watchPosition(pos => onPosition([pos.coords.longitude, pos.coords.latitude], pos.coords.heading), () => simulate(), { enableHighAccuracy: true, maximumAge: 1000 });
  updateNav(state.from, pointAt(coords, cum, 0).br);
}
function simulate() { // drives the route at a quick pace so you can preview it
  const n = state.nav; if (!n || n.sim) return; n.sim = true;
  const speed = Math.max(12, n.r.distance / 45); let lastT = performance.now();
  const tick = now => {
    if (state.nav !== n) return;
    n.along = Math.min(n.cum.at(-1), n.along + speed * (now - lastT) / 1000); lastT = now;
    const { pt, br } = pointAt(n.coords, n.cum, n.along); updateNav(pt, br);
    if (n.along < n.cum.at(-1)) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
async function onPosition(pt, heading) {
  const n = state.nav; if (!n || n.sim) return;
  const pr = project(n.coords, n.cum, pt);
  if (pr.off > 45 && !n.rerouting) { // off the route: ask for a new one from here
    n.rerouting = true; $("#navStreet").textContent = "Rerouting…";
    try {
      const d = await getJSON(`https://routing.openstreetmap.de/${ROUTERS[state.mode]}/route/v1/driving/${pt[0]},${pt[1]};${state.place.lon},${state.place.lat}?overview=full&geometries=geojson&steps=true`);
      if (d.code === "Ok") { state.from = pt; state.routes = [d.routes[0]]; state.sel = 0; endNav(true); startNav(); return; }
    } catch {}
    n.rerouting = false;
  }
  n.along = Math.max(n.along, pr.along);
  updateNav(pt, heading ?? pointAt(n.coords, n.cum, n.along).br);
}
function updateNav(pt, br) {
  const n = state.nav; if (!n) return;
  meMarker.setLngLat(pt).addTo(map); state.me = pt;
  map.easeTo({ center: pt, bearing: br, pitch: 55, zoom: 16.5, duration: n.sim ? 0 : 800, padding: { top: 200, bottom: 120 } });
  const left = n.cum.at(-1) - n.along, secs = n.r.duration * left / (n.r.distance || 1);
  let i = n.starts.findIndex(s => s > n.along + 1); if (i < 0) i = n.steps.length - 1;
  const next = n.steps[i], x = instr(next), dist = Math.max(0, n.starts[i] - n.along);
  if (left < 25) { $("#navArrow").textContent = "⚑"; $("#navDist").textContent = "You've arrived"; $("#navStreet").textContent = state.place.name; if (!n.spoken.has("arr")) { n.spoken.add("arr"); say(`You have arrived at ${state.place.name}`); } }
  else {
    $("#navArrow").textContent = x.a; $("#navDist").textContent = fmtDist(dist); $("#navStreet").textContent = x.t;
    if (dist < 200 && !n.spoken.has(i)) { n.spoken.add(i); say(`In ${fmtDist(dist).replace("m", "meters").replace("km", "kilometers")}, ${x.t}`); }
  }
  const eta = $("#navEta"); if (eta) { eta.textContent = fmtTime(secs); $("#navLeft").textContent = `${fmtDist(left)} · arrive ${clock(secs)}`; }
}
function endNav(keep) {
  if (state.watch != null) navigator.geolocation.clearWatch(state.watch); state.watch = null; state.nav = null;
  document.body.classList.remove("navigating"); $("#nav").hidden = true; speechSynthesis?.cancel();
  if (keep === true) return;
  map.easeTo({ pitch: 0, bearing: 0, duration: 600 }); showPlace(state.place, false);
}

// ---------- tabs: saved ----------
document.querySelectorAll("#tabs button").forEach(b => b.onclick = () => {
  document.querySelectorAll("#tabs button").forEach(x => x.classList.toggle("on", x === b));
  if (b.dataset.tab === "saved") {
    const s = store.get("wp-saved", []);
    openSheet(`<h2>Saved</h2>${s.length ? `<ul class="steps saved">${s.map((p, i) => `<li data-i="${i}"><span class="a">★</span><div>${esc(p.name)}<small>${esc(p.addr || p.kind)}</small></div></li>`).join("")}</ul>` : `<p class="empty">Nothing saved yet. Open a place and tap ☆ Save.</p>`}<div class="row" style="margin-top:12px"><button class="btn" id="closeSaved">✕ Close</button></div>`);
    body.querySelectorAll("li[data-i]").forEach(li => li.onclick = () => { tabHome(); showPlace(s[+li.dataset.i], true); });
    $("#closeSaved").onclick = () => { closeSheet(); tabHome(); };
  } else closeSheet();
});
function tabHome() { document.querySelectorAll("#tabs button").forEach(x => x.classList.toggle("on", x.dataset.tab === "explore")); }

// ---------- start ----------
map.on("load", () => {
  const m = location.hash.match(/^#to=(-?[\d.]+),(-?[\d.]+),?(.*)$/);
  if (m) showPlace({ name: decodeURIComponent(m[3] || "Shared place"), addr: "", kind: "", lat: +m[1], lon: +m[2] }, true);
  navigator.permissions?.query({ name: "geolocation" }).then(s => { if (s.state === "granted") locate(!m); }).catch(() => {});
});
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
