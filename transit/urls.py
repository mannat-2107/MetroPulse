from django.urls import path
from transit import views

urlpatterns = [
    path('', views.root_view, name='root'),
    path('guide/', views.guide_view, name='guide'),
    path('login/', views.login_register_view, name='login'),
    path('demo-login/', views.demo_login_view, name='demo_login'),
    path('logout/', views.logout_view, name='logout'),
    path('passenger/kiosk/', views.passenger_kiosk_view, name='passenger_kiosk'),
    path('driver/cockpit/', views.driver_cockpit_view, name='driver_cockpit'),
    path('control/simulator/', views.simulator_view, name='simulator'),

    # API endpoints
    path('api/health/', views.health_api, name='api_health'),
    path('api/live-state/', views.live_state_api, name='api_live_state'),
    path('api/simulate-tick/', views.simulate_tick_api, name='api_simulate_tick'),
    path('api/control/', views.control_api, name='api_control'),
    path('api/check-in/', views.check_in_api, name='api_check_in'),
    path('api/driver-update/', views.driver_update_api, name='api_driver_update'),
    path('api/sos/', views.sos_api, name='api_sos'),
    path('api/plan-trip/', views.plan_trip_api, name='api_plan_trip'),
]
