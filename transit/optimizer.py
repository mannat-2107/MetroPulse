import heapq
import math
import random
import statistics
from django.utils import timezone
from transit.models import Bus, IoTDevice, Route, RouteStop, Stop

HOLD_THRESHOLD = 0.65
PRIORITY_THRESHOLD = 1.85
OPT_INTERVAL = 5

def position(bus):
    return bus.current_stop_order + bus.segment_progress / 100.0

def route_len(route):
    return route.route_stops.count()

def _bus_coords(bus, r_stops):
    if not r_stops:
        return 30.901, 75.857
    cur_rs = next((rs for rs in r_stops if rs.order == bus.current_stop_order), r_stops[0])
    next_idx = bus.current_stop_order if bus.current_stop_order < len(r_stops) else 0
    next_rs = r_stops[next_idx]
    prog = bus.segment_progress / 100.0
    lat = round(cur_rs.stop.latitude + (next_rs.stop.latitude - cur_rs.stop.latitude) * prog, 6)
    lng = round(cur_rs.stop.longitude + (next_rs.stop.longitude - cur_rs.stop.longitude) * prog, 6)
    return lat, lng

def update_devices(state, tick, devices=None, rs_by_route=None):
    if devices is None:
        devices = list(IoTDevice.objects.select_related('bus', 'stop').all())
    if not devices:
        return
    if rs_by_route is None:
        rs_by_route = {}
        for rs in RouteStop.objects.select_related('stop').order_by('order'):
            rs_by_route.setdefault(rs.route_id, []).append(rs)

    now = timezone.now()
    phase_tick = tick % 7
    sig_phase = 'GREEN' if phase_tick < 4 else 'RED'

    for d in devices:
        if tick < d.offline_until_tick:
            d.online = False
            continue
        d.online = True
        if random.random() < 0.01:
            d.offline_until_tick = tick + 3
            d.online = False

        if d.kind in ('GPS', 'COUNTER'):
            d.battery = round(max(0.0, d.battery - random.uniform(0.01, 0.05)), 2)
        else:
            d.battery = 100.0

        if d.kind == 'KIOSK' and d.stop:
            d.online = d.stop.kiosk_online

        if d.online:
            d.last_seen = now
            if d.kind == 'GPS' and d.bus:
                lat, lng = _bus_coords(d.bus, rs_by_route.get(d.bus.route_id, []))
                d.payload = {'lat': lat, 'lng': lng, 'speed': d.bus.speed_kmh}
            elif d.kind == 'COUNTER' and d.bus:
                d.payload = {'onboard': d.bus.current_passengers, 'capacity': d.bus.capacity}
            elif d.kind == 'KIOSK' and d.stop:
                d.payload = {'waiting': d.stop.waiting_passengers, 'kiosk_online': d.stop.kiosk_online}
            elif d.kind == 'SIGNAL':
                d.payload = {'phase': sig_phase, 'phase_tick': phase_tick}

    IoTDevice.objects.bulk_update(devices, ['online', 'battery', 'last_seen', 'payload', 'offline_until_tick'])

def auto_traffic(state, tick, routes=None):
    if not state.auto_traffic or tick % 5 != 0:
        return
    if routes is None:
        routes = list(Route.objects.all())
    hour = timezone.localtime().hour
    target = 1.8 if hour in (7, 8, 9, 17, 18, 19) else 1.1
    for r in routes:
        f = r.traffic_factor + 0.2 * (target - r.traffic_factor) + random.uniform(-0.05, 0.05)
        r.traffic_factor = round(max(1.0, min(2.5, f)), 2)
    Route.objects.bulk_update(routes, ['traffic_factor'])

def headways(route, buses=None, L=None):
    if buses is None:
        buses = list(route.buses.all())
    if L is None:
        L = route_len(route)
    active = sorted([b for b in buses if b.status != 'BREAKDOWN'], key=position)
    n = len(active)
    if n < 2 or L == 0:
        return []
    ideal = L / n
    out = []
    for i, b in enumerate(active):
        nxt = active[(i + 1) % n]
        gap = (position(nxt) - position(b)) % L
        if gap == 0:
            gap = L
        out.append((b, gap, ideal))
    return out

def bunching_index(route, buses=None, L=None):
    hw = headways(route, buses, L)
    if not hw:
        return 0.0
    return statistics.mean(abs(gap - ideal) / ideal for _, gap, ideal in hw)

def recommend(routes=None, buses=None, stops=None, rs_map=None):
    if routes is None:
        routes = list(Route.objects.prefetch_related('route_stops__stop').all())
    if buses is None:
        buses = list(Bus.objects.select_related('route').all())
    if rs_map is None:
        rs_map = {r.id: list(r.route_stops.all()) for r in routes}

    buses_by_route = {}
    for b in buses:
        buses_by_route.setdefault(b.route_id, []).append(b)

    recs = []
    seen_ids = set()

    for r in routes:
        r_stops = rs_map.get(r.id, [])
        L = len(r_stops)
        r_buses = buses_by_route.get(r.id, [])
        hw = headways(r, r_buses, L)
        active = [b for b, _, _ in hw]

        for i, (bus_i, gap, ideal) in enumerate(hw):
            pct = (bus_i.current_passengers / bus_i.capacity * 100) if bus_i.capacity else 0
            if gap < HOLD_THRESHOLD * ideal and pct <= 85 and bus_i.status == 'ON_TIME':
                ticks = min(3, math.ceil((ideal - gap) / ideal * 4))
                ahead_bus = active[(i + 1) % len(active)]
                rid = f"hold:{bus_i.vehicle_id}"
                if rid not in seen_ids:
                    seen_ids.add(rid)
                    recs.append({
                        'id': rid, 'type': 'hold', 'route': r.route_number, 'bus': bus_i.vehicle_id,
                        'message': f"{bus_i.vehicle_id} is bunched behind {ahead_bus.vehicle_id} on {r.route_number}; hold {ticks} ticks.",
                        'action': {'type': 'hold', 'bus_id': bus_i.id, 'value': ticks}
                    })
            if gap > PRIORITY_THRESHOLD * ideal:
                rid = f"priority:{bus_i.vehicle_id}"
                if rid not in seen_ids:
                    seen_ids.add(rid)
                    recs.append({
                        'id': rid, 'type': 'priority', 'route': r.route_number, 'bus': bus_i.vehicle_id,
                        'message': f"{bus_i.vehicle_id} has a large headway gap ({gap:.1f} vs {ideal:.1f}) on {r.route_number}; grant 3 priority ticks.",
                        'action': {'type': 'priority', 'bus_id': bus_i.id, 'value': 3}
                    })

        for b in r_buses:
            pct = (b.current_passengers / b.capacity * 100) if b.capacity else 0
            if b.status == 'DELAYED' and pct > 85:
                rid = f"priority:{b.vehicle_id}"
                if rid not in seen_ids:
                    seen_ids.add(rid)
                    recs.append({
                        'id': rid, 'type': 'priority', 'route': r.route_number, 'bus': b.vehicle_id,
                        'message': f"{b.vehicle_id} is DELAYED at {round(pct)}% load on {r.route_number}; grant 3 priority ticks.",
                        'action': {'type': 'priority', 'bus_id': b.id, 'value': 3}
                    })

    recs.extend(allocate(routes=routes, buses=buses, rs_map=rs_map))
    return recs

def allocate(routes=None, buses=None, rs_map=None):
    if routes is None:
        routes = list(Route.objects.prefetch_related('route_stops__stop').all())
    if buses is None:
        buses = list(Bus.objects.select_related('route').all())
    if rs_map is None:
        rs_map = {r.id: list(r.route_stops.all()) for r in routes}

    buses_by_route = {}
    for b in buses:
        buses_by_route.setdefault(b.route_id, []).append(b)

    info = {}
    for r in routes:
        r_stops = rs_map.get(r.id, [])
        waiting = sum(rs.stop.waiting_passengers for rs in r_stops)
        active = [b for b in buses_by_route.get(r.id, []) if b.status != 'BREAKDOWN']
        free = sum(max(0, b.capacity - b.current_passengers) for b in active)
        idle = [b for b in active if (b.capacity and (b.current_passengers / b.capacity * 100) < 30) and b.hold_ticks == 0]
        info[r.id] = {'route': r, 'waiting': waiting, 'free': free, 'demand': waiting / (free + 1), 'active': active, 'idle': idle}

    if len(info) < 2:
        return []
    demands_list = [v['demand'] for v in info.values()]
    med_d = statistics.median(demands_list)
    target_info = max(info.values(), key=lambda v: v['demand'])
    t_d = target_info['demand']
    if t_d <= 1.0 or (med_d > 0 and t_d < 1.5 * med_d):
        return []

    best = None
    for rid, d_info in info.items():
        if rid == target_info['route'].id:
            continue
        if len(d_info['active']) - 1 < 2 or not d_info['idle']:
            continue
        bus = min(d_info['idle'], key=lambda b: b.current_passengers)
        bus_free = max(0, bus.capacity - bus.current_passengers)
        d_after = d_info['waiting'] / (max(0, d_info['free'] - bus_free) + 1)
        if d_after > 0.75 * t_d:
            continue
        if best is None or d_after < best[0]:
            best = (d_after, d_info, bus, bus_free)

    if not best:
        return []
    d2_after, d_info, bus, bus_free = best
    t_r, d_r = target_info['route'], d_info['route']
    d1_after = target_info['waiting'] / (target_info['free'] + bus_free + 1)
    d2 = d_info['demand']
    return [{
        'id': f"move:{bus.vehicle_id}:{t_r.route_number}",
        'type': 'move',
        'route': t_r.route_number,
        'bus': bus.vehicle_id,
        'severity': 2,
        'message': f"Move {bus.vehicle_id} from {d_r.route_number} to {t_r.route_number}: demand {t_r.route_number} {t_d:.2f} -> ~{d1_after:.2f}, donor {d_r.route_number} {d2:.2f} -> {d2_after:.2f}",
        'action': {'type': 'move', 'bus_id': bus.id, 'value': t_r.id, 'safe': True}
    }]

def apply(rec, bus_obj=None):
    act = rec['action'] if 'action' in rec else rec
    t = act.get('type')
    if t == 'advise':
        return True
    bus = bus_obj if (bus_obj and bus_obj.id == act.get('bus_id')) else Bus.objects.filter(id=act.get('bus_id')).first()
    if not bus:
        raise ValueError("Unknown bus")
    if t == 'hold':
        bus.hold_ticks = act['value']
    elif t == 'priority':
        bus.priority_ticks = act['value']
    elif t == 'move':
        bus.route_id = act['value']
        bus.current_stop_order = 1
        bus.segment_progress = 0.0
        bus.hold_ticks = 0
        bus.priority_ticks = 0
    bus.save()
    return True

def plan_trip(from_stop_id, to_stop_id, exclude_route_id=None):
    try:
        from_id = int(from_stop_id)
        to_id = int(to_stop_id)
    except (TypeError, ValueError):
        return {'error': 'Invalid stop id'}
    if from_id == to_id:
        return {'error': 'Choose different stops'}

    excl_id = int(exclude_route_id) if exclude_route_id is not None else None
    routes = {r.id: r for r in Route.objects.all()}
    stops = {s.id: s for s in Stop.objects.all()}
    if from_id not in stops or to_id not in stops:
        return {'error': 'Invalid stop id'}

    rs_by_route = {}
    nodes_by_stop = {}
    for rs in RouteStop.objects.order_by('order'):
        if excl_id and rs.route_id == excl_id:
            continue
        rs_by_route.setdefault(rs.route_id, []).append(rs)
        nodes_by_stop.setdefault(rs.stop_id, []).append((rs.stop_id, rs.route_id))

    adj = {}
    for r_id, r_stops in rs_by_route.items():
        r = routes[r_id]
        tf = max(r.traffic_factor, getattr(r, 'predicted_factor', r.traffic_factor))
        for idx in range(len(r_stops) - 1):
            u = (r_stops[idx].stop_id, r_id)
            v = (r_stops[idx + 1].stop_id, r_id)
            w = r_stops[idx + 1].base_minutes_from_prev * tf
            adj.setdefault(u, []).append((v, w))

    for s_id, s_nodes in nodes_by_stop.items():
        if len(s_nodes) > 1:
            for u in s_nodes:
                for v in s_nodes:
                    if u != v:
                        adj.setdefault(u, []).append((v, 4.0))

    dist = {}
    prev = {}
    pq = []
    for u in nodes_by_stop.get(from_id, []):
        dist[u] = 3.0
        prev[u] = None
        heapq.heappush(pq, (3.0, u))

    target_node = None
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist.get(u, float('inf')):
            continue
        if u[0] == to_id:
            target_node = u
            break
        for v, w in adj.get(u, []):
            nd = d + w
            if nd < dist.get(v, float('inf')):
                dist[v] = nd
                prev[v] = u
                heapq.heappush(pq, (nd, v))

    if target_node is None:
        return {'error': 'No route'}

    path = []
    cur = target_node
    while cur is not None:
        path.append(cur)
        cur = prev.get(cur)
    path.reverse()

    legs = []
    for i in range(len(path) - 1):
        u, v = path[i], path[i + 1]
        if u[1] != v[1]:
            continue
        w = dist[v] - dist[u]
        r_num = routes[u[1]].route_number
        if legs and legs[-1]['route_number'] == r_num:
            legs[-1]['to'] = stops[v[0]].name
            legs[-1]['to_id'] = v[0]
            legs[-1]['stops'] += 1
            legs[-1]['minutes'] = round(legs[-1]['minutes'] + w, 1)
        else:
            legs.append({
                'route_number': r_num,
                'color_hex': routes[u[1]].color_hex,
                'from': stops[u[0]].name,
                'from_id': u[0],
                'to': stops[v[0]].name,
                'to_id': v[0],
                'stops': 1,
                'minutes': round(w, 1),
            })

    return {
        'total_min': round(dist[target_node], 1),
        'transfers': max(0, len(legs) - 1),
        'legs': legs,
    }
