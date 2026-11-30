/* map.js — shared Leaflet map factory for MetroPulse
   window.MetroMap.create(elId, opts) → { update, focusBus, focusStop, selectStop, showTripPath, destroy, invalidateSize }

   opts: {
     mode: 'kiosk' | 'driver' | 'fleet'   default 'kiosk'
     ownBusId: id                           driver mode: bus to follow
     ownRouteId: id                         driver mode: route to show
     getSelectedStopId: () => id            kiosk: currently selected stop
     getRouteFilter: () => id|'ALL'         kiosk: active route tab
     getAdvisedBusId: () => vehicleId       kiosk: bus with ⭐ star
     getIncidents: (state) => incidents[]   fleet: open incidents
     onStopSelect: (stopId, stopCode) => {} kiosk: callback when stop clicked
   }

   Step 0 findings: routes have NO 'path' key — polylines built from r.stops[].lat/lng.
   Buses have: id, vehicle_id, route_id, route_number, color_hex, latitude, longitude, occupancy_pct, status.
   Stops have: id, name, code, latitude, longitude, waiting_passengers, kiosk_online.
*/
(function (global) {
  'use strict';

  const PRM = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* Shared cross-highlight selection — tiny pub/sub */
  const Selection = {
    busId: null, stopId: null, _cbs: [],
    set: function (busId, stopId) {
      this.busId = busId; this.stopId = stopId;
      this._cbs.forEach(function (f) { f(busId, stopId); });
    },
    onChange: function (fn) { this._cbs.push(fn); }
  };

  /* ─── factory ─── */
  function create(elId, opts) {
    opts = opts || {};
    var el = document.getElementById(elId);
    if (!el) return _noop();
    if (typeof L === 'undefined') {
      el.innerHTML = '<div class="h-full flex items-center justify-center text-sm text-slate-500 p-6 text-center">Map unavailable (offline). Everything else still works.</div>';
      return _noop();
    }

    var mode             = opts.mode || 'kiosk';
    var ownBusId         = opts.ownBusId   || null;
    var ownRouteId       = opts.ownRouteId || null;
    var getSelStop       = opts.getSelectedStopId || function () { return null; };
    var getRouteFilter   = opts.getRouteFilter    || function () { return 'ALL'; };
    var getAdvisedBusId  = opts.getAdvisedBusId   || function () { return null; };
    var getIncidents     = opts.getIncidents       || function () { return []; };
    var onStopSelect     = opts.onStopSelect       || null;

    /* layer-visibility state, persisted per map instance */
    var VKEY = 'mp_map_vis_' + elId;
    var vis = { routes: true, stops: true, buses: true, heat: false };
    try { var _s = localStorage.getItem(VKEY); if (_s) vis = Object.assign(vis, JSON.parse(_s)); } catch (e) {}

    /* layer registries */
    var layers = { routes: {}, stops: {}, buses: {}, heat: {}, incRings: {}, tripPath: null };
    /* RAF bus-animation state: id → { from, to, start, dur } */
    var busAnim = {};
    var rafId   = null;
    var followId = (mode === 'driver') ? ownBusId : null;
    var fitted  = false;
    var lastPannedStop = null;

    /* ── Map & tiles ── */
    var map = L.map(el, { zoomControl: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    }).addTo(map);

    /* ── Legend (bottom-left) ── */
    var legendCtrl = L.control({ position: 'bottomleft' });
    legendCtrl.onAdd = function () {
      var d = L.DomUtil.create('div', 'mp-legend');
      d.innerHTML =
        '<span><span class="mp-lg-bus"></span>Bus</span>' +
        '<span><span class="mp-lg-stop"></span>Stop</span>' +
        '<span><span class="mp-lg-sel"></span>Selected</span>';
      return d;
    };
    legendCtrl.addTo(map);

    /* ── Layer-toggle control (top-right) ── */
    var layerCtrl = L.control({ position: 'topright' });
    layerCtrl.onAdd = function () {
      var d = L.DomUtil.create('div', 'mp-layer-ctrl');
      L.DomEvent.disableClickPropagation(d);
      var rows = [['routes','Routes'],['stops','Stops'],['buses','Buses'],['heat','Wait heat']];
      d.innerHTML = '<div class="mp-lc-title">Layers</div>' +
        rows.map(function (r) {
          return '<label class="mp-lc-row"><input type="checkbox" data-k="' + r[0] + '" ' + (vis[r[0]] ? 'checked' : '') + '> ' + r[1] + '</label>';
        }).join('');
      d.querySelectorAll('input').forEach(function (cb) {
        cb.addEventListener('change', function () {
          vis[cb.dataset.k] = cb.checked;
          try { localStorage.setItem(VKEY, JSON.stringify(vis)); } catch (e) {}
          _applyVis();
        });
      });
      return d;
    };
    layerCtrl.addTo(map);

    /* Esc / map-click stops follow (except in driver mode) */
    function _onKey(e) { if (e.key === 'Escape' && mode !== 'driver') followId = null; }
    document.addEventListener('keydown', _onKey);
    map.on('click', function () { if (mode !== 'driver') followId = null; });

    map.invalidateSize();
    setTimeout(function () { map.invalidateSize(); }, 300);
    window.addEventListener('resize', function () { map.invalidateSize(); });

    /* ── RAF interpolation loop ── */
    function _raf(ts) {
      var any = false;
      Object.keys(busAnim).forEach(function (id) {
        var a = busAnim[id];
        var m = layers.buses[id];
        if (!m || !a) { delete busAnim[id]; return; }
        var elapsed = ts - a.start;
        if (elapsed >= a.dur) {
          m.setLatLng(a.to);
          delete busAnim[id];
        } else {
          var t = elapsed / a.dur;
          m.setLatLng([a.from[0] + (a.to[0] - a.from[0]) * t,
                       a.from[1] + (a.to[1] - a.from[1]) * t]);
          any = true;
        }
      });
      rafId = any ? requestAnimationFrame(_raf) : null;
    }
    function _startRaf() { if (!rafId) rafId = requestAnimationFrame(_raf); }

    /* ── Escape/sanitise ── */
    function _esc(s) {
      if (s == null) return '';
      return String(s).replace(/[&<>"']/g, function (m) {
        return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m];
      });
    }
    function _dist(a, b) {
      var dx = a[0] - b[0], dy = a[1] - b[1];
      return Math.sqrt(dx * dx + dy * dy);
    }
    function _statusColor(b) {
      if (b.status === 'BREAKDOWN') return '#94a3b8';
      if (b.status === 'DELAYED')   return '#f59e0b';
      return b.color_hex || '#4f46e5';
    }
    function _clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    /* ── Routes ── */
    function _updateRoutes(routes, selStopId, routeFilter) {
      routes.forEach(function (r) {
        var latLngs = (r.stops || []).filter(function (s) { return s.latitude && s.longitude; })
                                     .map(function (s) { return [s.latitude, s.longitude]; });
        if (latLngs.length < 2) return;
        var servesSelected = !selStopId || (r.stops||[]).some(function (s) { return String(s.id) === String(selStopId); });
        var matchesFilter  = routeFilter === 'ALL' || String(routeFilter) === String(r.id);
        var active  = servesSelected && matchesFilter;
        var opacity = active ? 0.85 : 0.2;

        if (!layers.routes[r.id]) {
          var poly = L.polyline(latLngs, {
            color: r.color_hex || '#4f46e5',
            weight: 5,
            opacity: opacity,
            className: 'mp-route-line'
          }).addTo(map);
          layers.routes[r.id] = poly;
        } else {
          layers.routes[r.id].setStyle({ opacity: opacity });
        }
        /* dashed-flow animation via CSS class on the SVG <path> */
        var pathEl = layers.routes[r.id].getElement ? layers.routes[r.id].getElement() : null;
        if (pathEl) pathEl.classList.toggle('mp-route-flow', active && !PRM);
      });
    }

    /* ── Stops ── */
    function _updateStops(stops, selStopId, driverUpcoming) {
      stops.forEach(function (st) {
        if (!st.latitude || !st.longitude) return;
        var isSel   = String(st.id) === String(selStopId);
        var waiting = st.waiting_passengers || st.waiting || 0;
        var offline = st.kiosk_online === false;
        var radius  = isSel ? 10 : _clamp(6 + waiting * 0.5, 6, 16);
        var fillColor = isSel ? '#4f46e5' : (offline ? '#ef4444' : '#10b981');
        var ringColor = isSel ? '#a5b4fc' : (offline ? '#fca5a5' : '#ffffff');

        /* Driver: find upcoming-stop number */
        var stopNum = null;
        var ttipText = _esc(st.name);
        if (mode === 'driver' && driverUpcoming) {
          var ui = driverUpcoming.findIndex(function (u) { return String(u.id) === String(st.id); });
          if (ui !== -1) {
            stopNum = ui + 1;
            ttipText = '#' + stopNum + ' ' + _esc(st.name) + ' (' + (driverUpcoming[ui].waiting != null ? driverUpcoming[ui].waiting : waiting) + ' waiting)';
          }
        }

        var style = {
          radius: radius,
          fillColor: fillColor,
          color: ringColor,
          weight: isSel ? 4 : (offline ? 3 : 2),
          fillOpacity: 0.95,
          className: isSel ? 'mp-stop-pulse' : (mode === 'driver' && stopNum === 1 && waiting > 0 ? 'mp-stop-next' : '')
        };

        if (!layers.stops[st.id]) {
          var m = L.circleMarker([st.latitude, st.longitude], style).addTo(map);
          m.bindTooltip(ttipText, { sticky: true });
          if (onStopSelect) {
            m.on('click', function () {
              onStopSelect(st.id, st.code);
              Selection.set(null, st.id);
            });
          } else if (mode === 'fleet') {
            m.on('click', function () {
              if (typeof toggleKiosk === 'function') toggleKiosk(st.id);
            });
          }
          layers.stops[st.id] = m;
        } else {
          layers.stops[st.id].setStyle(style);
          if (layers.stops[st.id].setTooltipContent) layers.stops[st.id].setTooltipContent(ttipText);
          var el2 = layers.stops[st.id].getElement ? layers.stops[st.id].getElement() : null;
          if (el2) {
            el2.classList.toggle('mp-stop-pulse', isSel);
            el2.classList.toggle('mp-stop-next', mode === 'driver' && stopNum === 1 && waiting > 0);
          }
        }

        /* Pan when selected stop changes */
        if (isSel && String(selStopId) !== String(lastPannedStop)) {
          lastPannedStop = selStopId;
          map.panTo([st.latitude, st.longitude], { animate: !PRM });
        }
      });

      /* Heat layer: circles sized by waiting */
      stops.forEach(function (st) {
        if (!st.latitude || !st.longitude) return;
        var w = st.waiting_passengers || st.waiting || 0;
        var hr = _clamp(w * 1.5, 4, 40);
        if (!layers.heat[st.id]) {
          layers.heat[st.id] = L.circleMarker([st.latitude, st.longitude], {
            radius: hr, fillColor: '#f59e0b', color: '#f59e0b',
            weight: 1, fillOpacity: 0.22, interactive: false
          }).addTo(map);
        } else {
          layers.heat[st.id].setStyle({ radius: hr });
        }
      });
    }

    /* ── Buses ── */
    function _updateBuses(buses, selStopId, advisedBusId, routes) {
      buses.forEach(function (b) {
        if (!b.latitude || !b.longitude) return;
        var isBk  = b.status === 'BREAKDOWN';
        var isOwn = mode === 'driver' && String(b.id) === String(ownBusId);
        var isAdv = advisedBusId && (b.vehicle_id === advisedBusId || String(b.id) === String(advisedBusId));

        /* Does this bus's route serve the selected stop? */
        var goesToSel = selStopId && (routes||[]).some(function (r) {
          return String(r.id) === String(b.route_id) &&
                 (r.stops||[]).some(function (s) { return String(s.id) === String(selStopId); });
        });

        var bg    = _statusColor(b);
        var label = isBk  ? '\uD83D\uDD27 ' + b.route_number
                  : isAdv ? '\u2B50 ' + b.route_number + ' ' + b.occupancy_pct + '%'
                  :          b.route_number + ' ' + b.occupancy_pct + '%';

        var extra = '';
        if (mode === 'fleet') {
          extra = '<div style="margin-top:5px;display:flex;gap:5px">' +
            '<button onclick="surgeBus(' + b.id + ')" style="font-size:11px;padding:3px 8px;background:#4f46e5;color:#fff;border:none;border-radius:6px;cursor:pointer">Surge +20</button>' +
            '<button onclick="setBusStatus(' + b.id + ',\'' + (isBk ? 'ON_TIME' : 'BREAKDOWN') + '\')" style="font-size:11px;padding:3px 8px;background:' + (isBk ? '#10b981' : '#ef4444') + ';color:#fff;border:none;border-radius:6px;cursor:pointer">' + (isBk ? 'Restore' : 'Breakdown') + '</button>' +
            '</div>';
        }
        var popupHtml = '<b>' + _esc(b.vehicle_id) + '</b> (' + _esc(b.route_number) + ')<br>' +
          'Status: <b>' + _esc(b.status) + '</b><br>' +
          'Load: <b>' + b.current_passengers + '/' + b.capacity + ' (' + b.occupancy_pct + '%)</b><br>' +
          '<div style="background:#e2e8f0;border-radius:4px;height:5px;margin:4px 0"><div style="background:' + bg + ';width:' + b.occupancy_pct + '%;height:100%;border-radius:4px"></div></div>' +
          'Speed: ' + b.speed_kmh + ' km/h' + extra;

        var pinCls = 'bus-pin' +
          (isOwn        ? ' mp-bus-own'    : '') +
          (isAdv        ? ' mp-bus-adv'    : '') +
          (goesToSel && !isBk ? ' mp-bus-to-sel' : '');
        var w = isOwn ? 100 : 84, h = isOwn ? 28 : 24;
        var iconHtml = '<div class="' + pinCls + '" style="background:' + bg + '">' + _esc(label) + '</div>';

        if (!layers.buses[b.id]) {
          var icon = L.divIcon({ className: 'mp-bus-wrap', html: iconHtml, iconSize: [w, h], iconAnchor: [w/2, h/2] });
          var mk = L.marker([b.latitude, b.longitude], { icon: icon }).addTo(map);
          mk.bindPopup(popupHtml, { maxWidth: 230 });
          mk.on('click', function () {
            if (mode !== 'driver') { followId = b.id; }
            Selection.set(b.id, null);
          });
          layers.buses[b.id] = mk;
        } else {
          var mk2 = layers.buses[b.id];
          var cur = mk2.getLatLng();
          var newPos = [b.latitude, b.longitude];
          var d = _dist([cur.lat, cur.lng], newPos);
          if (!PRM && d > 0 && d < 0.08) {
            busAnim[b.id] = { from: [cur.lat, cur.lng], to: newPos, start: performance.now(), dur: 2800 };
            _startRaf();
          } else {
            mk2.setLatLng(newPos);
            delete busAnim[b.id];
          }
          mk2.setPopupContent(popupHtml);
          var pin = mk2.getElement ? mk2.getElement() : null;
          if (pin) {
            var pd = pin.querySelector('.bus-pin');
            if (pd) {
              pd.style.background = bg;
              pd.textContent = label;
              pd.className = pinCls;
            }
          }
        }

        /* Follow mode */
        var fid = followId || (mode === 'driver' ? ownBusId : null);
        if (fid && String(b.id) === String(fid)) {
          map.panTo([b.latitude, b.longitude], { animate: !PRM, duration: 0.5 });
        }
      });
    }

    /* ── Incident rings (fleet mode) ── */
    function _updateIncRings(incidents, buses) {
      var incBuses = new Set((incidents || []).filter(function (i) { return i.bus; }).map(function (i) { return i.bus; }));
      (buses || []).forEach(function (b) {
        if (!b.latitude || !b.longitude) return;
        if (incBuses.has(b.vehicle_id)) {
          if (!layers.incRings[b.id]) {
            layers.incRings[b.id] = L.circleMarker([b.latitude, b.longitude], {
              radius: 24, color: '#ef4444', weight: 3, fillOpacity: 0,
              className: 'mp-inc-ring', interactive: false
            }).addTo(map);
          } else {
            layers.incRings[b.id].setLatLng([b.latitude, b.longitude]);
          }
        } else if (layers.incRings[b.id]) {
          map.removeLayer(layers.incRings[b.id]);
          delete layers.incRings[b.id];
        }
      });
    }

    /* ── Apply layer visibility ── */
    function _applyVis() {
      function _toggle(group, show) {
        Object.values(group).forEach(function (l) {
          if (!l) return;
          if (show && !map.hasLayer(l)) map.addLayer(l);
          else if (!show && map.hasLayer(l)) map.removeLayer(l);
        });
      }
      _toggle(layers.routes, vis.routes);
      _toggle(layers.stops,  vis.stops);
      _toggle(layers.buses,  vis.buses);
      _toggle(layers.heat,   vis.heat);
    }

    /* ── Public: update(state) ── */
    function update(state) {
      if (!state) return;
      var t0 = performance.now();

      var routes = state.routes || [];
      var stops  = state.stops  || [];
      var buses  = state.buses  || [];

      /* Driver: supplement buses from bus_focus if needed */
      if (mode === 'driver' && state.bus_focus && state.bus_focus.bus) {
        var fb = state.bus_focus.bus;
        if (!buses.some(function (b) { return String(b.id) === String(fb.id); })) {
          buses = [fb].concat(buses);
        }
      }

      /* Driver: narrow to own route */
      if (mode === 'driver' && ownRouteId) {
        var ownR = routes.find(function (r) { return String(r.id) === String(ownRouteId); });
        routes = ownR ? [ownR] : routes;
        stops  = ownR ? (ownR.stops || []) : stops;
        buses  = buses.filter(function (b) { return String(b.id) === String(ownBusId); });
      }

      /* Fit bounds once */
      if (!fitted) {
        var validStops = stops.filter(function (s) { return s.latitude && s.longitude; });
        if (validStops.length > 0) {
          fitted = true;
          map.fitBounds(L.latLngBounds(validStops.map(function (s) { return [s.latitude, s.longitude]; })), { padding: [30, 30] });
        }
      }

      var selStopId   = getSelStop();
      var routeFilter = getRouteFilter();
      var advisedBusId = getAdvisedBusId();
      var incidents   = getIncidents(state);
      var driverUp    = (mode === 'driver' && state.bus_focus) ? (state.bus_focus.stops || null) : null;

      _updateRoutes(routes, selStopId, routeFilter);
      _updateStops(stops, selStopId, driverUp);
      _updateBuses(buses, selStopId, advisedBusId, routes);
      if (mode === 'fleet') _updateIncRings(incidents, buses);
      _applyVis();

      var dt = performance.now() - t0;
      if (dt > 30) console.warn('[MetroMap:' + elId + '] render took ' + dt.toFixed(1) + 'ms');
    }

    function showTripPath(coords) {
      if (layers.tripPath) { map.removeLayer(layers.tripPath); layers.tripPath = null; }
      if (coords && coords.length >= 2) {
        layers.tripPath = L.polyline(coords, { color: '#0f172a', weight: 4, dashArray: '8 6', opacity: 0.9 }).addTo(map);
      }
    }

    function focusBus(idOrVid) {
      /* accept bus db id or vehicle_id string */
      var found = layers.buses[idOrVid];
      if (!found) {
        /* search by vehicle_id: not directly indexed — scan */
        Object.keys(layers.buses).forEach(function (k) {
          var el3 = layers.buses[k] && layers.buses[k].getElement ? layers.buses[k].getElement() : null;
          if (el3 && el3.querySelector('.bus-pin') && el3.querySelector('.bus-pin').textContent.includes(String(idOrVid))) found = layers.buses[k];
        });
      }
      if (found) {
        followId = idOrVid;
        map.panTo(found.getLatLng(), { animate: !PRM });
      }
    }

    function focusStop(id) {
      var m = layers.stops[id];
      if (m) map.panTo(m.getLatLng(), { animate: !PRM });
    }

    function selectStop(id) { onStopSelect && onStopSelect(id); }

    function destroy() {
      document.removeEventListener('keydown', _onKey);
      if (rafId) cancelAnimationFrame(rafId);
      map.remove();
    }

    function invalidateSize() { map.invalidateSize(); }

    return { update: update, focusBus: focusBus, focusStop: focusStop,
             selectStop: selectStop, showTripPath: showTripPath,
             destroy: destroy, invalidateSize: invalidateSize };
  }

  function _noop() {
    return { update: function(){}, focusBus: function(){}, focusStop: function(){},
             selectStop: function(){}, showTripPath: function(){},
             destroy: function(){}, invalidateSize: function(){} };
  }

  global.MetroMap = { create: create, Selection: Selection };
})(window);

