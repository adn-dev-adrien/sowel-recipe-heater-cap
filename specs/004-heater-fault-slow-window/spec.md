# Spec 004 — Heater with no effect, and slow open-window detection

Status: **validated by Adrien on 2026-12-05** (decisions below).
Visual summary with a simulator and the real data of 4–5 Dec 2026:
`maquettes/heater-fault.html`.

## Why

On 5 Dec 2026 the gîte guests complained the bedrooms were cold. The recipe was doing its job:
relays closed whenever the room was under target (orders visible in the engine log). But the
three bedroom radiators did not answer:

- 4 Dec, pre-heat for the 16:00 arrival from 14:01 (Nord) and 14:51 (Sud, Sud-Est), Paris time: two
  hours later the rooms had *lost* about a degree (Nord 18.7 → 18.1 °C, Sud 19.4 → 18.4 °C).
- Night of 5 Dec, Nord relay closed from 00:45: 17.8 → 16.2 °C by 07:00.
- Their daytime rise also happens with the relays open (empty gîte, 2–3 Dec: 11 → 17.5 °C): it is
  the sun, not the radiators.

The attic and the office answer every closing (+0.4 to +3 °C/h). Nothing in Sowel told Adrien that
a radiator was off at its own switch or that its own thermostat was set too low.

Separately, the open-window heuristic only sees fast drops (0.6 °C in 10 min). A tilted window
(about 1.7 °C/h, seen in the Nord bedroom at 23:00 on 4 Dec) goes unnoticed.

## Rule A — heater with no effect

Watched only in the driven modes (`schedule`, `stays`, `daynight`), in `auto`. Not in the cap mode
(the bathroom: there the relay is only a permission, the guest's remote decides) nor `frost`/`off`.

The alert is raised when **all** of these hold over the last `faultAfter` (default **2 h**):

1. the recipe wanted heat and the relays were reported **on** the whole time;
2. no window cut (contacts or heuristic) during that time;
3. the sensor stayed live;
4. the room is still more than 0.5 °C under the target;
5. the room gained less than `faultRise` (default **0.3 °C**) between the start and the end of the
   window: `temp(now) − temp(now − faultAfter) < faultRise`.

It is a sliding window, so a radiator whose own thermostat stops it at 18 °C is caught too (the
room rises, then stalls under 20 °C).

When raised:

- the instance logs a warning: `Radiateur sans effet : chauffe depuis 2 h, 15,1 → 14,8 °C — radiateur arrêté, thermostat trop bas ou fenêtre ouverte ?`;
- the tile summary is prefixed with `Radiateur sans effet —`, status `fault`;
- a `system.alarm.raised` (level `warning`, `zoneId` of the instance, source = zone name) reaches
  the Activity feed and the notification publishers (subject to decision 2);
- the recipe **keeps heating** (subject to decision 3).

Resolved (`system.alarm.resolved`, log line, summary back to normal) when, while heating, the room
reaches `target − 0.3` °C. Not resolved by a mere rise (the sun lifts a room with a dead radiator:
replaying the Nord bedroom with a "+0.5 °C" exit raised the alert five times in a day) nor by the
heating stopping (that would make it flap every night). Persisted across restarts (`ctx.state`). Raised at
most once per incident.

Replayed on 4–5 Dec: raised at 16:05 (Nord) and 16:55 (Sud, Sud-Est) on 4 Dec, then again for Nord
and Sud-Est in the night once they had reached the target; never for the attic or the office.

Only the recipe's own wish to heat counts, never a relay merely seen on. On 4 Dec at 05:05 the
relays were closed by the recipe handing the heat back while Sowel restarted for an update (gîte
empty, no pre-heat yet): that closing must not be watched, and the first replay that counted it was
wrong (spotted by Adrien).

## Rule B — slow open window

An addition to the existing drop heuristic, with the same scope (`dropDetection` on, no contacts
listed):

- runs only while the relays are reported **on** and the recipe wants heat (a recipe cut or a
  frost-mode house cools for reasons of its own — same reasoning as the fast detector);
- fires when the room loses `slowDropDelta` (default **1 °C**) within `slowDropWindow` (default
  **60 min**), with at least 3 samples in that window;
- then behaves exactly like the fast detector: cut, logged as `Chute lente de 1,1 °C en 1 h —
  fenêtre probablement entrouverte, chauffage coupé`, handed back when the room rises 0.3 °C above
  its lowest point or after `windowCutMax` (45 min).

Rule B wins over rule A: a window cut resets rule A's window.

## New slots (group `window` / new group `fault`)

| id | default | meaning |
| --- | --- | --- |
| `faultAfter` | `2h` | heating time with no effect before the alert; `0` disables rule A |
| `faultRise` | `0.3` | minimum gain over that time (°C) |
| `slowDropDelta` | `1` | slow drop that reads as an open window (°C); `0` disables rule B |
| `slowDropWindow` | `60m` | observation window of the slow drop |

Validation refuses `faultAfter` under 30 min, `faultRise` outside 0.1–2, `slowDropDelta` under
`dropDelta`, `slowDropWindow` not longer than `dropWindow`.

## Out of scope

- The cap mode (bathroom) and the frost mode.
- Telling a stopped radiator from a thermostat set too low or a window left open with the heat back on: the data cannot, the message names all three.
- Power measurement: the gîte meter (`ConsommationGite`) does not see the bedroom radiators.
- Historising the relay `state` in Influx (it is not today; worth a separate look).

## Risk

- A genuinely undersized radiator in a very cold spell (gain < 0.15 °C/h) raises the alert. That
  is true information, not a false positive.
- Strong sun hides a faulty radiator (the room rises anyway): a miss, never a false alarm.
- The slow-window rule can cut a weak radiator in a room cooling fast in a storm: bounded by
  `windowCutMax`, as the fast detector is.

## Decisions (Adrien, 2026-12-05)

1. `faultAfter`: **2 h**.
2. Where to warn: **Activity alarm + notification + tile**.
3. During the alert: **keep heating**.
4. Slow drop threshold: **1 °C in 1 h**.
5. Slow-window watch while the recipe holds the heating off: **no**.

## Release

`v1.4.0`, through the personal source; existing instances get the defaults, nothing to reconfigure.

## Implementation notes

- The alarm id is `heater-cap:fault:<zoneId>:<sensorId>` (the recipe context has no instance id).
  `eventBus.emit` is optional in the recipe's context type and every call is guarded.
- A raised fault is persisted in `ctx.state` (`fault`: raise time and lowest reading) and stays
  raised if the instance goes to frost/off or the sensor goes mute: only reaching the target
  (while heating) resolves it. `stop()` does not resolve it.
- The tile shows `fault` only when nothing more specific applies (window cut, mute sensor, coast,
  sun keep their own status).
- The slow detector shares the fast one's re-arm and recovery rules; the first tick of a driven
  instance that is not yet heating re-arms it for 15 min, as for the fast one.
- Rule A runs in `auto` only. Forced comfort is left out because it suspends the window
  heuristic, so a window left open there would read as a dead radiator.
- A run is one unbroken stretch of ticks that reached the watch. A mode change, or a gap of more
  than three ticks (pause, frost, unreadable stays), forgets the run and its readings. Heating on
  both sides of a frost spell is never joined into one 2 h run.
- Rule B runs only in the driven modes. In the cap mode the recipe never wants heat: the guest's
  remote decides there, so a cooling towel radiator is not a window.
- Validation checks the slow pair only where the drop heuristic runs (`dropDetection` on, no
  contacts), and only when the instance set `slowDropDelta` or `slowDropWindow` itself. The
  refused case is a slow drop *under* the fast one; an equal value is accepted. An older
  instance whose `dropDelta`/`dropWindow` clash with the defaults keeps starting, and the slow
  detector simply stays off at runtime.
