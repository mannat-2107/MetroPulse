# MetroPulse - Transit Kiosk & Fleet Simulator

Urban transit passenger kiosk, driver cockpit, and hardware telemetry fleet simulator built with Django and vanilla JS.

## Getting Started
```bash
python -m venv .venv
source .venv/bin/activate  # On Windows: .venv\Scripts\activate
pip install -r requirements.txt
python manage.py migrate
python manage.py seed_transit --reset
python manage.py runserver
```

## Demo Accounts (Password: Metro@2025)
- **Passenger**: `passenger_demo` -> `/passenger/kiosk/`
- **Fleet Driver**: `driver_demo` -> `/driver/cockpit/` (Assigned: `BUS-104`)
- **Fleet Admin**: `admin_demo` -> `/control/simulator/` (Superuser)

## Troubleshooting
- **"no such table"**: Database migrations not applied -> `python manage.py migrate`
- **Empty kiosk or no buses**: Seed data missing -> `python manage.py seed_transit --reset`
- **Buses not moving**: Simulator tab closed/paused ("Simulator idle") -> open `/control/simulator/` or click Resume
- **403 on POST**: Missing `X-CSRFToken` header or expired session -> refresh page or re-login
- **"database is locked"**: SQLite concurrency settings missing -> verify WAL mode & `transaction_mode='IMMEDIATE'` in `config/settings.py`
- **Map blank**: No internet for Leaflet CDN or OpenStreetMap tiles -> arrivals list & telemetry still work offline
- **Static files 404 with `DEBUG=0`**: Static assets not collected -> `python manage.py collectstatic --noinput`
- **CSRF failed on deployed site**: Origin not trusted -> set `DJANGO_CSRF_TRUSTED_ORIGINS=https://yourdomain.com`
- **Demo login button missing**: Demo flag disabled -> set `METROPULSE_DEMO_MODE=1` in environment
