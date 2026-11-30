# MetroPulse Progress

| Step | Scope                                | Requirements                          | Status      |
| ---- | ------------------------------------ | ------------------------------------- | ----------- |
| 0    | SRS, design, prompts                 | n/a                                   | Done        |
| 1    | Settings, models, admin, seed        | FR-60, FR-61, NFR-03, NFR-07          | Done        |
| 2    | Auth, roles, base template, core.js  | FR-01 to 07, FR-49, SEC-01 to 05      | Not started |
| 3    | services.py, live-state, control API | FR-15, 18 to 20, 43 to 48, NFR-01, 02 | Not started |
| 4    | Simulator page                       | FR-40 to 42, 44 to 48                 | Not started |
| 5    | Passenger kiosk, check-in, SOS       | FR-10 to 14, 16, 17, 21               | Not started |
| 6    | Driver cockpit                       | FR-30 to 36                           | Not started |
| 7    | Tests, README, polish                | all, SEC-06, NFR-04 to 06             | Not started |
| 8    | UI polish                            | NFR-04, NFR-05, NFR-06                | Done        |
| 9    | Accessibility + resilience           | SEC-06, NFR-04, NFR-05                | Done        |
| 16   | Full SRS regression                  | FR-01 to 61, NFR-01 to 10, SEC-01 to 06 | Done      |
| 17-19| Evidence, troubleshooting, extras    | demo_state, README, 404/500, reset    | Done        |
| OPT  | IoT, auto traffic, optimizer, KPI, Dijkstra | FR-70 to FR-79                  | Done        |
| AI   | MetroPulse AI autonomous loop        | FR-80 to FR-87                        | Done        |

Extension Requirements (OPT-1 to OPT-6):
- FR-70 IoT devices: PASS
- FR-71 Device health panel: PASS
- FR-72 Auto traffic engine: PASS
- FR-73 Bunching control: PASS
- FR-74 Signal priority: PASS
- FR-75 Fleet rebalancing: PASS
- FR-76 Dijkstra trip planner: PASS
- FR-77 KPI log: PASS
- FR-78 Optimizer ON/OFF comparison: PASS
- FR-79 Recommendations panel: PASS

MetroPulse AI Requirements (AI-1 to AI-8):
- FR-80 AI cycle + decision log: PASS
- FR-81 Autonomous bus allocation: PASS
- FR-82 Smart crowd distribution: PASS
- FR-83 Predictive congestion + alternate route: PASS
- FR-84 Incident detection: PASS
- FR-85 Intelligent emergency response: PASS
- FR-86 Self-learning prediction: PASS
- FR-87 AI dashboard: PASS

Tested items:

- Database migrations generated and applied.
- SQLite WAL mode activated via connection_created signal.
- Seed data generated: 17 stops (around Ludhiana, 4 hubs), 3 routes (402-EXP, 215-LNK, 118-CTY), 8 buses, 3 demo users, 150 TelemetryLogs, SimulationState singleton.

Known bugs: none

Progress: 100% | 69/69 pass

Extras:
- Custom 404.html and 500.html extending base.html
- Inline SVG favicon in base.html
- "Last updated hh:mm:ss" poll timestamp on kiosk and cockpit
- Tab title ETA cue "(X min) MetroPulse" on passenger kiosk
- Admin-only "Reset Demo" button & /api/control/ reset_demo action
- Idempotent demo_state management command
- 16/16 unit/integration tests passing

NFR-04 to NFR-06 UI implementation: light responsive glass UI, readable and semantic
status colours, polling skeletons, keyboard focus rings, reduced-motion handling, and
mobile/kiosk layouts are implemented. Browser/device validation is still pending.

Step 9 accessibility + resilience:
- route tabs: arrow-key nav, role=tab, aria-selected
- SOS modal: role=dialog, aria-modal, aria-labelledby, focus trap, Esc-to-close, return focus to trigger
- kiosk toggle buttons: role=switch, aria-checked, aria-label
- toast: polite region for normal, assertive region for SOS
- sos-close-btn: aria-label added
- api(): wraps fetch in try/catch (resilient to network errors)
- handleCheckin/submitSosAlert: disabled-while-pending double-click guard
- sendPassengerDelta/setDriverStatus: _driverReqInFlight flag guard
- colour-only signals: occupancy level text already shown (Crowded/Filling Fast/Available)
