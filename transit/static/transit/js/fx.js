/* fx.js — animation & interactivity helpers for MetroPulse dashboards
   All motion disabled under prefers-reduced-motion.
   Exposes: window.FX = { countUp, flash, tweenBar, ripple, stagger,
     floatLabel, flipList, slideInRow, syncEta, clearAllEtas,
     crossFade, animateCycleStrip, pulseAdvisor, bounceBadge,
     initKeyboardShortcuts, blinkTile, perf }
*/
(function (global) {
  'use strict';

  var PRM = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ── countUp(el, value, ms) ───────────────────────────────────────────── */
  function countUp(el, value, ms) {
    if (!el) return;
    ms = ms || 600;
    var str = String(value);
    var to  = parseFloat(str);
    if (isNaN(to) || PRM) { el.textContent = str; return; }
    var from = parseFloat(el.textContent) || 0;
    if (Math.abs(from - to) < 0.001) { el.textContent = str; return; }
    var dec = str.includes('.') ? (str.split('.')[1] || '').length : 0;
    var t0 = performance.now();
    function step(ts) {
      var t = Math.min((ts - t0) / ms, 1);
      /* ease-out cubic */
      var ease = 1 - Math.pow(1 - t, 3);
      var v = from + (to - from) * ease;
      el.textContent = dec > 0 ? v.toFixed(dec) : Math.round(v);
      if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  /* ── flash(el) ── yellow fade 600ms ───────────────────────────────────── */
  function flash(el) {
    if (!el || PRM) return;
    el.classList.remove('fx-flash');
    void el.offsetWidth; /* reflow to restart */
    el.classList.add('fx-flash');
  }

  /* ── tweenBar(el, pct) ─────────────────────────────────────────────────  */
  function tweenBar(el, pct) {
    if (!el) return;
    el.style.transition = PRM ? 'none' : 'width 600ms cubic-bezier(0.4,0,0.2,1)';
    el.style.width = Math.min(100, Math.max(0, pct)) + '%';
  }

  /* ── ripple(el, event) ─────────────────────────────────────────────────  */
  function ripple(el, evt) {
    if (!el || PRM) return;
    var r    = document.createElement('span');
    var rect = el.getBoundingClientRect();
    var size = Math.max(rect.width, rect.height) * 1.6;
    r.className = 'fx-ripple';
    r.style.cssText = 'width:' + size + 'px;height:' + size + 'px;' +
      'left:' + ((evt.clientX - rect.left) - size / 2) + 'px;' +
      'top:'  + ((evt.clientY - rect.top)  - size / 2) + 'px';
    el.style.position = el.style.position || 'relative';
    el.style.overflow = 'hidden';
    el.appendChild(r);
    r.addEventListener('animationend', function () { r.remove(); });
  }

  /* ── stagger(selector) ─── fade-up entrance, once per page load ────────  */
  var _staggered = new Set();
  function stagger(selector) {
    if (PRM) return;
    document.querySelectorAll(selector).forEach(function (el, i) {
      if (_staggered.has(el)) return;
      _staggered.add(el);
      el.style.opacity = '0';
      el.style.transform = 'translateY(14px)';
      setTimeout(function () {
        el.style.transition = 'opacity 380ms ease, transform 380ms ease';
        el.style.opacity = '1';
        el.style.transform = 'translateY(0)';
      }, i * 60);
    });
  }

  /* ── floatLabel(anchor, text) ─── "+1" rising & fading ─────────────────  */
  function floatLabel(anchor, text) {
    if (!anchor || PRM) return;
    var f = document.createElement('span');
    f.className = 'fx-float';
    f.textContent = text;
    anchor.style.position = anchor.style.position || 'relative';
    anchor.appendChild(f);
    f.addEventListener('animationend', function () { f.remove(); });
  }

  /* ── flipList(container) → commit() ─── FLIP animation ─────────────────  */
  function flipList(container) {
    if (!container || PRM) return null;
    var items  = Array.from(container.children);
    var firsts = items.map(function (el) { return el.getBoundingClientRect().top; });
    return function commit() {
      items.forEach(function (el, i) {
        var last = el.getBoundingClientRect().top;
        var dy   = firsts[i] - last;
        if (Math.abs(dy) > 0.5) {
          el.style.transform  = 'translateY(' + dy + 'px)';
          el.style.transition = 'none';
          requestAnimationFrame(function () {
            el.style.transition = 'transform 350ms cubic-bezier(0.4,0,0.2,1)';
            el.style.transform  = 'translateY(0)';
          });
        }
      });
    };
  }

  /* ── slideInRow(el) ─── new row slides in from top ─────────────────────  */
  function slideInRow(el) {
    if (!el || PRM) return;
    el.classList.add('fx-slide-in');
    el.addEventListener('animationend', function () {
      el.classList.remove('fx-slide-in');
    }, { once: true });
  }

  /* ── ETA live countdown ─────────────────────────────────────────────────  */
  var _etaTimers = {};

  function syncEta(elId, newMin) {
    if (_etaTimers[elId]) clearInterval(_etaTimers[elId]);
    var el = typeof elId === 'string' ? document.getElementById(elId) : elId;
    if (!el) return;
    var val = parseFloat(newMin);
    if (isNaN(val)) return;
    el.textContent = val.toFixed(1);
    var KEY = typeof elId === 'string' ? elId : (el.id || Math.random());
    _etaTimers[KEY] = setInterval(function () {
      val = Math.max(0, val - (1 / 60));
      el.textContent = val.toFixed(1);
      if (val <= 0) { clearInterval(_etaTimers[KEY]); delete _etaTimers[KEY]; }
    }, 1000);
  }

  function clearAllEtas() {
    Object.keys(_etaTimers).forEach(function (k) {
      clearInterval(_etaTimers[k]); delete _etaTimers[k];
    });
  }

  /* ── crossFade(incoming) ─── 200ms opacity fade ─────────────────────────  */
  function crossFade(incoming) {
    if (!incoming) return;
    if (PRM) { incoming.style.opacity = '1'; return; }
    incoming.style.opacity = '0';
    incoming.style.transition = 'opacity 200ms ease';
    requestAnimationFrame(function () { incoming.style.opacity = '1'; });
  }

  /* ── animateCycleStrip(container, intervalMs) ─── AI step lighting ──────  */
  var _cycleTimer = null;
  function animateCycleStrip(container, intervalMs) {
    if (!container) return;
    intervalMs = intervalMs || 800;
    if (_cycleTimer) { clearInterval(_cycleTimer); _cycleTimer = null; }
    if (PRM) return;
    var steps = Array.from(container.querySelectorAll('[data-step]'));
    if (!steps.length) return;
    var idx = 0;
    function light() {
      steps.forEach(function (s, i) {
        s.classList.toggle('mp-cycle-active', i === idx);
      });
      idx = (idx + 1) % steps.length;
    }
    light();
    _cycleTimer = setInterval(light, intervalMs);
  }

  /* ── pulseAdvisor(el, type) ─────────────────────────────────────────────  */
  function pulseAdvisor(el, newType) {
    if (!el || PRM) return;
    var prev = el.dataset.advType;
    el.dataset.advType = newType;
    if (prev && prev !== newType) {
      el.classList.add('fx-adv-pulse');
      el.addEventListener('animationend', function () { el.classList.remove('fx-adv-pulse'); }, { once: true });
    }
  }

  /* ── bounceBadge(el) ─────────────────────────────────────────────────────  */
  function bounceBadge(el) {
    if (!el || PRM) return;
    el.classList.remove('fx-bounce');
    void el.offsetWidth;
    el.classList.add('fx-bounce');
  }

  /* ── blinkTile(el) ──────────────────────────────────────────────────────  */
  function blinkTile(el) {
    if (!el || PRM) return;
    el.classList.add('fx-blink');
    el.addEventListener('animationend', function () { el.classList.remove('fx-blink'); }, { once: true });
  }

  /* ── initKeyboardShortcuts(opts) ────────────────────────────────────────
     1-5: control tabs, Space: toggle sim, M: focus map, ?: open help        */
  function initKeyboardShortcuts(opts) {
    opts = opts || {};
    var TABS = ['overview','fleet','ai','safety','devices'];
    document.addEventListener('keydown', function (e) {
      var tag = (e.target.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      /* 1-5 → switch control tabs */
      if (/^[1-5]$/.test(e.key) && opts.onTab) {
        opts.onTab(TABS[parseInt(e.key, 10) - 1]);
        return;
      }
      /* Space → toggle sim */
      if (e.key === ' ' && opts.onToggleSim) {
        e.preventDefault();
        opts.onToggleSim();
        return;
      }
      /* M → scroll map into view */
      if (e.key === 'm' || e.key === 'M') {
        var mapEl = document.querySelector('.leaflet-container');
        if (mapEl) mapEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      /* ? → open help / guide tour */
      if (e.key === '?') {
        if (opts.onHelp) { opts.onHelp(); }
        else if (typeof window.openHelpMenu === 'function') window.openHelpMenu();
        return;
      }
    });
  }

  /* ── perf(label, fn) ─── measure + warn if >16ms ───────────────────────  */
  function perf(label, fn) {
    var t0 = performance.now();
    fn();
    var dt = performance.now() - t0;
    if (dt > 30) console.warn('[FX:perf] ' + label + ' took ' + dt.toFixed(1) + 'ms');
  }

  /* ── stagger cards on first load ────────────────────────────────────────  */
  document.addEventListener('DOMContentLoaded', function () {
    setTimeout(function () { stagger('.card, .tile'); }, 100);
  });

  /* ── add ripple to all .btn elements ────────────────────────────────────  */
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('.btn');
    if (btn) ripple(btn, e);
  }, true);

  global.FX = {
    countUp: countUp, flash: flash, tweenBar: tweenBar, ripple: ripple,
    stagger: stagger, floatLabel: floatLabel, flipList: flipList,
    slideInRow: slideInRow, syncEta: syncEta, clearAllEtas: clearAllEtas,
    crossFade: crossFade, animateCycleStrip: animateCycleStrip,
    pulseAdvisor: pulseAdvisor, bounceBadge: bounceBadge,
    blinkTile: blinkTile, initKeyboardShortcuts: initKeyboardShortcuts,
    perf: perf
  };
})(window);

