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

1. **Pre-heat that had to heat.** A pre-heat counts when it starts with the room **below** its target
   (`temp < rise.target`). A pre-heat started with `need = 0` — the room already warm, which today
   happens every summer arrival and every summer morning — does not. The first counting pre-heat whose
   `until` falls in the current stay, or before its arrival by at most `MAX_PREHEAT_MS`, sets
   `guestOpen = { arrival, departure }` (persisted). From then until `departure`, `preheated = true`.
   It is cleared when the stays equipment reads another stay or no stay.
2. **The guest's wish** is the device's `guestMode` (`comfort` | `frost`) and `guestSetpoint`, honoured
   only when **all** hold — code, not settings:
   - the stays equipment reads `occupied` and `guestOpen` is set for this stay;
   - `guestStay` (stamped by the plugin, the arrival of the stay the order was given in) equals the
     current stay's arrival — a wish from the previous guest is never applied;
   - `mode === "auto"` (decision E).
   The setpoint is clamped to [17, 22] **and** to `maxTemp - hysteresis`; a non-number is ignored.
3. **Targets while the guest drives** (rule 2 holds):
   - no wish yet → `comfortTemp`, day and night (decision C);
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

guestFlow fully compromised, or the device forged: during a stay in which this room had to be
pre-heated, the room held at 22 °C (or under `maxTemp`) day and night, or at `frostTemp`. Never
outside such a stay, never above `maxTemp`, never against the owner's pill.

## Tests

- Characterisation: no slot → 1.4.0 behaviour on the existing scenarios.
- Rule 1: summer arrival (`need = 0`) → never `preheated`; winter arrival → `preheated` from the
  pre-heat's start to departure; cancelled stay clears it; a morning rise during the stay that had to
  heat opens it too.
- Rule 2: each failing condition ignores the wish (not occupied, not opened, stale `guestStay`, pill
  not `auto`); clamps 17 / 22 / `maxTemp`; non-number.
- Rule 3: night with no wish holds `comfortTemp`; motion absent 3 h does not lower; open window still
  cuts.
- Rule 4: departure → absence, wish inert for the next stay.
- Rule 5: status JSON values; not resent when unchanged.

## Version

1.5.0 (minor: an optional slot).
