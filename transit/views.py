import os
import json
from datetime import timedelta
from functools import wraps
from django.shortcuts import render, redirect
from django.contrib.auth import authenticate, login as auth_login, logout as auth_logout
from django.contrib.auth.models import User
from django.http import JsonResponse
from django.core.management import call_command
from django.utils import timezone
from django.views.decorators.http import require_POST, require_GET
from transit.models import Stop, Route, Bus, EmergencyAlert, SimulationState, Decision
from transit.forms import RegisterForm
from transit import services, optimizer, ai_engine

def role_redirect(user):
    if not user.is_authenticated:
        return redirect('login')
    profile = getattr(user, 'profile', None)
    role = profile.role if profile else ('ADMIN' if user.is_superuser else 'PASSENGER')
    if role == 'ADMIN':
        return redirect('simulator')
    elif role == 'DRIVER':
        return redirect('driver_cockpit')
    return redirect('passenger_kiosk')

def role_required(allowed_roles):
    def decorator(view_func):
        @wraps(view_func)
        def _wrapped(request, *args, **kwargs):
            if not request.user.is_authenticated:
                return redirect('login')
            profile = getattr(request.user, 'profile', None)
            role = profile.role if profile else ('ADMIN' if request.user.is_superuser else 'PASSENGER')
            if role == 'ADMIN' or role in allowed_roles:
                return view_func(request, *args, **kwargs)
            return role_redirect(request.user)
        return _wrapped
    return decorator

def check_sim_access(user):
    if not user.is_authenticated:
        return False
    if os.environ.get('METROPULSE_SIMULATOR_OPEN_TO_ALL') == '1':
        return True
    profile = getattr(user, 'profile', None)
    return profile and profile.role == 'ADMIN' or user.is_superuser

def parse_body(request):
    try:
        return json.loads(request.body.decode('utf-8')) if request.body else {}
    except Exception:
        return {}

def root_view(request):
    return role_redirect(request.user)

def guide_view(request):
    return render(request, 'transit/guide.html')

def login_register_view(request):
    if request.user.is_authenticated:
        return role_redirect(request.user)

    reg_form = RegisterForm()
    error = None

    if request.method == 'POST':
        action = request.POST.get('action')
        if action == 'login':
            uname = request.POST.get('username')
            pword = request.POST.get('password')
            user = authenticate(request, username=uname, password=pword)
            if user:
                auth_login(request, user)
                return role_redirect(user)
            error = "Invalid username or password."
        elif action == 'register':
            reg_form = RegisterForm(request.POST)
            if reg_form.is_valid():
                user = reg_form.save()
                auth_login(request, user)
                return role_redirect(user)

    demo_mode = os.environ.get('METROPULSE_DEMO_MODE') == '1'
    return render(request, 'transit/login.html', {
        'reg_form': reg_form,
        'error': error,
        'demo_mode': demo_mode
    })

@require_POST
def demo_login_view(request):
    if os.environ.get('METROPULSE_DEMO_MODE') != '1':
        return JsonResponse({'ok': False, 'error': 'Demo mode disabled'}, status=403)
    target = request.POST.get('username')
    if target in ['passenger_demo', 'driver_demo', 'admin_demo']:
        user = User.objects.filter(username=target).first()
        if user:
            auth_login(request, user)
            return role_redirect(user)
    return redirect('login')

@require_POST
def logout_view(request):
    auth_logout(request)
    return redirect('login')

@role_required(['PASSENGER'])
def passenger_kiosk_view(request):
    return render(request, 'transit/passenger_kiosk.html', {
        'user': request.user,
        'role': 'PASSENGER'
    })

@role_required(['DRIVER'])
def driver_cockpit_view(request):
    profile = getattr(request.user, 'profile', None)
    bus = profile.assigned_bus if profile else None
    if (not bus or (profile and profile.role == 'ADMIN')) and request.GET.get('bus'):
        bus = Bus.objects.filter(id=request.GET.get('bus')).first()
    return render(request, 'transit/driver_cockpit.html', {
        'user': request.user,
        'bus': bus,
        'role': profile.role if profile else 'DRIVER'
    })

@role_required(['ADMIN'])
def simulator_view(request):
    return render(request, 'transit/simulator.html', {
        'user': request.user,
        'role': 'ADMIN'
    })

# API VIEWS

@require_GET
def health_api(request):
    return JsonResponse({'ok': True, 'status': 'healthy'})

@require_GET
def live_state_api(request):
    if not request.user.is_authenticated:
        return JsonResponse({'ok': False, 'error': 'Unauthorized'}, status=401)
    stop_id = request.GET.get('stop_id') or request.GET.get('stop')
    bus_id = request.GET.get('bus_id') or request.GET.get('bus')
    scope = request.GET.get('scope')
    state = services.live_state(request.user, stop_id=stop_id, bus_id=bus_id, scope=scope)
    return JsonResponse({'ok': True, 'state': state})

@require_POST
def simulate_tick_api(request):
    if not check_sim_access(request.user):
        return JsonResponse({'ok': False, 'error': 'Forbidden'}, status=403)
    body = parse_body(request)
    steps = max(1, min(100, int(body.get('steps', 1))))
    res = services.run_tick(steps=steps)
    status_code = 200 if res.get('ok') else 429
    return JsonResponse(res, status=status_code)

@require_POST
def control_api(request):
    if not check_sim_access(request.user):
        return JsonResponse({'ok': False, 'error': 'Forbidden'}, status=403)
    body = parse_body(request)
    action = body.get('action')

    if action == 'set_traffic':
        route_id = body.get('route_id')
        factor = max(1.0, min(2.5, float(body.get('factor', 1.0))))
        route = Route.objects.filter(id=route_id).first()
        if not route:
            return JsonResponse({'ok': False, 'error': 'Route not found'}, status=404)
        route.traffic_factor = factor
        route.save(update_fields=['traffic_factor'])
        return JsonResponse({'ok': True, 'traffic_factor': factor})

    elif action == 'surge':
        bus_id = body.get('bus_id')
        bus = Bus.objects.filter(id=bus_id).first()
        if not bus:
            return JsonResponse({'ok': False, 'error': 'Bus not found'}, status=404)
        bus.current_passengers = min(bus.capacity, bus.current_passengers + 20)
        bus.save(update_fields=['current_passengers'])
        return JsonResponse({'ok': True, 'current_passengers': bus.current_passengers})

    elif action == 'set_bus_status':
        bus_id = body.get('bus_id')
        status = body.get('status')
        if status not in ['ON_TIME', 'DELAYED', 'BREAKDOWN']:
            return JsonResponse({'ok': False, 'error': 'Invalid status'}, status=400)
        bus = Bus.objects.filter(id=bus_id).first()
        if not bus:
            return JsonResponse({'ok': False, 'error': 'Bus not found'}, status=404)
        bus.status = status
        bus.save(update_fields=['status'])
        return JsonResponse({'ok': True, 'status': status})

    elif action == 'resolve_alert':
        alert_id = body.get('alert_id')
        now = timezone.now()
        if alert_id == 'all':
            EmergencyAlert.objects.filter(resolved=False).update(resolved=True, resolved_at=now)
        else:
            EmergencyAlert.objects.filter(id=alert_id).update(resolved=True, resolved_at=now)
        return JsonResponse({'ok': True})

    elif action == 'toggle_kiosk':
        stop_id = body.get('stop_id')
        stop = Stop.objects.filter(id=stop_id).first()
        if not stop:
            return JsonResponse({'ok': False, 'error': 'Stop not found'}, status=404)
        stop.kiosk_online = not stop.kiosk_online
        stop.save(update_fields=['kiosk_online'])
        return JsonResponse({'ok': True, 'kiosk_online': stop.kiosk_online})

    elif action == 'set_running':
        is_running = bool(body.get('is_running', True))
        sim = SimulationState.get_solo()
        sim.is_running = is_running
        sim.save(update_fields=['is_running'])
        return JsonResponse({'ok': True, 'is_running': is_running})

    elif action == 'reset_demo':
        profile = getattr(request.user, 'profile', None)
        if not (request.user.is_superuser or (profile and profile.role == 'ADMIN')):
            return JsonResponse({'ok': False, 'error': 'Admin only'}, status=403)
        call_command('seed_transit', reset=True)
        return JsonResponse({'ok': True})

    elif action == 'set_auto':
        name = body.get('name')
        if name != 'auto_traffic':
            return JsonResponse({'ok': False, 'error': 'Invalid setting name'}, status=400)
        val = bool(body.get('value', False))
        sim = SimulationState.get_solo()
        sim.auto_traffic = val
        sim.save(update_fields=['auto_traffic'])
        return JsonResponse({'ok': True, 'auto_traffic': val})

    elif action == 'set_mode':
        val = body.get('value')
        if val not in ('OFF', 'ADVISE', 'AUTO'):
            return JsonResponse({'ok': False, 'error': 'Invalid AI mode'}, status=400)
        sim = SimulationState.get_solo()
        sim.ai_mode = val
        sim.save(update_fields=['ai_mode'])
        return JsonResponse({'ok': True, 'ai_mode': val})

    elif action == 'apply_decision':
        d = Decision.objects.filter(id=body.get('id')).first()
        if not d:
            return JsonResponse({'ok': False, 'error': 'Decision not found'}, status=404)
        optimizer.apply(d.action)
        d.status = 'APPLIED'
        d.save(update_fields=['status'])
        return JsonResponse({'ok': True, 'id': d.id})

    elif action == 'dismiss_decision':
        d = Decision.objects.filter(id=body.get('id')).first()
        if not d:
            return JsonResponse({'ok': False, 'error': 'Decision not found'}, status=404)
        d.status = 'DISMISSED'
        d.save(update_fields=['status'])
        return JsonResponse({'ok': True, 'id': d.id})

    elif action == 'benchmark':
        profile = getattr(request.user, 'profile', None)
        if not (request.user.is_superuser or (profile and profile.role == 'ADMIN')):
            return JsonResponse({'ok': False, 'error': 'Admin only'}, status=403)
        sim = SimulationState.get_solo()
        orig_mode = sim.ai_mode
        sim.auto_traffic = True
        for mode in ('OFF', 'AUTO'):
            sim.ai_mode = mode
            sim.save(update_fields=['auto_traffic', 'ai_mode'])
            services.run_tick(steps=100)
        sim.refresh_from_db()
        sim.ai_mode = orig_mode
        sim.save(update_fields=['ai_mode'])
        return JsonResponse({'ok': True})

    return JsonResponse({'ok': False, 'error': 'Unknown control action'}, status=400)

@require_POST
def check_in_api(request):
    if not request.user.is_authenticated:
        return JsonResponse({'ok': False, 'error': 'Unauthorized'}, status=401)
    profile = getattr(request.user, 'profile', None)
    role = profile.role if profile else ('ADMIN' if request.user.is_superuser else 'PASSENGER')
    if role not in ['PASSENGER', 'ADMIN']:
        return JsonResponse({'ok': False, 'error': 'Forbidden for non-passenger'}, status=403)

    body = parse_body(request)
    stop_id = body.get('stop_id')
    action = body.get('action', 'join')
    stop = Stop.objects.filter(id=stop_id).first() or Stop.objects.filter(code=stop_id).first()
    if not stop:
        return JsonResponse({'ok': False, 'error': 'Stop not found'}, status=404)

    if not stop.kiosk_online:
        return JsonResponse({'ok': False, 'error': 'Kiosk is currently offline'}, status=503)

    session_key = f"checkin_{stop.id}"
    last_checkin_ts = request.session.get(session_key)
    now_ts = timezone.now().timestamp()

    if action == 'join':
        if last_checkin_ts and (now_ts - last_checkin_ts) < 900:
            return JsonResponse({'ok': False, 'error': 'Already checked in within 15 minutes'}, status=409)
        request.session[session_key] = now_ts
        stop.waiting_passengers += 1
        stop.save(update_fields=['waiting_passengers'])

        serving_buses = Bus.objects.filter(route__route_stops__stop=stop).select_related('route')
        assigned_map = dict(stop.assigned or {})
        arrivals = []
        for b in serving_buses:
            b_eta = services.eta(b, stop)
            if b_eta is not None:
                pred = services.predict(b, stop)
                eff_pct = ((pred['predicted'] + assigned_map.get(b.vehicle_id, 0)) / b.capacity * 100.0) if b.capacity else 0.0
                arrivals.append({'bus': b, 'vehicle_id': b.vehicle_id, 'eta': b_eta, 'effective_pct': eff_pct, 'status': b.status})
        arrivals.sort(key=lambda a: a['eta'])

        chosen = None
        extra_wait = 0.0
        if arrivals:
            first = arrivals[0]
            if first['effective_pct'] <= 70.0:
                chosen = first
            else:
                cands = [a for a in arrivals if a['eta'] <= first['eta'] + 25.0 and a['status'] != 'BREAKDOWN']
                chosen = min(cands, key=lambda a: (a['effective_pct'], a['eta'])) if cands else first
            assigned_map[chosen['vehicle_id']] = assigned_map.get(chosen['vehicle_id'], 0) + 1
            stop.assigned = assigned_map
            stop.save(update_fields=['assigned'])
            checkins = request.session.get('checkins', {})
            checkins[str(stop.id)] = {'bus': chosen['vehicle_id']}
            request.session['checkins'] = checkins
            request.session.modified = True
            extra_wait = round(max(0.0, chosen['eta'] - first['eta']), 1)

        return JsonResponse({
            'ok': True,
            'action': action,
            'approaching_bus': chosen['vehicle_id'] if chosen else None,
            'recommended_bus': chosen['vehicle_id'] if chosen else None,
            'extra_wait_min': extra_wait,
            'waiting': stop.waiting_passengers
        })

    elif action == 'leave':
        stop.waiting_passengers = max(0, stop.waiting_passengers - 1)
        checkins = request.session.get('checkins', {})
        info = checkins.pop(str(stop.id), None)
        request.session['checkins'] = checkins
        request.session.pop(session_key, None)
        request.session.modified = True
        if info and info.get('bus') in (stop.assigned or {}):
            stop.assigned[info['bus']] = max(0, stop.assigned[info['bus']] - 1)
            stop.save(update_fields=['waiting_passengers', 'assigned'])
        else:
            stop.save(update_fields=['waiting_passengers'])

    return JsonResponse({
        'ok': True,
        'action': action,
        'approaching_bus': None,
        'waiting': stop.waiting_passengers
    })

@require_POST
def driver_update_api(request):
    if not request.user.is_authenticated:
        return JsonResponse({'ok': False, 'error': 'Unauthorized'}, status=401)
    body = parse_body(request)
    bus_id = body.get('bus_id') or request.GET.get('bus')
    profile = getattr(request.user, 'profile', None)
    is_admin = profile and profile.role == 'ADMIN' or request.user.is_superuser

    target_bus = None
    if bus_id:
        target_bus = Bus.objects.filter(id=bus_id).first() or Bus.objects.filter(vehicle_id=bus_id).first()
    elif profile and profile.assigned_bus:
        target_bus = profile.assigned_bus

    if not target_bus:
        return JsonResponse({'ok': False, 'error': 'No bus specified or assigned'}, status=404)

    if not is_admin and (not profile or profile.assigned_bus_id != target_bus.id):
        return JsonResponse({'ok': False, 'error': 'Forbidden: not your assigned bus'}, status=403)

    action = body.get('action')
    delta = int(body.get('delta', 1))

    if action == 'board':
        if target_bus.current_passengers >= target_bus.capacity:
            return JsonResponse({'ok': False, 'error': 'Bus is already at capacity'}, status=409)
        added = min(delta, target_bus.capacity - target_bus.current_passengers)
        target_bus.current_passengers += added
        target_bus.save(update_fields=['current_passengers'])
        # reduce waiting count at current stop
        rs = target_bus.route.route_stops.filter(order=target_bus.current_stop_order).select_related('stop').first()
        if rs and rs.stop:
            rs.stop.waiting_passengers = max(0, rs.stop.waiting_passengers - added)
            rs.stop.save(update_fields=['waiting_passengers'])
        return JsonResponse({'ok': True, 'current_passengers': target_bus.current_passengers})

    elif action == 'alight':
        if target_bus.current_passengers <= 0:
            return JsonResponse({'ok': False, 'error': 'Bus has no passengers to alight'}, status=409)
        removed = min(delta, target_bus.current_passengers)
        target_bus.current_passengers -= removed
        target_bus.save(update_fields=['current_passengers'])
        return JsonResponse({'ok': True, 'current_passengers': target_bus.current_passengers})

    elif action == 'set_status':
        status = body.get('status')
        if status not in ['ON_TIME', 'DELAYED', 'BREAKDOWN']:
            return JsonResponse({'ok': False, 'error': 'Invalid status'}, status=400)
        target_bus.status = status
        target_bus.save(update_fields=['status'])
        return JsonResponse({'ok': True, 'status': status})

    return JsonResponse({'ok': False, 'error': 'Unknown action'}, status=400)

@require_POST
def sos_api(request):
    if not request.user.is_authenticated:
        return JsonResponse({'ok': False, 'error': 'Unauthorized'}, status=401)
    body = parse_body(request)
    stop_id = body.get('stop_id')
    alert_type = body.get('alert_type')

    if alert_type not in ['Medical', 'Security', 'Stranded']:
        return JsonResponse({'ok': False, 'error': 'Invalid alert type'}, status=400)

    stop = Stop.objects.filter(id=stop_id).first() or Stop.objects.filter(code=stop_id).first()
    if not stop:
        return JsonResponse({'ok': False, 'error': 'Stop not found'}, status=404)

    # 45s duplicate guard per user/stop/type
    user = request.user if request.user.is_authenticated else None
    cutoff = timezone.now() - timedelta(seconds=45)
    dup_qs = EmergencyAlert.objects.filter(stop=stop, alert_type=alert_type, created_at__gte=cutoff, resolved=False)
    if user:
        dup_qs = dup_qs.filter(reported_by=user)
    if dup_qs.exists():
        return JsonResponse({'ok': False, 'error': 'Duplicate alert submitted recently'}, status=429)

    alert = EmergencyAlert.objects.create(
        stop=stop,
        reported_by=user,
        alert_type=alert_type
    )
    ai_engine.triage(alert)
    return JsonResponse({
        'ok': True,
        'alert_id': alert.id,
        'severity': alert.severity,
        'assigned_bus': alert.assigned_bus.vehicle_id if alert.assigned_bus else None,
        'response_eta': alert.response_eta
    })

@require_GET
def plan_trip_api(request):
    if not request.user.is_authenticated:
        return JsonResponse({'ok': False, 'error': 'Unauthorized'}, status=401)
    from_id = request.GET.get('from')
    to_id = request.GET.get('to')
    res = optimizer.plan_trip(from_id, to_id)
    if 'error' in res:
        return JsonResponse({'ok': False, 'error': res['error']}, status=400)
    return JsonResponse({'ok': True, 'plan': res})
