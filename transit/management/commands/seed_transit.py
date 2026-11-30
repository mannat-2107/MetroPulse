import random
from django.core.management.base import BaseCommand
from django.contrib.auth.models import User
from django.utils import timezone
from transit.models import UserProfile, Stop, Route, RouteStop, Bus, TelemetryLog, EmergencyAlert, SimulationState, IoTDevice, KPILog, Decision, Incident, PredictionLog, LearnedBias

class Command(BaseCommand):
    help = "Seed transit simulation data for MetroPulse"

    def add_arguments(self, parser):
        parser.add_argument('--reset', action='store_true', help='Wipe existing data before seeding')

    def handle(self, *args, **options):
        if options['reset']:
            Decision.objects.all().delete()
            Incident.objects.all().delete()
            PredictionLog.objects.all().delete()
            LearnedBias.objects.all().delete()
            IoTDevice.objects.all().delete()
            KPILog.objects.all().delete()
            TelemetryLog.objects.all().delete()
            EmergencyAlert.objects.all().delete()
            RouteStop.objects.all().delete()
            Bus.objects.all().delete()
            Route.objects.all().delete()
            Stop.objects.all().delete()
            UserProfile.objects.all().delete()
            User.objects.filter(username__in=['passenger_demo', 'driver_demo']).delete()
            User.objects.filter(username='admin_demo', is_superuser=False).delete()
            SimulationState.objects.all().delete()

        sim = SimulationState.get()
        sim.is_running = True
        sim.tick_count = 0
        sim.last_tick_at = timezone.now()
        sim.save()

        # 17 stops around Ludhiana, Punjab (30.9010 N, 75.8573 E), 4 hubs
        stops_data = [
            ("Clock Tower Central Hub", "STP-01", 30.9125, 75.8535, True),
            ("Railway Station Terminal", "STP-02", 30.9068, 75.8642, False),
            ("Dandi Swami Chowk", "STP-03", 30.9152, 75.8361, False),
            ("Ferozepur Road ISBT Hub", "STP-04", 30.8926, 75.8239, True),
            ("PAU Gate 1", "STP-05", 30.9018, 75.8115, False),
            ("Sarabha Nagar Market", "STP-06", 30.8872, 75.8102, False),
            ("Gill Road Interchange Hub", "STP-07", 30.8756, 75.8610, True),
            ("Model Town Gol Market", "STP-08", 30.8850, 75.8390, False),
            ("Samrala Chowk Hub", "STP-09", 30.9180, 75.8820, True),
            ("Cheema Chowk", "STP-10", 30.9055, 75.8810, False),
            ("Dholewal Chowk", "STP-11", 30.8912, 75.8750, False),
            ("Jalandhar Bypass", "STP-12", 30.9410, 75.8320, False),
            ("Salem Tabri", "STP-13", 30.9320, 75.8450, False),
            ("Dugri Phase 1", "STP-14", 30.8650, 75.8340, False),
            ("South City Grand", "STP-15", 30.9080, 75.7790, False),
            ("Chandigarh Road Focal Point", "STP-16", 30.9100, 75.9150, False),
            ("Sherpur Chowk", "STP-17", 30.8965, 75.8980, False),
        ]

        stop_objs = {}
        for name, code, lat, lng, is_hub in stops_data:
            stop, _ = Stop.objects.update_or_create(
                code=code,
                defaults={
                    'name': name,
                    'latitude': lat,
                    'longitude': lng,
                    'is_major_hub': is_hub,
                    'waiting_passengers': random.randint(8, 25) if is_hub else random.randint(2, 10),
                    'kiosk_online': True
                }
            )
            stop_objs[code] = stop

        # 3 routes: 402-EXP (red), 215-LNK (blue), 118-CTY (green)
        routes_config = [
            ("402-EXP", "Grand Trunk Express", "#DC2626", 1.1, [
                ("STP-01", 3.5), ("STP-02", 3.0), ("STP-03", 4.0),
                ("STP-04", 4.5), ("STP-08", 3.0), ("STP-07", 5.0),
                ("STP-11", 3.5), ("STP-09", 4.0), ("STP-10", 3.0)
            ]),
            ("215-LNK", "South-West Metro Link", "#2563EB", 1.0, [
                ("STP-04", 4.0), ("STP-05", 2.5), ("STP-06", 3.0),
                ("STP-14", 4.5), ("STP-07", 3.5), ("STP-08", 4.0),
                ("STP-01", 5.0), ("STP-12", 4.0)
            ]),
            ("118-CTY", "Orbital City Loop", "#059669", 1.2, [
                ("STP-09", 3.5), ("STP-16", 4.0), ("STP-17", 3.5),
                ("STP-10", 3.0), ("STP-11", 4.0), ("STP-07", 4.5),
                ("STP-01", 3.0), ("STP-13", 3.5), ("STP-15", 5.5),
                ("STP-04", 4.0)
            ])
        ]

        route_objs = {}
        for r_num, r_name, color, traffic, stops_list in routes_config:
            route, _ = Route.objects.update_or_create(
                route_number=r_num,
                defaults={'name': r_name, 'color_hex': color, 'traffic_factor': traffic}
            )
            route_objs[r_num] = route
            RouteStop.objects.filter(route=route).delete()
            for idx, (st_code, base_m) in enumerate(stops_list, start=1):
                RouteStop.objects.create(
                    route=route,
                    stop=stop_objs[st_code],
                    order=idx,
                    base_minutes_from_prev=base_m
                )

        # 8 buses BUS-101..BUS-108
        bus_data = [
            ("BUS-101", "402-EXP", 1, 25.0, 18, "ON_TIME", 32.0),
            ("BUS-102", "402-EXP", 4, 60.0, 34, "ON_TIME", 28.5),
            ("BUS-103", "402-EXP", 7, 10.0, 42, "DELAYED", 16.0),
            ("BUS-104", "215-LNK", 2, 45.0, 22, "ON_TIME", 35.0),
            ("BUS-105", "215-LNK", 5, 80.0, 15, "ON_TIME", 30.0),
            ("BUS-106", "215-LNK", 7, 30.0, 29, "ON_TIME", 24.0),
            ("BUS-107", "118-CTY", 3, 50.0, 38, "ON_TIME", 22.0),
            ("BUS-108", "118-CTY", 8, 15.0, 47, "DELAYED", 14.5),
        ]

        bus_objs = {}
        for v_id, r_num, cur_order, seg_prog, cur_pass, status, speed in bus_data:
            bus, _ = Bus.objects.update_or_create(
                vehicle_id=v_id,
                defaults={
                    'route': route_objs[r_num],
                    'capacity': 50,
                    'current_passengers': cur_pass,
                    'current_stop_order': cur_order,
                    'segment_progress': seg_prog,
                    'speed_kmh': speed,
                    'status': status
                }
            )
            bus_objs[v_id] = bus

        # Users passenger_demo, driver_demo, admin_demo
        users = [
            ('passenger_demo', 'PASSENGER', False, None),
            ('driver_demo', 'DRIVER', False, bus_objs.get('BUS-104')),
            ('admin_demo', 'ADMIN', True, None),
        ]
        for uname, role, is_super, assigned_bus in users:
            user = User.objects.filter(username=uname).first()
            if not user:
                user = User(username=uname)
            user.set_password('Metro@2025')
            user.is_staff = is_super
            user.is_superuser = is_super
            user.save()
            profile, _ = UserProfile.objects.get_or_create(user=user)
            profile.role = role
            profile.assigned_bus = assigned_bus
            profile.save()

        # Exactly 150 TelemetryLog rows
        TelemetryLog.objects.all().delete()
        curr_hour = timezone.localtime().hour
        prev_hour = (curr_hour - 1) % 24
        next_hour = (curr_hour + 1) % 24
        all_other_hours = [h for h in range(24) if h not in (curr_hour, prev_hour, next_hour)]

        all_buses = list(bus_objs.values())
        all_stops = list(stop_objs.values())
        logs = []

        # 48 in current hour
        for _ in range(48):
            logs.append(TelemetryLog(
                bus=random.choice(all_buses),
                stop=random.choice(all_stops),
                passenger_count=random.randint(15, 48),
                actual_travel_mins=round(random.uniform(2.5, 7.0), 1),
                hour_of_day=curr_hour
            ))

        # 12 in previous hour
        for _ in range(12):
            logs.append(TelemetryLog(
                bus=random.choice(all_buses),
                stop=random.choice(all_stops),
                passenger_count=random.randint(10, 45),
                actual_travel_mins=round(random.uniform(2.5, 6.5), 1),
                hour_of_day=prev_hour
            ))

        # 12 in next hour
        for _ in range(12):
            logs.append(TelemetryLog(
                bus=random.choice(all_buses),
                stop=random.choice(all_stops),
                passenger_count=random.randint(12, 46),
                actual_travel_mins=round(random.uniform(2.5, 6.8), 1),
                hour_of_day=next_hour
            ))

        # 78 spread over other hours
        for i in range(78):
            hr = all_other_hours[i % len(all_other_hours)]
            logs.append(TelemetryLog(
                bus=random.choice(all_buses),
                stop=random.choice(all_stops),
                passenger_count=random.randint(5, 45),
                actual_travel_mins=round(random.uniform(2.0, 7.5), 1),
                hour_of_day=hr
            ))

        TelemetryLog.objects.bulk_create(logs)

        IoTDevice.objects.all().delete()
        devices = []
        now = timezone.now()
        for b in all_buses:
            devices.append(IoTDevice(device_id=f"GPS-{b.vehicle_id}", kind='GPS', bus=b, last_seen=now, payload={'lat': 30.901, 'lng': 75.857, 'speed': b.speed_kmh}))
            devices.append(IoTDevice(device_id=f"CNT-{b.vehicle_id}", kind='COUNTER', bus=b, last_seen=now, payload={'onboard': b.current_passengers, 'capacity': b.capacity}))
        for s in all_stops:
            devices.append(IoTDevice(device_id=f"KSK-{s.code}", kind='KIOSK', stop=s, online=s.kiosk_online, last_seen=now, payload={'waiting': s.waiting_passengers, 'kiosk_online': s.kiosk_online}))
            if s.is_major_hub:
                devices.append(IoTDevice(device_id=f"SIG-{s.code}", kind='SIGNAL', stop=s, last_seen=now, payload={'phase': 'GREEN', 'phase_tick': 0}))
        IoTDevice.objects.bulk_create(devices)

        self.stdout.write(self.style.SUCCESS(f"Seeded: 17 stops, 3 routes, 8 buses, 3 users, {len(logs)} telemetry logs, {len(devices)} IoT devices."))
