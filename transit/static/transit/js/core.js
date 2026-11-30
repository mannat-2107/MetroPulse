const getCsrfToken = () => {
  const meta = document.querySelector('meta[name="csrf-token"]');
  if (meta && meta.content) return meta.content;
  const match = document.cookie.match(/csrftoken=([^;]+)/);
  return match ? match[1] : '';
};

async function api(url, opts = {}) {
  const headers = Object.assign({
    'X-CSRFToken': getCsrfToken(),
    'Accept': 'application/json'
  }, opts.headers || {});

  if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }

  try {
    const res = await fetch(url, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid JSON response' }));
    if (!res.ok && data.ok === undefined) data.ok = false;
    return data;
  } catch {
    return { ok: false, error: 'Network error — check connection' };
  }
}

function toast(msg, type = 'info') {
  const isSos = type === 'sos';
  const container = document.getElementById(isSos ? 'toast-assertive' : 'toast-container');
  if (!container) return;
  const bar = (type === 'error' || isSos) ? 'border-l-rose-500' : (type === 'success' ? 'border-l-emerald-500' : 'border-l-indigo-500');
  const el = document.createElement('div');
  el.className = `toast-item pointer-events-auto px-4 py-2.5 text-sm font-medium transition-all duration-300 transform translate-y-2 opacity-0 ${bar}`;
  el.textContent = msg;
  container.appendChild(el);
  requestAnimationFrame(() => {
    el.classList.remove('translate-y-2', 'opacity-0');
  });
  setTimeout(() => {
    el.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

function flashIfChanged(el, newVal) {
  if (!el) return;
  const s = String(newVal);
  if (el.dataset.prevVal !== undefined && el.dataset.prevVal !== s) {
    el.classList.remove('flash-update');
    void el.offsetWidth;
    el.classList.add('flash-update');
  }
  el.dataset.prevVal = s;
  el.textContent = s;
}

function updateStatusPill(sim, isReconnecting = false) {
  const pill = document.getElementById('status-pill');
  if (!pill) return;
  if (isReconnecting) {
    pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800';
    pill.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span><span>Reconnecting...</span>';
    return;
  }
  if (!sim) {
    pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600';
    pill.innerHTML = '<span class="w-2 h-2 rounded-full bg-slate-400"></span><span>Simulator idle</span>';
    return;
  }
  if (sim.is_running) {
    pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800';
    pill.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span><span>LIVE (${sim.tick_count})</span>`;
  } else {
    pill.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-700';
    pill.innerHTML = '<span class="w-2 h-2 rounded-full bg-slate-400"></span><span>Simulation paused</span>';
  }
}

function clearSkeletons() {
  document.querySelectorAll('.skeleton').forEach(el => el.classList.remove('skeleton'));
}

function poll(fn) {
  let timer = null;
  let firstFired = false;
  const getInterval = () => (document.hidden ? 6000 : 3000);

  async function cycle() {
    try {
      const res = await fn();
      if (res && res.state && res.state.sim) {
        updateStatusPill(res.state.sim, false);
        const lu = document.getElementById('last-updated');
        if (lu) lu.textContent = `Updated ${new Date().toTimeString().slice(0, 8)}`;
        if (!firstFired) {
          firstFired = true;
          document.dispatchEvent(new CustomEvent('metropulse:firstpoll'));
        }
      }
    } catch (e) {
      updateStatusPill(null, true);
    } finally {
      timer = setTimeout(cycle, getInterval());
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (timer) {
      clearTimeout(timer);
      timer = setTimeout(cycle, getInterval());
    }
  });

  cycle();
}

document.addEventListener('DOMContentLoaded', () => {
  const mBtn = document.getElementById('mobile-nav-btn');
  const mDrawer = document.getElementById('mobile-nav-drawer');
  if (mBtn && mDrawer) {
    mBtn.addEventListener('click', () => {
      const open = mDrawer.classList.toggle('hidden') === false;
      mBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }
});
