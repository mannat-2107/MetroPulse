from django.db import models
from django.contrib.auth.models import User

class UserProfile(models.Model):
    user = models.OneToOneField(User, on_delete=models.CASCADE, related_name='profile')
    role = models.CharField(max_length=15, choices=[('PASSENGER', 'PASSENGER'), ('DRIVER', 'DRIVER'), ('ADMIN', 'ADMIN')], default='PASSENGER')
    assigned_bus = models.ForeignKey('Bus', on_delete=models.SET_NULL, null=True, blank=True, related_name='assigned_drivers')

    def __str__(self):
        return f"{self.user.username} ({self.role})"

class Stop(models.Model):
    name = models.CharField(max_length=100)
    code = models.CharField(max_length=20, unique=True)
    latitude = models.FloatField()
    longitude = models.FloatField()
    is_major_hub = models.BooleanField(default=False)
    waiting_passengers = models.PositiveIntegerField(default=0)
    kiosk_online = models.BooleanField(default=True)
    assigned = models.JSONField(default=dict)

    def __str__(self):
        return f"{self.code} - {self.name}"

class Route(models.Model):
    route_number = models.CharField(max_length=20, unique=True)
    name = models.CharField(max_length=100)
    color_hex = models.CharField(max_length=7, default='#2563EB')
    traffic_factor = models.FloatField(default=1.0)
    ema_factor = models.FloatField(default=1.0)
    slope = models.FloatField(default=0.0)
    predicted_factor = models.FloatField(default=1.0)

    def __str__(self):
        return f"{self.route_number}: {self.name}"

class RouteStop(models.Model):
    route = models.ForeignKey(Route, on_delete=models.CASCADE, related_name='route_stops')
    stop = models.ForeignKey(Stop, on_delete=models.CASCADE, related_name='stop_routes')
    order = models.PositiveIntegerField()
    base_minutes_from_prev = models.FloatField(default=3.0)

    class Meta:
        unique_together = (('route', 'order'), ('route', 'stop'))
        ordering = ['order']

    def __str__(self):
        return f"{self.route.route_number} #{self.order} -> {self.stop.name}"

class Bus(models.Model):
    vehicle_id = models.CharField(max_length=20, unique=True)
    route = models.ForeignKey(Route, on_delete=models.CASCADE, related_name='buses')
    capacity = models.PositiveIntegerField(default=50)
    current_passengers = models.PositiveIntegerField(default=0)
    current_stop_order = models.PositiveIntegerField(default=1)
    segment_progress = models.FloatField(default=0.0)
    speed_kmh = models.FloatField(default=0.0)
    status = models.CharField(max_length=15, choices=[('ON_TIME', 'ON_TIME'), ('DELAYED', 'DELAYED'), ('BREAKDOWN', 'BREAKDOWN')], default='ON_TIME')
    hold_ticks = models.IntegerField(default=0)
    priority_ticks = models.IntegerField(default=0)
    segment_ticks = models.IntegerField(default=0)
    speed_ema = models.FloatField(default=0.0)
    stall_ticks = models.IntegerField(default=0)
    fault_ticks = models.IntegerField(default=0)
    last_progress = models.FloatField(default=0.0)

    def __str__(self):
        return f"{self.vehicle_id} ({self.route.route_number})"

class TelemetryLog(models.Model):
    bus = models.ForeignKey(Bus, on_delete=models.CASCADE, related_name='telemetry_logs')
    stop = models.ForeignKey(Stop, on_delete=models.CASCADE, related_name='telemetry_logs')
    passenger_count = models.PositiveIntegerField()
    actual_travel_mins = models.FloatField()
    hour_of_day = models.PositiveSmallIntegerField()
    recorded_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f"{self.bus.vehicle_id} @ {self.stop.code}: {self.passenger_count} pax"

class EmergencyAlert(models.Model):
    stop = models.ForeignKey(Stop, on_delete=models.CASCADE, related_name='emergency_alerts')
    reported_by = models.ForeignKey(User, on_delete=models.SET_NULL, null=True, blank=True)
    alert_type = models.CharField(max_length=15, choices=[('Medical', 'Medical'), ('Security', 'Security'), ('Stranded', 'Stranded')])
    resolved = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    severity = models.IntegerField(default=1)
    priority = models.FloatField(default=0.0)
    assigned_bus = models.ForeignKey(Bus, on_delete=models.SET_NULL, null=True, blank=True, related_name='assigned_alerts')
    response_eta = models.FloatField(null=True, blank=True)
    created_tick = models.IntegerField(default=0)
    escalated = models.BooleanField(default=False)
    resolved_at = models.DateTimeField(null=True, blank=True)

    def __str__(self):
        return f"{self.alert_type} @ {self.stop.code} ({'Resolved' if self.resolved else 'Open'})"

class SimulationState(models.Model):
    is_running = models.BooleanField(default=True)
    tick_count = models.PositiveIntegerField(default=0)
    last_tick_at = models.DateTimeField(null=True, blank=True)
    auto_traffic = models.BooleanField(default=True)
    ai_mode = models.CharField(max_length=10, choices=[('OFF', 'OFF'), ('ADVISE', 'ADVISE'), ('AUTO', 'AUTO')], default='ADVISE')

    @classmethod
    def get(cls):
        return cls.objects.get_or_create(pk=1)[0]

    @classmethod
    def get_solo(cls):
        return cls.get()

    def __str__(self):
        return f"SimState (Running: {self.is_running}, Ticks: {self.tick_count})"

class IoTDevice(models.Model):
    KIND_CHOICES = [('GPS', 'GPS'), ('COUNTER', 'COUNTER'), ('KIOSK', 'KIOSK'), ('SIGNAL', 'SIGNAL')]
    device_id = models.CharField(max_length=40, unique=True)
    kind = models.CharField(max_length=10, choices=KIND_CHOICES)
    bus = models.ForeignKey(Bus, on_delete=models.CASCADE, null=True, blank=True, related_name='iot_devices')
    stop = models.ForeignKey(Stop, on_delete=models.CASCADE, null=True, blank=True, related_name='iot_devices')
    online = models.BooleanField(default=True)
    battery = models.FloatField(default=100.0)
    last_seen = models.DateTimeField(null=True, blank=True)
    payload = models.JSONField(default=dict)
    offline_until_tick = models.IntegerField(default=0)

    @property
    def topic(self):
        return f"metropulse/{self.kind.lower()}/{self.device_id}"

    def __str__(self):
        return f"{self.device_id} ({self.kind})"

class KPILog(models.Model):
    tick = models.IntegerField()
    bunching_index = models.FloatField()
    load_stddev = models.FloatField()
    avg_delay = models.FloatField()
    optimizer_on = models.BooleanField()
    recorded_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f"Tick {self.tick} (Opt={self.optimizer_on}, Bunch={self.bunching_index:.2f})"

class Decision(models.Model):
    KIND_CHOICES = [('HOLD', 'HOLD'), ('PRIORITY', 'PRIORITY'), ('MOVE', 'MOVE'), ('CONGESTION', 'CONGESTION'), ('INCIDENT', 'INCIDENT'), ('CROWD', 'CROWD')]
    STATUS_CHOICES = [('PROPOSED', 'PROPOSED'), ('AUTO_APPLIED', 'AUTO_APPLIED'), ('APPLIED', 'APPLIED'), ('DISMISSED', 'DISMISSED')]
    tick = models.IntegerField()
    kind = models.CharField(max_length=15, choices=KIND_CHOICES)
    subject = models.CharField(max_length=40)
    message = models.TextField()
    severity = models.IntegerField(default=1)
    status = models.CharField(max_length=15, choices=STATUS_CHOICES, default='PROPOSED')
    action = models.JSONField(default=dict)
    before = models.FloatField(null=True, blank=True)
    after = models.FloatField(null=True, blank=True)
    improved = models.BooleanField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f"[{self.tick}] {self.kind} {self.subject} ({self.status})"

class Incident(models.Model):
    KIND_CHOICES = [('SLOW_SEGMENT', 'SLOW_SEGMENT'), ('SPEED_DROP', 'SPEED_DROP'), ('STALLED', 'STALLED'), ('BREAKDOWN', 'BREAKDOWN')]
    bus = models.ForeignKey(Bus, on_delete=models.CASCADE, related_name='incidents')
    kind = models.CharField(max_length=20, choices=KIND_CHOICES)
    severity = models.IntegerField(default=1)
    message = models.TextField()
    impact_passengers = models.IntegerField(default=0)
    tick = models.IntegerField()
    resolved = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    resolved_at = models.DateTimeField(null=True, blank=True)

    def __str__(self):
        return f"{self.kind} on {self.bus.vehicle_id} (sev {self.severity})"

class PredictionLog(models.Model):
    bus = models.ForeignKey(Bus, on_delete=models.CASCADE, related_name='prediction_logs')
    stop = models.ForeignKey(Stop, on_delete=models.CASCADE, related_name='prediction_logs')
    predicted_pct = models.FloatField()
    actual_pct = models.FloatField(null=True, blank=True)
    error = models.FloatField(null=True, blank=True)
    hour = models.IntegerField()
    tick = models.IntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

class LearnedBias(models.Model):
    key = models.CharField(max_length=40, unique=True)
    bias = models.FloatField(default=0.0)
    samples = models.IntegerField(default=0)

    def __str__(self):
        return f"{self.key}: {self.bias:.2f} ({self.samples})"
