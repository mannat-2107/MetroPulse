import random
import statistics
from django.db import transaction
from django.db.models import Avg
from django.utils import timezone
from transit.models import SimulationState, Stop, Route, RouteStop, Bus, TelemetryLog, EmergencyAlert, IoTDevice, KPILog, Decision, Incident, PredictionLog, LearnedBias
from transit import optimizer

def eta(bus, stop):
    if bus.status == 'BREAKDOWN':
        return None
    route_stops = list(bus.route.route_stops.order_by('order').select_related('stop'))
    if not route_stops:
        return None
    target_rs = next((rs for rs in route_stops if rs.stop_id == stop.id), None)
    if not target_rs:
        return None
    traffic = bus.route.traffic_factor + 0.5 * max(0.0, bus.route.predicted_factor - bus.route.traffic_factor)
    status_factor = 1.0 if bus.status == 'ON_TIME' else 0.55
    eff = lambda rs: (rs.base_minutes_from_prev * traffic) / status_factor

    rem_pct = max(0.0, 100.0 - bus.segment_progress) / 100.0
    next_idx = bus.current_stop_order if bus.current_stop_order < len(route_stops) else 0
    next_rs = route_stops[next_idx]
    rem_cur = eff(next_rs) * rem_pct

    if target_rs.order > bus.current_stop_order:
        total = rem_cur + sum(eff(rs) for rs in route_stops if bus.current_stop_order + 1 < rs.order <= target_rs.order)
    else:
        total = rem_cur + sum(eff(rs) for rs in route_stops if rs.order > bus.current_stop_order + 1) + 1.0
        total += sum(eff(rs) for rs in route_stops if 1 < rs.order <= target_rs.order)
    return round(total, 1)

def predict(bus, stop, projected=None, history=None, samples=None, apply_bias=True):
    if projected is None:
        load = bus.current_passengers
        route_stops = list(bus.route.route_stops.order_by('order').select_related('stop'))
        orders = [rs.order for rs in route_stops]
        if orders:
            cur = bus.current_stop_order
            tgt = next((rs.order for rs in route_stops if rs.stop_id == stop.id), cur)
            step_orders = []
            if tgt >= cur:
                step_orders = [o for o in orders if cur < o <= tgt]
            else:
                step_orders = [o for o in orders if o > cur] + [o for o in orders if o <= tgt]
            for o in step_orders:
                st = next(rs.stop for rs in route_stops if rs.order == o)
                alight = round(load * (0.28 if st.is_major_hub else 0.16))
                load = max(0, load - alight)
                walkups = 4.0 if st.is_major_hub else 1.5
                board = min(st.waiting_passengers + walkups, bus.capacity - load)
                load = min(bus.capacity, load + board)
        projected = load

    curr_hour = timezone.localtime().hour
    if samples is None:
        qs = TelemetryLog.objects.filter(stop=stop, bus__route=bus.route, hour_of_day=curr_hour)
        samples = qs.count()
        if samples > 0:
            history = qs.aggregate(avg=Avg('passenger_count'))['avg']
        else:
            sqs = TelemetryLog.objects.filter(stop=stop, hour_of_day=curr_hour)
            if sqs.exists():
                history = sqs.aggregate(avg=Avg('passenger_count'))['avg']
            else:
                rqs = TelemetryLog.objects.filter(bus__route=bus.route, hour_of_day=curr_hour)
                history = rqs.aggregate(avg=Avg('passenger_count'))['avg'] if rqs.exists() else (
                    TelemetryLog.objects.filter(hour_of_day=curr_hour).aggregate(avg=Avg('passenger_count'))['avg'] or 25.0
                )
    elif history is None:
        history = 25.0

    w = 0.45 * min(1.0, samples / 6.0)
    pred_val = (1.0 - w) * projected + w * history
    pct = round((pred_val / bus.capacity) * 100) if bus.capacity else 0
    confidence = 'High' if samples >= 8 else ('Medium' if samples >= 3 else 'Low')
    res = {'pct': pct, 'confidence': confidence, 'predicted': round(pred_val, 2)}
    if apply_bias:
        lb = LearnedBias.objects.filter(key=f"{stop.id}:{curr_hour}").first()
        if lb and lb.samples > 0:
            corr = max(-15.0, min(15.0, lb.bias * min(1.0, lb.samples / 5.0)))
            pct = round(max(0.0, min(100.0, pct + corr)))
            res['pct'] = pct
            res['learned'] = True
            res['correction'] = round(corr, 1)
    res['level'] = 'Seats available' if pct <= 55 else ('Filling fast' if pct <= 85 else 'Crowded')
    return res

def advisor(arrivals):
    candidates = [a for a in arrivals if a.get('eta') is not None and a['eta'] <= 40][:5]
    pct_of = lambda a: a.get('effective_pct', a.get('pct', 0))
    crowded = next((a for a in candidates if pct_of(a) > 85), None)
    if crowded:
        c_idx = candidates.index(crowded)
        alt = next((a for a in candidates[c_idx + 1:] if a.get('eta', 0) <= crowded['eta'] + 25 and pct_of(a) <= 70), None)
        if alt:
            extra = round(max(0.0, alt['eta'] - crowded['eta']), 1)
            return {'type': 'tip', 'message': f"Board {alt['vehicle_id']}: ~{pct_of(alt)}% full, +{extra} min wait", 'bus': alt['vehicle_id']}
        return {'type': 'warn', 'message': f"Bus {crowded['vehicle_id']} is crowded ({pct_of(crowded)}%) and no lighter buses follow soon.", 'bus': crowded['vehicle_id']}
    return {'type': 'ok', 'message': 'Normal passenger loads expected across upcoming buses.', 'bus': None}

def outlook(stop):
    cur_h = timezone.localtime().hour
    out = []
    for i in range(1, 7):
        hr = (cur_h + i) % 24
        avg_c = TelemetryLog.objects.filter(stop=stop, hour_of_day=hr).aggregate(avg=Avg('passenger_count'))['avg']
        fullness = round((avg_c / 50.0) * 100) if avg_c is not None else 25
        out.append({'hour': hr, 'fullness': min(100, max(0, fullness))})
    return out

def run_tick(steps=1):
    sim = SimulationState.get_solo()
    if not sim.is_running and steps == 1:
        return {'ok': True, 'status': 'paused'}
    now = timezone.now()
    if steps == 1 and sim.last_tick_at and (now - sim.last_tick_at).total_seconds() < 1.5:
        return {'ok': False, 'error': 'Rate limit: ticks must be at least 1.5s apart'}

    with transaction.atomic():
        from transit import ai_engine
        routes = list(Route.objects.all())
        buses = list(Bus.objects.select_related('route').all())
        all_rs = list(RouteStop.objects.select_related('stop').all())
        devices = list(IoTDevice.objects.select_related('bus', 'stop').all())
        sig_by_stop = {d.stop_id: d for d in devices if d.kind == 'SIGNAL' and d.stop_id}
        rs_by_route = {}
        for rs in all_rs:
            rs_by_route.setdefault(rs.route_id, []).append(rs)
        for r_id in rs_by_route:
            rs_by_route[r_id].sort(key=lambda x: x.order)

        curr_h = timezone.localtime().hour
        is_rush = (8 <= curr_h <= 10) or (17 <= curr_h <= 20)
        logs = []
        kpi_logs = []

        for step_idx in range(steps):
            tick_num = sim.tick_count + step_idx + 1
            for bus in buses:
                if bus.status == 'BREAKDOWN':
                    bus.speed_kmh = 0.0
                    bus.stall_ticks = 0
                    continue
                if bus.hold_ticks > 0 and bus.segment_progress == 0:
                    bus.hold_ticks -= 1
                    bus.speed_kmh = 0.0
                    bus.stall_ticks = 0
                    bus.last_progress = bus.segment_progress
                    continue
                r_stops = rs_by_route.get(bus.route_id, [])
                if not r_stops:
                    continue
                max_order = len(r_stops)
                status_factor = 1.0 if bus.status == 'ON_TIME' else 0.55
                next_idx = bus.current_stop_order if bus.current_stop_order < max_order else 0
                next_rs = r_stops[next_idx]
                eff = max(0.5, (next_rs.base_minutes_from_prev * bus.route.traffic_factor) / status_factor)

                if bus.fault_ticks == 0 and random.random() < 0.004:
                    bus.fault_ticks = random.randint(4, 7)

                gain = (100.0 / eff) * random.uniform(0.9, 1.1)
                if bus.fault_ticks > 0:
                    gain *= 0.25
                    bus.fault_ticks -= 1
                if next_rs.stop.is_major_hub:
                    sig = sig_by_stop.get(next_rs.stop_id)
                    if sig and sig.payload.get('phase') == 'RED' and bus.priority_ticks == 0:
                        gain *= 0.7
                if bus.priority_ticks > 0:
                    gain *= 1.15
                    bus.priority_ticks -= 1

                bus.segment_progress += gain
                seg_km = max(0.8, next_rs.base_minutes_from_prev * 0.5)
                bus.speed_kmh = round(max(4.0, min(70.0, seg_km / (eff / 60.0))), 1)
                bus.segment_ticks += 1
                bus.speed_ema = bus.speed_kmh if bus.speed_ema == 0 else round(0.8 * bus.speed_ema + 0.2 * bus.speed_kmh, 2)
                bus.stall_ticks = bus.stall_ticks + 1 if (bus.segment_progress == bus.last_progress and bus.hold_ticks == 0) else 0
                bus.last_progress = bus.segment_progress

                if bus.segment_progress >= 100.0:
                    bus.segment_progress = 0.0
                    bus.segment_ticks = 0
                    bus.last_progress = 0.0
                    is_last = (bus.current_stop_order >= max_order)
                    bus.current_stop_order = 1 if is_last else bus.current_stop_order + 1
                    arr_rs = next((rs for rs in r_stops if rs.order == bus.current_stop_order), None)
                    arr_stop = arr_rs.stop if arr_rs else None

                    if arr_stop:
                        actual_pct = (bus.current_passengers / bus.capacity * 100.0) if bus.capacity else 0.0
                        ai_engine.learn_from_arrival(bus, arr_stop, actual_pct)
                        if bus.vehicle_id in arr_stop.assigned:
                            arr_stop.assigned.pop(bus.vehicle_id, None)
                            arr_stop.save(update_fields=['assigned'])

                    if is_last:
                        bus.current_passengers = 0
                    elif arr_stop:
                        alight_pct = random.uniform(0.14, 0.38) + (0.14 if arr_stop.is_major_hub else 0.0)
                        alight = int(round(bus.current_passengers * min(1.0, alight_pct)))
                        bus.current_passengers = max(0, bus.current_passengers - alight)

                    if arr_stop:
                        walkups = int(round(random.uniform(1, 4 if arr_stop.is_major_hub else 2) * (1.6 if is_rush else 0.9)))
                        free_seats = max(0, bus.capacity - bus.current_passengers)
                        boarded = min(arr_stop.waiting_passengers + walkups, free_seats)
                        arr_stop.waiting_passengers = max(0, arr_stop.waiting_passengers - boarded)
                        arr_stop.save(update_fields=['waiting_passengers'])
                        bus.current_passengers += boarded

                        logs.append(TelemetryLog(
                            bus=bus, stop=arr_stop,
                            passenger_count=bus.current_passengers,
                            actual_travel_mins=round(eff, 1),
                            hour_of_day=curr_h
                        ))

            optimizer.auto_traffic(sim, tick_num, routes=routes)
            if sim.ai_mode != 'OFF' and tick_num % 5 == 0:
                ctx = ai_engine._build_ctx(buses=buses, routes=routes, rs_map=rs_by_route)
                ai_engine.run_cycle(sim, tick_num, ctx=ctx)

            buses_by_route = {}
            for b in buses:
                buses_by_route.setdefault(b.route_id, []).append(b)
            b_idx = statistics.mean(
                optimizer.bunching_index(r, buses_by_route.get(r.id, []), len(rs_by_route.get(r.id, [])))
                for r in routes
            ) if routes else 0.0
            active_pcts = [(b.current_passengers / b.capacity * 100.0) for b in buses if b.status != 'BREAKDOWN' and b.capacity]
            load_sd = statistics.pstdev(active_pcts) if len(active_pcts) >= 2 else 0.0
            delays = [
                max(0.0, (b.route.traffic_factor / (1.0 if b.status == 'ON_TIME' else 0.55)) - 1.0)
                for b in buses if b.status != 'BREAKDOWN'
            ]
            avg_del = statistics.mean(delays) if delays else 0.0
            kpi_logs.append(KPILog(
                tick=tick_num,
                bunching_index=round(b_idx, 4),
                load_stddev=round(load_sd, 2),
                avg_delay=round(avg_del, 3),
                optimizer_on=(sim.ai_mode == 'AUTO')
            ))

        for bus in buses:
            bus.save()

        if logs:
            TelemetryLog.objects.bulk_create(logs)
        tot_logs = TelemetryLog.objects.count()
        if tot_logs > 6000:
            del_ids = list(TelemetryLog.objects.order_by('id').values_list('id', flat=True)[:tot_logs - 6000])
            TelemetryLog.objects.filter(id__in=del_ids).delete()

        if kpi_logs:
            KPILog.objects.bulk_create(kpi_logs)
        tot_kpi = KPILog.objects.count()
        if tot_kpi > 600:
            del_kpi = list(KPILog.objects.order_by('id').values_list('id', flat=True)[:tot_kpi - 600])
            KPILog.objects.filter(id__in=del_kpi).delete()

        for st in Stop.objects.filter(kiosk_online=True):
            if random.random() < (0.6 if st.is_major_hub else 0.25):
                st.waiting_passengers += random.randint(1, 3 if st.is_major_hub else 2)
                st.save(update_fields=['waiting_passengers'])

        sim.tick_count += steps
        sim.last_tick_at = timezone.now()
        sim.save()
        optimizer.update_devices(sim, sim.tick_count, devices=devices, rs_by_route=rs_by_route)
    return {'ok': True, 'tick_count': sim.tick_count}

def live_state(user, stop_id=None, bus_id=None, scope=None):
    sim = SimulationState.get_solo()
    routes = list(Route.objects.prefetch_related('route_stops__stop').all())
    stops = list(Stop.objects.all())
    buses = list(Bus.objects.select_related('route').all())

    # Map stop positions for bus coords interpolation
    rs_map = {}
    for r in routes:
        rs_map[r.id] = list(r.route_stops.all())

    bus_list = []
    for b in buses:
        r_stops = rs_map.get(b.route_id, [])
        lat, lng = 12.9716, 77.5946
        if r_stops:
            cur_rs = next((rs for rs in r_stops if rs.order == b.current_stop_order), r_stops[0])
            next_idx = b.current_stop_order if b.current_stop_order < len(r_stops) else 0
            next_rs = r_stops[next_idx]
            prog = b.segment_progress / 100.0
            lat = round(cur_rs.stop.latitude + (next_rs.stop.latitude - cur_rs.stop.latitude) * prog, 6)
            lng = round(cur_rs.stop.longitude + (next_rs.stop.longitude - cur_rs.stop.longitude) * prog, 6)

        occ_pct = round((b.current_passengers / b.capacity) * 100) if b.capacity else 0
        bus_list.append({
            'id': b.id, 'vehicle_id': b.vehicle_id, 'route_id': b.route_id,
            'route_number': b.route.route_number, 'color_hex': b.route.color_hex,
            'capacity': b.capacity, 'current_passengers': b.current_passengers,
            'current_stop_order': b.current_stop_order, 'segment_progress': round(b.segment_progress, 1),
            'speed_kmh': b.speed_kmh, 'status': b.status, 'latitude': lat, 'longitude': lng,
            'occupancy_pct': occ_pct
        })

    buses_by_route = {}
    for b in buses:
        buses_by_route.setdefault(b.route_id, []).append(b)

    def _route_demand(r):
        r_stops = rs_map.get(r.id, [])
        w = sum(rs.stop.waiting_passengers for rs in r_stops)
        f = sum(max(0, b.capacity - b.current_passengers) for b in buses_by_route.get(r.id, []) if b.status != 'BREAKDOWN')
        return round(w / (f + 1), 2)

    routes_data = [{
        'id': r.id, 'route_number': r.route_number, 'name': r.name,
        'color_hex': r.color_hex, 'traffic_factor': r.traffic_factor,
        'slope': r.slope, 'predicted_factor': r.predicted_factor,
        'demand': _route_demand(r),
        'bunching_index': round(optimizer.bunching_index(r, buses_by_route.get(r.id, []), len(rs_map.get(r.id, []))), 2),
        'stops': [{
            'id': rs.stop.id, 'order': rs.order, 'name': rs.stop.name,
            'code': rs.stop.code, 'latitude': rs.stop.latitude, 'longitude': rs.stop.longitude,
            'is_major_hub': rs.stop.is_major_hub, 'base_minutes': rs.base_minutes_from_prev
        } for rs in r.route_stops.all()]
    } for r in routes]

    stops_data = [{
        'id': s.id, 'name': s.name, 'code': s.code, 'latitude': s.latitude,
        'longitude': s.longitude, 'is_major_hub': s.is_major_hub,
        'waiting_passengers': s.waiting_passengers, 'kiosk_online': s.kiosk_online
    } for s in stops]

    state = {
        'sim': {
            'is_running': sim.is_running, 'tick_count': sim.tick_count,
            'last_tick_at': sim.last_tick_at.isoformat() if sim.last_tick_at else None,
            'auto_traffic': sim.auto_traffic, 'ai_mode': sim.ai_mode
        },
        'stats': {
            'onboard': sum(b.current_passengers for b in buses),
            'avg_occupancy': round(sum(b.current_passengers for b in buses) / (len(buses)*50) * 100) if buses else 0,
            'waiting': sum(s.waiting_passengers for s in stops),
            'disrupted': sum(1 for b in buses if b.status != 'ON_TIME'),
            'open_sos': EmergencyAlert.objects.filter(resolved=False).count(),
            'telemetry_count': TelemetryLog.objects.count()
        },
        'routes': routes_data,
        'stops': stops_data,
        'buses': bus_list
    }

    if stop_id:
        target_stop = next((s for s in stops if str(s.id) == str(stop_id) or s.code == str(stop_id)), None)
        if target_stop:
            serving_buses = [b for b in buses if target_stop.id in [rs.stop_id for rs in rs_map.get(b.route_id, [])]]
            arrivals = []
            for b in serving_buses:
                t_eta = eta(b, target_stop)
                pred = predict(b, target_stop)
                r_stops = rs_map.get(b.route_id, [])
                t_order = next(rs.order for rs in r_stops if rs.stop_id == target_stop.id)
                stops_away = (t_order - b.current_stop_order) if t_order >= b.current_stop_order else (len(r_stops) - b.current_stop_order + t_order)
                assigned = (target_stop.assigned or {}).get(b.vehicle_id, 0)
                eff_pct = round(min(100.0, (pred['predicted'] + assigned) / b.capacity * 100.0), 1) if b.capacity else 0.0
                eff_lvl = 'Seats available' if eff_pct <= 55 else ('Filling fast' if eff_pct <= 85 else 'Crowded')
                arrivals.append({
                    'bus_id': b.id, 'vehicle_id': b.vehicle_id, 'route_number': b.route.route_number,
                    'color_hex': b.route.color_hex, 'eta': t_eta, 'status': b.status,
                    'stops_away': stops_away, 'current_passengers': b.current_passengers,
                    'pct': pred['pct'], 'assigned': assigned, 'effective_pct': eff_pct,
                    'level': eff_lvl, 'confidence': pred['confidence'],
                    'predicted': pred['predicted'], 'learned': pred.get('learned', False),
                    'correction': pred.get('correction', 0.0)
                })
            arrivals.sort(key=lambda a: (a['eta'] is None, a['eta'] or 9999))
            serving_routes = [r for r in routes if target_stop.id in [rs.stop_id for rs in rs_map.get(r.id, [])]]
            cong_msgs = {
                d.subject: d.message
                for d in Decision.objects.filter(kind='CONGESTION').order_by('-id')[:10]
            }
            congestion = [{
                'route_number': r.route_number,
                'predicted_factor': r.predicted_factor,
                'message': cong_msgs.get(r.route_number, f"Congestion building on {r.route_number} (x{r.predicted_factor}).")
            } for r in serving_routes if r.predicted_factor >= 1.8 and r.slope > 0.03]
            state['stop_focus'] = {
                'stop': {'id': target_stop.id, 'name': target_stop.name, 'code': target_stop.code, 'waiting': target_stop.waiting_passengers, 'kiosk_online': target_stop.kiosk_online},
                'arrivals': arrivals,
                'advisor': advisor(arrivals),
                'outlook': outlook(target_stop),
                'congestion': congestion
            }

    if bus_id:
        target_bus = next((b for b in buses if str(b.id) == str(bus_id) or b.vehicle_id == str(bus_id)), None)
        if target_bus:
            r_stops = rs_map.get(target_bus.route_id, [])
            stops_info = []
            for rs in r_stops:
                stops_info.append({
                    'stop_id': rs.stop.id, 'name': rs.stop.name, 'code': rs.stop.code,
                    'order': rs.order, 'waiting': rs.stop.waiting_passengers,
                    'eta': eta(target_bus, rs.stop)
                })
            stops_info.sort(key=lambda x: (x['eta'] is None, x['eta'] or 9999))
            state['bus_focus'] = {
                'bus': {
                    'id': target_bus.id, 'vehicle_id': target_bus.vehicle_id,
                    'route_number': target_bus.route.route_number, 'color_hex': target_bus.route.color_hex,
                    'capacity': target_bus.capacity, 'current_passengers': target_bus.current_passengers,
                    'current_stop_order': target_bus.current_stop_order, 'segment_progress': target_bus.segment_progress,
                    'speed_kmh': target_bus.speed_kmh, 'status': target_bus.status
                },
                'stops': stops_info
            }

    if scope == 'control':
        alerts = list(EmergencyAlert.objects.filter(resolved=False).select_related('stop', 'reported_by', 'assigned_bus').order_by('-priority', '-created_at')[:20])
        res_alerts = list(EmergencyAlert.objects.filter(resolved=True, resolved_at__isnull=False).order_by('-resolved_at')[:20])
        recent_logs = list(TelemetryLog.objects.select_related('bus', 'stop').order_by('-recorded_at')[:15])
        devices = list(IoTDevice.objects.all())
        now = timezone.now()
        state['alerts'] = [{
            'id': a.id, 'stop_id': a.stop_id, 'stop_name': a.stop.name, 'alert_type': a.alert_type,
            'severity': a.severity, 'priority': a.priority,
            'assigned_bus': a.assigned_bus.vehicle_id if a.assigned_bus else None,
            'response_eta': a.response_eta, 'escalated': a.escalated,
            'minutes_ago': round((now - a.created_at).total_seconds() / 60.0, 1),
            'created_at': a.created_at.strftime('%H:%M:%S'),
            'reported_by': a.reported_by.username if a.reported_by else 'Anonymous'
        } for a in alerts]
        state['stats']['avg_resolution_ticks'] = round(statistics.mean((a.resolved_at - a.created_at).total_seconds() / 3.0 for a in res_alerts), 1) if res_alerts else 0.0
        state['telemetry_feed'] = [{
            'id': l.id, 'vehicle_id': l.bus.vehicle_id, 'stop_name': l.stop.name,
            'passenger_count': l.passenger_count, 'actual_travel_mins': l.actual_travel_mins,
            'hour_of_day': l.hour_of_day, 'recorded_at': l.recorded_at.strftime('%H:%M:%S')
        } for l in recent_logs]
        state['devices'] = [{
            'device_id': d.device_id, 'kind': d.kind, 'online': d.online,
            'battery': round(d.battery, 1), 'topic': d.topic, 'payload': d.payload,
            'age_s': round((now - d.last_seen).total_seconds(), 1) if d.last_seen else None
        } for d in devices]
        state['stats']['devices_online'] = sum(1 for d in devices if d.online)
        state['stats']['devices_total'] = len(devices)

        open_inc = list(Incident.objects.filter(resolved=False).select_related('bus').order_by('-severity', '-created_at'))
        state['incidents'] = [{
            'id': i.id, 'kind': i.kind, 'bus': i.bus.vehicle_id, 'severity': i.severity,
            'impact': i.impact_passengers, 'message': i.message,
            'minutes_ago': round((now - i.created_at).total_seconds() / 60.0, 1)
        } for i in open_inc]
        state['stats']['open_incidents'] = len(open_inc)

        decs = list(Decision.objects.order_by('-id')[:100])
        eval_decs = [d for d in decs if d.improved is not None]
        by_kind = {}
        for d in eval_decs:
            entry = by_kind.setdefault(d.kind, {'total': 0, 'ok': 0})
            entry['total'] += 1
            if d.improved:
                entry['ok'] += 1
        by_kind_pct = {k: round(v['ok'] / v['total'] * 100, 1) for k, v in by_kind.items()}
        state['ai'] = {
            'mode': sim.ai_mode,
            'decisions': [{
                'id': d.id, 'tick': d.tick, 'kind': d.kind, 'subject': d.subject,
                'message': d.message, 'severity': d.severity, 'status': d.status,
                'action': d.action, 'before': d.before, 'after': d.after,
                'improved': d.improved, 'created_at': d.created_at.strftime('%H:%M:%S')
            } for d in decs[:30]],
            'stats': {
                'proposed': sum(1 for d in decs if d.status == 'PROPOSED'),
                'applied': sum(1 for d in decs if d.status in ('AUTO_APPLIED', 'APPLIED')),
                'evaluated': len(eval_decs),
                'success_rate_pct': round(sum(1 for d in eval_decs if d.improved) / len(eval_decs) * 100, 1) if eval_decs else 0.0
            }
        }

        pl_filled = list(PredictionLog.objects.filter(actual_pct__isnull=False).order_by('-id')[:100])
        pl_count = PredictionLog.objects.filter(actual_pct__isnull=False).count()
        recent_50 = [abs(p.error) for p in pl_filled[:50]]
        earlier_50 = [abs(p.error) for p in pl_filled[50:100]]
        mae_recent = round(statistics.mean(recent_50), 2) if recent_50 else 0.0
        mae_earlier = round(statistics.mean(earlier_50), 2) if len(earlier_50) == 50 else None
        l_imp = round((mae_earlier - mae_recent) / mae_earlier * 100, 1) if (mae_earlier and mae_earlier > 0) else None
        state['learning'] = {
            'mae_recent': mae_recent,
            'mae_earlier': mae_earlier,
            'improvement_pct': l_imp,
            'samples': pl_count,
            'series': [round(abs(p.error), 2) for p in reversed(pl_filled[:60])],
            'by_kind': by_kind_pct
        }

        kpi_rows = list(KPILog.objects.order_by('-id')[:60])
        kpi_rows.reverse()
        on_rows = list(KPILog.objects.filter(optimizer_on=True).order_by('-id')[:100])
        off_rows = list(KPILog.objects.filter(optimizer_on=False).order_by('-id')[:100])
        def _avg_kpi(rows):
            if not rows:
                return {'bunching': 0.0, 'load_sd': 0.0, 'delay': 0.0}
            return {
                'bunching': round(statistics.mean(r.bunching_index for r in rows), 3),
                'load_sd': round(statistics.mean(r.load_stddev for r in rows), 2),
                'delay': round(statistics.mean(r.avg_delay for r in rows), 3),
            }
        on_avg, off_avg = _avg_kpi(on_rows), _avg_kpi(off_rows)
        imp = None
        if len(on_rows) >= 10 and len(off_rows) >= 10 and off_avg['bunching'] > 0:
            imp = round((off_avg['bunching'] - on_avg['bunching']) / off_avg['bunching'] * 100.0, 1)
        state['kpi'] = {
            'series': [{'tick': r.tick, 'bunching': r.bunching_index, 'load_sd': r.load_stddev, 'delay': r.avg_delay} for r in kpi_rows],
            'compare': {'on': on_avg, 'off': off_avg},
            'improvement_pct': imp
        }

    return state
