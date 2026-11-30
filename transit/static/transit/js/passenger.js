let kioskMap = null;
let lastPassengerState = null;
let lastAdvisedBusId = null;
let selectedStopId = null;
let isCheckedIn = false;
let selectedSosType = 'Medical';
let selectedRouteFilter = 'ALL';

const escapeHtml = (str) => {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);
};

function _initKioskMap(state) {
  if (kioskMap) return;
  kioskMap = MetroMap.create('map', {
    mode: 'kiosk',
    getSelectedStopId: function () { return selectedStopId; },
    getRouteFilter:    function () { return selectedRouteFilter; },
    getAdvisedBusId:   function () { return lastAdvisedBusId; },
    onStopSelect:      function (stopId, stopCode) { selectStop(stopId, stopCode); }
  });
}

function selectStop(stopId, stopCode) {
  selectedStopId = stopId;
  localStorage.setItem('metropulse_selected_stop', stopId);
  const url = new URL(window.location);
  url.searchParams.set('stop', stopCode || stopId);
  window.history.replaceState({}, '', url);
  fetchPassengerState();
}

async function fetchPassengerState() {
  const url = selectedStopId ? `/api/live-state/?stop_id=${selectedStopId}` : '/api/live-state/';
  const res = await api(url);
  if (res && res.ok && res.state) {
    renderPassengerView(res.state);
  }
  return res;
}

function renderPassengerView(state) {
  lastPassengerState = state;
  // If no stop selected, pick from url, localStorage, or first stop
  if (!selectedStopId) {
    const urlParams = new URLSearchParams(window.location.search);
    const stopParam = urlParams.get('stop') || localStorage.getItem('metropulse_selected_stop');
    if (stopParam) {
      const found = state.stops.find(s => s.code === stopParam || String(s.id) === String(stopParam));
      if (found) selectedStopId = found.id;
    }
    if (!selectedStopId && state.stops.length > 0) {
      selectedStopId = state.stops[0].id;
    }
    if (selectedStopId && !state.stop_focus) {
      fetchPassengerState();
      return;
    }
  }

  // Render Stop Chips
  const chipsEl = document.getElementById('stop-chips');
  if (chipsEl) {
    chipsEl.innerHTML = state.stops.map(st => {
      const isSelected = String(st.id) === String(selectedStopId);
      return `
        <button onclick="selectStop(${st.id}, '${escapeHtml(st.code)}')"
          class="shrink-0 flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
            isSelected
              ? 'bg-blue-50 border-blue-600 text-blue-700 shadow-sm'
              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
          }">
          <span class="w-2 h-2 rounded-full ${st.kiosk_online ? 'bg-emerald-500' : 'bg-rose-500'}"></span>
          <span>${escapeHtml(st.code)}</span>
          <span class="text-[11px] font-normal text-slate-500">(${st.waiting_passengers})</span>
        </button>
      `;
    }).join('');
  }

  // Init & Update Map via shared MetroMap
  _initKioskMap(state);
  if (kioskMap) kioskMap.update(state);

  // Populate Trip To dropdown (preserve selection)
  const tripSel = document.getElementById('trip-to-select');
  if (tripSel && state.stops) {
    const prevVal = tripSel.value;
    tripSel.innerHTML = state.stops
      .filter(st => String(st.id) !== String(selectedStopId))
      .map(st => `<option value="${st.id}">${escapeHtml(st.code)} - ${escapeHtml(st.name)}</option>`)
      .join('');
    if (prevVal && Array.from(tripSel.options).some(o => o.value === prevVal)) tripSel.value = prevVal;
  }

  // Stop Focus Details
  const focus = state.stop_focus;
  const targetStop = state.stops.find(s => String(s.id) === String(selectedStopId));

  // Idle banner & Greeting
  document.getElementById('sim-idle-banner')?.classList.toggle('hidden', Boolean(state.sim && state.sim.is_running));
  const greetEl = document.getElementById('greeting-stop');
  if (greetEl && targetStop) greetEl.textContent = `${targetStop.name} (${targetStop.code})`;

  // Kiosk online status & offline banner
  const kioskStatus = document.getElementById('kiosk-status-tag');
  const offBanner = document.getElementById('kiosk-offline-banner');
  if (kioskStatus && targetStop) {
    kioskStatus.textContent = targetStop.kiosk_online ? 'Kiosk Online' : 'Kiosk Offline';
    kioskStatus.className = targetStop.kiosk_online ? 'text-emerald-600 font-bold' : 'text-rose-600 font-bold';
    if (offBanner) offBanner.classList.toggle('hidden', targetStop.kiosk_online);
  }

  // Waiting passengers hero
  const heroWaiting = document.getElementById('hero-waiting');
  if (heroWaiting && targetStop) {
    flashIfChanged(heroWaiting, targetStop.waiting_passengers);
  }

  if (focus) {
    const nextArr = focus.arrivals.length > 0 ? focus.arrivals[0] : null;

    // What's happening ribbon
    const wh = document.getElementById('whats-happening');
    if (wh) {
      if (nextArr && nextArr.eta !== null) {
        const advNote = (focus.advisor && focus.advisor.bus) ? ` ${nextArr.vehicle_id} is busy, so we suggest ${focus.advisor.bus}.` : '';
        wh.innerHTML = `<span>Bus <b>${escapeHtml(nextArr.route_number)}</b> (${escapeHtml(nextArr.vehicle_id)}) will arrive in <b class="num">${nextArr.eta} min</b> (${escapeHtml(nextArr.level)}).${escapeHtml(advNote)}</span>`;
      } else {
        wh.textContent = 'No active buses heading to this stop right now.';
      }
    }

    // Next ETA Hero — count up + ETA countdown
    const nextEta = (nextArr && nextArr.eta !== null) ? nextArr.eta : null;
    const etaEl = document.getElementById('hero-eta');
    if (etaEl) {
      if (nextEta !== null) { FX.countUp(etaEl, nextEta); FX.syncEta(etaEl, nextEta); }
      else { etaEl.textContent = '--'; FX.clearAllEtas(); }
    }
    flashIfChanged(document.getElementById('hero-eta'), (nextArr && nextArr.eta !== null) ? nextArr.eta : '--');
    document.getElementById('hero-next-bus').textContent = nextArr ? `${escapeHtml(nextArr.vehicle_id)} (${escapeHtml(nextArr.route_number)})` : 'No upcoming buses';
    document.title = (nextArr && nextArr.eta !== null) ? `(${Math.round(nextArr.eta)} min) MetroPulse` : 'MetroPulse';

    // Predicted Crowd Hero
    if (nextArr) {
      const cPct = nextArr.effective_pct ?? nextArr.pct;
      flashIfChanged(document.getElementById('hero-crowd'), `${cPct}%`);
      document.getElementById('hero-crowd').className = `num text-[40px] leading-none font-extrabold ${cPct > 85 ? 'text-rose-700' : (cPct > 55 ? 'text-amber-700' : 'text-emerald-700')}`;
      const lvlBadge = document.getElementById('hero-crowd-level');
      lvlBadge.textContent = nextArr.level;
      lvlBadge.className = cPct > 85 ? 'badge bad' : (cPct > 55 ? 'badge warn' : 'badge ok');
      document.getElementById('hero-crowd-sub').textContent = `Expected fullness when it arrives (${nextArr.confidence})`;
    } else {
      document.getElementById('hero-crowd').textContent = '--%';
      document.getElementById('hero-crowd').className = 'num text-[40px] leading-none font-extrabold text-slate-500';
      document.getElementById('hero-crowd-level').textContent = 'No arrivals';
      document.getElementById('hero-crowd-sub').textContent = 'Expected fullness when it arrives';
    }

    // Route Traffic Hero
    const servingRoute = state.routes.find(r => r.stops.some(s => String(s.id) === String(selectedStopId)));
    if (servingRoute) {
      flashIfChanged(document.getElementById('hero-traffic'), `${servingRoute.traffic_factor.toFixed(1)}x`);
    }

    // AI Advisor Card
    const adv = focus.advisor;
    lastAdvisedBusId = adv && adv.bus ? adv.bus : null;
    const advCard = document.getElementById('advisor-card');
    if (advCard && adv) {
      FX.pulseAdvisor(advCard, adv.type);
      const isTip = adv.type === 'tip';
      const isWarn = adv.type === 'warn';
      advCard.className = `glass-card p-4 rounded-2xl border ${
        isTip
          ? 'bg-emerald-50/80 border-emerald-200 text-emerald-900'
          : (isWarn ? 'bg-amber-50/80 border-amber-200 text-amber-900' : 'bg-slate-50 border-slate-200 text-slate-800')
      }`;
      advCard.innerHTML = `
        <div class="flex items-start gap-3">
          <div class="p-1.5 rounded-lg ${isTip ? 'bg-emerald-100 text-emerald-700' : (isWarn ? 'bg-amber-100 text-amber-700' : 'bg-slate-200 text-slate-700')}">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
          </div>
          <div>
            <div class="text-xs font-bold uppercase tracking-wider mb-0.5">${isTip ? 'AI Smart Travel Recommendation' : (isWarn ? 'Crowd Alert Advisory' : 'Fleet Congestion Normal')}</div>
            <p class="text-xs leading-relaxed">${escapeHtml(adv.message)}</p>
          </div>
        </div>
      `;
    }

    // Congestion ahead banner
    const congBanner = document.getElementById('congestion-banner');
    const congText = document.getElementById('congestion-banner-text');
    if (congBanner && congText) {
      const cong = focus.congestion || [];
      if (cong.length === 0) {
        congBanner.classList.add('hidden');
        congText.innerHTML = '';
      } else {
        congBanner.classList.remove('hidden');
        congText.innerHTML = cong.map(c => `<div><b>Congestion ahead on ${escapeHtml(c.route_number)}</b>: ${escapeHtml(c.message)}</div>`).join('');
      }
    }

    // Route Tabs
    const routeTabs = document.getElementById('route-tabs');
    const servingRoutes = state.routes.filter(r => r.stops.some(s => String(s.id) === String(selectedStopId)));
    if (routeTabs) {
      routeTabs.innerHTML = `
        <button role="tab" aria-selected="${selectedRouteFilter === 'ALL'}" onclick="setRouteFilter('ALL')"
          class="shrink-0 px-3 py-1.5 text-xs font-bold rounded-lg ${selectedRouteFilter === 'ALL' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
          All
        </button>
        ${servingRoutes.map(r => `
          <button role="tab" aria-selected="${selectedRouteFilter == r.id}" onclick="setRouteFilter(${r.id})"
            class="shrink-0 px-3 py-1.5 text-xs font-bold rounded-lg border"
            style="color: ${escapeHtml(r.color_hex)}; ${selectedRouteFilter == r.id ? `background-color: ${escapeHtml(r.color_hex)}; color: white; border-color: ${escapeHtml(r.color_hex)}` : `border-color: ${escapeHtml(r.color_hex)}40`}">
            ${escapeHtml(r.route_number)}
          </button>
        `).join('')}
      `;
    }

    // Arrivals List
    const arrivalsList = document.getElementById('arrivals-list');
    if (arrivalsList) {
      const filtered = focus.arrivals.filter(a => {
        if (selectedRouteFilter === 'ALL') return true;
        const r = state.routes.find(rt => rt.id == selectedRouteFilter);
        return r && r.route_number === a.route_number;
      });

      if (filtered.length === 0) {
        arrivalsList.innerHTML = '<div class="tile text-xs text-slate-500 py-6 text-center">No buses are heading here right now. Try another stop or start the simulator.</div>';
      } else {
        const bestVid = (focus.advisor && focus.advisor.bus) ? focus.advisor.bus : (filtered.find(x => x.status !== 'BREAKDOWN' && (x.effective_pct ?? x.pct) <= 70)?.vehicle_id || null);
        arrivalsList.innerHTML = filtered.map(a => {
          const isBk = a.status === 'BREAKDOWN';
          const isBest = !isBk && bestVid === a.vehicle_id;
          const eff = a.effective_pct ?? a.pct;
          const barClr = eff > 85 ? 'bg-rose-500' : (eff > 55 ? 'bg-amber-500' : 'bg-emerald-500');
          return `
          <div class="p-3.5 rounded-2xl border transition space-y-2 ${isBk ? 'bg-slate-100/80 border-slate-200 opacity-75' : (isBest ? 'bg-white border-indigo-400 ring-2 ring-indigo-200 shadow-sm' : 'bg-white/80 border-slate-200 shadow-sm')}">
            <div class="flex items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-xs font-black px-2 py-0.5 rounded-lg text-white" style="background-color: ${escapeHtml(a.color_hex)}">${escapeHtml(a.route_number)}</span>
                <span class="font-bold text-sm text-slate-900">${escapeHtml(a.vehicle_id)}</span>
                ${isBest ? '<span class="badge" style="background:#e0e7ff;color:#3730a3;">Best choice</span>' : ''}
                ${isBk ? '<span class="badge bad">Mechanical issue</span>' : `<span class="badge ${a.status === 'DELAYED' ? 'warn' : 'ok'}">${escapeHtml(a.status)}</span>`}
                <span class="badge bg-slate-100 text-slate-600">${a.stops_away} stops away</span>
                ${a.assigned ? `<span class="badge info">+${a.assigned} steered</span>` : ''}
              </div>
              <div class="text-right shrink-0">
                <span class="text-lg font-black text-indigo-600 num">${a.eta !== null ? a.eta + ' min' : 'Delayed'}</span>
              </div>
            </div>
            <div class="relative w-full h-2 bg-slate-200 rounded-full overflow-hidden">
              <div class="h-full ${barClr}" style="width:${Math.min(100, eff)}%"></div>
              <div class="absolute top-0 bottom-0 w-0.5 bg-slate-800/60" style="left:${Math.min(99, a.pct)}%" title="Forecast ${a.pct}%"></div>
            </div>
            <div class="flex items-center justify-between text-[11px] text-slate-500">
              <span>Onboard: <b class="num">${a.current_passengers}</b>${a.learned ? ' · <span class="text-indigo-600 font-semibold">tuned by past data</span>' : ''}</span>
              <span class="font-semibold num ${eff > 85 ? 'text-rose-600' : (eff > 55 ? 'text-amber-600' : 'text-emerald-600')}">Est. ${eff}% full (${escapeHtml(a.level)})</span>
            </div>
          </div>`;
        }).join('');
      }
    }

    // 6-Hour Outlook Bar Chart
    const outlookChart = document.getElementById('outlook-chart');
    if (outlookChart && focus.outlook) {
      const curHr = new Date().getHours();
      outlookChart.innerHTML = focus.outlook.map(o => {
        const isNow = o.hour === curHr;
        return `
        <div class="flex flex-col items-center h-full justify-end gap-1" title="${o.hour}:00 — ${o.fullness}% expected fullness">
          <span class="text-[10px] font-bold text-slate-500 num">${o.fullness}%</span>
          <div class="w-full bg-slate-100 rounded-t-lg overflow-hidden flex items-end ${isNow ? 'ring-2 ring-indigo-400' : ''}" style="height: 60px;">
            <div class="w-full rounded-t-lg transition-all duration-500 ${o.fullness > 80 ? 'bg-rose-500' : (o.fullness > 50 ? 'bg-amber-500' : 'bg-emerald-500')}" style="height: ${Math.max(10, o.fullness)}%"></div>
          </div>
          <span class="text-[10px] font-bold ${isNow ? 'text-indigo-700' : 'text-slate-600'}">${o.hour}:00</span>
        </div>`;
      }).join('');
    }
  }
  clearSkeletons();
}

function setRouteFilter(filter) {
  selectedRouteFilter = filter;
  fetchPassengerState();
}

// Check-in (Join / Cancel)
async function handleCheckin() {
  if (!selectedStopId) return;
  const btn = document.getElementById('checkin-btn');
  if (btn.disabled) return;
  btn.disabled = true;
  const action = isCheckedIn ? 'leave' : 'join';
  const res = await api('/api/check-in/', {
    method: 'POST',
    body: { stop_id: selectedStopId, action }
  });
  btn.disabled = false;

  if (res && res.ok) {
    isCheckedIn = !isCheckedIn;
    const btn = document.getElementById('checkin-btn');
    const btnText = document.getElementById('checkin-btn-text');
    const note = document.getElementById('checkin-note');

    const activeCard = document.getElementById('checkin-active-card');
    const activeText = document.getElementById('checkin-active-text');

    if (isCheckedIn) {
      btn.classList.add('hidden');
      if (activeCard && activeText) {
        activeCard.classList.remove('hidden');
        const recBus = res.recommended_bus || res.approaching_bus;
        const exWait = res.extra_wait_min ?? 0;
        activeText.textContent = recBus ? `You are checked in. Take ${recBus} (+${exWait} min)` : 'You are checked in.';
      }
      note.textContent = 'Fleet notified of your presence.';
      toast(activeText ? activeText.textContent : 'Checked in!', 'success');
    } else {
      btn.classList.remove('hidden');
      if (activeCard) activeCard.classList.add('hidden');
      btn.className = 'btn primary w-full py-3 text-sm';
      btnText.textContent = "I'm Waiting Here";
      note.textContent = 'Notify incoming buses and get steered to the best ride';
      toast('Check-in cancelled.', 'info');
    }
    fetchPassengerState();
  } else {
    toast(res.error || 'Check-in failed', 'error');
  }
}

// SOS Modal Handlers
let _sosOpenBtn = null;

function openSosModal() {
  const modal = document.getElementById('sos-modal');
  modal.classList.remove('hidden');
  const first = modal.querySelector('button, [tabindex]:not([tabindex="-1"])');
  if (first) first.focus();
}

function closeSosModal() {
  document.getElementById('sos-modal').classList.add('hidden');
  if (_sosOpenBtn) _sosOpenBtn.focus();
}

async function submitSosAlert() {
  if (!selectedStopId) return;
  const btn = document.getElementById('sos-submit-btn');
  if (btn.disabled) return;
  btn.disabled = true;
  const res = await api('/api/sos/', {
    method: 'POST',
    body: { stop_id: selectedStopId, alert_type: selectedSosType }
  });
  btn.disabled = false;

  if (res && res.ok) {
    const busTxt = res.assigned_bus ? `Nearest bus ${res.assigned_bus} in ${res.response_eta ?? '--'} min` : 'Dispatch notified';
    toast(`Ticket #${res.alert_id} sent. ${busTxt}`, 'sos');
    closeSosModal();
  } else {
    toast(res.error || 'SOS request failed', 'error');
  }
}

async function handlePlanTrip() {
  const toId = document.getElementById('trip-to-select')?.value;
  const outEl = document.getElementById('trip-result');
  if (!selectedStopId || !toId || !outEl) return;
  if (kioskMap) kioskMap.showTripPath(null); // clear old path
  const res = await api(`/api/plan-trip/?from=${selectedStopId}&to=${toId}`);
  if (!res || !res.ok || !res.plan) {
    outEl.innerHTML = `<span class="text-rose-600 font-semibold">${escapeHtml((res && res.error) || 'No route found')}</span>`;
    return;
  }
  const p = res.plan;
  const stepsHtml = p.legs.map((leg, i) => `
    <div class="flex items-center gap-2 p-2 rounded-lg bg-white/70 border border-slate-200">
      <span class="w-5 h-5 rounded-full text-[10px] font-bold text-white flex items-center justify-center shrink-0" style="background-color:${escapeHtml(leg.color_hex || '#1e293b')}">${i + 1}</span>
      <div class="min-w-0 flex-1">
        <div class="font-bold text-slate-900">${escapeHtml(leg.route_number)} · ${leg.stops} stop(s) (${leg.minutes}m)</div>
        <div class="text-[11px] text-slate-500 truncate">${escapeHtml(leg.from)} → ${escapeHtml(leg.to)}</div>
      </div>
    </div>
  `).join('');
  outEl.innerHTML = `
    <div class="space-y-2">
      <div class="flex items-center justify-between font-bold text-slate-900 font-mono">
        <span>Total: ${p.total_min} min</span>
        <span>${p.transfers} transfer(s)</span>
      </div>
      ${stepsHtml}
    </div>
  `;

  if (kioskMap && lastPassengerState && lastPassengerState.routes) {
    const coords = [];
    p.legs.forEach(leg => {
      const r = lastPassengerState.routes.find(rt => rt.route_number === leg.route_number);
      if (!r) return;
      const i1 = r.stops.findIndex(s => s.id === leg.from_id);
      const i2 = r.stops.findIndex(s => s.id === leg.to_id);
      if (i1 !== -1 && i2 !== -1 && i2 >= i1) {
        r.stops.slice(i1, i2 + 1).forEach(s => coords.push([s.latitude, s.longitude]));
      }
    });
    kioskMap.showTripPath(coords.length >= 2 ? coords : null);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initMap();
  _sosOpenBtn = document.getElementById('sos-open-btn');

  document.getElementById('checkin-btn')?.addEventListener('click', handleCheckin);
  document.getElementById('checkin-cancel-link')?.addEventListener('click', handleCheckin);
  document.getElementById('plan-trip-btn')?.addEventListener('click', handlePlanTrip);
  document.getElementById('sos-open-btn')?.addEventListener('click', openSosModal);
  document.getElementById('sos-close-btn')?.addEventListener('click', closeSosModal);
  document.getElementById('sos-cancel-btn')?.addEventListener('click', closeSosModal);
  document.getElementById('sos-submit-btn')?.addEventListener('click', submitSosAlert);

  // SOS modal: focus trap + Esc
  const sosModal = document.getElementById('sos-modal');
  sosModal?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeSosModal(); return; }
    if (e.key !== 'Tab') return;
    const focusable = Array.from(sosModal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'));
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  // Route tabs: arrow-key navigation
  document.getElementById('route-tabs')?.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = Array.from(document.querySelectorAll('#route-tabs [role="tab"]'));
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    const next = e.key === 'ArrowRight' ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
    tabs[next].focus();
    tabs[next].click();
  });

  document.querySelectorAll('.sos-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.sos-type-btn').forEach(b => {
        b.classList.remove('border-rose-500', 'bg-rose-50', 'text-rose-700');
        b.classList.add('border-slate-200', 'text-slate-700');
      });
      btn.classList.add('border-rose-500', 'bg-rose-50', 'text-rose-700');
      btn.classList.remove('border-slate-200');
      selectedSosType = btn.dataset.type;
    });
  });

  poll(fetchPassengerState);
});
