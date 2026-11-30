let currentBusId = null;
let lastUpcomingWaiting = null;
let _driverReqInFlight = false;

const escapeHtml = (str) => {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);
};

async function fetchDriverState() {
  if (!currentBusId) return;
  const res = await api(`/api/live-state/?bus_id=${currentBusId}`);
  if (res && res.ok && res.state && res.state.bus_focus) {
    renderDriverCockpit(res.state.bus_focus, res.state.routes, res.state.incidents || []);
  }
  return res;
}

function renderDriverCockpit(focus, routes, incidents) {
  const b = focus.bus;
  const stops = focus.stops || [];

  // Incident banner
  const incBanner = document.getElementById('driver-incident-banner');
  const incText = document.getElementById('driver-incident-text');
  const incSev = document.getElementById('driver-incident-sev');
  const myInc = (incidents || []).find(i => i.bus === b.vehicle_id);
  if (incBanner && incText && incSev) {
    if (myInc) {
      incBanner.classList.remove('hidden');
      incText.textContent = `Control has flagged: ${myInc.message}`;
      incSev.textContent = `Sev ${myInc.severity}`;
    } else {
      incBanner.classList.add('hidden');
    }
  }

  // Banner details
  const speedEl = document.getElementById('banner-speed');
  if (speedEl) flashIfChanged(speedEl, b.speed_kmh);

  const progEl = document.getElementById('banner-progress');
  if (progEl) progEl.textContent = `${b.segment_progress.toFixed(1)}% segment progress`;

  const progBar = document.getElementById('banner-progress-bar');
  if (progBar) progBar.style.width = `${Math.min(100, b.segment_progress)}%`;

  const statusPill = document.getElementById('bus-status-pill');
  if (statusPill) {
    statusPill.textContent = b.status;
    statusPill.title = (window.METROPULSE_HELP && window.METROPULSE_HELP.status_pill) || '';
    statusPill.className = b.status === 'BREAKDOWN'
      ? 'badge bad'
      : (b.status === 'DELAYED' ? 'badge warn' : 'badge ok');
  }

  // Highlight active status override button
  document.querySelectorAll('#driver-status-buttons button').forEach(btn => {
    const isMatch = btn.getAttribute('onclick')?.includes(`'${b.status}'`);
    btn.classList.toggle('ring-2', Boolean(isMatch));
    btn.classList.toggle('ring-indigo-500', Boolean(isMatch));
  });

  // Next stop on route & What's happening ribbon
  const nextStop = stops.length > 0 ? stops[0] : null;
  const ribbon = document.getElementById('driver-ribbon');
  const ribbonText = document.getElementById('driver-ribbon-text');
  if (nextStop) {
    const nextStopEl = document.getElementById('banner-next-stop');
    if (nextStopEl) nextStopEl.textContent = `${nextStop.name} (${nextStop.code})`;

    const etaEl = document.getElementById('banner-eta');
    if (etaEl) flashIfChanged(etaEl, nextStop.eta !== null ? nextStop.eta : '--');

    if (ribbon && ribbonText) {
      ribbon.classList.remove('hidden');
      const w = nextStop.waiting;
      ribbonText.textContent = `You are ${Math.round(b.segment_progress)}% to ${nextStop.name}. ${w} ${w === 1 ? 'person is' : 'people are'} waiting there.`;
    }

    // Upcoming Platform Alert
    const waiting = nextStop.waiting;
    const alertBox = document.getElementById('platform-alert-box');
    const alertText = document.getElementById('platform-alert-text');
    const countEl = document.getElementById('platform-count');
    const iconEl = document.getElementById('platform-icon');

    if (alertBox && alertText && countEl) {
      flashIfChanged(countEl, waiting);
      if (waiting === 0) {
        alertBox.className = 'card mt-5 p-4 flex items-center justify-between bg-sky-50 border-sky-200 transition-all duration-300';
        if (iconEl) iconEl.className = 'p-2 rounded-xl bg-sky-100 text-sky-700';
        countEl.className = 'text-3xl font-black text-sky-700 num';
        alertText.textContent = `No one waiting at ${nextStop.name}`;
      } else {
        alertBox.className = 'card mt-5 p-4 flex items-center justify-between bg-amber-50 border-amber-200 transition-all duration-300 shadow-sm';
        if (iconEl) iconEl.className = 'p-2 rounded-xl bg-amber-100 text-amber-700';
        countEl.className = 'text-3xl font-black text-amber-700 num';
        alertText.textContent = `${waiting} waiting at ${nextStop.name}`;
      }

      if (lastUpcomingWaiting !== null && waiting > lastUpcomingWaiting) {
        toast(`Platform surge: ${waiting} riders now waiting at ${nextStop.name}!`, 'info');
        if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
        alertBox.classList.add('animate-pulse');
        setTimeout(() => alertBox.classList.remove('animate-pulse'), 2500);
      }
      lastUpcomingWaiting = waiting;
    }
  } else if (ribbon && ribbonText) {
    ribbon.classList.remove('hidden');
    ribbonText.textContent = `Operating on ${b.route_number || 'route'} at ${b.speed_kmh} km/h.`;
  }

  // SVG Ring Gauge
  const paxEl = document.getElementById('gauge-pax');
  const occEl = document.getElementById('gauge-occ');
  const levelEl = document.getElementById('gauge-level');
  const circleEl = document.getElementById('gauge-circle');
  const freeNote = document.getElementById('gauge-free-note');

  const occPct = Math.round((b.current_passengers / b.capacity) * 100);
  const freeSeats = Math.max(0, b.capacity - b.current_passengers);

  if (paxEl) flashIfChanged(paxEl, b.current_passengers);
  if (occEl) {
    occEl.textContent = `${occPct}% LOAD`;
    occEl.className = occPct > 85
      ? 'text-xs font-bold text-rose-600 mt-0.5 num'
      : (occPct > 55 ? 'text-xs font-bold text-amber-600 mt-0.5 num' : 'text-xs font-bold text-emerald-600 mt-0.5 num');
  }
  if (levelEl) {
    levelEl.textContent = occPct > 85 ? 'Crowded' : (occPct > 55 ? 'Filling fast' : 'Seats available');
    levelEl.className = occPct > 85
      ? 'text-[11px] font-bold text-rose-600 mt-0.5'
      : (occPct > 55 ? 'text-[11px] font-bold text-amber-600 mt-0.5' : 'text-[11px] font-bold text-emerald-600 mt-0.5');
  }
  if (circleEl) {
    const circumference = 314.159;
    const offset = circumference - (circumference * Math.min(100, occPct)) / 100;
    circleEl.style.strokeDashoffset = offset;
    circleEl.style.stroke = occPct > 85 ? '#E11D48' : (occPct > 55 ? '#F59E0B' : '#10B981');
  }
  if (freeNote) {
    freeNote.textContent = `${freeSeats} free seats available`;
  }

  // Disable door buttons when full or empty
  const isFull = b.current_passengers >= b.capacity;
  const isEmpty = b.current_passengers <= 0;
  document.querySelectorAll('[data-tour="driver-doors"] button').forEach(btn => {
    const isBoard = btn.getAttribute('onclick')?.includes("'board'");
    const disabled = isBoard ? isFull : isEmpty;
    btn.disabled = disabled;
    btn.classList.toggle('opacity-50', disabled);
    btn.classList.toggle('cursor-not-allowed', disabled);
    btn.title = disabled ? (isBoard ? 'Bus is at full capacity' : 'Bus is empty') : '';
  });

  // Upcoming Stops vertical timeline
  const listEl = document.getElementById('driver-stops-list');
  if (listEl) {
    listEl.innerHTML = stops.length ? stops.map((s, idx) => `
      <div class="relative pl-6 pb-3 ${idx < stops.length - 1 ? 'border-l-2 border-slate-200 ml-2' : 'ml-2'}">
        <span class="absolute -left-[9px] top-1.5 w-4 h-4 rounded-full border-2 ${idx === 0 ? 'bg-indigo-600 border-indigo-200 ring-4 ring-indigo-100' : 'bg-white border-slate-300'}"></span>
        <div class="p-3 rounded-xl border ${idx === 0 ? 'bg-indigo-50/70 border-indigo-200' : 'bg-white/70 border-slate-200'} flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="font-bold text-xs text-slate-900 truncate">${escapeHtml(s.name)}</div>
            <div class="text-[11px] text-slate-500">${escapeHtml(s.code)} · Stop #${s.order}</div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="badge ${s.waiting > 0 ? 'warn' : 'info'}">${s.waiting} waiting</span>
            <span class="text-xs font-bold text-emerald-700 w-10 text-right num">
              ${s.eta !== null ? s.eta + 'm' : '--'}
            </span>
          </div>
        </div>
      </div>
    `).join('') : '<div class="text-xs text-slate-500 py-6 text-center">No upcoming stops</div>';
  }
  clearSkeletons();
}

async function sendPassengerDelta(action, delta) {
  if (_driverReqInFlight) return;
  _driverReqInFlight = true;
  const res = await api('/api/driver-update/', {
    method: 'POST',
    body: { bus_id: currentBusId, action, delta }
  });
  _driverReqInFlight = false;
  if (res && res.ok) {
    fetchDriverState();
  } else {
    toast((res && res.error) || 'Action failed', 'error');
  }
}

async function setDriverStatus(status) {
  if (_driverReqInFlight) return;
  _driverReqInFlight = true;
  const res = await api('/api/driver-update/', {
    method: 'POST',
    body: { bus_id: currentBusId, action: 'set_status', status }
  });
  _driverReqInFlight = false;
  if (res && res.ok) {
    toast(`Bus status updated to ${status}`, 'success');
    fetchDriverState();
  } else {
    toast((res && res.error) || 'Failed to update status', 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const rb = document.getElementById('route-badge');
  if (rb && rb.dataset.color) rb.style.backgroundColor = rb.dataset.color;
  const pb = document.getElementById('banner-progress-bar');
  if (pb && pb.dataset.progress) pb.style.width = `${pb.dataset.progress}%`;

  const cockpitEl = document.getElementById('bus-cockpit');
  if (cockpitEl) {
    currentBusId = cockpitEl.dataset.busId;
    poll(fetchDriverState);
  }
});
