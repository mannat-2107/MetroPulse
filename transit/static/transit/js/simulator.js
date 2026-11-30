let currentSimRunning = true;
let currentAutoTraffic = true;
let currentAiMode = 'ADVISE';
let selectedDeviceFilter = 'ALL';
let selectedDecisionFilter = 'ALL';
let activeControlTab = 'overview';
let lastControlState = null;
let knownAlertIds = new Set();
let knownIncidentIds = new Set();
let isFirstLoad = true;
let fleetMap = null;
let fleetLayers = { routes: {}, stops: {}, buses: {}, incidents: {} };

const statHistory = {
  onboard: [],
  avg_occupancy: [],
  waiting: [],
  disrupted: [],
  open_sos: [],
  telemetry_count: [],
  devices_online: []
};

const AI_MODE_DESC = {
  OFF: 'OFF: manual control only — AI does not propose or apply actions.',
  ADVISE: 'ADVISE: AI analyses every 5 ticks and proposes actions for your approval.',
  AUTO: 'AUTO: AI automatically applies safe holds, signal priority and eligible moves.'
};

const KIND_BADGE = {
  HOLD: 'bg-amber-100 text-amber-800',
  PRIORITY: 'bg-indigo-100 text-indigo-800',
  MOVE: 'bg-emerald-100 text-emerald-800',
  CONGESTION: 'bg-orange-100 text-orange-800',
  INCIDENT: 'bg-rose-100 text-rose-800',
  CROWD: 'bg-sky-100 text-sky-800'
};

const escapeHtml = (str) => {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);
};

function pushSpark(key, val) {
  const arr = statHistory[key] || (statHistory[key] = []);
  arr.push(Number(val) || 0);
  if (arr.length > 20) arr.shift();
  return arr;
}

function drawSparkline(arr, stroke = '#4f46e5') {
  if (!arr || arr.length < 2) return '';
  const w = 64, h = 18, pad = 2;
  const min = Math.min(...arr), max = Math.max(...arr);
  const span = max - min || 1;
  const pts = arr.map((v, i) => {
    const x = pad + (i / (arr.length - 1)) * (w - 2 * pad);
    const y = h - pad - ((v - min) / span) * (h - 2 * pad);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return `<svg viewBox="0 0 ${w} ${h}" class="w-16 h-4 mt-1 opacity-80" aria-hidden="true"><polyline fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" points="${pts}"/></svg>`;
}

function switchControlTab(tab) {
  const valid = ['overview', 'fleet', 'ai', 'safety', 'devices'];
  if (!valid.includes(tab)) tab = 'overview';
  activeControlTab = tab;
  if (location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }
  document.querySelectorAll('.ctrl-tab-btn').forEach(btn => {
    const on = btn.dataset.tab === tab;
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    btn.className = on
      ? 'ctrl-tab-btn px-4 py-2 text-xs font-bold rounded-xl bg-indigo-600 text-white whitespace-nowrap transition flex items-center gap-2 shadow-sm'
      : 'ctrl-tab-btn px-4 py-2 text-xs font-bold rounded-xl text-slate-600 hover:bg-slate-100 whitespace-nowrap transition flex items-center gap-2';
  });
  document.querySelectorAll('.tab-panel').forEach(p => {
    p.classList.toggle('hidden', p.id !== `tab-${tab}`);
  });
  if (lastControlState) renderActiveTab(lastControlState);
  if (tab === 'fleet' && fleetMap) {
    setTimeout(() => fleetMap.invalidateSize(), 50);
  }
  if (window.initHelpDots) window.initHelpDots();
}
window.switchControlTab = switchControlTab;

// Initialize background tick worker
try {
  const worker = new Worker('/static/transit/js/tick-worker.js');
  worker.onmessage = async (e) => {
    if (e.data && e.data.type === 'tick' && currentSimRunning) {
      await api('/api/simulate-tick/', { method: 'POST', body: { steps: 1 } });
    }
  };
} catch (err) {
  console.warn('Worker initialization fallback to polling ticker');
}

async function fetchState() {
  const res = await api('/api/live-state/?scope=control');
  if (res && res.ok && res.state) {
    render(res.state);
  }
  return res;
}

function render(state) {
  lastControlState = state;
  currentSimRunning = state.sim.is_running;
  currentAutoTraffic = Boolean(state.sim.auto_traffic);
  currentAiMode = state.sim.ai_mode || 'ADVISE';

  // Idle banner
  const idleBanner = document.getElementById('control-idle-banner');
  if (idleBanner) idleBanner.classList.toggle('hidden', currentSimRunning);

  // Header controls
  const tfSw = document.getElementById('auto-traffic-switch');
  if (tfSw) {
    tfSw.setAttribute('aria-checked', currentAutoTraffic ? 'true' : 'false');
    tfSw.querySelector('span')?.setAttribute('class', `w-2.5 h-2.5 rounded-full ${currentAutoTraffic ? 'bg-emerald-500' : 'bg-slate-300'}`);
  }
  document.querySelectorAll('.ai-mode-btn').forEach(btn => {
    const active = btn.dataset.mode === currentAiMode;
    btn.className = active
      ? 'ai-mode-btn px-3 py-1.5 text-xs font-bold rounded-lg bg-indigo-600 text-white'
      : 'ai-mode-btn px-3 py-1.5 text-xs font-bold rounded-lg text-slate-600 hover:bg-slate-50';
  });
  const modeDesc = document.getElementById('ai-mode-desc');
  if (modeDesc) modeDesc.textContent = AI_MODE_DESC[currentAiMode] || '';

  const toggleBtn = document.getElementById('toggle-sim-btn');
  if (toggleBtn) {
    toggleBtn.textContent = state.sim.is_running ? 'Pause Simulation' : 'Resume Simulation';
    toggleBtn.className = state.sim.is_running
      ? 'px-4 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 rounded-xl shadow-sm transition min-h-[40px]'
      : 'px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-sm transition min-h-[40px]';
  }

  // Record sparkline history every poll
  const s = state.stats || {};
  pushSpark('onboard', s.onboard);
  pushSpark('avg_occupancy', s.avg_occupancy);
  pushSpark('waiting', s.waiting);
  pushSpark('disrupted', s.disrupted);
  pushSpark('open_sos', s.open_sos);
  pushSpark('telemetry_count', s.telemetry_count);
  pushSpark('devices_online', s.devices_online);

  // Tab badges
  const proposedCount = (state.ai && state.ai.stats) ? state.ai.stats.proposed : 0;
  const aiBadge = document.getElementById('badge-ai-proposed');
  if (aiBadge) {
    aiBadge.textContent = proposedCount;
    aiBadge.classList.toggle('hidden', proposedCount <= 0);
  }
  const sosCount = (state.alerts || []).length;
  const sosBadge = document.getElementById('badge-safety-sos');
  if (sosBadge) {
    sosBadge.textContent = sosCount;
    sosBadge.classList.toggle('hidden', sosCount <= 0);
  }

  // What's happening ribbon
  const ribbon = document.getElementById('control-ribbon');
  const ribbonText = document.getElementById('control-ribbon-text');
  if (ribbon && ribbonText) {
    ribbon.classList.remove('hidden');
    const incCount = (state.incidents || []).length;
    ribbonText.textContent = `Simulation ${currentSimRunning ? 'running' : 'paused'}, AI in ${currentAiMode} mode, ${proposedCount} proposal${proposedCount === 1 ? '' : 's'} waiting, ${incCount} incident${incCount === 1 ? '' : 's'} open.`;
  }

  // Toast new SOS & Incidents regardless of active tab
  if (state.alerts) {
    state.alerts.forEach(a => {
      if (!knownAlertIds.has(a.id)) {
        knownAlertIds.add(a.id);
        if (!isFirstLoad) toast(`EMERGENCY: ${a.alert_type} reported at ${a.stop_name}!`, 'sos');
      }
    });
  }
  if (state.incidents) {
    state.incidents.forEach(i => {
      if (!knownIncidentIds.has(i.id)) {
        knownIncidentIds.add(i.id);
        if (!isFirstLoad) toast(`INCIDENT: ${i.kind} on ${i.bus} (${i.impact} pax affected)`, 'error');
      }
    });
  }

  renderActiveTab(state);
  isFirstLoad = false;
  clearSkeletons();
}

function renderActiveTab(state) {
  if (activeControlTab === 'overview') renderOverviewTab(state);
  else if (activeControlTab === 'fleet') renderFleetTab(state);
  else if (activeControlTab === 'ai') renderAiTab(state);
  else if (activeControlTab === 'safety') renderSafetyTab(state);
  else if (activeControlTab === 'devices') renderDevicesTab(state);
}

function renderOverviewTab(state) {
  const statsGrid = document.getElementById('stats-grid');
  if (statsGrid && state.stats) {
    const s = state.stats;
    const cards = [
      { label: 'Passengers', val: s.onboard, cls: 'text-slate-900', spark: drawSparkline(statHistory.onboard, '#4f46e5') },
      { label: 'Occupancy', val: `${s.avg_occupancy}%`, cls: s.avg_occupancy > 85 ? 'text-rose-600' : (s.avg_occupancy > 55 ? 'text-amber-600' : 'text-emerald-600'), spark: drawSparkline(statHistory.avg_occupancy, '#f59e0b') },
      { label: 'Waiting', val: s.waiting, cls: 'text-slate-900', spark: drawSparkline(statHistory.waiting, '#0ea5e9') },
      { label: 'Disrupted', val: s.disrupted, cls: s.disrupted > 0 ? 'text-rose-600' : 'text-slate-900', spark: drawSparkline(statHistory.disrupted, '#ef4444') },
      { label: 'Open SOS', val: s.open_sos, cls: s.open_sos > 0 ? 'text-rose-600 animate-pulse' : 'text-slate-900', spark: drawSparkline(statHistory.open_sos, '#ef4444') },
      { label: 'Telemetry', val: s.telemetry_count, cls: 'text-indigo-600', spark: drawSparkline(statHistory.telemetry_count, '#4f46e5') },
      { label: 'IoT Online', val: `${s.devices_online ?? 0}/${s.devices_total ?? 0}`, cls: 'text-emerald-600', spark: drawSparkline(statHistory.devices_online, '#10b981') }
    ];
    statsGrid.innerHTML = cards.map(c => `
      <div class="tile">
        <div class="text-[11px] font-bold text-slate-500 uppercase tracking-wider">${c.label}</div>
        <div class="text-2xl font-black ${c.cls} mt-1 num">${c.val}</div>
        ${c.spark}
      </div>
    `).join('');
  }

  const latestEl = document.getElementById('latest-decisions-list');
  if (latestEl && state.ai) {
    const top5 = (state.ai.decisions || []).slice(0, 5);
    latestEl.innerHTML = top5.length ? top5.map(d => {
      const kCls = KIND_BADGE[d.kind] || 'bg-slate-100 text-slate-700';
      return `<div class="p-2.5 rounded-xl bg-white/75 border border-slate-200 flex items-center justify-between gap-2 text-xs">
        <div class="min-w-0 flex items-center gap-2">
          <span class="px-1.5 py-0.5 rounded font-bold text-[10px] ${kCls}">${escapeHtml(d.kind)}</span>
          <span class="font-bold text-slate-900 shrink-0">${escapeHtml(d.subject)}</span>
          <span class="text-slate-600 truncate">${escapeHtml(d.message)}</span>
        </div>
        <span class="badge info shrink-0">${escapeHtml(d.status)}</span>
      </div>`;
    }).join('') : '<div class="text-xs text-slate-500 py-4 text-center">No AI decisions yet.</div>';
  }

  const feed = document.getElementById('telemetry-feed');
  const countBadge = document.getElementById('telemetry-count-badge');
  if (feed && state.telemetry_feed) {
    if (countBadge) countBadge.textContent = `${state.stats.telemetry_count} total`;
    feed.innerHTML = state.telemetry_feed.map(t => `
      <div class="p-2 bg-slate-800/80 rounded border border-slate-700 flex justify-between items-center">
        <div class="truncate">
          <span class="text-indigo-400 font-bold">${escapeHtml(t.vehicle_id)}</span>
          <span class="text-slate-400">@</span>
          <span class="text-slate-200">${escapeHtml(t.stop_name)}</span>
        </div>
        <div class="text-slate-400 text-[11px] flex items-center gap-2 num shrink-0">
          <span class="text-emerald-400">${t.passenger_count} pax</span>
          <span>${t.actual_travel_mins}m</span>
          <span>${escapeHtml(t.recorded_at)}</span>
        </div>
      </div>
    `).join('');
  }
}

function initFleetMap(stops) {
  if (fleetMap) return;
  const el = document.getElementById('fleet-map');
  if (!el) return;
  if (typeof L === 'undefined') {
    el.innerHTML = '<div class="h-full flex items-center justify-center text-sm text-slate-600 p-6 text-center">Map unavailable (no internet).</div>';
    return;
  }
  fleetMap = L.map('fleet-map', { zoomControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).on('tileerror', () => {}).addTo(fleetMap);

  if (stops && stops.length > 0) {
    fleetMap.fitBounds(L.latLngBounds(stops.map(s => [s.latitude, s.longitude])), { padding: [30, 30] });
  } else {
    fleetMap.setView([12.9716, 77.5946], 12);
  }
  fleetMap.invalidateSize();
  setTimeout(() => { if (fleetMap) fleetMap.invalidateSize(); }, 250);
  window.addEventListener('resize', () => { if (fleetMap) fleetMap.invalidateSize(); });
}

function updateFleetMap(state) {
  if (!fleetMap || !state) return;
  (state.routes || []).forEach(r => {
    const latLngs = (r.stops || []).map(s => [s.latitude, s.longitude]);
    if (!fleetLayers.routes[r.id]) {
      fleetLayers.routes[r.id] = L.polyline(latLngs, { color: r.color_hex, weight: 4, opacity: 0.7 }).addTo(fleetMap);
    }
  });

  (state.stops || []).forEach(st => {
    const style = st.kiosk_online
      ? { radius: 5, fillColor: '#10b981', color: '#ffffff', weight: 2, fillOpacity: 0.9 }
      : { radius: 6, fillColor: '#fee2e2', color: '#ef4444', weight: 3, fillOpacity: 0.95 };
    if (!fleetLayers.stops[st.id]) {
      const m = L.circleMarker([st.latitude, st.longitude], style).addTo(fleetMap);
      m.bindTooltip(`${escapeHtml(st.code)} · ${escapeHtml(st.name)}`);
      fleetLayers.stops[st.id] = m;
    } else {
      fleetLayers.stops[st.id].setStyle(style);
    }
  });

  const openIncBuses = new Set((state.incidents || []).map(i => i.bus));

  (state.buses || []).forEach(b => {
    const bg = b.status === 'BREAKDOWN' ? '#ef4444' : (b.status === 'DELAYED' ? '#f59e0b' : '#10b981');
    const popupHtml = `<div class="text-xs space-y-1.5">
      <div class="font-bold">${escapeHtml(b.vehicle_id)} (${escapeHtml(b.route_number)})</div>
      <div>Status: <b>${escapeHtml(b.status)}</b></div>
      <div>Load: <b>${b.current_passengers}/${b.capacity} (${b.occupancy_pct}%)</b></div>
      <div>Speed: <b>${b.speed_kmh} km/h</b></div>
      <button onclick="surgeBus(${b.id})" class="px-2.5 py-1 text-[11px] font-bold bg-indigo-600 text-white rounded-lg">Surge +20</button>
    </div>`;

    if (!fleetLayers.buses[b.id]) {
      const icon = L.divIcon({
        className: 'bus-marker-container',
        html: `<div class="bus-pin" style="background:${bg}">${escapeHtml(b.vehicle_id)}</div>`,
        iconSize: [78, 22],
        iconAnchor: [39, 11]
      });
      const marker = L.marker([b.latitude, b.longitude], { icon }).addTo(fleetMap);
      marker.bindPopup(popupHtml);
      fleetLayers.buses[b.id] = marker;
    } else {
      const marker = fleetLayers.buses[b.id];
      marker.setLatLng([b.latitude, b.longitude]);
      marker.setPopupContent(popupHtml);
      const pin = marker.getElement()?.querySelector('.bus-pin');
      if (pin) pin.style.background = bg;
    }

    if (openIncBuses.has(b.vehicle_id)) {
      if (!fleetLayers.incidents[b.id]) {
        fleetLayers.incidents[b.id] = L.circleMarker([b.latitude, b.longitude], {
          radius: 20,
          color: '#ef4444',
          fillColor: '#ef4444',
          fillOpacity: 0.2,
          weight: 3,
          className: 'stop-pulse-ring'
        }).addTo(fleetMap);
      } else {
        fleetLayers.incidents[b.id].setLatLng([b.latitude, b.longitude]);
      }
    } else if (fleetLayers.incidents[b.id]) {
      fleetMap.removeLayer(fleetLayers.incidents[b.id]);
      delete fleetLayers.incidents[b.id];
    }
  });
}

function renderFleetTab(state) {
  if (!fleetMap) initFleetMap(state.stops);
  updateFleetMap(state);
  const busesContainer = document.getElementById('buses-container');
  if (busesContainer && state.buses) {
    busesContainer.innerHTML = `<table class="w-full text-xs text-left min-w-[540px]">
      <thead class="text-[11px] text-slate-500 uppercase border-b border-slate-200">
        <tr><th class="py-2">Bus</th><th>Route</th><th>Status</th><th>Load</th><th>Actions</th></tr>
      </thead>
      <tbody class="divide-y divide-slate-100">${state.buses.map(b => {
        const isBreakdown = b.status === 'BREAKDOWN';
        const isDelayed = b.status === 'DELAYED';
        const badgeClass = isBreakdown ? 'badge bad' : (isDelayed ? 'badge warn' : 'badge ok');
        const barClr = b.occupancy_pct > 85 ? 'bg-rose-600' : (b.occupancy_pct > 55 ? 'bg-amber-500' : 'bg-emerald-500');
        return `<tr>
          <td class="py-2.5 pr-2 font-bold text-slate-900 whitespace-nowrap">${escapeHtml(b.vehicle_id)}<div class="text-[10px] text-slate-500 num">${b.speed_kmh} km/h · Stop #${b.current_stop_order}</div></td>
          <td class="pr-2"><span class="px-2 py-0.5 rounded text-[11px] font-bold text-white" style="background:${escapeHtml(b.color_hex)}">${escapeHtml(b.route_number)}</span></td>
          <td class="pr-2"><span class="${badgeClass}">${escapeHtml(b.status)}</span></td>
          <td class="pr-3 w-36">
            <div class="flex justify-between text-[11px] num mb-1"><span>${b.current_passengers}/${b.capacity}</span><span>${b.occupancy_pct}%</span></div>
            <div class="w-full bg-slate-200 h-2 rounded-full overflow-hidden"><div class="h-full ${barClr}" style="width:${Math.min(100, b.occupancy_pct)}%"></div></div>
          </td>
          <td class="py-2 whitespace-nowrap space-x-1">
            <button onclick="surgeBus(${b.id})" class="px-2 py-1 text-[11px] font-bold bg-white hover:bg-slate-100 text-slate-700 rounded-lg border border-slate-300">Surge +20</button>
            <button onclick="setBusStatus(${b.id}, '${isBreakdown ? 'ON_TIME' : 'BREAKDOWN'}')" class="px-2 py-1 text-[11px] font-bold rounded-lg border ${isBreakdown ? 'bg-emerald-50 text-emerald-700 border-emerald-300' : 'bg-rose-50 text-rose-700 border-rose-300'}">${isBreakdown ? 'Restore' : 'Breakdown'}</button>
            ${!isBreakdown ? `<button onclick="setBusStatus(${b.id}, '${isDelayed ? 'ON_TIME' : 'DELAYED'}')" class="px-2 py-1 text-[11px] font-bold rounded-lg border bg-amber-50 text-amber-700 border-amber-300">${isDelayed ? 'Clear Delay' : 'Delay'}</button>` : ''}
          </td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
  }

  const routesContainer = document.getElementById('routes-container');
  if (routesContainer && state.routes) {
    const isInteractingSlider = document.activeElement && document.activeElement.classList.contains('traffic-slider');
    if (!isInteractingSlider) {
      routesContainer.innerHTML = state.routes.map(r => {
        const bi = r.bunching_index ?? 0;
        const lbl = bi < 0.25 ? 'Good' : (bi < 0.5 ? 'Fair' : 'Poor');
        const clr = bi < 0.25 ? 'bg-emerald-500 text-emerald-700' : (bi < 0.5 ? 'bg-amber-500 text-amber-700' : 'bg-rose-500 text-rose-700');
        return `<div class="p-3.5 bg-white/75 rounded-xl border border-slate-200 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <span class="w-3 h-3 rounded-full shrink-0" style="background:${escapeHtml(r.color_hex)}"></span>
              <span class="font-bold text-xs text-slate-900 truncate">${escapeHtml(r.route_number)}: ${escapeHtml(r.name)}</span>
            </div>
            <span class="text-[11px] font-bold px-2 py-0.5 rounded-lg bg-white border border-slate-200 text-slate-700 num shrink-0">
              ${r.traffic_factor.toFixed(2)}x → ${(r.predicted_factor ?? r.traffic_factor).toFixed(2)}x
            </span>
          </div>
          <input type="range" id="slider-${r.id}" min="1.0" max="2.5" step="0.1" value="${r.traffic_factor}"
            class="traffic-slider w-full accent-indigo-600" onchange="setTraffic(${r.id}, this.value)" />
          <div class="flex flex-wrap items-center gap-1.5">
            <button onclick="setTraffic(${r.id}, 1.0)" class="px-2 py-1 text-[11px] font-bold bg-white hover:bg-slate-50 rounded-lg border border-slate-200 text-slate-700">Clear 1.0x</button>
            <button onclick="setTraffic(${r.id}, 1.8)" class="px-2 py-1 text-[11px] font-bold bg-white hover:bg-slate-50 rounded-lg border border-slate-200 text-slate-700">Rush 1.8x</button>
            <button onclick="setTraffic(${r.id}, 2.5)" class="px-2 py-1 text-[11px] font-bold bg-white hover:bg-slate-50 rounded-lg border border-slate-200 text-slate-700">Gridlock 2.5x</button>
          </div>
          <div class="pt-1 flex items-center gap-2 text-[11px]">
            <span class="text-slate-500">Bunching</span>
            <div class="flex-1 bg-slate-200 h-1.5 rounded-full overflow-hidden"><div class="h-full ${clr.split(' ')[0]}" style="width:${Math.min(100, bi * 100)}%"></div></div>
            <span class="num font-bold ${clr.split(' ')[1]}">${bi.toFixed(2)} (${lbl})</span>
          </div>
        </div>`;
      }).join('');
    }
  }

  const allocBox = document.getElementById('allocation-container');
  if (allocBox && state.routes) {
    const bars = state.routes.map(r => {
      const dm = r.demand ?? 0;
      const lbl = dm < 0.5 ? 'Low' : (dm < 1.0 ? 'Medium' : 'High');
      const clr = dm < 0.5 ? 'bg-emerald-500' : (dm < 1.0 ? 'bg-amber-500' : 'bg-rose-500');
      return `<div class="space-y-0.5">
        <div class="flex justify-between num text-[11px]"><span>${escapeHtml(r.route_number)}</span><span>${dm.toFixed(2)} (${lbl})</span></div>
        <div class="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden"><div class="h-full ${clr}" style="width:${Math.min(100, dm * 50)}%"></div></div>
      </div>`;
    }).join('');
    const moves = (state.ai ? state.ai.decisions.filter(d => d.kind === 'MOVE') : []);
    const pendingMove = moves.find(d => d.status === 'PROPOSED');
    allocBox.innerHTML = bars + (pendingMove ? `<div class="p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-[11px]"><b>Pending:</b> ${escapeHtml(pendingMove.message)}</div>` : '');
  }
}

function buildDecisionWhy(d) {
  const act = d.action ? JSON.stringify(d.action) : '{}';
  const beforeStr = d.before !== null && d.before !== undefined ? `Before metric: ${d.before}` : 'No baseline metric';
  const afterStr = d.after !== null && d.after !== undefined ? ` → After (10 ticks): ${d.after}` : '';
  return `${beforeStr}${afterStr}. Action payload: ${act}`;
}

function renderAiTab(state) {
  // Cycle strip animation
  const strip = document.getElementById('ai-cycle-strip');
  if (strip && state.sim) {
    const stepIdx = Math.floor((state.sim.tick_count || 0) / 1) % 5;
    strip.querySelectorAll('span[data-step]').forEach(el => {
      const active = Number(el.dataset.step) === stepIdx;
      el.className = active
        ? 'px-2 py-0.5 rounded bg-indigo-600 text-white shadow-sm animate-pulse'
        : 'px-2 py-0.5 rounded bg-indigo-100 text-indigo-700';
    });
  }

  // Congestion chips
  const chipsEl = document.getElementById('congestion-chips');
  if (chipsEl && state.routes) {
    chipsEl.innerHTML = state.routes.map(r => {
      const pf = r.predicted_factor ?? r.traffic_factor;
      const cls = pf >= 1.8 ? 'badge bad' : (pf >= 1.4 ? 'badge warn' : 'badge ok');
      return `<span class="${cls}" title="${escapeHtml((window.METROPULSE_HELP && window.METROPULSE_HELP.predicted_factor) || '')}">${escapeHtml(r.route_number)}: ${pf.toFixed(2)}x</span>`;
    }).join('');
  }

  // AI stats & decisions
  const aiStats = document.getElementById('ai-stats-row');
  const aiDecs = document.getElementById('ai-decisions-container');
  if (state.ai && aiStats && aiDecs) {
    const st = state.ai.stats;
    aiStats.innerHTML = `
      <div class="tile p-2.5"><div class="text-[10px] text-slate-500 uppercase font-bold">Proposed</div><div class="font-bold num text-lg">${st.proposed}</div></div>
      <div class="tile p-2.5"><div class="text-[10px] text-slate-500 uppercase font-bold">Applied</div><div class="font-bold num text-lg text-indigo-700">${st.applied}</div></div>
      <div class="tile p-2.5"><div class="text-[10px] text-slate-500 uppercase font-bold">Evaluated</div><div class="font-bold num text-lg">${st.evaluated}</div></div>
      <div class="tile p-2.5"><div class="text-[10px] text-slate-500 uppercase font-bold">Success</div><div class="font-bold num text-lg text-emerald-700">${st.success_rate_pct}%</div></div>`;

    let rows = state.ai.decisions || [];
    if (selectedDecisionFilter === 'PROPOSED') rows = rows.filter(d => d.status === 'PROPOSED');
    else if (selectedDecisionFilter === 'APPLIED') rows = rows.filter(d => d.status === 'APPLIED' || d.status === 'AUTO_APPLIED');
    else if (selectedDecisionFilter === 'IMPROVED') rows = rows.filter(d => d.improved === true);

    if (rows.length === 0) {
      aiDecs.innerHTML = '<div class="text-xs text-slate-400 py-6 text-center">No matching decisions</div>';
    } else {
      aiDecs.innerHTML = `<table class="w-full text-xs text-left min-w-[600px]">
        <thead class="text-slate-500 border-b border-slate-200"><tr><th class="py-1.5">Tick</th><th>Kind</th><th>Subject</th><th>Message &amp; Why</th><th>Status</th><th>Eval</th><th></th></tr></thead>
        <tbody class="divide-y divide-slate-100">${rows.map(d => {
          const kCls = KIND_BADGE[d.kind] || 'bg-slate-100 text-slate-700';
          const ev = d.improved === null ? '' : (d.improved ? '<span class="badge ok">Improved</span>' : '<span class="badge info">No change</span>');
          const btns = d.status === 'PROPOSED'
            ? `<button onclick="applyDecision(${d.id})" class="px-2 py-0.5 bg-indigo-600 text-white rounded font-bold mr-1">Apply</button><button onclick="dismissDecision(${d.id})" class="px-2 py-0.5 bg-slate-200 text-slate-700 rounded">Dismiss</button>`
            : '';
          return `<tr>
            <td class="py-2 num">${d.tick}</td>
            <td><span class="px-1.5 py-0.5 rounded font-bold text-[10px] ${kCls}">${escapeHtml(d.kind)}</span></td>
            <td class="font-bold">${escapeHtml(d.subject)}</td>
            <td class="max-w-[260px]">
              <div class="truncate" title="${escapeHtml(d.message)}">${escapeHtml(d.message)}</div>
              <details class="text-[10px] text-slate-500 mt-0.5"><summary class="cursor-pointer font-semibold text-indigo-600">Why?</summary><div class="pt-0.5 num">${escapeHtml(buildDecisionWhy(d))}</div></details>
            </td>
            <td><span class="badge info">${escapeHtml(d.status)}</span></td>
            <td>${ev}</td>
            <td class="whitespace-nowrap">${btns}</td>
          </tr>`;
        }).join('')}</tbody></table>`;
    }
  }

  // Incidents
  const incBox = document.getElementById('incidents-container');
  if (incBox && state.incidents) {
    if (state.incidents.length === 0) {
      incBox.innerHTML = '<div class="text-xs text-slate-400 py-4 text-center">No open incidents</div>';
    } else {
      incBox.innerHTML = state.incidents.map(i => {
        const sClr = i.severity === 3 ? 'badge bad' : (i.severity === 2 ? 'badge warn' : 'badge info');
        return `<div class="p-3 rounded-xl bg-white/75 border border-slate-200 space-y-1">
          <div class="flex items-center justify-between">
            <span class="font-bold text-xs text-slate-900">${escapeHtml(i.bus)} · ${escapeHtml(i.kind)}</span>
            <span class="${sClr}">Sev ${i.severity}</span>
          </div>
          <div class="text-xs text-slate-600">${escapeHtml(i.message)}</div>
          <div class="text-[10px] text-slate-500 num">Impact: ${i.impact} pax · ${i.minutes_ago}m ago</div>
        </div>`;
      }).join('');
    }
  }

  // Learning Card
  const lChart = document.getElementById('learning-chart');
  const lStats = document.getElementById('learning-stats');
  const lKind = document.getElementById('learning-by-kind');
  const lBadge = document.getElementById('learning-imp-badge');
  if (state.learning && lChart && lStats) {
    const l = state.learning;
    if (lBadge) lBadge.innerHTML = (l.improvement_pct !== null && l.improvement_pct > 0) ? `<span class="badge ok">Improved ${l.improvement_pct}%</span>` : '';
    const pts = l.series || [];
    if (pts.length < 2) {
      lChart.innerHTML = '<div class="text-[11px] text-slate-400 h-full flex items-center justify-center">Awaiting filled predictions...</div>';
    } else {
      const w = 300, h = 70, pad = 8;
      const maxE = Math.max(10, ...pts);
      const poly = pts.map((v, i) => `${pad + (i / (pts.length - 1)) * (w - 2 * pad)},${h - pad - (v / maxE) * (h - 2 * pad)}`).join(' ');
      lChart.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="w-full h-full"><polyline fill="none" stroke="#4f46e5" stroke-width="2" points="${poly}"/><text x="${pad}" y="10" font-size="8" fill="#475569">|error| max ${maxE.toFixed(1)}%</text></svg>`;
    }
    lStats.innerHTML = `
      <div class="tile p-2"><div class="text-[10px] text-slate-500">Earlier MAE</div><div class="num font-bold">${l.mae_earlier !== null ? l.mae_earlier + '%' : '--'}</div></div>
      <div class="tile p-2"><div class="text-[10px] text-slate-500">Recent MAE</div><div class="num font-bold text-indigo-700">${l.mae_recent}%</div></div>`;
    if (lKind && l.by_kind) {
      lKind.innerHTML = Object.entries(l.by_kind).map(([k, v]) => `<div class="flex justify-between num"><span>${escapeHtml(k)}</span><span>${v}%</span></div>`).join('');
    }
  }
}

function renderSafetyTab(state) {
  const alertsContainer = document.getElementById('alerts-container');
  if (alertsContainer && state.alerts) {
    if (state.alerts.length === 0) {
      alertsContainer.innerHTML = '<div class="text-xs text-slate-400 py-6 text-center">No open emergency alerts</div>';
    } else {
      alertsContainer.innerHTML = state.alerts.map(a => {
        const sevClr = a.severity >= 3 ? 'badge bad' : (a.severity === 2 ? 'badge warn' : 'badge info');
        const stage = a.assigned_bus ? 'NEW → ASSIGNED' : 'NEW';
        return `<div class="p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="${sevClr}">S${a.severity || 1}</span>
              <span class="text-xs font-bold text-rose-800">[${escapeHtml(a.alert_type)}]</span>
              <span class="text-xs font-semibold text-slate-900">${escapeHtml(a.stop_name)}</span>
              ${a.escalated ? '<span class="badge bad">ESCALATED</span>' : ''}
            </div>
            <div class="text-[11px] text-slate-600 num">${a.assigned_bus ? `Bus ${escapeHtml(a.assigned_bus)} (${a.response_eta ?? '--'}m)` : 'Unassigned'} · ${stage}</div>
            <div class="text-[10px] text-slate-500">${escapeHtml(a.created_at)} · By ${escapeHtml(a.reported_by)}</div>
          </div>
          <button onclick="resolveAlert(${a.id})" class="shrink-0 px-2.5 py-1 text-xs font-semibold bg-white hover:bg-rose-100 text-rose-700 border border-rose-300 rounded-lg shadow-sm">Resolve</button>
        </div>`;
      }).join('');
    }
  }

  const stopsContainer = document.getElementById('stops-container');
  if (stopsContainer && state.stops) {
    stopsContainer.innerHTML = state.stops.map(st => `
      <div class="flex items-center justify-between p-2.5 rounded-xl border ${st.kiosk_online ? 'bg-white/75 border-slate-200' : 'bg-rose-50/50 border-rose-200'}">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-2.5 h-2.5 rounded-full ${st.kiosk_online ? 'bg-emerald-500' : 'bg-rose-500'}"></span>
          <div class="truncate">
            <span class="font-bold text-xs text-slate-900">${escapeHtml(st.code)}</span>
            <span class="text-xs text-slate-600 truncate ml-1">${escapeHtml(st.name)}</span>
            ${st.is_major_hub ? '<span class="text-[10px] font-bold text-indigo-600 uppercase ml-1">[HUB]</span>' : ''}
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <span class="text-xs font-semibold px-2 py-0.5 rounded bg-white text-slate-700 border border-slate-200 num">${st.waiting_passengers} waiting</span>
          <button onclick="toggleKiosk(${st.id})" role="switch" aria-checked="${st.kiosk_online}"
            aria-label="${st.kiosk_online ? 'Power off kiosk at ' : 'Power on kiosk at '}${escapeHtml(st.name)}"
            class="px-2 py-1 text-[11px] font-semibold rounded-lg border ${st.kiosk_online ? 'text-rose-600 bg-white hover:bg-rose-50 border-rose-200' : 'text-emerald-700 bg-emerald-100 hover:bg-emerald-200 border-emerald-300'}">
            ${st.kiosk_online ? 'Power Off' : 'Power On'}
          </button>
        </div>
      </div>
    `).join('');
  }
}

function renderDevicesTab(state) {
  const kpiChart = document.getElementById('kpi-chart');
  const kpiCmp = document.getElementById('kpi-compare');
  if (kpiChart && state.kpi) {
    const pts = state.kpi.series || [];
    if (pts.length < 2) {
      kpiChart.innerHTML = '<div class="text-xs text-slate-400 h-full flex items-center justify-center">Collecting KPI telemetry...</div>';
    } else {
      const w = 400, h = 100, pad = 12;
      const maxB = Math.max(1.0, ...pts.map(p => p.bunching));
      const maxSD = Math.max(30.0, ...pts.map(p => p.load_sd));
      const lineB = pts.map((p, i) => `${pad + (i / (pts.length - 1)) * (w - 2 * pad)},${h - pad - (p.bunching / maxB) * (h - 2 * pad)}`).join(' ');
      const lineSD = pts.map((p, i) => `${pad + (i / (pts.length - 1)) * (w - 2 * pad)},${h - pad - (p.load_sd / maxSD) * (h - 2 * pad)}`).join(' ');
      kpiChart.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="w-full h-full">
        <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="#cbd5e1" stroke-width="1"/>
        <polyline fill="none" stroke="#4f46e5" stroke-width="2" points="${lineB}"/>
        <polyline fill="none" stroke="#10b981" stroke-width="1.5" stroke-dasharray="3 2" points="${lineSD}"/>
        <text x="${pad}" y="10" font-size="8" fill="#4f46e5">Bunching (max ${maxB.toFixed(2)})</text>
        <text x="${w - 95}" y="10" font-size="8" fill="#10b981">Load SD (max ${maxSD.toFixed(0)}%)</text>
      </svg>`;
    }
    if (kpiCmp) {
      const off = state.kpi.compare.off, on = state.kpi.compare.on, imp = state.kpi.improvement_pct;
      const badge = (imp !== null && imp > 0) ? `<span class="badge ok">-${imp}% bunching</span>` : '';
      kpiCmp.innerHTML = `
        <div class="tile"><div class="text-[11px] font-bold text-slate-500 uppercase">AI OFF</div><div class="text-xs num mt-1 text-slate-800">Bunch: <b>${off.bunching}</b> · SD: <b>${off.load_sd}%</b> · Delay: <b>${off.delay}</b></div></div>
        <div class="tile border-indigo-200"><div class="flex items-center justify-between"><span class="text-[11px] font-bold text-indigo-700 uppercase">AI AUTO</span>${badge}</div><div class="text-xs num mt-1 text-slate-800">Bunch: <b>${on.bunching}</b> · SD: <b>${on.load_sd}%</b> · Delay: <b>${on.delay}</b></div></div>`;
    }
  }
  renderDevicesGrid(state.devices || []);
}

function renderDevicesGrid(devices) {
  const grid = document.getElementById('devices-grid');
  if (!grid) return;
  const icons = { GPS: 'G', COUNTER: 'C', KIOSK: 'K', SIGNAL: 'S' };
  const list = selectedDeviceFilter === 'ALL' ? devices : devices.filter(d => d.kind === selectedDeviceFilter);
  grid.innerHTML = list.map(d => {
    const dot = d.battery < 20 ? 'bg-rose-500' : (d.online ? 'bg-emerald-500' : 'bg-slate-400');
    return `<div class="p-2.5 rounded-xl bg-white/75 border border-slate-200 space-y-1">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-1.5 min-w-0">
          <span class="w-2 h-2 rounded-full ${dot}"></span>
          <span class="w-4 h-4 rounded bg-slate-800 text-white text-[10px] font-bold flex items-center justify-center">${icons[d.kind] || '?'}</span>
          <span class="font-bold text-xs text-slate-900 truncate">${escapeHtml(d.device_id)}</span>
        </div>
        <span class="text-[11px] num ${d.battery < 20 ? 'text-rose-600 font-bold' : 'text-slate-600'}">${d.battery.toFixed(1)}%</span>
      </div>
      <div class="text-[10px] num text-slate-500 truncate">${escapeHtml(d.topic)}</div>
    </div>`;
  }).join('');
}

// Controller Actions
async function setTraffic(routeId, factor) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'set_traffic', route_id: routeId, factor: parseFloat(factor) } });
  if (res && res.ok) fetchState();
}

async function surgeBus(busId) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'surge', bus_id: busId } });
  if (res && res.ok) {
    toast('Surged load on bus (+20 pax)', 'success');
    fetchState();
  }
}

async function setBusStatus(busId, status) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'set_bus_status', bus_id: busId, status } });
  if (res && res.ok) {
    toast(`Bus status updated to ${status}`, 'info');
    fetchState();
  }
}

async function resolveAlert(alertId) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'resolve_alert', alert_id: alertId } });
  if (res && res.ok) {
    toast('Alert resolved', 'success');
    fetchState();
  }
}

async function toggleKiosk(stopId) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'toggle_kiosk', stop_id: stopId } });
  if (res && res.ok) fetchState();
}

async function applyDecision(id) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'apply_decision', id } });
  if (res && res.ok) {
    toast('Decision applied', 'success');
    fetchState();
  } else {
    toast((res && res.error) || 'Failed to apply', 'error');
  }
}

async function dismissDecision(id) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'dismiss_decision', id } });
  if (res && res.ok) {
    toast('Decision dismissed', 'info');
    fetchState();
  }
}

async function setAiMode(mode) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'set_mode', value: mode } });
  if (res && res.ok) {
    toast(`AI Mode set to ${mode}`, 'info');
    fetchState();
  }
}

async function toggleAutoSetting(name, val) {
  const res = await api('/api/control/', { method: 'POST', body: { action: 'set_auto', name, value: val } });
  if (res && res.ok) {
    toast(`${name.replace('_', ' ')} ${val ? 'enabled' : 'disabled'}`, 'info');
    fetchState();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  // Tab switching + arrow keys + location.hash
  const tabBtns = Array.from(document.querySelectorAll('.ctrl-tab-btn'));
  tabBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => switchControlTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const next = tabBtns[(idx + 1) % tabBtns.length];
        next.focus();
        switchControlTab(next.dataset.tab);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = tabBtns[(idx - 1 + tabBtns.length) % tabBtns.length];
        prev.focus();
        switchControlTab(prev.dataset.tab);
      }
    });
  });

  if (location.hash) {
    switchControlTab(location.hash.slice(1));
  }

  document.getElementById('toggle-sim-btn')?.addEventListener('click', async () => {
    const nextState = !currentSimRunning;
    const res = await api('/api/control/', { method: 'POST', body: { action: 'set_running', is_running: nextState } });
    if (res && res.ok) {
      toast(nextState ? 'Simulation resumed' : 'Simulation paused', 'info');
      fetchState();
    }
  });

  document.getElementById('ff-50-btn')?.addEventListener('click', async () => {
    toast('Running 50 ticks...', 'info');
    const res = await api('/api/simulate-tick/', { method: 'POST', body: { steps: 50 } });
    if (res && res.ok) {
      toast('Fast-forwarded 50 ticks successfully', 'success');
      fetchState();
    }
  });

  document.getElementById('resolve-all-sos-btn')?.addEventListener('click', async () => {
    const res = await api('/api/control/', { method: 'POST', body: { action: 'resolve_alert', alert_id: 'all' } });
    if (res && res.ok) {
      toast('All emergency alerts resolved', 'success');
      fetchState();
    }
  });

  document.getElementById('reset-demo-btn')?.addEventListener('click', async () => {
    const res = await api('/api/control/', { method: 'POST', body: { action: 'reset_demo' } });
    if (res && res.ok) {
      toast('Demo data reset to initial state', 'success');
      fetchState();
    } else {
      toast((res && res.error) || 'Reset failed', 'error');
    }
  });

  document.getElementById('auto-traffic-switch')?.addEventListener('click', () => toggleAutoSetting('auto_traffic', !currentAutoTraffic));
  document.querySelectorAll('.ai-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => setAiMode(btn.dataset.mode));
  });

  document.querySelectorAll('.ai-dec-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedDecisionFilter = btn.dataset.filter;
      document.querySelectorAll('.ai-dec-filter-btn').forEach(b => {
        b.className = b === btn
          ? 'ai-dec-filter-btn px-2.5 py-1 text-xs font-bold rounded-lg bg-slate-900 text-white'
          : 'ai-dec-filter-btn px-2.5 py-1 text-xs font-bold rounded-lg bg-white border border-slate-200 text-slate-700';
      });
      if (lastControlState) renderAiTab(lastControlState);
    });
  });

  document.getElementById('benchmark-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    toast('Running 200-tick OFF/AUTO benchmark...', 'info');
    const res = await api('/api/control/', { method: 'POST', body: { action: 'benchmark' } });
    btn.disabled = false;
    if (res && res.ok) {
      toast('Benchmark complete!', 'success');
      fetchState();
    } else {
      toast((res && res.error) || 'Benchmark failed', 'error');
    }
  });

  document.querySelectorAll('.dev-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedDeviceFilter = btn.dataset.kind;
      document.querySelectorAll('.dev-filter-btn').forEach(b => {
        b.className = b === btn
          ? 'dev-filter-btn px-2.5 py-1 text-xs font-bold rounded-lg bg-slate-900 text-white'
          : 'dev-filter-btn px-2.5 py-1 text-xs font-bold rounded-lg bg-white border border-slate-200 text-slate-700';
      });
      if (lastControlState && lastControlState.devices) renderDevicesGrid(lastControlState.devices);
    });
  });

  poll(fetchState);
});
