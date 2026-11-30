from datetime import timedelta
from unittest.mock import patch
from django.test import TestCase, Client
from django.contrib.auth.models import User
from django.core.management import call_command
from django.utils import timezone
from transit.models import UserProfile, Stop, Route, RouteStop, Bus, TelemetryLog, EmergencyAlert, SimulationState, IoTDevice, KPILog, Decision, Incident, PredictionLog, LearnedBias
from transit.forms import RegisterForm
from transit import services, optimizer, ai_engine

class MetroPulseTests(TestCase):
    def setUp(self):
        self.client = Client()
        self.stop = Stop.objects.create(name="Central", code="STP-01", latitude=12.97, longitude=77.59, waiting_passengers=5, kiosk_online=True)
        self.route = Route.objects.create(route_number="402-EXP", name="Tech Exp", color_hex="#2563EB", traffic_factor=1.0)
        self.rs = RouteStop.objects.create(route=self.route, stop=self.stop, order=1, base_minutes_from_prev=3.0)
        self.bus = Bus.objects.create(vehicle_id="BUS-101", route=self.route, capacity=50, current_passengers=20, current_stop_order=1)

        self.passenger = User.objects.create_user(username="pax_test", password="password123")
        UserProfile.objects.create(user=self.passenger, role="PASSENGER")

        self.driver = User.objects.create_user(username="drv_test", password="password123")
        UserProfile.objects.create(user=self.driver, role="DRIVER", assigned_bus=self.bus)

        self.admin = User.objects.create_superuser(username="adm_test", password="password123")
        UserProfile.objects.create(user=self.admin, role="ADMIN")

    def test_role_redirects(self):
        self.client.login(username="pax_test", password="password123")
        res = self.client.get('/')
        self.assertRedirects(res, '/passenger/kiosk/')
        res = self.client.get('/driver/cockpit/')
        self.assertRedirects(res, '/passenger/kiosk/')

        self.client.login(username="drv_test", password="password123")
        res = self.client.get('/')
        self.assertRedirects(res, '/driver/cockpit/')

        self.client.login(username="adm_test", password="password123")
        res = self.client.get('/')
        self.assertRedirects(res, '/control/simulator/')

    def test_admin_not_self_registrable(self):
        form = RegisterForm(data={'username': 'hacker', 'password': 'ComplexPassword123!', 'role': 'ADMIN'})
        self.assertFalse(form.is_valid())
        self.assertIn('role', form.errors)

    def test_check_in_503_offline(self):
        self.stop.kiosk_online = False
        self.stop.save()
        self.client.login(username="pax_test", password="password123")
        res = self.client.post('/api/check-in/', {'stop_id': self.stop.id, 'action': 'join'}, content_type='application/json')
        self.assertEqual(res.status_code, 503)

    def test_check_in_409_duplicate(self):
        self.client.login(username="pax_test", password="password123")
        res1 = self.client.post('/api/check-in/', {'stop_id': self.stop.id, 'action': 'join'}, content_type='application/json')
        self.assertEqual(res1.status_code, 200)
        res2 = self.client.post('/api/check-in/', {'stop_id': self.stop.id, 'action': 'join'}, content_type='application/json')
        self.assertEqual(res2.status_code, 409)

    def test_sos_duplicate_guard(self):
        self.client.login(username="pax_test", password="password123")
        res1 = self.client.post('/api/sos/', {'stop_id': self.stop.id, 'alert_type': 'Medical'}, content_type='application/json')
        self.assertEqual(res1.status_code, 200)
        res2 = self.client.post('/api/sos/', {'stop_id': self.stop.id, 'alert_type': 'Medical'}, content_type='application/json')
        self.assertEqual(res2.status_code, 429)

    def test_driver_403_another_bus(self):
        other_bus = Bus.objects.create(vehicle_id="BUS-999", route=self.route, capacity=50)
        self.client.login(username="drv_test", password="password123")
        res = self.client.post('/api/driver-update/', {'bus_id': other_bus.id, 'action': 'board', 'delta': 1}, content_type='application/json')
        self.assertEqual(res.status_code, 403)

    def test_driver_409_full_and_empty(self):
        self.client.login(username="drv_test", password="password123")
        self.bus.current_passengers = 50
        self.bus.save()
        res = self.client.post('/api/driver-update/', {'bus_id': self.bus.id, 'action': 'board', 'delta': 1}, content_type='application/json')
        self.assertEqual(res.status_code, 409)

        self.bus.current_passengers = 0
        self.bus.save()
        res = self.client.post('/api/driver-update/', {'bus_id': self.bus.id, 'action': 'alight', 'delta': 1}, content_type='application/json')
        self.assertEqual(res.status_code, 409)

    def test_tick_rate_limit(self):
        sim = SimulationState.get_solo()
        sim.is_running = True
        sim.last_tick_at = timezone.now()
        sim.save()
        res = services.run_tick(steps=1)
        self.assertFalse(res['ok'])
        self.assertIn('Rate limit', res['error'])

    def test_telemetry_cap_6000(self):
        sim = SimulationState.get_solo()
        sim.is_running = True
        sim.last_tick_at = timezone.now() - timedelta(seconds=5)
        sim.save()
        # Seed 6005 telemetry logs
        logs = [TelemetryLog(bus=self.bus, stop=self.stop, passenger_count=20, actual_travel_mins=3.0, hour_of_day=12) for _ in range(6005)]
        TelemetryLog.objects.bulk_create(logs)
        self.assertGreater(TelemetryLog.objects.count(), 6000)
        services.run_tick(steps=1)
        self.assertLessEqual(TelemetryLog.objects.count(), 6000)

    def test_prediction_example(self):
        res = services.predict(self.bus, self.stop, projected=40, history=30, samples=3)
        self.assertEqual(res['predicted'], 37.75)

    def test_seed_counts(self):
        call_command('seed_transit', reset=True)
        self.assertEqual(Stop.objects.count(), 17)
        self.assertEqual(Route.objects.count(), 3)
        self.assertEqual(Bus.objects.count(), 8)
        self.assertEqual(User.objects.filter(username__in=['passenger_demo', 'driver_demo', 'admin_demo']).count(), 3)
        self.assertEqual(TelemetryLog.objects.count(), 150)

    def test_sos_requires_auth(self):
        res = self.client.post('/api/sos/', {'stop_id': self.stop.id, 'alert_type': 'Medical'}, content_type='application/json')
        self.assertEqual(res.status_code, 401)

    def test_custom_404_and_favicon(self):
        res = self.client.get('/nonexistent-page-xyz/')
        self.assertEqual(res.status_code, 404)
        self.assertContains(res, 'Go to home', status_code=404)
        self.assertContains(res, 'data:image/svg+xml', status_code=404)

    def test_last_updated_present(self):
        self.client.login(username="pax_test", password="password123")
        res = self.client.get('/passenger/kiosk/')
        self.assertContains(res, 'id="last-updated"')

    def test_reset_demo_admin_only(self):
        self.client.login(username="pax_test", password="password123")
        res = self.client.post('/api/control/', {'action': 'reset_demo'}, content_type='application/json')
        self.assertEqual(res.status_code, 403)
        self.client.login(username="adm_test", password="password123")
        res = self.client.post('/api/control/', {'action': 'reset_demo'}, content_type='application/json')
        self.assertEqual(res.status_code, 200)
        self.assertEqual(Stop.objects.count(), 17)

    def test_demo_state_command(self):
        call_command('demo_state')
        self.assertGreaterEqual(SimulationState.get_solo().tick_count, 40)
        self.assertTrue(EmergencyAlert.objects.filter(resolved=False).exists())

    def test_iot_seed_and_ticks(self):
        call_command('seed_transit', reset=True)
        self.assertEqual(IoTDevice.objects.count(), 37)
        d = IoTDevice.objects.first()
        d.offline_until_tick = 999
        d.save()
        services.run_tick(steps=20)
        d.refresh_from_db()
        self.assertFalse(d.online)
        for dev in IoTDevice.objects.exclude(id=d.id):
            self.assertIsNotNone(dev.last_seen)

    def test_auto_traffic_and_signals(self):
        call_command('seed_transit', reset=True)
        sim = SimulationState.get_solo()
        sim.auto_traffic = True
        sim.save()
        Route.objects.update(traffic_factor=1.1)
        with patch('transit.optimizer.timezone.localtime') as mock_lt:
            mock_lt.return_value.hour = 8
            services.run_tick(steps=10)
        for r in Route.objects.all():
            self.assertGreater(r.traffic_factor, 1.1)
            self.assertLessEqual(r.traffic_factor, 2.5)

        b1 = Bus.objects.get(vehicle_id='BUS-101')
        b1.current_stop_order = 1
        b1.segment_progress = 0.0
        b1.hold_ticks = 2
        b1.save()
        SimulationState.objects.filter(pk=1).update(last_tick_at=timezone.now() - timedelta(seconds=5))
        services.run_tick(steps=1)
        b1.refresh_from_db()
        self.assertEqual(b1.segment_progress, 0.0)
        self.assertEqual(b1.hold_ticks, 1)

        b1.hold_ticks = 0
        b1.segment_progress = 0.0
        b1.priority_ticks = 3
        b1.save()
        b2 = Bus.objects.get(vehicle_id='BUS-102')
        b2.current_stop_order = 1
        b2.segment_progress = 0.0
        b2.priority_ticks = 0
        b2.save()
        SimulationState.objects.filter(pk=1).update(last_tick_at=timezone.now() - timedelta(seconds=5))
        with patch('transit.services.random.uniform', return_value=1.0):
            services.run_tick(steps=1)
        b1.refresh_from_db()
        b2.refresh_from_db()
        self.assertGreater(b1.segment_progress, b2.segment_progress)

    def test_optimizer_recommendations_and_auto(self):
        call_command('seed_transit', reset=True)
        b1 = Bus.objects.get(vehicle_id='BUS-101')
        b2 = Bus.objects.get(vehicle_id='BUS-102')
        b3 = Bus.objects.get(vehicle_id='BUS-103')
        b1.current_stop_order, b1.segment_progress, b1.current_passengers, b1.status = 3, 10.0, 25, 'ON_TIME'
        b2.current_stop_order, b2.segment_progress, b2.current_passengers, b2.status = 3, 30.0, 25, 'ON_TIME'
        b3.current_stop_order, b3.segment_progress, b3.current_passengers, b3.status = 7, 0.0, 45, 'DELAYED'
        b1.save(); b2.save(); b3.save()
        recs = optimizer.recommend()
        hold_rec = next((r for r in recs if r['type'] == 'hold' and r['bus'] == 'BUS-101'), None)
        self.assertIsNotNone(hold_rec)
        optimizer.apply(hold_rec)
        b1.refresh_from_db()
        self.assertGreater(b1.hold_ticks, 0)
        self.assertTrue(any(r['type'] == 'priority' and r['bus'] == 'BUS-103' for r in recs))

        # High demand on 402-EXP vs empty 215-LNK -> MOVE rec
        r1 = Route.objects.get(route_number='402-EXP')
        for rs in r1.route_stops.all():
            rs.stop.waiting_passengers = 40
            rs.stop.save()
        Bus.objects.filter(route=r1).update(current_passengers=50)
        r2 = Route.objects.get(route_number='215-LNK')
        for rs in r2.route_stops.all():
            rs.stop.waiting_passengers = 0
            rs.stop.save()
        Bus.objects.filter(route=r2).update(current_passengers=0, hold_ticks=0)
        recs2 = optimizer.recommend()
        move_rec = next((r for r in recs2 if r['type'] == 'move'), None)
        self.assertIsNotNone(move_rec)

    def test_kpi_benchmark_and_cap(self):
        call_command('seed_transit', reset=True)
        sim = SimulationState.get_solo()
        sim.ai_mode = 'OFF'
        sim.save()
        services.run_tick(steps=100)
        sim.ai_mode = 'AUTO'
        sim.save()
        services.run_tick(steps=100)
        self.assertGreaterEqual(KPILog.objects.count(), 200)
        st = services.live_state(self.admin, scope='control')
        self.assertIn('on', st['kpi']['compare'])
        self.assertIn('off', st['kpi']['compare'])

        KPILog.objects.bulk_create([KPILog(tick=i, bunching_index=0.1, load_stddev=5.0, avg_delay=0.1, optimizer_on=False) for i in range(450)])
        SimulationState.objects.filter(pk=1).update(last_tick_at=timezone.now() - timedelta(seconds=5))
        services.run_tick(steps=1)
        self.assertLessEqual(KPILog.objects.count(), 600)

    def test_dijkstra_trip_planner(self):
        call_command('seed_transit', reset=True)
        s1 = Stop.objects.get(code='STP-01')
        s2 = Stop.objects.get(code='STP-03')
        s_far = Stop.objects.get(code='STP-06')
        res_same = optimizer.plan_trip(s1.id, s2.id)
        self.assertEqual(res_same['transfers'], 0)
        self.assertEqual(len(res_same['legs']), 1)

        res_xfer = optimizer.plan_trip(s1.id, s_far.id)
        self.assertGreaterEqual(res_xfer['transfers'], 1)
        self.assertGreater(res_xfer['total_min'], 10.0)

        Route.objects.filter(route_number='402-EXP').update(traffic_factor=2.5)
        res_slow = optimizer.plan_trip(s1.id, s2.id)
        self.assertGreater(res_slow['total_min'], res_same['total_min'])

        self.assertIn('error', optimizer.plan_trip(s1.id, s1.id))
        self.client.login(username='pax_test', password='password123')
        api_res = self.client.get(f'/api/plan-trip/?from={s1.id}&to={s2.id}')
        self.assertEqual(api_res.status_code, 200)
        self.assertEqual(self.client.get(f'/api/plan-trip/?from={s1.id}&to={s1.id}').status_code, 400)

    def test_ai_cycle_modes_and_eval(self):
        call_command('seed_transit', reset=True)
        b1 = Bus.objects.get(vehicle_id='BUS-101')
        b2 = Bus.objects.get(vehicle_id='BUS-102')
        b1.current_stop_order, b1.segment_progress, b1.current_passengers, b1.status = 3, 10.0, 25, 'ON_TIME'
        b2.current_stop_order, b2.segment_progress, b2.current_passengers, b2.status = 3, 30.0, 25, 'ON_TIME'
        b1.save(); b2.save()
        sim = SimulationState.get_solo()
        sim.ai_mode = 'OFF'
        sim.save()
        ai_engine.run_cycle(sim, 5)
        self.assertEqual(Decision.objects.count(), 0)

        sim.ai_mode = 'ADVISE'
        sim.save()
        ai_engine.run_cycle(sim, 5)
        self.assertTrue(Decision.objects.filter(kind='HOLD', subject='BUS-101', status='PROPOSED').exists())
        b1.refresh_from_db()
        self.assertEqual(b1.hold_ticks, 0)

        # Duplicate within 15 ticks skipped
        c_before = Decision.objects.filter(kind='HOLD', subject='BUS-101').count()
        ai_engine.run_cycle(sim, 10)
        self.assertEqual(Decision.objects.filter(kind='HOLD', subject='BUS-101').count(), c_before)

        # AUTO applies HOLD and evaluates after 10 ticks
        Decision.objects.all().delete()
        sim.ai_mode = 'AUTO'
        sim.save()
        ai_engine.run_cycle(sim, 25)
        d = Decision.objects.get(kind='HOLD', subject='BUS-101')
        self.assertEqual(d.status, 'AUTO_APPLIED')
        b1.refresh_from_db()
        self.assertGreater(b1.hold_ticks, 0)
        ai_engine.run_cycle(sim, 35)
        d.refresh_from_db()
        self.assertIsNotNone(d.improved)

    def test_incident_detection(self):
        call_command('seed_transit', reset=True)
        b1 = Bus.objects.get(vehicle_id='BUS-101')
        b1.segment_ticks = 99
        b1.stall_ticks = 3
        b1.status = 'BREAKDOWN'
        b1.save()
        ctx = ai_engine._build_ctx()
        ai_engine.detect_incidents(ctx, 5)
        self.assertTrue(Incident.objects.filter(bus=b1, kind='BREAKDOWN', severity=3, resolved=False).exists())

        b1.status = 'ON_TIME'
        b1.save()
        ctx = ai_engine._build_ctx()
        ai_engine.detect_incidents(ctx, 10)
        self.assertFalse(Incident.objects.filter(bus=b1, kind='BREAKDOWN', resolved=False).exists())
        self.assertTrue(Incident.objects.filter(bus=b1, kind='SLOW_SEGMENT', severity=3, resolved=False).exists())
        self.assertTrue(Incident.objects.filter(bus=b1, kind='STALLED', severity=3, resolved=False).exists())
        # No duplicate open incident per kind
        ai_engine.detect_incidents(ctx, 15)
        self.assertEqual(Incident.objects.filter(bus=b1, kind='STALLED', resolved=False).count(), 1)

    def test_smart_crowd_distribution(self):
        r = self.route
        s = self.stop
        b_full = self.bus
        b_full.current_passengers = 48
        b_full.save()
        b_mid = Bus.objects.create(vehicle_id="BUS-202", route=r, capacity=50, current_passengers=21, current_stop_order=1, segment_progress=0.0)
        b_low = Bus.objects.create(vehicle_id="BUS-203", route=r, capacity=50, current_passengers=19, current_stop_order=1, segment_progress=0.0)
        TelemetryLog.objects.all().delete()

        for i in range(5):
            u = User.objects.create_user(username=f"p{i}", password="p")
            UserProfile.objects.create(user=u, role="PASSENGER")
            c = Client()
            c.login(username=f"p{i}", password="p")
            res = c.post('/api/check-in/', {'stop_id': s.id, 'action': 'join'}, content_type='application/json')
            self.assertEqual(res.status_code, 200)
        s.refresh_from_db()
        self.assertEqual(s.assigned.get('BUS-101', 0), 0)
        self.assertGreater(s.assigned.get('BUS-202', 0), 0)
        self.assertGreater(s.assigned.get('BUS-203', 0), 0)

        # Leave reduces assigned
        c0 = Client()
        c0.login(username="p0", password="p")
        c0.post('/api/check-in/', {'stop_id': s.id, 'action': 'join'}, content_type='application/json')
        tot_before = sum(Stop.objects.get(id=s.id).assigned.values())
        c0.post('/api/check-in/', {'stop_id': s.id, 'action': 'leave'}, content_type='application/json')
        tot_after = sum(Stop.objects.get(id=s.id).assigned.values())
        self.assertLessEqual(tot_after, tot_before)

    def test_autonomous_bus_allocation(self):
        call_command('seed_transit', reset=True)
        r1 = Route.objects.get(route_number='402-EXP')
        r2 = Route.objects.get(route_number='215-LNK')
        for rs in r1.route_stops.all():
            rs.stop.waiting_passengers = 20
            rs.stop.save()
        Bus.objects.filter(route=r1).update(current_passengers=50)
        for rs in r2.route_stops.all():
            rs.stop.waiting_passengers = 2
            rs.stop.save()
        Bus.objects.filter(route=r2).update(current_passengers=5, hold_ticks=0)
        recs = optimizer.allocate()
        self.assertEqual(len(recs), 1)
        self.assertEqual(recs[0]['type'], 'move')

        # AUTO applies move only once per 30 ticks
        sim = SimulationState.get_solo()
        sim.ai_mode = 'AUTO'
        sim.save()
        ai_engine.run_cycle(sim, 5)
        self.assertEqual(Decision.objects.filter(kind='MOVE', status='AUTO_APPLIED').count(), 1)
        ai_engine.run_cycle(sim, 20)
        self.assertEqual(Decision.objects.filter(kind='MOVE', status='AUTO_APPLIED').count(), 1)

    def test_predictive_congestion_and_alt_route(self):
        call_command('seed_transit', reset=True)
        r = Route.objects.get(route_number='402-EXP')
        r.traffic_factor = 1.85
        r.ema_factor = 1.5
        r.save()
        ctx = ai_engine._build_ctx()
        props = ai_engine.forecast_congestion(ctx, 5)
        r.refresh_from_db()
        self.assertGreaterEqual(r.predicted_factor, 1.8)
        self.assertGreater(r.slope, 0.03)
        self.assertTrue(any(p['kind'] == 'CONGESTION' and p['subject'] == '402-EXP' for p in props))

        # Excluded route never used
        s1 = Stop.objects.get(code='STP-01')
        s4 = Stop.objects.get(code='STP-04')
        alt = optimizer.plan_trip(s1.id, s4.id, exclude_route_id=r.id)
        if 'legs' in alt:
            self.assertFalse(any(l['route_number'] == '402-EXP' for l in alt['legs']))

        st = services.live_state(self.passenger, stop_id=s1.id)
        self.assertTrue(len(st['stop_focus']['congestion']) >= 1)

    def test_sos_triage_and_escalation(self):
        call_command('seed_transit', reset=True)
        s_hub = Stop.objects.get(code='STP-01')
        s_reg = Stop.objects.get(code='STP-02')
        a_str = EmergencyAlert.objects.create(stop=s_reg, alert_type='Stranded')
        ai_engine.triage(a_str, tick=0)
        a_med = EmergencyAlert.objects.create(stop=s_hub, alert_type='Medical')
        ai_engine.triage(a_med, tick=0)
        self.assertGreater(a_med.priority, a_str.priority)
        self.assertEqual(a_med.severity, 4)
        self.assertIsNotNone(a_med.assigned_bus)

        ctx = ai_engine._build_ctx()
        props = ai_engine._triage_cycle(ctx, 10)
        a_med.refresh_from_db()
        self.assertTrue(a_med.escalated)
        self.assertEqual(len(props), 2)

    def test_self_learning_prediction(self):
        call_command('seed_transit', reset=True)
        b = Bus.objects.get(vehicle_id='BUS-101')
        s = Stop.objects.get(code='STP-01')
        base_pred = services.predict(b, s, apply_bias=True)
        self.assertNotIn('learned', base_pred)

        hr = timezone.localtime().hour
        for i in range(10):
            PredictionLog.objects.create(bus=b, stop=s, predicted_pct=40.0, hour=hr, tick=i)
            ai_engine.learn_from_arrival(b, s, 50.0)
        lb = LearnedBias.objects.get(key=f"{s.id}:{hr}")
        self.assertGreater(lb.bias, 6.0)
        learned_pred = services.predict(b, s, apply_bias=True)
        self.assertTrue(learned_pred.get('learned'))
        self.assertLessEqual(abs(learned_pred.get('correction', 0)), 15.0)

        PredictionLog.objects.bulk_create([PredictionLog(bus=b, stop=s, predicted_pct=30.0, hour=hr, tick=i) for i in range(1520)])
        ai_engine._log_predictions(ai_engine._build_ctx(), 999)
        self.assertLessEqual(PredictionLog.objects.count(), 1500)
