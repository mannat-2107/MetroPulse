from django.core.management.base import BaseCommand
from django.contrib.auth.models import User
from transit.models import SimulationState, Bus, Stop, EmergencyAlert

class Command(BaseCommand):
    def handle(self, *args, **kwargs):
        sim = SimulationState.get_solo()
        sim.is_running = True
        sim.tick_count = max(sim.tick_count, 40)
        sim.save()
        bus = Bus.objects.filter(vehicle_id='BUS-102').first() or Bus.objects.first()
        if bus:
            bus.current_passengers = min(bus.capacity, 48)
            bus.status = 'ON_TIME'
            bus.save(update_fields=['current_passengers', 'status'])
        off_stop = Stop.objects.filter(code='STP-05').first() or Stop.objects.last()
        if off_stop:
            off_stop.kiosk_online = False
            off_stop.save(update_fields=['kiosk_online'])
        sos_stop = Stop.objects.filter(code='STP-03').first() or Stop.objects.first()
        user = User.objects.filter(username='passenger_demo').first()
        if sos_stop and not EmergencyAlert.objects.filter(stop=sos_stop, alert_type='Medical', resolved=False).exists():
            EmergencyAlert.objects.create(stop=sos_stop, reported_by=user, alert_type='Medical')
        self.stdout.write(self.style.SUCCESS('Demo showcase state ready.'))
