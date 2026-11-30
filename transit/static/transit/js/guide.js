(() => {
  const HELP = {
    eta: 'Estimated minutes until this bus reaches your stop, adjusted for live road traffic and predicted congestion.',
    crowd_forecast: 'Predicted passenger fullness when the bus arrives, blending live onboard counts with historical data.',
    effective_pct: 'Expected fullness including riders already steered to this bus via check-ins.',
    steered: 'Passengers who checked in at this stop and were directed to board this bus.',
    advisor: 'Smart travel tip recommending a less crowded bus when the next arrival is over 85% full.',
    traffic_factor: 'Current corridor delay multiplier (1.0x = clear road, 2.5x = severe gridlock).',
    predicted_factor: 'Traffic factor projected ~20 ticks ahead using an exponential moving average.',
    bunching_index: 'Measures uneven bus spacing on a route (Good < 0.25, Fair < 0.50, Poor >= 0.50).',
    hold: 'Temporarily holds an early bus at a stop for 1-3 ticks to restore even headway spacing.',
    priority: 'Grants green-wave signal priority (1.15x speed) to help a lagging bus catch up.',
    rebalance: 'Moves an idle low-load bus (<30% full) to a high-demand route while keeping >=2 buses on the donor.',
    incident_sev: 'Simulated fault severity: 1 (Speed drop), 2 (Slow segment), 3 (Stalled / Breakdown / Severe delay).',
    sos_severity: 'Emergency priority (1-4): Medical=3, Security=2, Stranded=1, +1 at hubs; escalates after 10 ticks.',
    ai_mode: 'OFF: manual only. ADVISE: proposes actions for approval. AUTO: executes safe actions automatically.',
    decision_status: 'PROPOSED (awaiting review), AUTO_APPLIED / APPLIED (executed), or DISMISSED.',
    improved: 'Evaluated 10 ticks after execution: Improved if the target metric dropped.',
    iot_device: 'Simulated roadside or onboard sensor (GPS, Counter, Kiosk, Signal) reporting every tick.',
    battery: 'Simulated battery level for mobile GPS/Counter sensors; red warning below 20%.',
    topic: 'MQTT-style telemetry channel formatted as metropulse/<kind>/<device_id>.',
    kpi: 'Key Performance Indicators: Bunching Index, Load Std. Dev., and Average Delay.',
    benchmark: 'Runs 100 ticks with AI OFF then 100 ticks with AI AUTO to compare performance.',
    learning: 'Online bias learner comparing recent vs. earlier prediction error (MAE) per stop and hour.',
    simulated_fault: 'Injected software fault slowing a bus or stalling progress to test incident response.',
    auto_traffic: 'Automatically shifts route traffic toward rush-hour (1.8x) or off-peak (1.1x) targets every 5 ticks.',
    status_pill: 'Live connection & simulator state: green LIVE, amber paused/reconnecting, grey idle.'
  };
  window.METROPULSE_HELP = HELP;

  const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let activeCleanup = null;

  function closePopovers() {
    document.getElementById('mp-help-popover')?.remove();
  }

  function showHelpPopover(trigger, key) {
    closePopovers();
    const text = HELP[key] || 'Contextual help for this metric.';
    const pop = document.createElement('div');
    pop.id = 'mp-help-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Help information');
    pop.className = 'fixed z-50 max-w-xs p-3.5 rounded-2xl bg-white border border-slate-200 shadow-xl text-xs text-slate-700 space-y-2';
    pop.innerHTML = `<div class="flex items-start justify-between gap-2"><p class="leading-relaxed"></p><button type="button" aria-label="Close help" class="text-slate-400 hover:text-slate-700 font-bold">✕</button></div>`;
    pop.querySelector('p').textContent = text;
    document.body.appendChild(pop);

    const rect = trigger.getBoundingClientRect();
    pop.style.top = `${Math.min(window.innerHeight - pop.offsetHeight - 12, rect.bottom + 8)}px`;
    pop.style.left = `${Math.min(window.innerWidth - pop.offsetWidth - 12, Math.max(12, rect.left))}px`;

    const closeBtn = pop.querySelector('button');
    closeBtn.focus();
    const onKey = (e) => { if (e.key === 'Escape') { closePopovers(); trigger.focus(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);
    closeBtn.addEventListener('click', () => { closePopovers(); trigger.focus(); document.removeEventListener('keydown', onKey); });
  }

  window.initHelpDots = function (root = document) {
    root.querySelectorAll('[data-help]').forEach(el => {
      const key = el.dataset.help;
      if (HELP[key] && !el.title) el.title = HELP[key];
      if (el.classList.contains('help-dot')) {
        if (!el.dataset.bound) {
          el.dataset.bound = '1';
          el.addEventListener('click', (e) => { e.stopPropagation(); showHelpPopover(el, key); });
        }
      }
    });
  };

  window.tour = function (rawSteps) {
    if (activeCleanup) activeCleanup();
    const steps = (rawSteps || []).filter(s => {
      const el = document.querySelector(s.selector);
      return el && (el.offsetWidth > 0 || el.offsetHeight > 0);
    });
    if (!steps.length) return;

    const prevFocus = document.activeElement;
    let idx = 0;

    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 z-50 pointer-events-auto';
    overlay.innerHTML = `
      <div class="fixed inset-0 bg-slate-900/50"></div>
      <div id="mp-spot" class="fixed rounded-2xl ring-4 ring-indigo-400 bg-transparent pointer-events-none transition-all duration-200" style="box-shadow: 0 0 0 9999px rgba(15,23,42,0.52);"></div>
      <div id="mp-tour-card" role="dialog" aria-modal="true" tabindex="-1" class="fixed w-80 max-w-[calc(100vw-24px)] p-4 rounded-2xl bg-white shadow-2xl border border-slate-200 space-y-3 z-10">
        <div class="flex items-center justify-between">
          <span id="mp-tour-step" class="text-[11px] font-bold uppercase tracking-wider text-indigo-600"></span>
          <button id="mp-tour-skip" type="button" class="text-xs font-semibold text-slate-400 hover:text-slate-700">Skip</button>
        </div>
        <h3 id="mp-tour-title" class="text-sm font-extrabold text-slate-900"></h3>
        <p id="mp-tour-body" class="text-xs text-slate-600 leading-relaxed"></p>
        <div class="flex items-center justify-between pt-1">
          <div id="mp-tour-dots" class="flex items-center gap-1"></div>
          <div class="flex items-center gap-2">
            <button id="mp-tour-back" type="button" class="btn ghost text-xs py-1 px-2.5">Back</button>
            <button id="mp-tour-next" type="button" class="btn primary text-xs py-1 px-3">Next</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const spot = overlay.querySelector('#mp-spot');
    const card = overlay.querySelector('#mp-tour-card');

    function place() {
      const s = steps[idx];
      const target = document.querySelector(s.selector);
      if (!target) return;
      const r = target.getBoundingClientRect();
      spot.style.top = `${r.top - 4}px`;
      spot.style.left = `${r.left - 4}px`;
      spot.style.width = `${r.width + 8}px`;
      spot.style.height = `${r.height + 8}px`;

      const below = r.bottom + 12 + card.offsetHeight < window.innerHeight;
      const top = below ? r.bottom + 12 : Math.max(12, r.top - card.offsetHeight - 12);
      const left = Math.min(window.innerWidth - card.offsetWidth - 12, Math.max(12, r.left));
      card.style.top = `${top}px`;
      card.style.left = `${left}px`;
    }

    function show() {
      const s = steps[idx];
      const target = document.querySelector(s.selector);
      if (target) target.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
      overlay.querySelector('#mp-tour-step').textContent = `Step ${idx + 1} of ${steps.length}`;
      overlay.querySelector('#mp-tour-title').textContent = s.title;
      overlay.querySelector('#mp-tour-body').textContent = s.text;
      overlay.querySelector('#mp-tour-back').disabled = idx === 0;
      overlay.querySelector('#mp-tour-next').textContent = idx === steps.length - 1 ? 'Finish' : 'Next';
      overlay.querySelector('#mp-tour-dots').innerHTML = steps.map((_, i) => `<span class="w-1.5 h-1.5 rounded-full ${i === idx ? 'bg-indigo-600' : 'bg-slate-300'}"></span>`).join('');
      requestAnimationFrame(place);
    }

    function cleanup() {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      activeCleanup = null;
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    }
    activeCleanup = cleanup;

    function onKey(e) {
      if (e.key === 'Escape') cleanup();
      else if (e.key === 'ArrowRight' && idx < steps.length - 1) { idx++; show(); }
      else if (e.key === 'ArrowLeft' && idx > 0) { idx--; show(); }
    }

    overlay.querySelector('#mp-tour-skip').addEventListener('click', cleanup);
    overlay.querySelector('#mp-tour-back').addEventListener('click', () => { if (idx > 0) { idx--; show(); } });
    overlay.querySelector('#mp-tour-next').addEventListener('click', () => {
      if (idx < steps.length - 1) { idx++; show(); } else cleanup();
    });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('keydown', onKey);
    show();
    card.focus();
  };

  function openLegendModal() {
    document.getElementById('mp-legend-modal')?.remove();
    const m = document.createElement('div');
    m.id = 'mp-legend-modal';
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    m.className = 'fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4';
    m.innerHTML = `
      <div class="card bg-white max-w-md w-full p-6 space-y-4">
        <div class="flex items-center justify-between">
          <h3 class="text-base font-extrabold text-slate-900">What do the colours mean?</h3>
          <button type="button" id="mp-legend-close" aria-label="Close legend" class="text-slate-400 hover:text-slate-700 font-bold">✕</button>
        </div>
        <div class="space-y-2 text-xs text-slate-700">
          <div class="flex items-center gap-2"><span class="badge ok">Emerald</span><span>Seats available (&le; 55% full) · Online / Improved</span></div>
          <div class="flex items-center gap-2"><span class="badge warn">Amber</span><span>Filling fast (56%–85% full) · Hold / Warning</span></div>
          <div class="flex items-center gap-2"><span class="badge bad">Red</span><span>Crowded (&gt; 85% full) · Breakdown / SOS / Low battery</span></div>
          <div class="flex items-center gap-2"><span class="badge info">Sky</span><span>Informational · Crowd steering</span></div>
          <div class="flex items-center gap-2"><span class="badge" style="background:#e0e7ff;color:#3730a3;">Indigo</span><span>AI Priority / Recommended best choice</span></div>
        </div>
        <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
          <div class="font-bold text-slate-800">Bus Badge &amp; Status Pill</div>
          <p class="text-slate-600">Map badges show route colour + <span class="num font-bold">BUS-ID (pct%)</span>. Top pill shows green LIVE, amber paused/reconnecting, or grey idle.</p>
        </div>
      </div>`;
    document.body.appendChild(m);
    const closeBtn = m.querySelector('#mp-legend-close');
    closeBtn.focus();
    const close = () => m.remove();
    closeBtn.addEventListener('click', close);
    m.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.initHelpDots();

    if (!window.location.pathname.startsWith('/login')) {
      const wrap = document.createElement('div');
      wrap.id = 'need-help-btn';
      wrap.className = 'fixed bottom-5 right-5 z-40 no-print';
      wrap.innerHTML = `
        <div id="mp-help-menu" class="hidden mb-2 w-52 p-1.5 rounded-2xl bg-white border border-slate-200 shadow-xl text-xs space-y-1 ml-auto">
          <button type="button" id="mp-menu-tour" class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 font-semibold">Take the tour</button>
          <a href="/guide/" class="block px-3 py-2 rounded-xl hover:bg-slate-100 font-semibold">Open full guide</a>
          <button type="button" id="mp-menu-legend" class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 font-semibold">What do the colours mean</button>
          <button type="button" id="mp-menu-reset" class="w-full text-left px-3 py-2 rounded-xl hover:bg-slate-100 text-slate-500">Reset tours</button>
        </div>
        <button type="button" id="mp-help-toggle" class="btn primary text-xs py-2 px-3.5 rounded-full shadow-lg">Need help?</button>`;
      document.body.appendChild(wrap);
      const menu = wrap.querySelector('#mp-help-menu');
      wrap.querySelector('#mp-help-toggle').addEventListener('click', () => menu.classList.toggle('hidden'));
      wrap.querySelector('#mp-menu-tour').addEventListener('click', () => { menu.classList.add('hidden'); if (window.GUIDE_STEPS) window.tour(window.GUIDE_STEPS); });
      wrap.querySelector('#mp-menu-legend').addEventListener('click', () => { menu.classList.add('hidden'); openLegendModal(); });
      wrap.querySelector('#mp-menu-reset').addEventListener('click', () => {
        Object.keys(localStorage).filter(k => k.startsWith('tour:')).forEach(k => localStorage.removeItem(k));
        menu.classList.add('hidden');
        if (window.toast) window.toast('Page tours reset', 'info');
      });
    }
  });

  document.addEventListener('metropulse:firstpoll', () => {
    if (window.GUIDE_PAGE && window.GUIDE_STEPS && !localStorage.getItem(`tour:${window.GUIDE_PAGE}`)) {
      localStorage.setItem(`tour:${window.GUIDE_PAGE}`, '1');
      window.tour(window.GUIDE_STEPS);
    }
  });
})();
