# Spec 005 — Guest thermostat: the guest drives a room once the house has pre-heated

Status: **validated by Adrien on 2026-12-05** (decisions below).
Visual summary: guestFlow `specs/guest-app/guest-app-heating-maquette.html`.
Companion specs: guestFlow `specs/guest-app/guest-app-heating-control.md` (the source of the rules cited
below as « gF rule n »), `sowel-plugin-guestflow/specs/003-guest-heating/spec.md` (the device and the
`guest-home` recipe).

## Why

The gîte's guests ask to make a bedroom warmer, or to switch it off. They may, from guestFlow's guest
app, but only when heating makes sense: never in summer. The recipe already knows the one fact that
says so — it had to pre-heat the room before the guest arrived. It also owns the relays: it is the
only place where a guest's wish can become heat, and so the place where its bounds must live.

One recipe cannot command another, and Sowel has no virtual device a recipe can write to. The
`guestflow` plugin therefore publishes one **« Thermostat voyageur »** device per heated room (its spec
003): `guest-home` writes the guest's wish on it, this recipe writes back what the room does.

## Decisions (Adrien, 2026-12-05)

- A — Guests may drive the heating only once a pre-heat **had to heat** for the stay (gF rule 2).
- B — « On » is comfort at the guest's setpoint **day and night**; « off » is `frostTemp`.
- C — At arrival every room is on at `comfortTemp`: an untouched room holds `comfortTemp` all night,
  not `nightTemp`.
- D — Presence detection does not lower a room the guest drives. The open-window cut-off and
  `maxTemp` still apply.
- E — The owner's pill wins: in `comfort`, `frost` or `off` the guest's wish is ignored.

## Building block

| Slot | Type | Used for |
| --- | --- | --- |
| `guestThermostat` (optional) | equipment bound to a « Thermostat voyageur » device (a `sensor` carrying `guestMode` data and the `thermostat_status` order) | Reads `guestMode`, `guestSetpoint`, `guestStay`; writes the status. |

Without the slot the recipe behaves exactly as 1.4.0 (characterisation tests stay green).
Refused at validation: an equipment without `guestMode` data or the `thermostat_status` order
(« Pas un thermostat voyageur ») ; the slot set while `source` is not `stays` (« Thermostat voyageur : seulement
avec la source Séjours »).

## Rules

1. **The house had to heat.** The opening is set when the recipe **closed a relay to heat** (its own
   order, not a manual press inside `manualGrace`, not the radiators handed back to their thermostat)
   at any time in `[arrival − 48 h, departure)` of the current stay. A pre-heat that starts with the
   room above its relay threshold (`temp ≥ target − hysteresis`) — every summer arrival, every warm
   mid-season morning — closes no relay and opens nothing (review of 2026-12-05: a bare `temp <
   target` test opened control in May at 19.9 °C for a 20 °C target). The 48 h look-back is Adrien's
   decision of 2026-12-05: back-to-back winter stays, where the previous guest left the rooms warm and
   the arrival pre-heat has nothing to do, still open at arrival. The recipe keeps `lastHeatedAt`
   (persisted) and sets `guestOpen = { arrival, departure }` when `lastHeatedAt` falls in that window.
   From then until `departure`, `preheated = true`. Cleared when the stays equipment reads another
   stay or no stay.
2. **The guest's wish** is the device's `guestMode` (`comfort` | `frost`) and `guestSetpoint`, honoured
   only when **all** hold — code, not settings:
   - the stays equipment reads `occupied` and `now` is before its `departure` (a departure reached before
     `occupied` falls must already end the wish — found at implementation, 2026-12-05);
   - `guestStay` (stamped by the plugin, the arrival of the stay the order was given in) equals the
     current stay's arrival, parsed with `readStay`'s own date parser — a wish from the previous guest
     is never applied;
   - the thermostat's `propertyId` equals the property of the stays equipment (the plugin's « Séjours »
     device exposes `propertyId`) — a miswired thermostat never carries another lodging's wish;
   - `mode === "auto"` (decision E).
   This room's own `guestOpen` is **not** required for a wish: the opening is lodging-wide (gF rule 1),
   and the only writer of a wish, `guest-home`, writes one only after checking that a thermostat of the
   same property reads `preheated: true` (plugin spec 003, recipe rule 3). A room that did not have to
   heat itself but whose lodging did therefore follows its guest's wish (review of 2026-12-05: per-room
   opening here contradicted the lodging-wide acceptance upstream, the guest saw « ok » and nothing
   happened).
   The setpoint is clamped to [17, 22] **and** to `maxTemp - hysteresis`; a non-number is ignored.
3. **Targets while the guest drives** (rule 2 holds, or `guestOpen` is set with no wish yet):
   - no wish yet and this room's `guestOpen` set → `comfortTemp`, day and night (decision C); no wish
     and no own opening → the plan, unchanged;
   - `comfort` → the clamped setpoint, day and night (decision B);
   - `frost` → `frostTemp`.
   Presence (`idleAfter`, motion) is not consulted (decision D); window cut-off, the fault detection
   of spec 004 and `maxTemp` are unchanged. No pre-heat is planned while the guest drives: the target
   is constant until departure.
4. **Departure** — at `departure` the plan takes over (absence); `guestOpen` and the honoured wish are
   dropped. The device's `guestMode` / `guestSetpoint` are not erased (the recipe does not own them):
   rule 2's `guestStay` check makes them inert.
5. **Status** — on every change, at most once a minute, the recipe orders the device's
   `thermostat_status` with JSON `{ preheated, heating, target, cut, ownerMode }`:
   `heating` = a relay is closed; `target` = the effective target (°C); `cut` = `"window"` while the
   window cut-off holds, else `null`; `ownerMode` = `mode`. Sent only when it changed (the activity log
   records every order).
6. **Tile** — while the guest drives: « Voyageur : 21 °C » / « Voyageur : hors gel » / « Voyageur :
   confort 20 °C » (no wish yet). Otherwise unchanged.
7. Logs, French, one line per transition: « Préchauffe utile : pilotage voyageur ouvert jusqu'au
   06/12 10:00 », « Voyageur : consigne 21 °C », « Voyageur : hors gel », « Souhait voyageur ignoré :
   mode Pause », « Départ : fin du pilotage voyageur ».

## Worst case

The stays themselves come from guestFlow (spec 001's accepted risk): a compromised guestFlow can
invent or extend a winter stay, and this recipe will heat it as any stay. Within that,
guestFlow fully compromised, or the device forged: during a stay in which this room had to be
pre-heated, the room held at 22 °C (or under `maxTemp`) day and night, or at `frostTemp`. Never
outside such a stay, never above `maxTemp`, never against the owner's pill.

## Tests

- Characterisation: no slot → 1.4.0 behaviour on the existing scenarios.
- Rule 1: summer arrival → never `preheated`; mid-season 19.9 °C for 20 °C (no relay closed) → never;
  winter arrival with a relay closed → `preheated` until departure; back-to-back stays with the relay
  closed 30 h before the arrival → open at arrival, 50 h before → not; manual press does not count;
  cancelled stay clears it; a morning rise during the stay that closes a relay opens it too.
- Rule 2: a wish on a room without its own opening is honoured; thermostat of another property ignored.
- The maxTemp test must fail if the `temp >= maxTemp` cut is removed (review finding: the 1.5.0 draft
  test passed through the hysteresis alone).
- Rule 2: each failing condition ignores the wish (not occupied, not opened, stale `guestStay`, pill
  not `auto`); clamps 17 / 22 / `maxTemp`; non-number.
- Rule 3: night with no wish holds `comfortTemp`; motion absent 3 h does not lower; open window still
  cuts.
- Rule 4: departure → absence, wish inert for the next stay.
- Rule 5: status JSON values; not resent when unchanged.

## Version

1.5.0 (minor: an optional slot).
