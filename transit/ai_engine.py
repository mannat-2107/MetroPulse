import statistics
from django.utils import timezone
from transit.models import Bus, Decision, EmergencyAlert, Incident, LearnedBias, PredictionLog, Route, SimulationState, Stop
from transit import optimizer, services

CONGESTION_SLOPE = 0.03
CHECK_INTERVAL = 5

def _build_ctx(buses=None, routes=None, stops=None, rs_map=None):
    if routes is None:
        routes = list(Route.objects.prefetch_related('route_stops__stop').all())
    if buses is None:
        buses = list(Bus.objects.select_related('route').all())
    if stops is None:
        stops = list(Stop.objects.all())
    if rs_map is None:
        rs_map = {r.id: list(r.route_stops.all()) for r in routes}
    buses_by_route = {}
    for b in buses:
        buses_by_route.setdefault(b.route_id, []).append(b)
    return {
        'routes': routes,
        'buses': buses,
        'stops': stops,
        'rs_map': rs_map,
        'buses_by_route': buses_by_route,
        'route_by_id': {r.id: r for r in routes},
        'route_by_num': {r.route_number: r for r in routes},
        'bus_by_vid': {b.vehicle_id: b for b in buses},
        'bus_by_id': {b.id: b for b in buses},
    }

def metric(d, ctx):
    kind = d['kind'] if isinstance(d, dict) else d.kind
    subject = d['subject'] if isinstance(d, dict) else d.subject
    action = d['action'] if isinstance(d, dict) else d.action
    if kind in ('HOLD', 'PRIORITY'):
        b = ctx['bus_by_vid'].get(subject)
        if not b:
            return 0.0
        r = ctx['route_by_id'].get(b.route_id)
        return round(optimizer.bunching_index(r, ctx['buses_by_route'].get(r.id, []), len(ctx['rs_map'].get(r.id, []))), 4) if r else 0.0
    if kind == 'MOVE':
        tid = action.get('value')
        r_stops = ctx['rs_map'].get(tid, [])
        waiting = sum(rs.stop.waiting_passengers for rs in r_stops)
        free = sum(max(0, b.capacity - b.current_passengers) for b in ctx['buses_by_route'].get(tid, []) if b.status != 'BREAKDOWN')
        return round(waiting / (free + 1), 4)
    if kind == 'CONGESTION':
        r = ctx['route_by_num'].get(subject)
        return round(r.predicted_factor, 4) if r else 1.0
    if kind == 'INCIDENT':
        b = ctx['bus_by_vid'].get(subject)
        if not b:
            return float(Incident.objects.filter(resolved=False).count())
        return float(Incident.objects.filter(resolved=False, bus__route_id=b.route_id).count())
    return 0.0

def detect_incidents(ctx, tick):
    proposals = []
    open_map = {(i.bus_id, i.kind): i for i in Incident.objects.filter(resolved=False)}
    now = timezone.now()

    for b in ctx['buses']:
        r = ctx['route_by_id'].get(b.route_id)
        r_stops = ctx['rs_map'].get(b.route_id, [])
        if not r or not r_stops:
            continue
        next_idx = b.current_stop_order if b.current_stop_order < len(r_stops) else 0
        next_rs = r_stops[next_idx]
        sf = 1.0 if b.status == 'ON_TIME' else 0.55
        expected = (next_rs.base_minutes_from_prev * r.traffic_factor) / sf

        found = {}
        if b.status == 'BREAKDOWN':
            found['BREAKDOWN'] = 3
        else:
            if b.segment_ticks > 2.0 * expected:
                found['SLOW_SEGMENT'] = 3
            elif b.segment_ticks > 1.5 * expected:
                found['SLOW_SEGMENT'] = 2
            if b.speed_ema > 10 and b.speed_kmh < 0.5 * b.speed_ema and b.hold_ticks == 0:
                found['SPEED_DROP'] = 1
            if b.stall_ticks >= 3:
                found['STALLED'] = 3

        # Resolve cleared incidents for this bus
        for kind in ('SLOW_SEGMENT', 'SPEED_DROP', 'STALLED', 'BREAKDOWN'):
            existing = open_map.get((b.id, kind))
            if kind not in found and existing:
                existing.resolved = True
                existing.resolved_at = now
                existing.save(update_fields=['resolved', 'resolved_at'])

        if not found:
            continue

        # Impact: current passengers + waiting at next 3 stops
        next_stops = [r_stops[(next_idx + k) % len(r_stops)].stop for k in range(min(3, len(r_stops)))]
        impact = b.current_passengers + sum(s.waiting_passengers for s in next_stops)

        # Nearest following bus on same route
        r_buses = sorted([x for x in ctx['buses_by_route'].get(r.id, []) if x.status != 'BREAKDOWN' and x.id != b.id], key=optimizer.position)
        follower = None
        if r_buses:
            b_pos = optimizer.position(b)
            L = len(r_stops)
            follower = min(r_buses, key=lambda x: ((b_pos - optimizer.position(x)) % L) or L)

        for kind, sev in found.items():
            if (b.id, kind) in open_map:
                continue
            f_txt = follower.vehicle_id if follower else 'none'
            msg = f"{kind} on {b.vehicle_id}: {impact} riders affected; give priority to {f_txt}"
            Incident.objects.create(bus=b, kind=kind, severity=sev, message=msg, impact_passengers=impact, tick=tick)
            if follower:
                proposals.append({
                    'kind': 'INCIDENT',
                    'subject': b.vehicle_id,
                    'severity': sev,
                    'message': msg,
                    'action': {'type': 'priority', 'bus_id': follower.id, 'value': 3}
                })
    return proposals

def forecast_congestion(ctx, tick):
    proposals = []
    routes = ctx['routes']
    for r in routes:
        old_ema = r.ema_factor
        new_ema = 0.3 * r.traffic_factor + 0.7 * old_ema
        r.slope = round(new_ema - old_ema, 4)
        r.ema_factor = round(new_ema, 4)
        r.predicted_factor = round(max(1.0, min(2.5, r.traffic_factor + r.slope * 4.0)), 2)
    Route.objects.bulk_update(routes, ['ema_factor', 'slope', 'predicted_factor'])

    for r in routes:
        if r.predicted_factor >= 1.8 and r.slope > CONGESTION_SLOPE:
            r_stops = ctx['rs_map'].get(r.id, [])
            if len(r_stops) < 2:
                continue
            key_stops = [r_stops[0]] + [rs for rs in r_stops[1:-1] if rs.stop.is_major_hub] + [r_stops[-1]]
            pairs = []
            for i in range(len(key_stops)):
                for j in range(i + 1, len(key_stops)):
                    pairs.append((key_stops[i].stop, key_stops[j].stop))
            best = None
            for sa, sb in pairs[:6]:
                cur = optimizer.plan_trip(sa.id, sb.id)
                alt = optimizer.plan_trip(sa.id, sb.id, exclude_route_id=r.id)
                if 'error' not in cur and 'error' not in alt and alt['total_min'] <= cur['total_min'] - 2:
                    saves = round(cur['total_min'] - alt['total_min'], 1)
                    if best is None or saves > best[0]:
                        best = (saves, sa, sb, alt)
            if best:
                saves, sa, sb, alt = best
                legs_txt = ' -> '.join(l['route_number'] for l in alt['legs'])
                proposals.append({
                    'kind': 'CONGESTION',
                    'subject': r.route_number,
                    'severity': 2,
                    'message': f"Congestion building on {r.route_number} (x{r.predicted_factor}). {sa.name} to {sb.name}: use {legs_txt} to save {saves} min",
                    'action': {'type': 'advise', 'route_id': r.id, 'from': sa.id, 'to': sb.id, 'saves_min': saves}
                })
            else:
                proposals.append({
                    'kind': 'CONGESTION',
                    'subject': r.route_number,
                    'severity': 1,
                    'message': f"Congestion building on {r.route_number}; no faster alternative",
                    'action': {'type': 'advise', 'route_id': r.id}
                })
    return proposals

def triage(alert, tick=None):
    base_sev = {'Medical': 3, 'Security': 2, 'Stranded': 1}.get(alert.alert_type, 1)
    if alert.stop.is_major_hub:
        base_sev = min(4, base_sev + 1)
    alert.severity = base_sev
    if tick is None:
        tick = SimulationState.get_solo().tick_count
    alert.created_tick = tick

    candidates = [b for b in Bus.objects.select_related('route').all() if b.status != 'BREAKDOWN' and b.current_passengers < b.capacity]
    best_bus, best_eta = None, None
    for b in candidates:
        b_eta = services.eta(b, alert.stop)
        if b_eta is not None and (best_eta is None or b_eta < best_eta):
            best_bus, best_eta = b, b_eta
    alert.assigned_bus = best_bus
    alert.response_eta = round(best_eta, 1) if best_eta is not None else None
    alert.priority = round(alert.severity * 10 + min(10.0, alert.stop.waiting_passengers / 10.0), 2)
    alert.save()
    return alert

def _triage_cycle(ctx, tick):
    proposals = []
    open_alerts = list(EmergencyAlert.objects.filter(resolved=False).select_related('stop', 'assigned_bus'))
    for a in open_alerts:
        ticks_open = max(0, tick - a.created_tick)
        # Re-assign closer bus if available
        candidates = [b for b in ctx['buses'] if b.status != 'BREAKDOWN' and b.current_passengers < b.capacity]
        best_bus, best_eta = None, None
        for b in candidates:
            b_eta = services.eta(b, a.stop)
            if b_eta is not None and (best_eta is None or b_eta < best_eta):
                best_bus, best_eta = b, b_eta
        a.assigned_bus = best_bus
        a.response_eta = round(best_eta, 1) if best_eta is not None else None

        if ticks_open >= 10 and not a.escalated:
            a.escalated = True
            a.severity = min(4, a.severity + 1)
            bus_txt = best_bus.vehicle_id if best_bus else 'none'
            eta_txt = f"{a.response_eta}" if a.response_eta is not None else '--'
            proposals.append({
                'kind': 'INCIDENT',
                'subject': f"SOS #{a.id}",
                'severity': 3,
                'message': f"SOS #{a.id} {a.alert_type} at {a.stop.code} unresolved {ticks_open} ticks; nearest bus {bus_txt} ETA {eta_txt} min",
                'action': {'type': 'priority', 'bus_id': best_bus.id, 'value': 3} if best_bus else {'type': 'advise'}
            })

        a.priority = round(a.severity * 10 + min(20.0, ticks_open * 0.5) + min(10.0, a.stop.waiting_passengers / 10.0), 2)
        a.save(update_fields=['severity', 'priority', 'assigned_bus', 'response_eta', 'escalated'])
    return proposals

def _log_predictions(ctx, tick):
    curr_hour = timezone.localtime().hour
    unfilled = set(PredictionLog.objects.filter(actual_pct__isnull=True).values_list('bus_id', 'stop_id'))
    to_create = []
    for b in ctx['buses']:
        if b.status == 'BREAKDOWN':
            continue
        r_stops = ctx['rs_map'].get(b.route_id, [])
        if not r_stops:
            continue
        next_idx = b.current_stop_order if b.current_stop_order < len(r_stops) else 0
        next_stop = r_stops[next_idx].stop
        if (b.id, next_stop.id) in unfilled:
            continue
        pred = services.predict(b, next_stop, apply_bias=False)
        to_create.append(PredictionLog(bus=b, stop=next_stop, predicted_pct=float(pred['pct']), hour=curr_hour, tick=tick))
    if to_create:
        PredictionLog.objects.bulk_create(to_create)
    tot = PredictionLog.objects.count()
    if tot > 1500:
        del_ids = list(PredictionLog.objects.order_by('id').values_list('id', flat=True)[:tot - 1500])
        PredictionLog.objects.filter(id__in=del_ids).delete()

def learn_from_arrival(bus, stop, actual_pct):
    pl = PredictionLog.objects.filter(bus=bus, stop=stop, actual_pct__isnull=True).order_by('id').first()
    if not pl:
        return
    err = round(actual_pct - pl.predicted_pct, 2)
    pl.actual_pct = round(actual_pct, 2)
    pl.error = err
    pl.save(update_fields=['actual_pct', 'error'])

    key = f"{stop.id}:{pl.hour}"
    lb, _ = LearnedBias.objects.get_or_create(key=key)
    lb.bias = round(0.8 * lb.bias + 0.2 * err, 4)
    lb.samples += 1
    lb.save(update_fields=['bias', 'samples'])

def run_cycle(state, tick, ctx=None):
    if state.ai_mode == 'OFF' or tick % CHECK_INTERVAL != 0:
        return
    # 1. Collect
    if ctx is None:
        ctx = _build_ctx()

    # 2. Analyse
    inc_props = detect_incidents(ctx, tick)
    cong_props = forecast_congestion(ctx, tick)
    triage_props = _triage_cycle(ctx, tick)
    _log_predictions(ctx, tick)

    # 3. Decide
    raw_recs = optimizer.recommend(routes=ctx['routes'], buses=ctx['buses'], rs_map=ctx['rs_map'])
    proposals = []
    for r in raw_recs:
        proposals.append({
            'kind': r['type'].upper(),
            'subject': r['bus'],
            'message': r['message'],
            'severity': r.get('severity', 1),
            'action': r['action']
        })
    proposals.extend(inc_props)
    proposals.extend(cong_props)
    proposals.extend(triage_props)

    recent_pairs = set(Decision.objects.filter(tick__gt=tick - 15).values_list('kind', 'subject'))
    recent_move = Decision.objects.filter(kind='MOVE', status__in=['AUTO_APPLIED', 'APPLIED'], tick__gt=tick - 30).exists()

    # 4. Execute
    for prop in proposals:
        key = (prop['kind'], prop['subject'])
        if key in recent_pairs:
            continue
        recent_pairs.add(key)
        before_val = metric(prop, ctx)
        act = prop['action']
        status = 'PROPOSED'

        if state.ai_mode == 'AUTO':
            kind = prop['kind']
            if kind in ('HOLD', 'PRIORITY'):
                optimizer.apply(act, bus_obj=ctx['bus_by_id'].get(act.get('bus_id')))
                status = 'AUTO_APPLIED'
            elif kind == 'MOVE' and act.get('safe') and not recent_move:
                optimizer.apply(act, bus_obj=ctx['bus_by_id'].get(act.get('bus_id')))
                status = 'AUTO_APPLIED'
                recent_move = True
            elif kind == 'INCIDENT' and prop['severity'] == 3:
                optimizer.apply(act, bus_obj=ctx['bus_by_id'].get(act.get('bus_id')))
                status = 'AUTO_APPLIED'
            elif kind == 'CONGESTION' and act.get('type') == 'advise':
                status = 'AUTO_APPLIED'

        Decision.objects.create(
            tick=tick, kind=prop['kind'], subject=prop['subject'],
            message=prop['message'], severity=prop['severity'],
            status=status, action=act, before=before_val
        )

    # 5. Evaluate
    to_eval = list(Decision.objects.filter(status__in=['AUTO_APPLIED', 'APPLIED'], tick__lte=tick - 10, improved__isnull=True))
    for d in to_eval:
        d.after = metric(d, ctx)
        d.improved = (d.after < d.before) if d.before is not None else False
        d.save(update_fields=['after', 'improved'])
    Decision.objects.filter(status='PROPOSED', tick__lt=tick - 30).update(status='DISMISSED')
